#!/usr/bin/env python3
"""
SentryUSB BLE Peripheral Daemon

Exposes a GATT server over Bluetooth LE so the SentryUSB iOS app can:
  1. Discover the Pi and perform WiFi setup without prior network
  2. Proxy API requests for on-the-go management (dashboard, logs, settings)

Uses BlueZ D-Bus API — requires bluez >= 5.50 and python3-dbus.

Run as: python3 sentryusb-ble.py
Or via systemd: sentryusb-ble.service
"""

import base64
import contextlib
import errno
import fcntl
import fnmatch
import glob
import dbus
import dbus.exceptions
import dbus.mainloop.glib
import dbus.service
import hashlib
import itertools
import json
import re
import shutil
import socket
import subprocess
import tempfile
import os
import uuid
import sys
import signal
import struct
import logging
import time
import hmac
import urllib.request
import urllib.error
import threading
import zlib

try:
    from gi.repository import GLib
except ImportError:
    import glib as GLib

logging.basicConfig(level=logging.INFO, format='[BLE] %(levelname)s %(message)s')
log = logging.getLogger('sentryusb-ble')

# Fresh flag = a central connect is in flight; defer advertising while it is.
CONNECTING_FLAG_PATH = '/tmp/ble_connecting'
CONNECTING_FLAG_MAX_AGE_S = 15  # ignore a stale flag a crashed connect left behind


def connect_in_flight():
    """True while a central (re)connect is in flight (flag fresh)."""
    try:
        age = time.time() - os.stat(CONNECTING_FLAG_PATH).st_mtime
    except OSError:
        return False
    return 0 <= age < CONNECTING_FLAG_MAX_AGE_S

# ============================================================
# D-Bus policy self-healing
# ============================================================

_DBUS_POLICY_PATH = '/etc/dbus-1/system.d/com.sentryusb.ble.conf'
_DBUS_POLICY_XML = """\
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-BUS Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <!-- Allow the SentryUSB BLE daemon (running as root) to own its bus name
       and expose GATT objects so BlueZ can call GetManagedObjects on them.
       Required on Pi 5 / Bookworm where D-Bus policies are stricter. -->

  <policy user="root">
    <allow own="com.sentryusb.ble"/>
    <allow send_destination="com.sentryusb.ble"/>
    <allow send_interface="org.freedesktop.DBus.ObjectManager"/>
    <allow send_interface="org.freedesktop.DBus.Properties"/>
    <allow send_interface="org.bluez.GattService1"/>
    <allow send_interface="org.bluez.GattCharacteristic1"/>
    <allow send_interface="org.bluez.GattDescriptor1"/>
    <allow send_interface="org.bluez.LEAdvertisement1"/>
  </policy>

  <policy context="default">
    <allow send_destination="com.sentryusb.ble"/>
  </policy>
</busconfig>
"""


def maybe_install_dbus_policy():
    """Auto-install the D-Bus policy file if it is missing, then re-exec.

    Without this file, strict D-Bus systems (Pi 5 / Bookworm) block the daemon
    from owning 'com.sentryusb.ble', so BlueZ falls back to PipeWire's GATT
    services (audio volume/stream UUIDs) — causing iOS to cache the wrong GATT
    and fail BLE pairing indefinitely until the iOS Bluetooth cache is cleared.

    Called before the D-Bus bus is connected so the re-exec takes full effect.
    """
    if os.path.exists(_DBUS_POLICY_PATH):
        return
    log.warning('D-Bus policy missing — auto-installing and restarting daemon')
    try:
        with writable_root():
            os.makedirs('/etc/dbus-1/system.d', exist_ok=True)
            with open(_DBUS_POLICY_PATH, 'w') as f:
                f.write(_DBUS_POLICY_XML)
        subprocess.run(['systemctl', 'reload', 'dbus'], timeout=10, check=False)
        import time; time.sleep(1)  # give dbus-daemon a moment to re-read config
        log.info('D-Bus policy installed — re-execing to claim com.sentryusb.ble')
        os.execv(sys.executable, [sys.executable] + sys.argv)
    except Exception as e:
        log.error(f'Could not auto-install D-Bus policy: {e} — GATT may not be served correctly')

# BlueZ D-Bus constants
BLUEZ_SERVICE = 'org.bluez'
LE_ADVERTISING_MANAGER_IFACE = 'org.bluez.LEAdvertisingManager1'
LE_ADVERTISEMENT_IFACE = 'org.bluez.LEAdvertisement1'
GATT_MANAGER_IFACE = 'org.bluez.GattManager1'
GATT_SERVICE_IFACE = 'org.bluez.GattService1'
GATT_CHRC_IFACE = 'org.bluez.GattCharacteristic1'
GATT_DESC_IFACE = 'org.bluez.GattDescriptor1'
DBUS_OM_IFACE = 'org.freedesktop.DBus.ObjectManager'
DBUS_PROP_IFACE = 'org.freedesktop.DBus.Properties'

# SentryUSB BLE UUIDs (matching iOS app Constants.swift)
WIFI_SERVICE_UUID        = '6e400001-b5a3-f393-e0a9-e50e24dcca9e'
WIFI_SCAN_UUID           = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'
WIFI_CONFIG_UUID         = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'
WIFI_STATUS_UUID         = '6e400004-b5a3-f393-e0a9-e50e24dcca9e'
DEVICE_INFO_UUID         = '6e400005-b5a3-f393-e0a9-e50e24dcca9e'

AUTH_UUID                = '6e400006-b5a3-f393-e0a9-e50e24dcca9e'

API_SERVICE_UUID         = '6e400010-b5a3-f393-e0a9-e50e24dcca9e'
API_REQUEST_UUID         = '6e400011-b5a3-f393-e0a9-e50e24dcca9e'
API_RESPONSE_UUID        = '6e400012-b5a3-f393-e0a9-e50e24dcca9e'

# Auto-detected at startup — production uses port 80, dev uses 8788
API_BASE = None

PIN_FILE = '/root/.sentryusb/ble-pin'
BOOT_PIN_FILE = '/boot/firmware/BLE_PIN'
# Fingerprint of the web login the claim was made under; see
# enforce_web_auth_binding. Kept beside PIN_FILE, never on /boot.
PIN_BINDING_FILE = '/root/.sentryusb/ble-pin-web-auth'

# Same search order as sentryusb_config::find_config_path.
CONFIG_PATHS = (
    '/root/sentryusb.conf',
    '/boot/firmware/sentryusb.conf',
    '/boot/sentryusb.conf',
)

# Track authenticated BLE peers (by D-Bus device path). Cleared per peer
# on disconnect (see setup_connection_logging) so a session always
# re-authenticates and the set can't grow unbounded.
authenticated_peers = set()

# Per-peer failed-PIN throttle. The passcode is only 4-6 digits
# (<=1,000,000 combinations, 10,000 for the 4-digit default), so without
# a lockout a BLE-range attacker could brute-force it. Policy mirrors the
# web login / terminal: AUTH_MAX_FAILS failures within AUTH_FAIL_WINDOW
# locks that peer out until the window drains. Keyed by D-Bus device path.
auth_failures = {}
AUTH_MAX_FAILS = 5
AUTH_FAIL_WINDOW = 300  # seconds

mainloop = None

# Cap on a characteristic's reassembly buffer. Writes accumulate until they
# parse as JSON; a peer that streams bytes which never complete a JSON object
# would otherwise grow the buffer without bound. 64 KB is far above any real
# WiFi-config / auth / API-proxy request; past it we drop the buffer and start
# over rather than let a misbehaving (or hostile) peer exhaust memory.
MAX_WRITE_BUFFER = 64 * 1024


def detect_api_base():
    """Detect which port the Go server is listening on.
    Production runs on port 80, dev on 8788."""
    for port in (80, 8788):
        try:
            url = f'http://127.0.0.1:{port}/api/system/version'
            resp = urllib.request.urlopen(url, timeout=3)
            resp.read()
            base = f'http://127.0.0.1:{port}/api'
            log.info(f'API server detected on port {port}: {base}')
            return base
        except Exception:
            continue
    # Default to port 80 (production) even if not yet reachable
    log.warning('API server not yet reachable on port 80 or 8788, defaulting to port 80')
    return 'http://127.0.0.1:80/api'


def load_pin():
    """Load the stored BLE passcode, or None if not yet claimed."""
    try:
        with open(PIN_FILE, 'r') as f:
            return f.read().strip()
    except FileNotFoundError:
        return None


# Same protocol as sentryusb_config::rootfs (see there): the last writer in
# any process restores read-only, and only what was read-only before.
ROOTFS_LOCK = '/run/sentryusb-rootfs.lock'
ROOTFS_HOLDERS = '/run/sentryusb-rootfs.holders'
ROOTFS_STATE = '/run/sentryusb-rootfs.state'
ROOTFS_BOOT_CANDIDATES = ('/sentryusb', '/teslausb', '/boot/firmware', '/boot')


def _proc_mounts():
    try:
        with open('/proc/self/mounts') as f:
            return f.read()
    except OSError:
        return ''


def _remount(mount_point, read_only):
    """True when the remount worked."""
    try:
        if read_only:
            subprocess.run(['sync', '-f', mount_point], capture_output=True, timeout=30)
        r = subprocess.run(['mount', '-o', 'remount,ro' if read_only else 'remount,rw', mount_point],
                           capture_output=True, timeout=30)
        ok = r.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        ok = False
    if not ok:
        log.warning(f'could not make {mount_point} {"read-only" if read_only else "writable"}')
    return ok


def _write_restore(left_root, left_boot):
    tmp = ROOTFS_STATE + '.tmp'
    with open(tmp, 'w') as f:
        f.write(f"root={'ro' if left_root else 'rw'}\nboot={left_boot or ''}\n")
    os.replace(tmp, ROOTFS_STATE)


def _mount_options(mounts, mount_point):
    for line in reversed(mounts.splitlines()):
        f = line.split()
        if len(f) >= 4 and f[1] == mount_point:
            return f[3]
    return None


def _read_only(mounts, mount_point):
    opts = _mount_options(mounts, mount_point)
    return opts is not None and 'ro' in opts.split(',')


def _boot_mount(mounts):
    for c in ROOTFS_BOOT_CANDIDATES:
        p = os.path.realpath(c)
        if os.path.exists(c) and p != '/' and _mount_options(mounts, p) is not None:
            return p
    return None


def _decode_restore(text):
    root, boot = False, None
    for line in text.splitlines():
        k, _, v = line.partition('=')
        if k == 'root':
            root = v == 'ro'
        elif k == 'boot' and v:
            boot = v
    return root, boot


@contextlib.contextmanager
def writable_root():
    """Root and boot stay writable inside the block; read-only comes back
    after the last writer in any process leaves."""
    try:
        lock = open(ROOTFS_LOCK, 'a+')
    except OSError:
        lock = None
    try:
        holder = open(ROOTFS_HOLDERS, 'a+') if lock else None
    except OSError:
        holder = None
    if holder is None:
        # Fail closed, as sentryusb_config::rootfs does: unlocking without a
        # way to relock is the bug this guard fixes. The write fails instead.
        if lock:
            lock.close()
        log.warning('rootfs lock files unavailable; leaving the filesystem as it is')
        yield
        return
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
    except OSError as e:
        lock.close()
        holder.close()
        log.warning(f'could not take the rootfs lock ({e}); leaving the filesystem as it is')
        yield
        return
    try:
        try:
            mounts = _proc_mounts()
            boot = _boot_mount(mounts)
            recorded = os.path.exists(ROOTFS_STATE)
            if not recorded:
                # Recorded before remounting, so a crash in between keeps it.
                try:
                    _write_restore(_read_only(mounts, '/'), boot if boot and _read_only(mounts, boot) else None)
                    recorded = True
                except OSError as e:
                    # Without a record nobody could restore: fail closed.
                    log.warning(f'could not record the read-only state ({e}); leaving the filesystem as it is')
            if recorded:
                # Registered as a holder before anything is unlocked.
                fcntl.flock(holder, fcntl.LOCK_SH)
                for mp in ['/'] + ([boot] if boot else []):
                    if _read_only(mounts, mp):
                        _remount(mp, False)
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
        yield
    finally:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            holder.close()
            with open(ROOTFS_HOLDERS, 'a+') as probe:
                try:
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    pass  # another writer is still inside; it restores
                else:
                    try:
                        with open(ROOTFS_STATE) as f:
                            root, boot = _decode_restore(f.read())
                    except FileNotFoundError:
                        root, boot = False, None
                    # Boot first: it may be mounted under /.
                    left_boot = boot and not _remount(boot, True)
                    left_root = root and not _remount('/', True)
                    if left_root or left_boot:
                        pass  # keep the whole record; the next writer relocks all of it
                    else:
                        try:
                            os.remove(ROOTFS_STATE)
                        except FileNotFoundError:
                            pass
        except OSError as e:
            log.warning(f'read-only restore failed: {e}')
        finally:
            lock.close()


def restore_read_only():
    """The rootfs protocol's last-writer step on its own, for a record a writer left behind: under the bookkeeping
    lock and only while no writer in any process holds the record (a startup migration's hold among them), what it
    says was read-only is remounted read-only, and the record goes once all of that is. Nothing is made writable.
    True when no record is left."""
    try:
        lock = open(ROOTFS_LOCK, 'a+')
    except OSError:
        return False
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with open(ROOTFS_HOLDERS, 'a+') as probe:
            try:
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return False  # a writer still holds it: it restores when it leaves
            try:
                with open(ROOTFS_STATE) as f:
                    root, boot = _decode_restore(f.read())
            except FileNotFoundError:
                return True
            # Boot first: it may be mounted under /
            left_boot = boot and not _remount(boot, True)
            left_root = root and not _remount('/', True)
            if left_root or left_boot:
                return False  # the whole record stays for the next try
            with contextlib.suppress(FileNotFoundError):
                os.remove(ROOTFS_STATE)
            return True
    except OSError as e:
        log.warning(f'read-only restore failed: {e}')
        return False
    finally:
        lock.close()


def write_private_file(path, text):
    """Atomically replace `path` with `text`, readable by root only."""
    tmp = path + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def save_pin_binding(creds):
    salt = os.urandom(16)
    write_private_file(PIN_BINDING_FILE, json.dumps({
        'salt': salt.hex(),
        'web_auth': web_auth_fingerprint(creds, salt),
    }))


def save_pin(pin, creds):
    """Save a new BLE passcode, bound to the web login `creds` it was
    claimed under."""
    with writable_root():
        os.makedirs(os.path.dirname(PIN_FILE), exist_ok=True)
        # Binding first: a crash between the two writes leaves the Pi
        # unclaimed with a stale binding, which the next claim overwrites.
        save_pin_binding(creds)
        with open(PIN_FILE, 'w') as f:
            f.write(pin)
        # Also write to boot partition for easy reset
        try:
            with open(BOOT_PIN_FILE, 'w') as f:
                f.write(pin)
        except Exception:
            pass
    log.info(f'BLE passcode set (length={len(pin)})')


def reset_claim(reason):
    """Forget the BLE claim: the PIN, its binding, and every authenticated
    peer. Claiming again needs the current web login."""
    authenticated_peers.clear()
    with writable_root():
        for path in (PIN_FILE, BOOT_PIN_FILE, PIN_BINDING_FILE):
            try:
                os.remove(path)
            except FileNotFoundError:
                pass
            except OSError as e:
                log.error(f'BLE claim reset: could not remove {path}: {e}')
    log.warning(f'BLE claim reset: {reason}')


_legacy_binding_attempted = False


def enforce_web_auth_binding():
    """Reset the claim when the web login changed since it was made.

    Runs on every claim/auth check, so the running daemon picks up a
    credential change (web UI, setup wizard, or a hand edit of the config)
    without a restart, and peers authenticated under the old login lose
    access immediately. Enabling, changing or disabling the web login all
    count as a change. An unreadable config leaves the claim alone: a
    transient read error must not wipe the owner's pairing.
    """
    global _legacy_binding_attempted
    if load_pin() is None:
        return
    creds = load_web_credentials()
    if creds is None:
        return
    try:
        with open(PIN_BINDING_FILE, 'r') as f:
            binding = json.load(f)
        salt = bytes.fromhex(binding['salt'])
        stored = str(binding['web_auth'])
    except FileNotFoundError:
        # Claimed by a release that predates the binding. Adopt the
        # current login rather than unpair every existing install; from
        # here on, any change to it resets the claim.
        if not _legacy_binding_attempted:
            _legacy_binding_attempted = True
            try:
                with writable_root():
                    save_pin_binding(creds)
                log.info('BLE claim bound to the current web login')
            except Exception as e:
                log.error(f'Could not bind existing BLE claim: {e}')
        return
    except (OSError, ValueError, KeyError, TypeError) as e:
        reset_claim(f'unreadable web login binding ({e})')
        return
    if not hmac.compare_digest(stored, web_auth_fingerprint(creds, salt)):
        reset_claim('web login changed since the BLE claim')


def is_claimed():
    """Check if a passcode has been set (device is claimed)."""
    enforce_web_auth_binding()
    return load_pin() is not None


def check_pin(pin):
    """Verify a passcode against the stored one, in constant time.

    `hmac.compare_digest` avoids the early-exit byte comparison of `==`,
    which would otherwise leak how many leading characters matched via
    response timing — letting an attacker recover the PIN digit by digit.
    """
    stored = load_pin()
    if stored is None:
        return False
    return hmac.compare_digest(str(stored), str(pin))


def auth_rate_limited(device):
    """True when this peer has too many recent failed PIN attempts."""
    if not device:
        return False
    now = time.monotonic()
    times = [t for t in auth_failures.get(device, []) if now - t < AUTH_FAIL_WINDOW]
    if times:
        auth_failures[device] = times
    else:
        auth_failures.pop(device, None)
    return len(times) >= AUTH_MAX_FAILS


def record_auth_failure(device):
    """Record a failed PIN attempt for the per-peer lockout."""
    if not device:
        return
    auth_failures.setdefault(device, []).append(time.monotonic())


def clear_peer_auth(device):
    """Drop a peer's *authentication* on disconnect, but PRESERVE its
    failed-PIN lockout.

    Clearing the failure history here would let a BLE-range attacker reset
    the brute-force counter at will — connect, try AUTH_MAX_FAILS PINs,
    disconnect, reconnect, repeat — defeating the lockout entirely. The
    authenticated set MUST be cleared (a reconnecting/spoofed address can't
    inherit a prior session's authentication), but the failure window has to
    outlive the connection to mean anything. It self-drains after
    AUTH_FAIL_WINDOW; we prune expired timestamps here so the dict stays
    bounded without dropping an active lockout."""
    if not device:
        return
    device = str(device)
    authenticated_peers.discard(device)
    now = time.monotonic()
    recent = [t for t in auth_failures.get(device, []) if now - t < AUTH_FAIL_WINDOW]
    if recent:
        auth_failures[device] = recent
    else:
        auth_failures.pop(device, None)


def is_authenticated(options):
    """Check if the connected peer is authenticated.

    There is deliberately no pass-through for an unclaimed Pi: it serves
    nothing over BLE until claimed. First-time setup doesn't need one —
    the app claims with set_pin before any WiFi or API use, and set_pin
    authenticates the claiming peer. A peer BlueZ doesn't identify (no
    'device' option, which BlueZ >= 5.50 always sends) is never trusted.
    """
    device = options.get('device', '')
    if not device or not is_claimed():
        return False
    return str(device) in authenticated_peers


def mark_authenticated(options):
    """Mark the connected peer as authenticated."""
    device = options.get('device', '')
    if device:
        authenticated_peers.add(str(device))
        log.info(f'Peer authenticated: {device}')


# ============================================================
# Web login (WEB_USERNAME / WEB_PASSWORD)
# ============================================================
#
# API requests are proxied to the web server over loopback, which the web
# auth middleware trusts, so this daemon is the only gate between a BLE
# peer and the API. When web login is enabled, claiming the Pi over BLE
# must prove that login; the PIN then covers day-to-day reconnects.
# Parsing mirrors sentryusb_config (parse_file/unquote) and the enabled
# rule mirrors AuthState::auth_required, so both sides agree.

_CONFIG_KEY_RE = re.compile(r'[A-Za-z_][A-Za-z0-9_]*\Z')


def find_config_path():
    override = os.environ.get('SENTRYUSB_CONFIG_PATH')
    if override:
        return override
    for path in CONFIG_PATHS:
        if os.path.exists(path):
            return path
    return CONFIG_PATHS[0]


def _shell_word(s):
    """Mirror of sentryusb_config's shell_word: one bash word, quoted and
    bare runs joined; None for an unterminated quote."""
    out = []
    i, n = 0, len(s)
    while i < n:
        c = s[i]
        i += 1
        if c in (' ', '\t'):
            break
        if c == "'":
            end = s.find("'", i)
            if end < 0:
                return None
            out.append(s[i:end])
            i = end + 1
        elif c == '"':
            while True:
                if i >= n:
                    return None
                c = s[i]
                i += 1
                if c == '"':
                    break
                if c == '\\':
                    if i >= n:
                        return None
                    c = s[i]
                    i += 1
                    out.append(c if c in '$`"\\' else '\\' + c)
                else:
                    out.append(c)
        elif c == '\\':
            if i >= n:
                return None
            out.append(s[i])
            i += 1
        else:
            out.append(c)
    return ''.join(out)


def unquote_config_value(value):
    """Mirror of sentryusb_config's unquote."""
    s = value.strip()
    if s[:1] in ("'", '"'):
        word = _shell_word(s)
        if word is not None:
            return word
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ('"', "'"):
        return s[1:-1]
    if s.startswith("$'") and s.endswith("'") and len(s) >= 3:
        return s[2:-1]
    for i in range(1, len(s)):
        if s[i] == '#' and s[i - 1] in (' ', '\t'):
            return s[:i - 1].strip()
    return s


def parse_config_exports(text):
    """Active `export KEY=VALUE` lines, as sentryusb_config::parse_file."""
    active = {}
    for line in text.split('\n'):
        if line.endswith('\r'):
            line = line[:-1]
        rest = line.lstrip()
        if not rest.startswith('export '):
            continue
        key, sep, raw = rest[len('export '):].partition('=')
        if sep and _CONFIG_KEY_RE.match(key):
            active[key] = unquote_config_value(raw)
    return active


_web_creds_cache = (None, None)


def load_web_credentials():
    """(username, password) from the active config.

    ('', '') when there is no config file, which the web server also
    treats as web login off. None when the file exists but can't be read:
    callers must fail closed rather than treat that as login off.
    """
    global _web_creds_cache
    path = find_config_path()
    try:
        st = os.stat(path)
    except FileNotFoundError:
        return ('', '')
    except OSError:
        return None
    key = (path, st.st_ino, st.st_mtime_ns, st.st_size)
    if _web_creds_cache[0] == key:
        return _web_creds_cache[1]
    try:
        with open(path, 'r', encoding='utf-8') as f:
            active = parse_config_exports(f.read())
    except (OSError, UnicodeDecodeError):
        return None
    creds = (active.get('WEB_USERNAME', ''), active.get('WEB_PASSWORD', ''))
    _web_creds_cache = (key, creds)
    return creds


def web_auth_required(creds):
    """Partial credentials can't log anyone in, so both must be set."""
    return bool(creds[0]) and bool(creds[1])


def check_web_credentials(creds, username, password):
    """Constant-time check of a web login against `creds`. Hashing first
    keeps the comparison from leaking the stored lengths."""
    def digest(s):
        return hashlib.sha256(s.encode('utf-8')).digest()
    user_ok = hmac.compare_digest(digest(username), digest(creds[0]))
    pass_ok = hmac.compare_digest(digest(password), digest(creds[1]))
    return user_ok and pass_ok


def web_auth_fingerprint(creds, salt):
    """What a claim is bound to: 'off', or a salted HMAC of the login."""
    if not web_auth_required(creds):
        return 'off'
    login = creds[0].encode('utf-8') + b'\0' + creds[1].encode('utf-8')
    return hmac.new(salt, login, hashlib.sha256).hexdigest()


# ============================================================
# Helper: get hostname, version, and unique device suffix
# ============================================================

def get_hostname():
    try:
        return subprocess.check_output(['hostname'], text=True).strip()
    except Exception:
        return 'sentryusb'

def get_device_suffix():
    """Return a stable 4-character uppercase hex suffix unique to this Pi,
    derived from /etc/machine-id. Used for display names like SentryUSB-A3F1."""
    try:
        with open('/etc/machine-id', 'r') as f:
            machine_id = f.read().strip()
        # Use last 4 hex chars — unique enough for a handful of Pis
        return machine_id[-4:].upper()
    except Exception:
        # Fallback: derive from Bluetooth adapter MAC
        try:
            mac = subprocess.check_output(
                ['hciconfig', 'hci0'], text=True)
            for line in mac.splitlines():
                if 'BD Address' in line:
                    addr = line.split('BD Address:')[1].split()[0]
                    return addr.replace(':', '')[-4:].upper()
        except Exception:
            pass
    return '0000'

_VERSION_CACHE = 'unknown'
_VERSION_FETCHING = False


def get_version():
    """Cached app version for DeviceInfo reads.

    Served from cache with a worker-thread refresh: an inline urlopen would
    block ATT dispatch right at connect time (DeviceInfo is the first thing
    the app reads). The first read may say 'unknown' but never blocks.
    """
    global _VERSION_FETCHING
    if _VERSION_CACHE == 'unknown' and not _VERSION_FETCHING:
        _VERSION_FETCHING = True
        threading.Thread(target=_refresh_version, daemon=True).start()
    return _VERSION_CACHE


def _refresh_version():
    global _VERSION_CACHE, _VERSION_FETCHING
    try:
        resp = urllib.request.urlopen(f'{API_BASE}/system/version', timeout=3)
        data = json.loads(resp.read())
        _VERSION_CACHE = data.get('version', 'unknown')
    except Exception:
        pass
    finally:
        _VERSION_FETCHING = False

def is_setup_finished():
    paths = [
        '/sentryusb/SENTRYUSB_SETUP_FINISHED',
        '/boot/firmware/SENTRYUSB_SETUP_FINISHED',
        '/boot/SENTRYUSB_SETUP_FINISHED',
    ]
    return any(os.path.exists(p) for p in paths)

AVAHI_SERVICE_PATH = '/etc/avahi/services/sentryusb.service'

# Must stay identical to setup/pi/avahi-sentryusb.service, which setup and
# the update migration render the same way (test/avahi-service.test.py).
AVAHI_SERVICE_TEMPLATE = '''<?xml version="1.0" standalone='no'?>
<!DOCTYPE service-group SYSTEM "avahi-service.dtd">
<!--
  mDNS advertisement for Sentry USB, installed to
  /etc/avahi/services/sentryusb.service. Setup, the update migration and
  sentryusb-ble.py all render this same template, filling the suffix TXT
  record with the last 4 characters of /etc/machine-id, uppercased (the
  iOS app shows names like SentryUSB-EC92). sentryusb-ble.py rewrites any
  installed file that differs, so keep its copy identical to this one.
  The iOS app browses _sentryusb._tcp and falls back to _http._tcp.
-->
<service-group>
  <name replace-wildcards="yes">%h</name>
  <service>
    <type>_sentryusb._tcp</type>
    <port>80</port>
    <txt-record>version=1.0.0</txt-record>
    <txt-record>path=/api</txt-record>
    <txt-record>suffix=@DEVICE_SUFFIX@</txt-record>
  </service>
  <service>
    <type>_http._tcp</type>
    <port>80</port>
  </service>
</service-group>
'''


def avahi_service_xml(suffix):
    return AVAHI_SERVICE_TEMPLATE.replace('@DEVICE_SUFFIX@', suffix)


def update_avahi_service_name(name):
    """Make the Avahi mDNS service file match the shared advertisement,
    with this Pi's suffix TXT record. The service name stays as %h
    (hostname) so .local resolution keeps working. The iOS app reads the
    'suffix' TXT record to build a display name like 'SentryUSB-EC92'.

    Compares the whole file, not just the suffix, so a file another writer
    left behind (an older setup, a hand edit) is repaired on startup."""
    suffix = get_device_suffix()
    service_xml = avahi_service_xml(suffix)
    try:
        try:
            with open(AVAHI_SERVICE_PATH, 'r') as f:
                if f.read() == service_xml:
                    log.info(f'Avahi service already current (suffix={suffix})')
                    return
        except FileNotFoundError:
            pass
        with writable_root():
            os.makedirs(os.path.dirname(AVAHI_SERVICE_PATH), exist_ok=True)
            tmp = AVAHI_SERVICE_PATH + '.tmp'
            with open(tmp, 'w') as f:
                f.write(service_xml)
            os.replace(tmp, AVAHI_SERVICE_PATH)
        # Restart avahi to pick up the change
        subprocess.run(['systemctl', 'restart', 'avahi-daemon'],
                       capture_output=True, timeout=10)
        log.info(f'Avahi mDNS service updated with suffix={suffix}')
    except Exception as e:
        log.warning(f'Failed to update Avahi service: {e}')


# ============================================================
# WiFi scanning and configuration
# ============================================================

def scan_wifi_networks():
    """Scan for visible WiFi networks using nmcli, or iw on Armbian and DietPi without NetworkManager."""
    if wifi_without_nm():
        return scan_wifi_networks_iw()
    try:
        # Ensure WiFi radio is unblocked
        subprocess.run(['rfkill', 'unblock', 'wifi'],
                       capture_output=True, timeout=3)
        # Trigger a fresh scan
        subprocess.run(['nmcli', 'device', 'wifi', 'rescan'],
                       capture_output=True, timeout=10, env=nmcli_env())
        # Wait for the scan to complete before listing results —
        # nmcli rescan returns immediately but the actual scan takes a few seconds.
        # Without this delay, wifi list returns stale/empty cached results.
        import time
        time.sleep(3)
        output = subprocess.check_output(
            ['nmcli', '-t', '-f', 'SSID,SIGNAL,SECURITY', 'device', 'wifi', 'list'],
            text=True, encoding='utf-8', errors='replace', timeout=10, stderr=subprocess.DEVNULL, env=nmcli_env()
        )
        seen = {}
        for line in output.split('\n'):
            if not line:
                continue
            parts = nmcli_fields(line)
            if len(parts) < 3:
                continue
            # The name as it is: joining looks it up exactly ('' is a hidden network)
            ssid = parts[0]
            if not ssid:
                continue
            try:
                signal = int(parts[1])
            except (ValueError, IndexError):
                signal = 0
            security = parts[2].strip() if len(parts) > 2 else ''
            encrypted = security != '' and security != '--'
            # Keep strongest signal per SSID
            if ssid not in seen or signal > seen[ssid].get('signal', 0):
                seen[ssid] = {'ssid': ssid, 'signal': signal, 'encrypted': encrypted}
        return list(seen.values())
    except Exception as e:
        log.error(f'WiFi scan failed: {e}')
        return []

def configure_wifi(ssid, password, hostname=None):
    """Join ssid and optionally set the hostname: through NetworkManager, or wpa_supplicant on Armbian and DietPi
    without it. The network is saved only once the board is on it."""
    if wifi_without_nm():
        return configure_wifi_without_nm(ssid, password, hostname)
    return configure_wifi_nm(ssid, password, hostname)


# ============================================================
# WiFi with NetworkManager
# ============================================================
# NetworkManager started on a read-only root keeps seeing it read-only (its unit's ProtectSystem gives it a mount
# namespace of its own), so it cannot save a profile even while the root is writable. The profile is tried from /run,
# where NetworkManager reads and deletes it, and is written to /etc only once the board is on it: the file-and-load
# way the Away Mode hotspot is set up (crates/setup/src/network.rs, nm_write_ap_file).

NM_CONNECTIONS = '/etc/NetworkManager/system-connections'
NM_RUN_CONNECTIONS = '/run/NetworkManager/system-connections'
NM_JOIN_WAIT_S = 30
NM_ADDRESS_WAIT_S = 10
# Back on the network before a failed join: wpa_supplicant keeps away from an access point for a while after a failed
# handshake (about 18 s on the test board)
NM_BACK_WAIT_S = 25
# On top of nmcli's own --wait, in case it hangs
NM_HANG_S = 5
# The try and its undo end this long before a stop of the daemon stops waiting for them (WIFI_STOP_WAIT_S)
NM_STOP_MARGIN_S = 5
# Kept for the undo's removal of the tried profile, before its wait to go back (NM_BACK_WAIT_S)
NM_UNDO_S = 5
# The save's write and loads once the board is on the network; a try leaves that and a little for the address
NM_SAVE_S = 3
NM_COMMIT_S = NM_SAVE_S + 2
NM_PRIORITY_MAX = 999


def nmcli_env():
    """nmcli's messages in English whatever the board's language (they are matched), names in UTF-8 (plain C turns
    them into '?')."""
    env = {k: v for k, v in os.environ.items() if k != 'LANGUAGE'}
    env['LC_ALL'] = 'C.UTF-8'
    return env


def _nmcli(args, timeout=10, deadline=None):
    """nmcli in nmcli_env(), its output read as UTF-8 (the child's locale does not decide how Python reads it). With
    deadline, the timeout is cut to what is left of it (half a second at least)."""
    if deadline is not None:
        timeout = min(timeout, max(0.5, deadline - time.monotonic()))
    return _run(['nmcli'] + args, timeout=timeout, env=nmcli_env(), encoding='utf-8')


def nmcli_fields(line):
    """A line of `nmcli -t` output split into its fields: ':' separates them, a backslash escapes ':' and itself."""
    fields, field, escaped = [], [], False
    for ch in line:
        if escaped:
            field.append(ch)
            escaped = False
        elif ch == '\\':
            escaped = True
        elif ch == ':':
            fields.append(''.join(field))
            field = []
        else:
            field.append(ch)
    fields.append(''.join(field))
    return fields


def nm_rows(args, fields, timeout=10, deadline=None):
    """`nmcli -t -f <fields> <args>` as rows of exactly those fields; None when nmcli fails."""
    r = _nmcli(['-t', '-f', ','.join(fields)] + args, timeout=timeout, deadline=deadline)
    if r.returncode != 0:
        return None
    # Only '\n' ends a row: splitlines() would also split a name at U+2028 and the like
    lines = r.stdout.split('\n')
    if lines and lines[-1] == '':
        lines.pop()
    return [row for row in map(nmcli_fields, lines) if len(row) == len(fields)]


def nm_values(profile_id, props, deadline=None):
    """A profile's values of props, in order; None when nmcli cannot give them."""
    r = _nmcli(['-e', 'no', '-g', ','.join(props), 'connection', 'show', 'uuid', profile_id], deadline=deadline)
    values = r.stdout.split('\n') if r.returncode == 0 else []
    if values and values[-1] == '':
        values.pop()
    return values if len(values) == len(props) else None


def nm_key_mgmt(security):
    """The key-mgmt for a network with these nmcli SECURITY flags: None when it is open, '' when Bluetooth setup
    cannot join it (WEP, or a sign-in with a user name)."""
    flags = set(security.split()) - {'--'}
    if not flags:
        return None
    if flags & {'WEP', '802.1X'}:
        return ''
    if flags & {'WPA1', 'WPA2'}:
        return 'wpa-psk'
    if 'WPA3' in flags:
        return 'sae'
    return 'owe' if flags == {'OWE'} else ''


def nm_security(cells, password):
    """The key-mgmt to join with: with a password PSK first (it joins WPA2/WPA3 networks too), then SAE; without one
    an open network. '' when none of the cells takes it."""
    kinds = {nm_key_mgmt(security) for _, security in cells}
    order = ('wpa-psk', 'sae', None, 'owe') if password else (None, 'owe')
    return next((k for k in order if k in kinds), '')


def nm_visible(ssid, rescan):
    """(device, security) of each cell NetworkManager sees broadcasting ssid, strongest first; None when nmcli
    cannot list them."""
    rows = nm_rows(['device', 'wifi', 'list', '--rescan', 'yes' if rescan else 'no'],
                   ('SSID', 'SECURITY', 'DEVICE', 'SIGNAL'), timeout=30 if rescan else 10)
    if rows is None:
        return None
    cells = [(int(signal) if signal.isdigit() else 0, device, security)
             for name, security, device, signal in rows if name == ssid and device]
    return [(device, security) for _, device, security in sorted(cells, key=lambda cell: -cell[0])]


def nm_wifi_profiles():
    """NetworkManager's Wi-Fi profiles (uuid, file, ssid, mode, autoconnect priority); None when nmcli cannot tell."""
    rows = nm_rows(['connection', 'show'], ('UUID', 'TYPE', 'FILENAME'))
    if rows is None:
        return None
    profiles = []
    for profile_id, kind, filename in rows:
        if kind != '802-11-wireless':
            continue
        values = nm_values(profile_id, ('802-11-wireless.ssid', '802-11-wireless.mode',
                                        'connection.autoconnect-priority', '802-11-wireless.hidden'))
        if values is None:
            return None
        ssid, mode, priority, hidden = values
        profiles.append({'uuid': profile_id, 'file': filename, 'ssid': ssid, 'mode': mode,
                         'priority': int(priority) if re.fullmatch(r'-?[0-9]+', priority) else 0,
                         'hidden': hidden == 'yes'})
    return profiles


def nm_active(states=None, deadline=None):
    """{device: uuid} of the active profiles (with states, only those in one of them: activating, activated,
    deactivating); None when nmcli cannot tell."""
    rows = nm_rows(['connection', 'show', '--active'], ('UUID', 'DEVICE', 'STATE'), deadline=deadline)
    return None if rows is None else {device: profile_id for profile_id, device, state in rows
                                      if device and (states is None or state in states)}


def nm_back_on(device, profile_id, deadline):
    """Has profile_id up on device by deadline, asking for it whenever it is not coming up (NetworkManager's own
    autoconnect may be bringing it up, and an access point may refuse the radio for a while after a failed join)."""
    while True:
        up = nm_active(('activated',), deadline=deadline)
        if up and up.get(device) == profile_id:
            return True
        left = deadline - time.monotonic()
        if left <= 0:
            return False
        # Asked for unless it is coming up or up already (one going down is not coming back)
        if (nm_active(('activating', 'activated'), deadline=deadline) or {}).get(device) != profile_id:
            r = _nmcli(['--wait', str(max(1, int(left))), 'connection', 'up', 'uuid', profile_id, 'ifname', device],
                       timeout=left, deadline=deadline)
            if r.returncode == 0:
                continue
        time.sleep(1)


def nm_file(profile_id, deadline=None):
    """The file NetworkManager reads profile_id from, '' when it has no such profile; None when nmcli cannot tell."""
    rows = nm_rows(['connection', 'show'], ('UUID', 'FILENAME'), deadline=deadline)
    return None if rows is None else next((f for u, f in rows if u == profile_id), '')


def nm_load(*paths, deadline=None):
    """NetworkManager reads paths again: a new file is taken, a missing one dropped."""
    return _nmcli(['connection', 'load'] + list(paths), timeout=15, deadline=deadline).returncode == 0


def nm_hotspot_up(profiles, deadline=None):
    """Whether an access point profile (Away Mode's hotspot) is up or coming up; a Wi-Fi one not in profiles (made
    since) is asked for. None when nmcli cannot tell."""
    rows = nm_rows(['connection', 'show', '--active'], ('UUID', 'TYPE'), deadline=deadline)
    if rows is None:
        return None
    modes = {p['uuid']: p['mode'] for p in profiles}
    for profile_id, kind in rows:
        if kind != '802-11-wireless':
            continue
        if profile_id not in modes:
            values = nm_values(profile_id, ('802-11-wireless.mode',), deadline=deadline)
            if values is None:
                return None
            modes[profile_id] = values[0]
        if modes[profile_id] == 'ap':
            return True
    return False


def nm_saved_here(path):
    """Whether a profile's file is a keyfile in /etc (netplan's are made from its own files, at every start)."""
    return bool(path) and os.path.dirname(path) == NM_CONNECTIONS


def keyfile_string(value):
    """value as GLib writes a keyfile string (g_key_file_set_string): leading blanks, newlines, carriage returns and
    backslashes escaped."""
    out, leading = [], True
    for ch in value:
        if ch in ' \t':
            out.append(('\\s' if ch == ' ' else '\\t') if leading else ch)
        elif ch == '\n':
            out.append('\\n')
        elif ch == '\r':
            out.append('\\r')
        else:
            out.append('\\\\' if ch == '\\' else ch)
            leading = False
    return ''.join(out)


def nm_wifi_keyfile(profile_id, ssid, password, key_mgmt, priority, autoconnect, hidden=False):
    """A NetworkManager keyfile that joins ssid. The name goes in as its bytes, so any name reads back the same."""
    lines = ['[connection]', 'id=' + keyfile_string(ssid), 'uuid=' + profile_id, 'type=wifi']
    if not autoconnect:
        lines.append('autoconnect=false')
    if priority:
        lines.append(f'autoconnect-priority={priority}')
    lines += ['', '[wifi]', 'mode=infrastructure', 'ssid=' + ''.join(f'{b};' for b in ssid.encode('utf-8'))]
    if hidden:
        # Looked for by name: a network that does not send its name is found only that way after a restart
        lines.append('hidden=true')
    if key_mgmt:
        lines += ['', '[wifi-security]', 'key-mgmt=' + key_mgmt]
        if key_mgmt in ('wpa-psk', 'sae'):
            lines.append('psk=' + keyfile_string(password))
    lines += ['', '[ipv4]', 'method=auto', '', '[ipv6]', 'method=auto', '']
    return '\n'.join(lines)


def nm_join_error(r, ssid):
    text = '\n'.join(t for t in (r.stderr, r.stdout) if t).strip()
    if 'Secrets were required' in text:
        return f'Could not join {ssid}; check the password'
    if r.returncode == 3:
        return f'Could not join {ssid} in time'
    errors = [line for line in text.splitlines() if line.startswith('Error:')]
    return errors[0] if errors else (text.splitlines() or [f'nmcli exited with {r.returncode}'])[0]


def nm_address(device, profile_id, deadline):
    """device's address once profile_id is up on it; '' when none comes in NM_ADDRESS_WAIT_S (or by deadline) or a
    stop begins. Each look keeps to that window too."""
    until = min(time.monotonic() + NM_ADDRESS_WAIT_S, deadline)
    while True:
        active = nm_active(('activated',), deadline=until)
        left = until - time.monotonic()
        ip = ipv4_address(device, timeout=max(0.5, min(5, left))) \
            if left > 0 and active and active.get(device) == profile_id else ''
        if ip or _wifi_stopping or time.monotonic() >= until:
            return ip or ''
        time.sleep(1)


def configure_wifi_nm(ssid, password, hostname=None):
    """Join ssid through NetworkManager from a profile in /run; it is saved to /etc only once the board is on it with
    an address. A failed join is taken back and the board goes back on what it was on. Once the profile is written,
    the join and its undo take at most NM_JOIN_WAIT_S + NM_BACK_WAIT_S + 2 * NM_HANG_S and a few nmcli calls, inside
    the WIFI_STOP_WAIT_S a stop of the daemon waits; a stop that begins first changes nothing."""
    result = {'connected': False, 'ip': '', 'error': ''}
    try:
        _configure_wifi_nm(ssid, password, hostname, result)
    except Exception as e:
        log.error(f'WiFi configure failed: {e}')
        result['error'] = str(e)
    # An empty error reads as still connecting
    if not result['connected'] and not result['error']:
        result['error'] = 'Wi-Fi setup failed'
    return result


def _configure_wifi_nm(ssid, password, hostname, result):
    password = '' if password is None else password
    hostname = None if hostname == '' else hostname
    # The password itself is checked once the network's security is known: an open network ignores one
    problem = wifi_credentials_problem(ssid, '') if isinstance(password, str) else \
        'Network name and password must be text'
    if hostname is not None and (not isinstance(hostname, str) or not _HOSTNAME.fullmatch(hostname)):
        problem = 'Hostname must be letters, digits and hyphens'
    missing = [t for t in ('nmcli', 'ip') + (('hostnamectl',) if hostname else ()) if shutil.which(t) is None]
    if not problem and missing:
        problem = f'Missing on this board: {", ".join(missing)}'
    if problem:
        result['error'] = problem
        return
    if not _wifi_join_lock.acquire(blocking=False):
        result['error'] = 'Another Wi-Fi change is in progress'
        return
    try:
        with wifi_operation():
            deadline = _join_nm(ssid, password, result)
            if result['connected'] and hostname and hostname != socket.gethostname():
                with writable_root():
                    r = _run(['hostnamectl', 'set-hostname', '--', hostname],
                             timeout=max(0.5, min(10, deadline - time.monotonic())))
                if r.returncode != 0:
                    error = f'Joined, but the hostname could not be set (exit {r.returncode})'
                    result['error'] = '; '.join(e for e in (result['error'], error) if e)
                    log.error(f'WiFi configure: {error}')
    except WifiStopping as e:
        result['error'] = str(e)
    finally:
        _wifi_join_lock.release()
        # Root left writable by a read-only remount that failed is seen to in the background
        recover_wifi_attempt()


def _join_nm(ssid, password, result):
    """The join; returns the deadline its steps from the try on (and the hostname after it) keep to."""
    profiles = nm_wifi_profiles()
    if profiles is None:
        result['error'] = 'NetworkManager could not list its profiles'
        return
    # Before any scan: the hotspot has the radio
    hotspot = nm_hotspot_up(profiles)
    if hotspot is not False:
        result['error'] = WIFI_AWAY if hotspot else 'NetworkManager could not list its profiles'
        return
    # A board on a network may list only the cells it is on until it scans again
    cells = nm_visible(ssid, rescan=False) or nm_visible(ssid, rescan=True)
    if cells is None:
        result['error'] = 'NetworkManager could not list the Wi-Fi networks'
        return
    if not cells:
        result['error'] = f"No network with SSID '{ssid}' found."
        return
    key_mgmt = nm_security(cells, password)
    if key_mgmt == '':
        kinds = {nm_key_mgmt(security) for _, security in cells}
        result['error'] = (f'{ssid} needs a password' if kinds & {'wpa-psk', 'sae'} else
                           f'Bluetooth setup cannot join {ssid}: it needs WEP or a sign-in with a user name')
        return
    if key_mgmt in ('wpa-psk', 'sae'):
        problem = wifi_credentials_problem(ssid, password)
        if problem:
            result['error'] = problem
            return
    device = next(d for d, security in cells if nm_key_mgmt(security) == key_mgmt)
    # The board's other profiles for ssid in /etc go once it is on it, and the new one keeps their rank; one that stays
    # (netplan's) is outranked
    same = [p for p in profiles if p['ssid'] == ssid and p['mode'] != 'ap']
    ranks = [p['priority'] for p in same if nm_saved_here(p['file'])]
    ranks += [p['priority'] + 1 for p in same if not nm_saved_here(p['file'])]
    priority = max(min(max(ranks), NM_PRIORITY_MAX), -NM_PRIORITY_MAX) if ranks else 0
    # A network the board has saved as hidden stays so (Imager can set one up that way)
    hidden = any(p['hidden'] for p in same)
    profile_id = str(uuid.uuid4())
    name = f'sentryusb-wifi-{profile_id}.nmconnection'
    trial, saved = os.path.join(NM_RUN_CONNECTIONS, name), os.path.join(NM_CONNECTIONS, name)
    # Again right before the try: the hotspot may have come up during the scan, and a stop may have begun
    active = nm_active()
    if active is None:
        result['error'] = 'NetworkManager could not list its profiles'
        return
    hotspot = nm_hotspot_up(profiles)
    if hotspot is not False:
        result['error'] = WIFI_AWAY if hotspot else 'NetworkManager could not list its profiles'
        return
    if _wifi_stopping:
        result['error'] = WIFI_STOPPING
        return
    before = active.get(device)
    # Everything from here on, the undo too, ends inside the wait a stop of the daemon gives it; the steps up to the
    # save keep to an earlier one (forward), so the undo always has its whole window
    deadline = time.monotonic() + WIFI_STOP_WAIT_S - NM_STOP_MARGIN_S
    forward = deadline - NM_BACK_WAIT_S - NM_UNDO_S
    tried = False
    try:
        os.makedirs(NM_RUN_CONNECTIONS, exist_ok=True)
        _replace_file(trial, nm_wifi_keyfile(profile_id, ssid, password, key_mgmt, priority, False, hidden)
                      .encode('utf-8'), 0o600)
        if not nm_load(trial, deadline=forward) or nm_file(profile_id, deadline=forward) != trial:
            raise RuntimeError('NetworkManager did not take the network')
        # Last look right before the radio is used (Away Mode has no lock to share on NetworkManager boards)
        hotspot = nm_hotspot_up(profiles, forward)
        if hotspot is not False:
            raise RuntimeError(WIFI_AWAY if hotspot else 'NetworkManager could not list its profiles')
        if _wifi_stopping:
            raise RuntimeError(WIFI_STOPPING)
        # The radio is used only with time left before forward for the whole try and, after it, the address and the
        # save: a try that works at the end of its wait is then saved, not taken back for want of time
        if forward - time.monotonic() < NM_JOIN_WAIT_S + NM_COMMIT_S:
            raise RuntimeError('NetworkManager is answering too slowly; try again')
        tried = True
        r = _nmcli(['--wait', str(NM_JOIN_WAIT_S), 'connection', 'up', 'uuid', profile_id, 'ifname', device],
                   timeout=NM_JOIN_WAIT_S + NM_HANG_S, deadline=forward - NM_COMMIT_S)
        if r.returncode != 0:
            raise RuntimeError(nm_join_error(r, ssid))
        ip = nm_address(device, profile_id, forward - NM_SAVE_S)
        # A stop that begins before the save takes the join back
        if _wifi_stopping:
            raise RuntimeError(WIFI_STOPPING)
        if not ip:
            raise RuntimeError(f'{ssid} gave the board no address in time')
        # Saved for good: NetworkManager reads it from /etc from now on, and it stays up. A stop that begins once the
        # save has begun lets it finish (as the non-NM path does), so the board ends on a saved network either way
        try:
            with writable_root():
                os.makedirs(NM_CONNECTIONS, exist_ok=True)
                _replace_file(saved, nm_wifi_keyfile(profile_id, ssid, password, key_mgmt, priority, True, hidden)
                              .encode('utf-8'), 0o600)
        except OSError as e:
            raise RuntimeError(f'{ssid} could not be saved on this board: {e.strerror or e}') from e
        os.remove(trial)
        if not nm_load(saved, trial, deadline=forward) or nm_file(profile_id, deadline=forward) != saved:
            raise RuntimeError('NetworkManager did not take the saved network')
    except Exception as e:
        result['error'] = str(e)
        log.error(f'WiFi connect failed: {e}')
        # The board goes back only if the radio was used: before that, nothing of it changed
        gone, back = nm_undo(profile_id, trial, saved, device, before if tried else None, deadline)
        if not gone:
            result['error'] += '; the network tried could not be removed again'
        if not back:
            result['error'] += '; the board is not back on its saved Wi-Fi yet'
        return deadline
    result['connected'] = True
    result['ip'] = ip
    log.info(f'WiFi connected: {ssid} -> {ip}')
    if not nm_forget([p for p in same if nm_saved_here(p['file'])], deadline):
        result['error'] = f'Joined and saved; an older saved copy of {ssid} could not be removed'
        log.warning(f'WiFi configure: {result["error"]}')
    return deadline


def nm_undo(profile_id, trial, saved, device, before, deadline):
    """The tried profile goes from NetworkManager and from disk, and device goes back on the profile before, by
    deadline. (gone, back)"""
    gone = back = False
    try:
        with contextlib.suppress(FileNotFoundError):
            os.remove(trial)
        if os.path.lexists(saved):
            with writable_root():
                with contextlib.suppress(FileNotFoundError):
                    os.remove(saved)
        nm_load(trial, saved, deadline=deadline)
        if nm_file(profile_id, deadline=deadline):
            _nmcli(['connection', 'delete', 'uuid', profile_id], timeout=15, deadline=deadline)
        gone = nm_file(profile_id, deadline=deadline) == ''
    except Exception as e:
        log.error(f'WiFi configure: the network tried could not be removed again: {e}')
    try:
        back = not before or nm_back_on(device, before, min(time.monotonic() + NM_BACK_WAIT_S, deadline))
    except Exception as e:
        log.error(f'WiFi configure: could not go back on the network before: {e}')
    return gone, back


def nm_forget(profiles, deadline):
    """The files of the board's old profiles for the network just saved go, and NetworkManager drops them (those whose
    file went, even when another's could not). True once none is left."""
    if not profiles:
        return True
    gone, ok = [], True
    try:
        with writable_root():
            for p in profiles:
                try:
                    os.remove(p['file'])
                except FileNotFoundError:
                    pass
                except OSError as e:
                    ok = False
                    log.warning(f'WiFi configure: {p["file"]} could not be removed: {e}')
                    continue
                gone.append(p['file'])
        if gone:
            nm_load(*gone, deadline=deadline)
        rows = nm_rows(['connection', 'show'], ('UUID',), deadline=deadline)
        return ok and rows is not None and not {p['uuid'] for p in profiles} & {u for u, in rows}
    except Exception as e:
        log.warning(f'WiFi configure: old profiles for the network could not be removed: {e}')
        return False


# ============================================================
# WiFi without NetworkManager (Armbian, DietPi)
# ============================================================

ARMBIAN_RELEASE = '/etc/armbian-release'
DIETPI_VERSION = '/boot/dietpi/.version'
NETPLAN_ETC = '/etc/netplan'
NETPLAN_DIRS = ('/lib/netplan', NETPLAN_ETC, '/run/netplan')
DIETPI_WIFI_DB = '/var/lib/dietpi/dietpi-wifi.db'
DIETPI_WIFIDB = '/boot/dietpi/func/dietpi-wifidb'
DIETPI_WPA_CONF = '/etc/wpa_supplicant/wpa_supplicant.conf'
DIETPI_WIFI_TXT = '/boot/dietpi-wifi.txt'
DIETPI_WIFI_SLOTS = 5
DIETPI_WIFI_FIELDS = ('SSID', 'KEY', 'KEYMGR', 'PROTO', 'PAIRWISE', 'AUTH_ALG', 'EAP', 'IDENTITY', 'PASSWORD',
                      'PHASE1', 'PHASE2', 'CERT')
WPA_CTRL_DIR = '/run/wpa_supplicant'
IFUPDOWN_INTERFACES = '/etc/network/interfaces'
IFUPDOWN_INTERFACES_D = '/etc/network/interfaces.d'
SYSTEMD_DIR = '/run/systemd/system'
PROC_DIR = '/proc'
DHCPCD_CONF = '/etc/dhcpcd.conf'
# Highest priority first, as systemd-networkd reads them
NETWORKD_DIRS = ('/etc/systemd/network', '/run/systemd/network', '/usr/local/lib/systemd/network',
                 '/usr/lib/systemd/network', '/lib/systemd/network')
WIFI_ATTEMPT_MARKER = '/run/sentryusb-wifi-attempt'
# The Armbian hotspot (Away Mode, setup/pi/networkd-ap.sh): the station it took down, and the lock it starts and
# stops under
NETWORKD_AP_OWNER = '/run/sentryusb-networkd-ap-owner'
NETWORKD_AP_LOCK = '/run/sentryusb-networkd-ap.lock'
WIFI_JOIN_WAIT_S = 60
WIFI_DHCP_GRACE_S = 30
# Asking for a lease again inside a wait needs this much of it left; else the next try (or recovery) does
WIFI_REASK_MIN_S = 10
WIFI_RECOVERY_WAITS_S = (0, 30, 60, 120, 300)
# A stop waits this long for a join, scan or undo under way (systemd kills after 90 s)
WIFI_STOP_WAIT_S = 75
# A scan's own steps end this long after it starts, so that with the radio put back after them (each command tried
# twice) it ends inside WIFI_STOP_WAIT_S
WIFI_SCAN_S = 30
_WPA_CLIENT_IDS = itertools.count()
WIFI_OFF = "Wi-Fi is off on this board. Turn it on with the board's own setup tool first."
WIFI_RECOVERING = 'Wi-Fi is still recovering from the last attempt. Try again in a minute.'
WIFI_WITH_AP = ("Wi-Fi on this board is set up together with its WiFi access point; change it with the board's own "
                "setup tool")
WIFI_AWAY = "Away Mode is using this board's Wi-Fi. Change Wi-Fi once it is off."
WIFI_STOPPING = "The board's Bluetooth service is stopping; try again once it is back"
WIFI_BUSY = 'The Wi-Fi radio is busy; try again'
# Used with fullmatch: $ also matches before a last newline
_HOSTNAME = re.compile(r'[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?')
_IFACE_NAME = re.compile(r'[A-Za-z0-9_.-]{1,15}')
_IW_ESCAPE = re.compile(rb'\\x([0-9A-Fa-f]{2})')
_HEX_PSK = re.compile(r'[0-9A-Fa-f]{64}')
# A number in wpa_supplicant's config: strtol base 0 (0x hex, 0 octal) over the whole value
_WPA_INT = re.compile(r'[ \t\n\v\f\r]*([+-]?)(0[xX][0-9A-Fa-f]+|0[0-7]*|[1-9][0-9]*)')
# Scans and joins both change the radio's state; one at a time
_wifi_lock = threading.Lock()
_wifi_join_lock = threading.Lock()
# Joins, scans and undos under way (a stop of the daemon waits for them); none starts once a stop has begun
_wifi_ops = 0
_wifi_stopping = False
_wifi_ops_done = threading.Condition()


def wifi_without_nm():
    """Armbian and DietPi boards without NetworkManager scan with iw and join through wpa_supplicant."""
    return shutil.which('nmcli') is None and (os.path.exists(ARMBIAN_RELEASE) or os.path.exists(DIETPI_VERSION))


def _run(cmd, timeout=10, **kwargs):
    """subprocess.run with text output; a missing tool or a timeout is a failed result, not an exception."""
    try:
        return subprocess.run(cmd, capture_output=True, text=True, errors='replace', timeout=timeout, **kwargs)
    except (OSError, subprocess.TimeoutExpired) as e:
        return subprocess.CompletedProcess(cmd, 127, '', str(e))


def _read_text(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return ''


def net_interfaces():
    try:
        return set(os.listdir('/sys/class/net'))
    except OSError:
        return set()


class WifiStopping(Exception):
    """A join, scan or undo asked for once a stop of the daemon has begun."""


@contextlib.contextmanager
def wifi_operation():
    """A join, scan or undo under way: a stop of the daemon waits for it to end (see stop_wifi). Once a stop has
    begun none starts (WifiStopping)."""
    global _wifi_ops
    with _wifi_ops_done:
        if _wifi_stopping:
            raise WifiStopping(WIFI_STOPPING)
        _wifi_ops += 1
    try:
        yield
    finally:
        with _wifi_ops_done:
            _wifi_ops -= 1
            _wifi_ops_done.notify_all()


def wifi_settled(timeout):
    """True once no join or undo is under way (at once when none is); False when timeout passes first."""
    with _wifi_ops_done:
        return _wifi_ops_done.wait_for(lambda: _wifi_ops == 0, timeout)


def stop_wifi():
    """What a stop of the daemon owes the Wi-Fi: no join, scan or undo starts after it begins, and one under way ends
    first, within systemd's stop timeout: a join's waits end at once and it is undone (wpa_supplicant back on its
    saved networks and the DHCP client asked again, its marker kept for the next start to see the board back), a scan
    puts the radio back as it was; past the timeout the marker stays and the next start undoes it. Root a writer left
    writable then gets one last try at read-only (restore only: nothing while a writer holds it; a recovery asked for
    after the stop began does nothing)."""
    global _wifi_stopping
    with _wifi_ops_done:
        _wifi_stopping = True
    if not wifi_settled(WIFI_STOP_WAIT_S):
        log.warning('WiFi: stopped in the middle of a change; the next start undoes it')
    elif os.path.exists(ROOTFS_STATE):
        try:
            restore_read_only()
        except Exception as e:
            log.error(f'WiFi: root could not be made read-only again before the stop: {e}')


def away_mode(iface):
    """Whether the Armbian hotspot (Away Mode, setup/pi/networkd-ap.sh) holds iface: its owner file names the
    station it took down to free the shared radio."""
    return _read_text(NETWORKD_AP_OWNER).split()[:1] == [iface]


@contextlib.contextmanager
def networkd_ap_lock(timeout):
    """networkd-ap.sh's lock (an flock on its lock file, held for each hotspot start and stop), held for a Wi-Fi
    change on Armbian: the hotspot cannot start in the middle of one, nor one in the middle of a hotspot start or
    stop. Yields False when it is not got within timeout; other boards have no such hotspot (True)."""
    if not os.path.exists(ARMBIAN_RELEASE):
        yield True
        return
    try:
        fd = os.open(NETWORKD_AP_LOCK, os.O_WRONLY | os.O_CREAT | os.O_CLOEXEC, 0o600)
    except OSError:
        yield False
        return
    got, deadline = False, time.monotonic() + timeout
    try:
        while not got:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                got = True
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    break
                time.sleep(0.5)
        yield got
    finally:
        # (closing it lets the lock go)
        os.close(fd)


def parse_iw_dev_interface(text):
    """The first station interface in `iw dev` output, or None."""
    found = []
    for line in text.splitlines():
        words = line.split()
        if len(words) == 2 and words[0] == 'Interface':
            found.append([words[1], None])
        elif words[:1] == ['Unnamed/non-netdev']:
            found.append([None, None])
        elif words[:1] == ['type'] and found:
            found[-1][1] = ' '.join(words[1:])
    for name, kind in found:
        if name and _IFACE_NAME.fullmatch(name) and name != 'ap0' and kind == 'managed':
            return name
    return None


def wifi_interface():
    """The station interface `iw dev` lists; None when it lists none or fails."""
    r = _run(['iw', 'dev'], timeout=5)
    return parse_iw_dev_interface(r.stdout) if r.returncode == 0 else None


def link_is_up(iface):
    """Whether iface is up; None when that cannot be told."""
    r = _run(['ip', '-o', 'link', 'show', 'dev', iface], timeout=5)
    m = re.search(r'<([^>]*)>', r.stdout) if r.returncode == 0 else None
    return None if m is None else 'UP' in m.group(1).split(',')


def wifi_rfkill_ids(iface):
    """rfkill ids of the interface's radio, or of every WLAN radio when that cannot be told."""
    ids = [os.path.basename(p)[len('rfkill'):] for p in glob.glob(f'/sys/class/net/{iface}/phy80211/rfkill*')]
    if not ids:
        ids = [os.path.basename(d)[len('rfkill'):] for d in glob.glob('/sys/class/rfkill/rfkill*')
               if _read_text(os.path.join(d, 'type')) == 'wlan']
    return sorted(i for i in ids if i.isdigit())


def rfkill_blocked(ids, kind='soft'):
    return [i for i in ids if _read_text(f'/sys/class/rfkill/rfkill{i}/{kind}') == '1']


def decode_iw_ssid(text):
    """Undo iw's hex escapes of bytes it cannot print (backslash included); None when the SSID is not UTF-8."""
    raw = _IW_ESCAPE.sub(lambda m: bytes([int(m.group(1), 16)]), text.encode('utf-8'))
    try:
        return raw.decode('utf-8')
    except UnicodeDecodeError:
        return None


def _iw_field(line, name):
    """What follows `name: ` on an iw output line, unstripped; None for any other line."""
    s = line.lstrip('\t ')
    if not s.startswith(name + ':'):
        return None
    value = s[len(name) + 1:]
    return value[1:] if value.startswith(' ') else value


def level_to_quality(level):
    """0-100 as NetworkManager shows it: -40 dBm or better is 100, -100 dBm or worse is 0."""
    if level < 0:
        level = 100 - int(100.0 * abs(max(-100, min(-40, level)) + 40) / 60.0)
    return max(0, min(100, level))


def parse_iw_scan(text):
    """`iw dev <if> scan` output in nmcli's shape: one entry per SSID, strongest first, hidden ones left out."""
    seen = {}

    def add(bss):
        if not bss or bss['ssid'] is None:
            return
        ssid = decode_iw_ssid(bss['ssid'])
        if not ssid or not ssid.strip('\x00'):
            return
        if ssid not in seen or bss['signal'] > seen[ssid]['signal']:
            seen[ssid] = {'ssid': ssid, 'signal': bss['signal'], 'encrypted': bss['encrypted']}

    bss = None
    for line in text.splitlines():
        if line.startswith('BSS '):
            add(bss)
            bss = {'ssid': None, 'signal': 0, 'encrypted': False}
            continue
        if bss is None:
            continue
        ssid = _iw_field(line, 'SSID')
        if ssid is not None:
            bss['ssid'] = ssid
            continue
        s = line.strip()
        if s.startswith('signal:'):
            value = s[len('signal:'):].strip()
            try:
                if value.endswith('dBm'):
                    bss['signal'] = level_to_quality(int(float(value[:-3])))
                elif '/' in value:
                    bss['signal'] = max(0, min(100, int(value.split('/')[0])))
            except ValueError:
                pass
        elif s.startswith('capability:') and 'Privacy' in s.split():
            bss['encrypted'] = True
        elif s.startswith('RSN:') or s.startswith('WPA:'):
            bss['encrypted'] = True
    add(bss)
    return sorted(seen.values(), key=lambda n: -n['signal'])


def _iw_scan_output(iface, deadline):
    """A fresh scan; the last results while the radio stays busy or the scan runs too long. Over by deadline (its
    last 10 s kept for the last results)."""
    for attempt in range(3):
        left = deadline - 10 - time.monotonic()
        if left < 1:
            break
        r = _run(['iw', 'dev', iface, 'scan'], timeout=min(25, left))
        if r.returncode == 0:
            return r.stdout
        if 'busy' not in r.stderr.lower() and 'timed out' not in r.stderr.lower():
            log.error(f'WiFi scan failed: iw could not scan {iface}: {r.stderr.strip()}')
            return ''
        if attempt < 2:
            time.sleep(2)
    r = _run(['iw', 'dev', iface, 'scan', 'dump'], timeout=min(10, max(1, deadline - time.monotonic())))
    if r.returncode != 0:
        log.error(f'WiFi scan failed: {iface} stayed busy: {r.stderr.strip()}')
        return ''
    return r.stdout


def scan_wifi_networks_iw():
    """Scan with iw; the radio's link and rfkill state are put back as they were."""
    if shutil.which('iw') is None:
        log.error('WiFi scan failed: neither nmcli nor iw is installed')
        return []
    if not _wifi_lock.acquire(blocking=False):
        log.warning('WiFi scan skipped: a WiFi change is in progress')
        return []
    try:
        with wifi_operation():
            return _scan_iw()
    except WifiStopping:
        return []
    finally:
        _wifi_lock.release()


def _scan_iw():
    deadline = time.monotonic() + WIFI_SCAN_S
    try:
        iface = wifi_interface()
        if iface is None:
            log.error('WiFi scan failed: no Wi-Fi station interface')
            return []
        # The hotspot has the radio (or is starting or stopping): no scan
        with networkd_ap_lock(0) as got:
            if not got or away_mode(iface):
                log.warning('WiFi scan skipped: Away Mode is using the Wi-Fi')
                return []
            blocked = rfkill_blocked(wifi_rfkill_ids(iface))
            was_up = None
            try:
                for i in blocked:
                    _run(['rfkill', 'unblock', i], timeout=3)
                was_up = link_is_up(iface)
                if was_up is None:
                    log.error(f'WiFi scan failed: the state of {iface} cannot be told')
                    return []
                if not was_up:
                    r = _run(['ip', 'link', 'set', 'dev', iface, 'up'], timeout=5)
                    if r.returncode != 0:
                        log.error(f'WiFi scan failed: could not bring {iface} up: {r.stderr.strip()}')
                        return []
                return parse_iw_scan(_iw_scan_output(iface, deadline))
            finally:
                restore = [['ip', 'link', 'set', 'dev', iface, 'down']] if was_up is False else []
                for cmd in restore + [['rfkill', 'block', i] for i in blocked]:
                    if _run(cmd, timeout=5).returncode != 0 and _run(cmd, timeout=5).returncode != 0:
                        log.error(f'WiFi scan: {" ".join(cmd)} failed; the radio is not back as it was')
    except Exception as e:
        log.error(f'WiFi scan failed: {e}')
        return []


def wifi_credentials_problem(ssid, password):
    if not isinstance(ssid, str) or not isinstance(password, str):
        return 'Network name and password must be text'
    try:
        ssid.encode('utf-8'), password.encode('utf-8')
    except UnicodeEncodeError:
        return 'Network name and password must be valid text'
    if not 1 <= len(ssid.encode('utf-8')) <= 32 or any(c in ssid for c in '\r\n\x00'):
        return 'Network name must be 1-32 bytes'
    if password and not _HEX_PSK.fullmatch(password):
        if not 8 <= len(password.encode('utf-8')) <= 63 or any(ord(c) < 32 or ord(c) == 127 for c in password):
            return 'Wi-Fi password must be 8-63 characters'
    return None


def wpa_psk(ssid, password):
    """The PSK wpa_supplicant derives from the passphrase (a 64-hex password already is one)."""
    if _HEX_PSK.fullmatch(password):
        return password.lower()
    return hashlib.pbkdf2_hmac('sha1', password.encode('utf-8'), ssid.encode('utf-8'), 4096, 32).hex()


def wpa_ssid_value(ssid):
    if all(32 <= ord(c) < 127 for c in ssid) and '"' not in ssid and '\\' not in ssid:
        return f'"{ssid}"'
    return ssid.encode('utf-8').hex()


def wpa_settings(ssid, password):
    """The network as dietpi-wifidb writes it: WPA-PSK with the derived key, or open."""
    keys = [('key_mgmt', 'WPA-PSK'), ('psk', wpa_psk(ssid, password))] if password else [('key_mgmt', 'NONE')]
    return [('ssid', wpa_ssid_value(ssid)), ('scan_ssid', '1')] + keys


def wpa_network_block(ssid, password, priority):
    lines = [f'\t{k}={v}\n' for k, v in wpa_settings(ssid, password) + [('priority', str(priority))]]
    return 'network={\n' + ''.join(lines) + '}\n'


def wpa_lines(text):
    """A config's lines as wpa_supplicant reads them (fgets): each ends at a LF alone, so a vertical tab or a line
    separator inside a quoted value stays in its line; a CR is trimmed like a space (wpa_conf_line)."""
    lines = text.split('\n')
    return [line + '\n' for line in lines[:-1]] + ([lines[-1]] if lines[-1] else [])


def read_conf(path):
    """A config's text as is (no newline translation), or None when it cannot be read."""
    try:
        with open(path, 'rb') as f:
            return f.read().decode('utf-8', 'surrogateescape')
    except OSError:
        return None


def wpa_conf_line(line):
    """A wpa_supplicant.conf line as wpa_supplicant reads it: trimmed, and cut at a # that is not inside a
    pair of double quotes."""
    pos = line.lstrip(' \t\r')
    end, start = pos.find('#'), 0
    while end >= 0:
        opened = pos.find('"', start)
        closed = pos.find('"', opened + 1) if 0 <= opened < end else -1
        if closed < 0:
            break
        start = closed + 1
        if start > end:
            end = pos.find('#', start)
    return (pos[:end] if end >= 0 else pos).rstrip('\n \t\r')


def wpa_int(text):
    """A number as wpa_supplicant's config reads one (strtol base 0, the whole value, an int); None when it reads
    none."""
    m = _WPA_INT.fullmatch(text)
    if not m:
        return None
    digits = m.group(2)
    value = int(digits, 16 if digits[:2] in ('0x', '0X') else 8 if digits[0] == '0' else 10)
    value = -value if m.group(1) == '-' else value
    return value if -2 ** 31 <= value < 2 ** 31 else None


def wpa_block_priority(block_lines):
    """A network block's priority as wpa_supplicant reads it (0 without one); None when it would not read it."""
    priority = 0
    for line in block_lines:
        s = wpa_conf_line(line)
        if s.startswith('priority='):
            priority = wpa_int(s[len('priority='):])
            if priority is None:
                return None
    return priority


def decode_c_escapes(text):
    """Undo printf-style escapes as wpa_supplicant's printf_decode() does (its SSID output, P"..." values): a
    backslash before a backslash, quote, n, r, t or e, x with one or two hex digits, or one to three octal digits;
    any other escape just loses its backslash, and a last lone backslash goes. None when the result is not UTF-8."""
    simple = {0x5c: 0x5c, 0x22: 0x22, 0x6e: 0x0a, 0x72: 0x0d, 0x74: 0x09, 0x65: 0x1b}
    raw, out, i = text.encode('utf-8'), bytearray(), 0
    while i < len(raw):
        if raw[i] != 0x5c:
            out.append(raw[i])
            i += 1
            continue
        i += 1
        if i == len(raw):
            break
        if raw[i] in simple:
            out.append(simple[raw[i]])
            i += 1
        elif raw[i] == 0x78:
            digits = re.match(rb'[0-9A-Fa-f]{1,2}', raw[i + 1:i + 3])
            i += 1 + (len(digits.group(0)) if digits else 0)
            if digits:
                out.append(int(digits.group(0), 16))
        elif 0x30 <= raw[i] <= 0x37:
            digits = re.match(rb'[0-7]{1,3}', raw[i:i + 3]).group(0)
            out.append(int(digits, 8) & 0xff)
            i += len(digits)
    try:
        return out.decode('utf-8')
    except UnicodeDecodeError:
        return None


def wpa_block_ssid(block_lines):
    """The SSID a network block names, read the way wpa_supplicant reads it (quoted raw, P"" escaped, or hex)."""
    for line in block_lines:
        s = wpa_conf_line(line)
        if not s.startswith('ssid='):
            continue
        value = s[len('ssid='):]
        if len(value) >= 3 and value.startswith('P"') and value.endswith('"'):
            return decode_c_escapes(value[2:-1])
        if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
            return value[1:-1]
        try:
            return bytes.fromhex(value).decode('utf-8')
        except ValueError:
            return None
    return None


def wpa_conf_with_network(text, ssid, password, priority=None):
    """wpa_supplicant.conf with the blocks for ssid replaced by one new block that outranks the others (priority,
    when given, is that rank)."""
    out, block, top = [], None, 0
    for line in wpa_lines(text):
        s = wpa_conf_line(line)
        if block is None and s == 'network={':
            block = [line]
        elif block is not None:
            block.append(line)
            if s == '}':
                if wpa_block_ssid(block) != ssid:
                    out.extend(block)
                    top = max(top, wpa_block_priority(block) or 0)
                block = None
        else:
            out.append(line)
    if block is not None:
        out.extend(block)
    kept = ''.join(out)
    if kept and not kept.endswith('\n'):
        kept += '\n'
    return kept + wpa_network_block(ssid, password, top + 1 if priority is None else priority)


def wpa_conf_networks(text):
    """The network blocks of a wpa_supplicant.conf, each as its lines."""
    blocks, block = [], None
    for line in wpa_lines(text):
        s = wpa_conf_line(line)
        if block is None and s == 'network={':
            block = [line]
        elif block is not None:
            block.append(line)
            if s == '}':
                blocks.append(block)
                block = None
    return blocks


def wpa_conf_top(text, ssid):
    """The highest priority of the networks other than ssid, as wpa_supplicant reads them (0 for none); None when it
    would not read one of them."""
    priorities = [wpa_block_priority(b) for b in wpa_conf_networks(text) if wpa_block_ssid(b) != ssid]
    return None if None in priorities else max(priorities, default=0)


def wpa_conf_repeats_ssid(text):
    """Whether a network block names its SSID more than once (wpa_supplicant takes the last one)."""
    return any(sum(wpa_conf_line(line).startswith('ssid=') for line in b) > 1 for b in wpa_conf_networks(text))


def wpa_block_scan_ssid(block_lines):
    """A network block's scan_ssid as wpa_supplicant reads it (0 without one); None when it would not read it."""
    value = 0
    for line in block_lines:
        s = wpa_conf_line(line)
        if s.startswith('scan_ssid='):
            value = wpa_int(s[len('scan_ssid='):])
            if value is None:
                return None
    return value


# A save has to outlive a reboot: never under these, nor on a tmpfs
VOLATILE_DIRS = ('/run', '/tmp', '/dev/shm')


def volatile(path):
    """Whether a file (links followed) would not outlive a reboot: under /run, /tmp or /dev/shm, or on a tmpfs or
    ramfs."""
    real = os.path.realpath(path)
    if any(real == d or real.startswith(d + '/') for d in VOLATILE_DIRS):
        return True
    best, kind = '', None
    for line in _proc_mounts().splitlines():
        f = line.split()
        if len(f) < 3:
            continue
        at = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m.group(1), 8)), f[1])
        if (real == at or real.startswith(at.rstrip('/') + '/')) and len(at) >= len(best):
            best, kind = at, f[2]
    return kind in ('tmpfs', 'ramfs')


def wpa_conf_whole(text):
    """Whether a config's network blocks are whole, as wpa_supplicant needs to load it: each network={ closed by a }
    before the next, and no } of its own."""
    inside = False
    for line in wpa_lines(text):
        s = wpa_conf_line(line)
        if s == 'network={' or s == '}':
            if inside == (s == 'network={'):
                return False
            inside = s == 'network={'
    return not inside


# Login settings a block can have besides key_mgmt and psk; dietpi-wifidb writes none of them for WPA-PSK or NONE
_WPA_LOGIN_KEYS = ('wep_key0', 'wep_key1', 'wep_key2', 'wep_key3', 'wep_tx_keyidx', 'sae_password', 'eap', 'identity',
                   'anonymous_identity', 'password', 'ca_cert', 'client_cert', 'private_key', 'phase1', 'phase2',
                   'proto', 'pairwise', 'group', 'auth_alg', 'ieee80211w')


# The settings dietpi-wifidb writes in a network block for a WPA-PSK or open slot; any other one would go
_DIETPI_BLOCK_KEYS = ('ssid', 'scan_ssid', 'key_mgmt', 'psk')


def wpa_block_keys(block_lines):
    """The names of the settings a network block sets."""
    return {s.partition('=')[0] for s in map(wpa_conf_line, block_lines[1:-1]) if s}


def wpa_conf_globals(text):
    """A config's settings outside its network blocks, sorted."""
    out, inside = [], False
    for line in wpa_lines(text):
        s = wpa_conf_line(line)
        if s == 'network={' or (inside and s == '}'):
            inside = s == 'network={'
        elif s and not inside:
            out.append(s)
    return sorted(out)


def wpa_block_login(block_lines, ssid):
    """(key_mgmt, PSK, other login settings) a network block logs in with, as wpa_supplicant reads it: the PSK
    derived from a quoted passphrase or the 64-hex one ('' for one it would not take), key_mgmt as written (its
    default without one), the names of any other login settings."""
    key_mgmt, psk, other = 'WPA-PSK WPA-EAP', None, set()
    for line in block_lines:
        key, _, value = wpa_conf_line(line).partition('=')
        if key == 'key_mgmt':
            key_mgmt = ' '.join(value.split())
        elif key == 'psk':
            passphrase = value[1:-1] if len(value) >= 2 and value[0] == value[-1] == '"' else None
            psk = (wpa_psk(ssid, passphrase) if passphrase is not None and 8 <= len(passphrase.encode()) <= 63
                   else value.lower() if passphrase is None and _HEX_PSK.fullmatch(value) else '')
        elif key in _WPA_LOGIN_KEYS:
            other.add(key)
    return key_mgmt, psk, tuple(sorted(other))


def dietpi_logins(slots):
    """Each slot's SSID and the login dietpi-wifidb writes for it, in slot order."""
    return [(s[0], dietpi_slot_login(s) if s[0] else None) for s in slots]


def dietpi_db_whole():
    """Whether dietpi-wifi.db sets the SSID, key and key manager of every slot, as dietpi-wifidb writes it."""
    text = read_conf(DIETPI_WIFI_DB) or ''
    return len(set(re.findall(r'^aWIFI_(SSID|KEY|KEYMGR)\[([0-4])\]=', text, re.M))) == 3 * DIETPI_WIFI_SLOTS


def dietpi_slot_login(slot):
    """(key_mgmt, PSK, ()) dietpi-wifidb writes for a slot (SSID, key, key manager); None for a kind it writes with
    other settings (WEP, WPA-EAP) or a key wpa_passphrase would not take."""
    ssid, key, keymgr = slot
    if keymgr.upper() == 'NONE':
        return keymgr, None, ()
    if keymgr.upper() == 'WPA-PSK' and (_HEX_PSK.fullmatch(key) or 8 <= len(key.encode()) <= 63):
        return keymgr, wpa_psk(ssid, key), ()
    return None


def ifupdown_roaming(conf):
    """Whether ifupdown runs the board's Wi-Fi roaming (wpa-roam, networks tagged id_str), as the WiFi access point
    setup leaves it: each saved network then names the ifupdown entry that gets it an address."""
    for path in [IFUPDOWN_INTERFACES] + sorted(glob.glob(os.path.join(IFUPDOWN_INTERFACES_D, '*'))):
        if any(line.split()[:1] == ['wpa-roam'] for line in _read_text(path).splitlines()):
            return True
    return any(wpa_conf_line(line).startswith('id_str=') for line in wpa_lines(read_conf(conf) or ''))


def wpa_request(iface, *words, timeout=10):
    """wpa_supplicant's reply to a control command for iface (what wpa_cli sends, with no password on a
    command line); None when its control socket does not answer."""
    reply = _wpa_send(iface, ' '.join(words).encode('utf-8'), timeout)
    # Only the line ends go: a network row ends in a tab when it has no flags
    return None if reply is None else reply.decode('utf-8', 'replace').rstrip('\r\n')


def _wpa_send(iface, command, timeout=10):
    deadline = time.monotonic() + timeout
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as s:
            for attempt in range(3):
                try:
                    # An abstract name of its own for the reply
                    s.bind(f'\0sentryusb-ble-{os.getpid()}-{next(_WPA_CLIENT_IDS)}')
                    break
                except OSError as e:
                    if e.errno != errno.EADDRINUSE or attempt == 2:
                        raise
            s.settimeout(timeout)
            s.connect(os.path.join(WPA_CTRL_DIR, iface))
            s.send(command)
            # One deadline for the request: the send may have taken part of it
            left = deadline - time.monotonic()
            if left <= 0:
                return None
            s.settimeout(left)
            return s.recv(65536)
    except OSError:
        return None


def wpa_status(iface, timeout=10):
    return dict(line.split('=', 1) for line in (wpa_request(iface, 'STATUS', timeout=timeout) or '').splitlines()
                if '=' in line)


def wpa_networks(iface, timeout=10):
    """{network id: (SSID, flags)} of every network the running wpa_supplicant has, a page at a time (a reply
    holds 4 KB) within timeout; None when a page does not come or is not a network list."""
    deadline, nets, last = time.monotonic() + timeout, {}, None
    while True:
        left = _time_left(deadline, timeout)
        page = left and wpa_request(iface, 'LIST_NETWORKS', *([f'LAST_ID={last}'] if last else []), timeout=left)
        lines = (page or '').splitlines()
        rows = [line.split('\t') for line in lines[1:]]
        if lines[:1] != ['network id / ssid / bssid / flags'] or any(len(r) != 4 or not r[0].isdigit() for r in rows):
            return None
        if not rows:
            return nets
        nets.update((r[0], (decode_c_escapes(r[1]), r[3])) for r in rows)
        if last and int(rows[-1][0]) <= int(last):
            return None
        last = rows[-1][0]


def trusted_process(pid, name):
    """Whether pid is root's and runs the system's own binary for name; any process can take a name and
    arguments of its choosing."""
    d, binary = os.path.join(PROC_DIR, str(pid)), shutil.which(name)
    try:
        with open(os.path.join(d, 'status'), errors='replace') as f:
            uids = next((line.split()[1:] for line in f if line.startswith('Uid:')), None)
        exe = os.readlink(os.path.join(d, 'exe'))
    except OSError:
        return False
    exe = exe[:-len(' (deleted)')] if exe.endswith(' (deleted)') else exe
    return bool(binary) and uids == ['0'] * 4 and os.path.realpath(exe) == os.path.realpath(binary)


def processes():
    """(pid, name, argv) of each running dhclient, dhcpcd and wpa_supplicant that trusted_process vouches for."""
    for d in glob.glob(os.path.join(PROC_DIR, '[0-9]*')):
        try:
            with open(os.path.join(d, 'comm'), errors='replace') as f:
                name = f.read().strip()
            if name not in ('dhclient', 'dhcpcd', 'wpa_supplicant') or not trusted_process(os.path.basename(d), name):
                continue
            with open(os.path.join(d, 'cmdline'), 'rb') as f:
                argv = f.read().rstrip(b'\0').decode('utf-8', 'surrogateescape').split('\0')
        except OSError:
            continue
        if argv != ['']:
            yield int(os.path.basename(d)), name, argv


def wpa_supplicant_conf(iface):
    """The config file wpa_supplicant was started with for iface (-c FILE -i IFACE; -N starts the next interface)."""
    for _pid, name, argv in processes():
        if name != 'wpa_supplicant':
            continue
        args, opts = argv[1:], {}
        for n, a in enumerate(args + ['-N']):
            if a == '-N':
                if opts.get('i') == iface and os.path.isabs(opts.get('c', '')):
                    return opts['c']
                opts = {}
            elif a[:2] in ('-c', '-i'):
                opts[a[1]] = a[2:] or (args[n + 1] if n + 1 < len(args) else '')
    return None


def networkd_dhcp4(iface):
    """Whether systemd-networkd's config for iface turns DHCPv4 on: its .network file, then the drop-ins
    (<name>.d/*.conf; a drop-in in a higher-priority dir hides one of the same name; in name order)."""
    status = _run(['networkctl', 'status', '--no-pager', iface], timeout=5).stdout
    m = re.search(r'^\s*Network File:\s*(/\S+)', status, re.M)
    if not m:
        return False
    dropins = {}
    for d in reversed(NETWORKD_DIRS):
        for path in glob.glob(os.path.join(d, os.path.basename(m.group(1)) + '.d', '*.conf')):
            dropins[os.path.basename(path)] = path
    dhcp = ''
    for path in [m.group(1)] + [dropins[name] for name in sorted(dropins)]:
        section = None
        for line in _read_text(path).splitlines():
            s = line.strip()
            if s.startswith('['):
                section = s
            elif section == '[Network]' and s.split('=', 1)[0].strip() == 'DHCP' and '=' in s:
                dhcp = s.split('=', 1)[1].strip().lower()
    return dhcp in ('yes', 'true', 'on', '1', 'ipv4', 'both')


def dhcpcd_ipv4(argv):
    """Whether a dhcpcd's command line shows it leases IPv4: a process title (dhcpcd: ...) only when it names [ip4]
    (a privileged proxy's names no family); a plain command line unless it asks for IPv6 alone."""
    words = ' '.join(argv).replace(':', ' ').split()
    if argv[0].startswith('dhcpcd:'):
        return '[ip4]' in words
    return '-6' not in argv and '--ipv6only' not in argv


def dhcpcd_family(argv):
    """The address family a dhcpcd was restricted to, as its control commands must repeat it (dhcpcd(8))."""
    words = ' '.join(argv).replace(':', ' ').split()
    return ['-4'] if '-4' in argv or '--ipv4only' in argv or ('[ip4]' in words and '[ip6]' not in words) else []


def dhcp_client(iface):
    """What leases iface its address: (name, pid, argv) for networkd, dhcpcd or dhclient; None if none of them."""
    for line in _run(['networkctl', 'list', '--no-legend', '--no-pager'], timeout=5).stdout.splitlines():
        w = line.split()
        if len(w) >= 5 and w[1] == iface and w[4] != 'unmanaged':
            return ('networkd', None, None) if networkd_dhcp4(iface) else None
    others, manager, unproven = net_interfaces() - {iface}, None, None
    for pid, name, argv in processes():
        # dhcpcd names itself after its interface ("dhcpcd: wlan0 [ip4]"), or none when it serves all
        words = set(' '.join(argv).replace(':', ' ').split())
        # A client for IPv6 alone leases no IPv4 address
        if '-6' in argv or '--ipv6only' in argv or ('[ip6]' in words and '[ip4]' not in words) or others & words:
            continue
        if name == 'dhcpcd' and not dhcpcd_ipv4(argv):
            unproven = unproven or (name, pid, argv)
            continue
        if name in ('dhcpcd', 'dhclient') and iface in words:
            return (name, pid, argv)
        if name == 'dhcpcd':
            manager = (name, pid, argv)
    # A dhcpcd that names no family serves IPv4 here only if iface has a lease now (no other client gave it)
    if manager is None and unproven and ipv4_address(iface, leased=True):
        return unproven
    return manager


def dhcpcd_static(iface):
    """Whether dhcpcd.conf fixes iface's address: static ip_address= before any block, or in an interface
    block that matches iface (each interface, ssid or profile line starts a new block)."""
    scope = None
    for line in _read_text(DHCPCD_CONF).splitlines():
        words = line.split('#', 1)[0].split()
        if words[:1] in (['interface'], ['ssid'], ['profile']):
            scope = (words[0], words[1] if len(words) > 1 else '')
        elif words[:1] == ['static'] and len(words) > 1 and words[1].startswith('ip_address='):
            if scope is None or (scope[0] == 'interface' and fnmatch.fnmatchcase(iface, scope[1])):
                return True
    return False


def dhclient_args(argv, iface):
    """dhclient's options that can be given to it again: its flags, its pid and lease files (under /run,
    /var/lib/dhcp or /var/lib/dhcpcd) and iface; None when it was started with any other option."""
    args, rest = [], list(argv[1:])
    while rest:
        a = rest.pop(0)
        if a in ('-4', '-v', '-i', '-I', '-nw') or (a == iface and iface not in args):
            args.append(a)
        elif a in ('-pf', '-lf', '-df') and rest and os.path.normpath(rest[0]) == rest[0] and rest[0].startswith(
                ('/run/', '/var/lib/dhcp/', '/var/lib/dhcpcd/')):
            args += [a, rest.pop(0)]
        else:
            return None
    return args if iface in args else None


def renew_dhcp(iface, client, deadline=None):
    """Have iface's DHCP client ask for a lease now. client is (name, argv) as found before the join, so a
    dhclient that is no longer running is started again. Each step within deadline when one is given. False when
    that could not be done."""
    def left(normal):
        return normal if deadline is None else (_time_left(deadline, normal) or 0.5)
    name, argv = client
    if name == 'networkd':
        return _run(['networkctl', 'reconfigure', iface], timeout=left(15)).returncode == 0
    if name == 'dhcpcd':
        # A dhcpcd restricted to IPv4 answers only commands restricted the same way
        return _run(['dhcpcd'] + dhcpcd_family(argv or ['dhcpcd']) + ['-n', iface], timeout=left(15)).returncode == 0
    if name != 'dhclient':
        return False
    # A dhclient started from this service would be stopped with it: under systemd it gets a unit of its own
    systemd = os.path.isdir(SYSTEMD_DIR)
    if systemd and not shutil.which('systemd-run'):
        return False
    running = dhcp_client(iface)
    if running and running[0] == 'dhclient':
        argv = running[2]
    args, binary = dhclient_args(argv or [], iface), shutil.which('dhclient')
    if args is None or not binary:
        return False
    # dhclient has no renew command: it is stopped and started again with its arguments, once it is gone (two
    # would share its lease files); a process that cannot be told for it is not stopped and the renewal fails
    gone = lambda: not os.path.exists(os.path.join(PROC_DIR, str(running[1])))  # noqa: E731
    if running and running[0] == 'dhclient' and not gone():
        if not trusted_process(running[1], 'dhclient'):
            return False
        with contextlib.suppress(ProcessLookupError):
            os.kill(running[1], signal.SIGTERM)
        for _ in range(50):
            if gone():
                break
            time.sleep(0.1)
        if not gone():
            return False
    # -nw: into the background at once
    cmd = [binary, '-nw'] + [a for a in args if a != '-nw']
    if systemd:
        # A unit of its own, so that a restart of this service does not stop it
        cmd = ['systemd-run', '--quiet', '--collect', '--service-type=forking',
               f'--unit=sentryusb-dhclient-{iface}-{int(time.time() * 1000)}', '--'] + cmd
    return _run(cmd, timeout=left(15)).returncode == 0


def ipv4_address(iface, leased=False, timeout=5):
    """iface's first IPv4 address that is not link-local, '' for none; with leased, only one with a lifetime
    (from DHCP). None when ip cannot tell."""
    r = _run(['ip', '-4', '-o', 'addr', 'show', 'dev', iface], timeout=timeout)
    if r.returncode != 0:
        return None
    for line in r.stdout.splitlines():
        m = re.search(r'\binet (\d+\.\d+\.\d+\.\d+)/', line)
        if m and not m.group(1).startswith('169.254.') and (not leased or ' dynamic ' in line):
            return m.group(1)
    return ''


def _time_left(deadline, normal):
    """A request's timeout inside a wait: its normal one, cut to the time left (at least half a second);
    None once the wait is over."""
    left = deadline - time.monotonic()
    return max(0.5, min(normal, left)) if left > 0 else None


def wait_for_association(iface, on_it, net_id=None):
    """'' once iface is associated to a network on_it(status) accepts; else 'refused' (wpa_supplicant put
    net_id on hold after a failed login) or 'timeout' (also as soon as a stop of the daemon has begun)."""
    deadline = time.monotonic() + WIFI_JOIN_WAIT_S
    while time.monotonic() < deadline and not _wifi_stopping:
        time.sleep(1)
        timeout = _time_left(deadline, 10)
        st = wpa_status(iface, timeout) if timeout else {}
        if st.get('wpa_state') == 'COMPLETED' and on_it(st):
            return ''
        # No follow-up request after one that got no answer
        timeout = _time_left(deadline, 10) if st and net_id is not None else None
        if timeout and '[TEMP-DISABLED]' in (wpa_networks(iface, timeout) or {}).get(net_id, ('', ''))[1]:
            return 'refused'
    return 'timeout'


def ask_for_address(iface, client, deadline=None):
    """The old lease goes (fixed addresses stay) and iface's DHCP client asks for a new one, each step within
    deadline when one is given; raises."""
    def left(normal):
        return normal if deadline is None else (_time_left(deadline, normal) or 0.5)
    r = _run(['ip', '-4', 'addr', 'flush', 'dev', iface, 'dynamic'], timeout=left(5))
    if r.returncode != 0 or ipv4_address(iface, leased=True, timeout=left(5)) != '':
        raise RuntimeError(f'Could not clear the old address of {iface}')
    if not renew_dhcp(iface, client, deadline):
        raise RuntimeError(f'Could not ask for an address on {iface}')


def associated(st, on_it=lambda st: True):
    """(id, ssid) of the network a status shows the board on, when on_it(status) accepts it; else None."""
    return (st.get('id'), st.get('ssid')) if st.get('wpa_state') == 'COMPLETED' and on_it(st) else None


def fresh_ipv4(iface, on_it, client, renewal=None):
    """An address iface gets from DHCP from now on, or ''. It counts only while iface stays on the network
    on_it(status) accepted when it was asked for: on another one it accepts, the lease is asked for again (same
    wait). The old lease is removed first, so an address from the network before never counts. renewal['on'] is
    the network the last request was made on. Once a stop of the daemon has begun nothing is asked for: before the
    first request it raises (as a failed request does), later the wait ends. It raises too, asking nothing, when the
    status does not confirm a network on_it accepts (no reply, or another network: the lease there stays)."""
    renewal = {} if renewal is None else renewal

    def ask(network, deadline=None):
        renewal.pop('on', None)
        ask_for_address(iface, client, deadline)
        renewal['on'] = network
    on = associated(wpa_status(iface), on_it)
    if _wifi_stopping:
        raise RuntimeError(WIFI_STOPPING)
    if on is None:
        raise RuntimeError('Could not tell which Wi-Fi network the board is on; try again')
    ask(on)
    deadline = time.monotonic() + WIFI_DHCP_GRACE_S
    while time.monotonic() < deadline and not _wifi_stopping:
        time.sleep(1)
        # Only a lease (it has a lifetime) counts, not a fixed address
        timeout = _time_left(deadline, 5)
        ip = ipv4_address(iface, leased=True, timeout=timeout) if timeout else ''
        timeout = _time_left(deadline, 10)
        now = associated(wpa_status(iface, timeout), on_it) if timeout else None
        if now is not None and now != on:
            # Too little of the wait left to ask again safely (or a stop under way): the next try (or recovery) does
            if deadline - time.monotonic() < WIFI_REASK_MIN_S or _wifi_stopping:
                return ''
            on = now
            ask(on, deadline)
        elif ip and now is not None:
            return ip
    return ''


def file_state(path):
    """A file's bytes, mode and owner, to write it again or put it back."""
    try:
        st = os.stat(path)
        with open(path, 'rb') as f:
            return {'path': path, 'data': f.read(), 'mode': st.st_mode & 0o7777, 'uid': st.st_uid, 'gid': st.st_gid}
    except FileNotFoundError:
        return {'path': path, 'data': None}


def _replace_file(path, data, mode, uid=None, gid=None):
    """Atomic replace (of a symlink's target); the temp file has its mode and owner before any data goes in."""
    directory, base = os.path.split(os.path.realpath(path))
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=f'.{base}.')
    try:
        with os.fdopen(fd, 'wb') as f:
            os.fchmod(f.fileno(), mode)
            if uid is not None:
                os.fchown(f.fileno(), uid, gid)
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, os.path.join(directory, base))
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def _rewrite(state, data):
    """Replace a file read by file_state(): root-only (it holds a Wi-Fi key), owner kept."""
    if state['data'] is None:
        _replace_file(state['path'], data, 0o600)
    else:
        _replace_file(state['path'], data, 0o600, state['uid'], state['gid'])


def restore_file(state):
    if state['data'] is None:
        with contextlib.suppress(FileNotFoundError):
            os.remove(state['path'])
    else:
        _replace_file(state['path'], state['data'], state['mode'], state['uid'], state['gid'])


class _QuotedStr(str):
    pass


def netplan_dump(doc):
    import yaml

    class Dumper(yaml.SafeDumper):
        # Values go back as they were read: plain stays plain (version: 2), quoted stays quoted ("12345678")
        yaml_implicit_resolvers = {}

    Dumper.add_representer(_QuotedStr, lambda d, v: d.represent_scalar('tag:yaml.org,2002:str', str(v), style='"'))
    return yaml.dump(doc, Dumper=Dumper, default_flow_style=False, sort_keys=False, allow_unicode=True)


def netplan_load(path):
    import yaml

    class Loader(yaml.BaseLoader):
        pass

    Loader.add_constructor('tag:yaml.org,2002:str', lambda loader, node: (
        _QuotedStr if node.style in ('"', "'") else str)(loader.construct_scalar(node)))
    try:
        with open(path, encoding='utf-8') as f:
            return yaml.load(f, Loader=Loader) or {}
    except (OSError, ValueError, yaml.YAMLError):
        return None


def netplan_aliases(path):
    """Whether a YAML file shares a node through an anchor (or cannot be read): a rewrite of one place would change
    the others."""
    import yaml
    try:
        with open(path, encoding='utf-8') as f:
            return any(getattr(e, 'anchor', None) for e in yaml.parse(f, Loader=yaml.BaseLoader))
    except (OSError, ValueError, yaml.YAMLError):
        return True


def netplan_duplicates(path):
    """Whether a YAML file sets one key twice in a mapping (or cannot be read): Netplan takes in both, as it does a
    netdef defined twice, but a rewrite through PyYAML would keep only the last."""
    import yaml
    try:
        with open(path, encoding='utf-8') as f:
            todo = [yaml.compose(f, Loader=yaml.BaseLoader)]
    except (OSError, ValueError, yaml.YAMLError):
        return True
    while todo:
        node = todo.pop()
        if isinstance(node, yaml.MappingNode):
            keys = [k.value for k, _v in node.value if isinstance(k, yaml.ScalarNode)]
            if len(keys) != len(set(keys)):
                return True
            todo += [n for pair in node.value for n in pair]
        elif isinstance(node, yaml.SequenceNode):
            todo += node.value
    return False


def netplan_files():
    """Netplan's YAML files in the order it reads them; a file in a later dir hides a same-named earlier one."""
    found = {}
    for d in NETPLAN_DIRS:
        for path in glob.glob(os.path.join(d, '*.yaml')):
            found[os.path.basename(path)] = path
    return [found[name] for name in sorted(found)]


def netplan_wifi_section(doc, netdef):
    network = doc.get('network') if isinstance(doc, dict) else None
    wifis = network.get('wifis') if isinstance(network, dict) else None
    wifi = wifis.get(netdef) if isinstance(wifis, dict) else None
    return wifi if isinstance(wifi, dict) else None


def netplan_wifi_only(doc):
    network = doc.get('network') if isinstance(doc, dict) else None
    return (isinstance(network, dict) and set(doc) == {'network'} and isinstance(network.get('wifis'), dict)
            and set(network) <= {'version', 'renderer', 'wifis'})


def netplan_keeps(password):
    """Whether the password reads back the same from the config Netplan writes; others are saved as their
    WPA2 key (no WPA3 for that network)."""
    return (all(32 <= ord(c) < 127 for c in password) and '"' not in password and '\\' not in password
            and not _HEX_PSK.fullmatch(password))


# Netplan's channels and frequencies (util.c), for a saved access point's band and channel
_NETPLAN_BANDS = {'2.4GHz': {**{c: 2407 + 5 * c for c in range(1, 14)}, 14: 2484},
                  '5GHz': {c: 5000 + 5 * c for c in (
                      7, 8, 9, 11, 12, 16, 32, 34, 36, 38, 40, 42, 44, 46, 48, 50, 52, 54, 56, 58, 60, 62, 64, 68, 96,
                      100, 102, 104, 106, 108, 110, 112, 114, 116, 118, 120, 122, 124, 126, 128, 132, 134, 136, 138,
                      140, 142, 144, 149, 151, 153, 155, 157, 159, 161, 165, 169, 173)}}
_NETPLAN_BANDS.update({'2.4G': _NETPLAN_BANDS['2.4GHz'], '5G': _NETPLAN_BANDS['5GHz']})


def netplan_ap_limits(entry):
    """What Netplan writes for a saved access point's bssid, hidden, band and channel, as settings for the live
    join; None for a mode, BSSID, band or channel the live join cannot use."""
    entry = entry if isinstance(entry, dict) else {}
    bssid, band, channel = entry.get('bssid'), entry.get('band'), entry.get('channel')
    if entry.get('mode', 'infrastructure') != 'infrastructure' or (
            bssid is not None and not re.fullmatch(r'[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}', str(bssid))):
        return None
    limits = [('bssid', str(bssid))] if bssid is not None else []
    if str(entry.get('hidden', '')).lower() in ('true', 'on', 'yes', 'y'):
        limits.append(('scan_ssid', '1'))
    if band is not None:
        freqs = _NETPLAN_BANDS.get(band, {})
        # Channel 0 is none: Netplan lists the whole band
        if channel is not None and not (str(channel).isdigit() and int(channel) == 0):
            freqs = {c: f for c, f in freqs.items() if str(channel).isdigit() and int(channel) == c}
        if not freqs:
            return None
        limits.append(('freq_list', ' '.join(str(f) for f in sorted(freqs.values()))))
    return limits


class NetplanWifi:
    """Netplan (Armbian): the network is added to the Netplan file that holds this Wi-Fi, as armbian-config does."""
    tools = ('netplan',)

    def __init__(self, netdef):
        self.netdef, self.path, self.before, self.limits = netdef, None, None, []

    def network(self, ssid, password):
        """The settings Netplan writes for the saved network: with only a password, WPA2 or WPA3 personal from
        Netplan 1.0 on and WPA2 before; with the WPA2 key, WPA2. Its saved BSSID, band and channel go too."""
        if not password:
            return [('ssid', wpa_ssid_value(ssid)), ('key_mgmt', 'NONE')] + self.limits
        version = _run(['dpkg-query', '-W', '-f', '${Version}', 'netplan.io'], timeout=10).stdout
        if netplan_keeps(password) and re.match(r'(\d+:)?[1-9]', version):
            return [('ssid', wpa_ssid_value(ssid)), ('key_mgmt', 'WPA-PSK WPA-PSK-SHA256 SAE'), ('ieee80211w', '1'),
                    ('psk', f'"{password}"')] + self.limits
        if not netplan_keeps(password):
            log.info('WiFi configure: Netplan may not keep this password as typed; it is saved as its WPA2 key')
        return [('ssid', wpa_ssid_value(ssid)), ('key_mgmt', 'WPA-PSK'), ('psk', wpa_psk(ssid, password))] + self.limits

    def target(self, ssid):
        """(refusal, file, limits): the Netplan file the network is saved in and what its saved access point
        limits the live join to."""
        try:
            import yaml  # noqa: F401
        except ImportError:
            return 'Missing on this board: python3-yaml', None, None
        # Netplan writes the name as P"..." with C escapes: wpa_supplicant reads a backslash, \b, \f or \v back
        # as something else, and a quote ahead of # cuts it
        if '\\' in ssid or ('"' in ssid and '#' in ssid) or any(c in ssid for c in '\b\f\v'):
            return 'This network name cannot be saved in Netplan', None, None
        naming, defining = [], []
        for path in netplan_files():
            doc = netplan_load(path)
            if doc is None:
                return f'{path} cannot be read', None, None
            if netplan_duplicates(path):
                return f'{path} sets the same key twice; change Wi-Fi with armbian-config', None, None
            wifi = netplan_wifi_section(doc, self.netdef)
            if wifi is not None:
                defining.append((path, doc))
                if isinstance(wifi.get('access-points'), dict) and ssid in wifi['access-points']:
                    naming.append((path, doc))
        if len(naming) > 1:
            return f'{ssid} is set in more than one Netplan file', None, None
        if not defining:
            return 'Wi-Fi is not set up in Netplan', None, None
        path, doc = (naming or defining)[-1]
        if os.path.dirname(path) != NETPLAN_ETC or not netplan_wifi_only(doc):
            return f'Wi-Fi is set in {path} together with other settings; change it with armbian-config', None, None
        if netplan_aliases(path):
            return f'{path} uses YAML anchors; change Wi-Fi with armbian-config', None, None
        if volatile(path):
            return f'{path} does not outlive a reboot; change Wi-Fi with armbian-config', None, None
        limits = netplan_ap_limits(netplan_wifi_section(doc, self.netdef).get('access-points', {}).get(ssid)
                                   if naming else None)
        if limits is None:
            return (f'{ssid} is saved in Netplan with settings Bluetooth setup cannot use; change it with '
                    'armbian-config', None, None)
        return None, path, limits

    def prepare(self, ssid):
        refused, path, limits = self.target(ssid)
        if not refused:
            self.path, self.limits = path, limits
        return refused

    def persist(self, ssid, password):
        # The checks again: a change made while the network was tried, in any file, decides what Netplan writes
        refused, path, limits = self.target(ssid)
        if refused or (path, limits) != (self.path, self.limits):
            raise RuntimeError(refused or f'{self.path} changed while the network was tried')
        state = self.before = file_state(self.path)
        doc = netplan_load(self.path)
        wifi = netplan_wifi_section(doc, self.netdef)
        if wifi is None:
            raise RuntimeError(f'{self.path} no longer holds this Wi-Fi')
        aps = wifi.get('access-points') if isinstance(wifi.get('access-points'), dict) else {}
        entry = aps.get(ssid) if isinstance(aps.get(ssid), dict) else {}
        if netplan_ap_limits(entry) != self.limits:
            raise RuntimeError(f'{self.path} changed while the network was tried')
        entry = {k: v for k, v in entry.items() if k not in ('password', 'auth')}
        if password and netplan_keeps(password):
            entry = {'password': _QuotedStr(password), **entry}
        elif password:
            entry = {'auth': {'key-management': 'psk', 'password': _QuotedStr(wpa_psk(ssid, password))}, **entry}
        wifi['access-points'] = {(_QuotedStr(k) if k == ssid else k): (entry if k == ssid else v)
                                 for k, v in aps.items()}
        if ssid not in aps:
            wifi['access-points'][_QuotedStr(ssid)] = entry
        _rewrite(state, netplan_dump(doc).encode('utf-8'))
        r = _run(['netplan', 'generate'], timeout=60)
        if r.returncode != 0:
            raise RuntimeError(f'netplan generate failed (exit {r.returncode})')

    def unpersist(self):
        if self.before is None:
            return
        restore_file(self.before)
        r = _run(['netplan', 'generate'], timeout=60)
        if r.returncode != 0:
            raise RuntimeError(f'netplan generate failed (exit {r.returncode})')


def dietpi_slots():
    """(SSID, key, key manager) of each of DietPi's Wi-Fi slots (SSID '' for a free one); None when the db cannot
    be read."""
    r = _run(['bash', '-c', '. "$1" && for i in 0 1 2 3 4; do printf "%s\\0%s\\0%s\\0" "${aWIFI_SSID[$i]}" '
              '"${aWIFI_KEY[$i]}" "${aWIFI_KEYMGR[$i]}"; done', '_', DIETPI_WIFI_DB], timeout=10)
    fields = r.stdout.split('\0')[:3 * DIETPI_WIFI_SLOTS]
    if r.returncode != 0 or len(fields) < 3 * DIETPI_WIFI_SLOTS:
        return None
    return [tuple(fields[i:i + 3]) for i in range(0, len(fields), 3)]


def _bash_quote(value):
    return "'" + value.replace("'", "'\\''") + "'"


class DietpiWifiDb:
    """DietPi: the network goes into a dietpi-wifi.db slot and dietpi-wifidb writes wpa_supplicant.conf, as
    dietpi-config does."""
    tools = ('bash',)
    network = staticmethod(wpa_settings)

    def __init__(self):
        self.slot, self.before, self.slots = None, (), None

    def prepare(self, ssid):
        if not (os.path.isfile(DIETPI_WIFIDB) and os.access(DIETPI_WIFIDB, os.X_OK)):
            return 'Missing on this board: dietpi-wifidb'
        for path in (DIETPI_WPA_CONF, DIETPI_WIFI_DB):
            if volatile(path):
                return f'{path} does not outlive a reboot; change Wi-Fi with dietpi-config'
        if ifupdown_roaming(DIETPI_WPA_CONF):
            return WIFI_WITH_AP
        # dietpi-wifidb puts a waiting /boot/dietpi-wifi.txt in place of the db, this network with it
        if os.path.isfile(DIETPI_WIFI_TXT):
            return 'DietPi has Wi-Fi settings waiting in /boot/dietpi-wifi.txt; apply them in dietpi-config first'
        # dietpi-wifidb writes ssid="..." as is: a quote ahead of # would cut the line
        if '"' in ssid and '#' in ssid:
            return 'This network name cannot be saved by dietpi-wifidb'
        slots = dietpi_slots()
        if slots is None:
            return f'{DIETPI_WIFI_DB} cannot be read'
        ssids = [slot[0] for slot in slots]
        conf = read_conf(DIETPI_WPA_CONF)
        if conf is None:
            return f'{DIETPI_WPA_CONF} cannot be read'
        if wpa_conf_repeats_ssid(conf):
            return f'{DIETPI_WPA_CONF} has a network with more than one ssid line; change Wi-Fi with dietpi-config'
        # dietpi-wifidb writes wpa_supplicant.conf again from the db alone: a network only in the config would go,
        # one only in the db would come back, and one set otherwise there (a key fixed in the config alone, another
        # scan_ssid) would get the db's settings
        names = [wpa_block_ssid(b) for b in wpa_conf_networks(conf)]
        # Saved twice (two places, two logins): which one to replace cannot be told
        if ssids.count(ssid) > 1 or names.count(ssid) > 1:
            return f'{ssid} is saved more than once on this board; change it with dietpi-config'
        if any(s and s != ssid and s not in names for s in ssids):
            return ("DietPi's Wi-Fi list has networks wpa_supplicant.conf does not, and saving would add them back; "
                    "remove them in dietpi-config first")
        for block in wpa_conf_networks(conf):
            name = wpa_block_ssid(block)
            if name is not None and name == ssid:
                continue
            if name is None or name not in ssids:
                return ("wpa_supplicant.conf has Wi-Fi networks DietPi's Wi-Fi list does not, and saving would "
                        "remove them; add them in dietpi-config first")
            if (wpa_block_login(block, name) != dietpi_slot_login(slots[ssids.index(name)])
                    or wpa_block_keys(block) - set(_DIETPI_BLOCK_KEYS) or wpa_block_scan_ssid(block) != 1):
                return (f"wpa_supplicant.conf and DietPi's Wi-Fi list have different settings for {name}, and saving "
                        "would change it; set it again in dietpi-config first")
        if ssid in ssids:
            self.slot = ssids.index(ssid)
        elif '' in ssids:
            self.slot = ssids.index('')
        else:
            return 'All 5 DietPi Wi-Fi slots are in use; free one in dietpi-config first'
        self.slots = slots
        return None

    def persist(self, ssid, password):
        refused = self.prepare(ssid)
        if refused:
            raise RuntimeError(refused)
        db, conf = self.before = file_state(DIETPI_WIFI_DB), file_state(DIETPI_WPA_CONF)
        values = {'SSID': ssid, 'KEY': wpa_psk(ssid, password) if password else '',
                  'KEYMGR': 'WPA-PSK' if password else 'NONE'}
        # What every slot is to log in with after the helper, from the slots as they were before the save: this slot
        # with the new network, every other one as it was
        expected = dietpi_logins(self.slots)
        expected[self.slot] = (ssid, dietpi_slot_login((ssid, values['KEY'], values['KEYMGR'])))
        # The db is sourced by bash: lines added at the end set the slot over what is above them
        lines = ''.join(f'aWIFI_{k}[{self.slot}]={_bash_quote(values.get(k, ""))}\n' for k in DIETPI_WIFI_FIELDS)
        old = db['data'] or b''
        _rewrite(db, old + (b'\n' if old and not old.endswith(b'\n') else b'') + lines.encode('utf-8'))
        r = _run([DIETPI_WIFIDB, '1'], timeout=60, stdin=subprocess.DEVNULL, env=dict(os.environ, G_INTERACTIVE='0'))
        if r.returncode != 0:
            raise RuntimeError(f'dietpi-wifidb failed (exit {r.returncode})')
        slots = None
        for _ in range(3):
            slots = dietpi_slots()
            if slots is not None:
                break
            time.sleep(1)
        # A db that cannot be read back is no sign of other settings: what was there before goes back
        if slots is None:
            raise RuntimeError(f'{DIETPI_WIFI_DB} could not be read back')
        # A db emptied or cut short is a failed write (both files go back), not settings DietPi applied
        if not dietpi_db_whole():
            raise RuntimeError(f'dietpi-wifidb did not write all of {DIETPI_WIFI_DB}')
        # A /boot/dietpi-wifi.txt that came meanwhile went in place of the db: those settings stay, not this network
        if slots[self.slot] != (ssid, values['KEY'], values['KEYMGR']):
            self.before = ()
            raise RuntimeError('DietPi applied other Wi-Fi settings while the network was saved')
        # dietpi-wifidb's exit code does not tell whether it wrote all of the config: every network of the db, each
        # block whole, this one with its key
        conf = read_conf(DIETPI_WPA_CONF)
        blocks = [(wpa_block_ssid(b), b) for b in wpa_conf_networks(conf or '')]
        # Every slot and every block logs in as it did before the helper (a key it failed to convert is no key)
        if (conf is None or not wpa_conf_whole(conf) or dietpi_logins(slots) != expected
                or [(n, wpa_block_login(b, n)) for n, b in blocks] != [e for e in expected if e[0]]):
            raise RuntimeError('dietpi-wifidb did not write all of wpa_supplicant.conf')
        # Nor did it change the settings outside the networks (it writes its own country and control lines)
        if wpa_conf_globals(conf) != wpa_conf_globals((self.before[1]['data'] or b'').decode('utf-8', 'surrogateescape')):
            raise RuntimeError("dietpi-wifidb changed other settings of wpa_supplicant.conf; change Wi-Fi with "
                               "dietpi-config")

    def unpersist(self):
        for state in self.before:
            restore_file(state)


class WpaConfWifi:
    """The board's own wpa_supplicant config: the network block goes in with a priority above the others."""
    tools = ()

    def __init__(self, conf):
        self.conf, self.before, self.priority = conf, None, None

    def network(self, ssid, password):
        """The network as it is saved, its priority too: wpa_supplicant prefers it now as it will after a reload."""
        return wpa_settings(ssid, password) + [('priority', str(self.priority))]

    def prepare(self, ssid):
        if ifupdown_roaming(self.conf):
            return WIFI_WITH_AP
        if volatile(self.conf):
            return f"{self.conf} does not outlive a reboot; change Wi-Fi with the board's own setup tool"
        text = read_conf(self.conf)
        if text is None:
            return f'{self.conf} cannot be read'
        if wpa_conf_repeats_ssid(text):
            return f"{self.conf} has a network with more than one ssid line; change Wi-Fi with the board's own setup tool"
        # Saved twice (two logins): the save would put one block in place of both
        if [wpa_block_ssid(b) for b in wpa_conf_networks(text)].count(ssid) > 1:
            return f"{ssid} is saved more than once on this board; change it with the board's own setup tool"
        # A new block after one that is not closed would land inside it
        if not wpa_conf_whole(text):
            return f"{self.conf} has a network block that is not closed; change Wi-Fi with the board's own setup tool"
        # The new block outranks the others as wpa_supplicant reads their priorities
        top = wpa_conf_top(text, ssid)
        if top is None or top >= 2 ** 31 - 1:
            return (f"{self.conf} has a network priority Bluetooth setup cannot go above; change Wi-Fi with the "
                    "board's own setup tool")
        self.priority = top + 1
        return None

    def persist(self, ssid, password):
        tried = self.priority
        refused = self.prepare(ssid)
        if refused or tried not in (None, self.priority):
            raise RuntimeError(refused or f'{self.conf} changed while the network was tried')
        state = self.before = file_state(self.conf)
        text = wpa_conf_with_network((state['data'] or b'').decode('utf-8', 'surrogateescape'), ssid, password,
                                     self.priority)
        _rewrite(state, text.encode('utf-8', 'surrogateescape'))

    def unpersist(self):
        if self.before is not None:
            restore_file(self.before)


def wifi_backend(iface):
    """Where a joined network is saved, told by the config file the running wpa_supplicant uses."""
    conf = wpa_supplicant_conf(iface)
    if not conf:
        return None
    name = os.path.basename(conf)
    if os.path.dirname(conf) == '/run/netplan' and name.startswith('wpa-') and name.endswith('.conf'):
        return NetplanWifi(name[len('wpa-'):-len('.conf')])
    if os.path.realpath(conf) == os.path.realpath(DIETPI_WPA_CONF) and os.path.isfile(DIETPI_WIFI_DB):
        return DietpiWifiDb()
    return WpaConfWifi(conf) if os.path.isfile(conf) else None


def save_attempt(attempt):
    _replace_file(WIFI_ATTEMPT_MARKER, json.dumps(attempt).encode(), 0o600)


def load_attempt_marker():
    """The record of a join that did not finish: iface, ssid, the network id it added, whether the board was
    online, its DHCP client and the saved networks it had on. None for no marker, {} when its record is not
    valid; OSError when it cannot be read."""
    try:
        with open(WIFI_ATTEMPT_MARKER) as f:
            a = json.load(f)
    except FileNotFoundError:
        return None
    except ValueError:
        return {}
    try:
        name, argv = a['dhcp']
        if (_IFACE_NAME.fullmatch(a['iface']) and isinstance(a['ssid'], str) and isinstance(a['online'], bool)
                and (a['id'] is None or (isinstance(a['id'], str) and a['id'].isdigit()))
                and isinstance(a['saved'], dict) and all(n.isdigit() for n in a['saved'])
                and name in ('networkd', 'dhcpcd', 'dhclient')
                and (argv is None or (isinstance(argv, list) and all(isinstance(x, str) for x in argv)))):
            return a
    except (ValueError, TypeError, KeyError, AttributeError):
        pass
    return {}


_recovery = None
_recovery_lock = threading.Lock()


def recover_wifi_attempt():
    """In the background so BLE comes up at once: root is made read-only again while a writer left it
    writable (restore only, nothing while a writer holds it), and without NetworkManager a join that did not finish
    is undone until the board is back. With NetworkManager a join leaves no marker (its try is in /run)."""
    global _recovery
    with _recovery_lock:
        if (os.path.exists(ROOTFS_STATE) or (wifi_without_nm() and os.path.exists(WIFI_ATTEMPT_MARKER))) and not (
                _recovery and _recovery.is_alive()):
            _recovery = threading.Thread(target=_recover_wifi_attempt, name='wifi-recovery', daemon=True)
            _recovery.start()


def regenerate_netplan(iface):
    """Netplan's wpa_supplicant config made again from its files before wpa_supplicant rereads it: a save cut short
    inside `netplan generate` can leave it missing. When no wpa_supplicant runs for iface, Netplan's own unit for
    it starts again (as at boot). True when that worked or nothing was needed."""
    conf = wpa_supplicant_conf(iface)
    if not shutil.which('netplan') or not netplan_files() or (conf and os.path.dirname(conf) != '/run/netplan'):
        return True
    r = _run(['netplan', 'generate'], timeout=60)
    if r.returncode != 0:
        log.error(f'WiFi recovery: netplan generate failed (exit {r.returncode})')
        return False
    if conf is None and os.path.isfile(os.path.join(NETPLAN_DIRS[-1], f'wpa-{iface}.conf')):
        r = _run(['systemctl', 'restart', f'netplan-wpa-{iface}.service'], timeout=30)
        if r.returncode != 0:
            log.error(f'WiFi recovery: netplan-wpa-{iface} did not start (exit {r.returncode})')
            return False
    return True


def unknown_attempt(iface):
    """A join record for a marker that is not one, on the station interface: no network id (the reload drops whatever
    was being tried), its DHCP client, nothing to turn back on, and online, so it is back only on a saved network with
    a new lease. None while there is no DHCP client that can be asked again."""
    found = dhcp_client(iface)
    if not found or (found[0] == 'dhclient' and dhclient_args(found[2], iface) is None):
        return None
    return {'iface': iface, 'ssid': '', 'id': None, 'online': True, 'dhcp': (found[0], found[2]), 'saved': {}}


def renewed_lease(iface, renewal):
    """Whether iface has a lease and is still on the network the last try asked for it on: that try removed the
    old lease first, so this one came after (a slow DHCP server can answer once the try stopped waiting)."""
    on = renewal.get('on')
    return on is not None and associated(wpa_status(iface)) == on and bool(ipv4_address(iface, leased=True))


def _recover_wifi_attempt():
    global _recovery
    renewal = {}
    for wait in itertools.chain(WIFI_RECOVERY_WAITS_S, itertools.repeat(WIFI_RECOVERY_WAITS_S[-1])):
        time.sleep(wait)
        try:
            with wifi_operation():
                if os.path.exists(ROOTFS_STATE):
                    restore_read_only()
                # The join's part only without NetworkManager (one that takes the Wi-Fi over meanwhile leaves none of
                # it to the daemon)
                if wifi_without_nm():
                    with _wifi_join_lock, _wifi_lock:
                        attempt = load_attempt_marker()
                        if attempt is not None:
                            _recover_attempt(attempt, renewal)
        except WifiStopping:
            return
        except Exception as e:
            log.error(f'WiFi recovery failed: {e}')
        # Decided under the lock, so a join that leaves something behind now finds no thread and starts one
        with _recovery_lock:
            if not os.path.exists(ROOTFS_STATE) and not (wifi_without_nm() and os.path.exists(WIFI_ATTEMPT_MARKER)):
                _recovery = None
                return


def _recover_attempt(attempt, renewal):
    """One try at undoing a join that did not finish (attempt {} for a marker that is not a record: it is undone on
    the station interface as it is now). The marker goes only once the board is back; joins wait until then."""
    log.warning('WiFi configure: a join did not finish; wpa_supplicant goes back to its saved networks')
    iface = attempt['iface'] if attempt else wifi_interface()
    if iface is None:
        return
    # Only on the interface it was made on, while iw still lists that one as the station
    if attempt and iface != wifi_interface():
        log.warning(f'WiFi recovery waits: {iface} is not the Wi-Fi station now')
        return
    # A lease asked for by an earlier try counts only for the record it was asked for
    if renewal.get('for') != attempt:
        renewal.clear()
    with networkd_ap_lock(30) as got:
        if not got or away_mode(iface):
            log.warning('WiFi recovery waits: Away Mode is using the Wi-Fi')
            return
        # Netplan's files first, every try until they are made: a save cut short inside netplan generate can leave
        # its wpa_supplicant config and .network missing (the DHCP client of a rebuilt record is read from them), and
        # the marker stays until they are back, even with the board online again
        generated = regenerate_netplan(iface)
        back = bool(attempt) and renewed_lease(iface, renewal)
        if not back:
            if not attempt:
                attempt = unknown_attempt(iface)
                if attempt:
                    # Kept before anything is undone: a stop in the middle still finds the client to start again
                    save_attempt(attempt)
            back = bool(attempt) and undo_join(attempt, True, renewal)
            renewal['for'] = json.loads(json.dumps(attempt))
        if back and generated:
            renewal.clear()
            with contextlib.suppress(FileNotFoundError):
                os.remove(WIFI_ATTEMPT_MARKER)


def configure_wifi_without_nm(ssid, password, hostname=None):
    """Join ssid in the running wpa_supplicant; it is saved only once the board is on it with a new address."""
    result = {'connected': False, 'ip': '', 'error': ''}
    try:
        _configure_wifi_without_nm(ssid, password, hostname, result)
    except Exception as e:
        log.error(f'WiFi configure failed: {e}')
        result['error'] = str(e)
    # An empty error reads as still connecting
    if not result['connected'] and not result['error']:
        result['error'] = 'Wi-Fi setup failed'
    return result


def _configure_wifi_without_nm(ssid, password, hostname, result):
    password = '' if password is None else password
    hostname = None if hostname == '' else hostname
    problem = wifi_credentials_problem(ssid, password)
    if hostname is not None and (not isinstance(hostname, str) or not _HOSTNAME.fullmatch(hostname)):
        problem = 'Hostname must be letters, digits and hyphens'
    if problem:
        result['error'] = problem
        return result
    if not _wifi_join_lock.acquire(blocking=False):
        result['error'] = 'Another Wi-Fi change is in progress'
        return result
    try:
        if not _wifi_lock.acquire(timeout=40):
            result['error'] = WIFI_BUSY
            return result
        try:
            with wifi_operation():
                return _join_wifi(ssid, password, hostname, result)
        except Exception as e:
            log.error(f'WiFi configure failed: {e}')
            result['error'] = str(e)
            return result
        finally:
            _wifi_lock.release()
    finally:
        _wifi_join_lock.release()
        # A marker or a writable root left behind is seen to in the background
        recover_wifi_attempt()


def _join_wifi(ssid, password, hostname, result):
    if shutil.which('iw') is None:
        result['error'] = 'Missing on this board: iw'
        return result
    iface = wifi_interface()
    if iface is None:
        result['error'] = 'Wi-Fi is not set up on this board'
        return result
    # The hotspot neither starts in the middle of the join nor has the radio when it starts
    with networkd_ap_lock(30) as got:
        if not got:
            result['error'] = WIFI_BUSY
        elif away_mode(iface):
            result['error'] = WIFI_AWAY
        else:
            _join_on(iface, ssid, password, hostname, result)
    return result


def _join_on(iface, ssid, password, hostname, result):
    # One join at a time is undone, whatever its interface; a record that cannot be read is still owed
    try:
        pending = load_attempt_marker() is not None
    except OSError:
        pending = True
    if pending:
        result['error'] = WIFI_RECOVERING
        return result
    radios = wifi_rfkill_ids(iface)
    if rfkill_blocked(radios) or rfkill_blocked(radios, 'hard') or wpa_request(iface, 'PING') != 'PONG':
        result['error'] = WIFI_OFF
        return result
    backend = wifi_backend(iface)
    if backend is None:
        result['error'] = "This board's Wi-Fi is set up in a way Bluetooth setup cannot change"
        return result
    missing = [t for t in ('ip',) + backend.tools + (('hostnamectl',) if hostname else ()) if shutil.which(t) is None]
    if missing:
        result['error'] = f'Missing on this board: {", ".join(missing)}'
        return result
    refused = backend.prepare(ssid)
    found = None if refused else dhcp_client(iface)
    addr = ipv4_address(iface)
    lease = ipv4_address(iface, leased=True) if addr else addr
    # A fixed address never comes back as a lease, which undoing a join waits for
    if found and ((found[0] == 'dhcpcd' and dhcpcd_static(iface)) or (addr and lease == '')):
        found = None
    if not refused and found is None:
        refused = "Wi-Fi on this board does not get its address over DHCP; change it with the board's own setup tool"
    elif not refused and found[0] == 'dhclient' and dhclient_args(found[2], iface) is None:
        refused = "The board's DHCP client runs with options Bluetooth setup cannot repeat; change Wi-Fi with " \
                  "the board's own setup tool"
    elif not refused and found[0] == 'dhclient' and os.path.isdir(SYSTEMD_DIR) and not shutil.which('systemd-run'):
        # dhclient is started again in a unit of its own, or it would go with this service
        refused = 'Missing on this board: systemd-run'
    if refused:
        result['error'] = refused
        return result
    client = (found[0], found[2])
    status, nets = wpa_status(iface), wpa_networks(iface)
    if 'wpa_state' not in status or nets is None or addr is None or lease is None:
        result['error'] = "Could not read the board's Wi-Fi state; try again"
        return result
    online = status['wpa_state'] == 'COMPLETED' and bool(addr)
    # An undo reloads the config file and gets back only what it has: a network added at runtime would be lost
    if online and not in_saved_config(iface, decode_c_escapes(status.get('ssid', ''))):
        result['error'] = ("The board is on a Wi-Fi network that is not in its saved settings, which a failed change "
                           "could not bring back; save it with the board's own setup tool first")
        return result
    saved = {n: s for n, (s, flags) in nets.items() if '[DISABLED]' not in flags}
    attempt = {'iface': iface, 'ssid': ssid, 'id': None, 'online': online, 'dhcp': client, 'saved': saved}
    # The attempt starts with its marker, under the lock a stop takes: a stop begins before it (nothing changes) or
    # after it (the attempt is undone at once)
    with _wifi_ops_done:
        if _wifi_stopping:
            result['error'] = WIFI_STOPPING
            return result
        # Written before anything changes; read at start if the daemon stops in the middle
        save_attempt(attempt)
    net_id, selected, persisted, back = None, False, False, False
    try:
        net_id = wpa_request(iface, 'ADD_NETWORK')
        if net_id is None:
            # An unanswered request may have added it all the same: an entry that was not there before and is still
            # empty is this attempt's; when that cannot be told, the undo reloads the saved config, which drops it
            now = wpa_networks(iface)
            added = None if now is None else [n for n, (s, _flags) in now.items() if n not in nets and not s]
            if added is None or len(added) > 1:
                selected = True
            elif added:
                attempt['id'] = added[0]
                save_attempt(attempt)
        if not (net_id or '').isdigit():
            raise RuntimeError('wpa_supplicant could not add the network')
        attempt['id'] = net_id
        save_attempt(attempt)
        for key, value in backend.network(ssid, password):
            if wpa_request(iface, 'SET_NETWORK', net_id, key, value) != 'OK':
                raise RuntimeError(f'wpa_supplicant refused the network ({key})')
        selected = True
        use_network(iface, net_id, ssid, client)
        persisted = True
        with writable_root():
            backend.persist(ssid, password)
        ip = saved_back_on(iface, saved, ssid) and on_network(iface, net_id, ssid)
        if not ip:
            # wpa_supplicant restarted or the board left the network: the saved config has it now
            if wpa_request(iface, 'RECONFIGURE') != 'OK':
                raise RuntimeError('wpa_supplicant did not reload its config')
            nets = wpa_networks(iface) or {}
            net_id = next((n for n, (s, _flags) in nets.items() if s == ssid), None)
            if net_id is None:
                raise RuntimeError(f'{ssid} is not in the saved config')
            attempt['id'] = net_id
            save_attempt(attempt)
            others = {n: s for n, (s, flags) in nets.items() if '[DISABLED]' not in flags and n != net_id}
            use_network(iface, net_id, ssid, client)
            ip = saved_back_on(iface, others, ssid) and on_network(iface, net_id, ssid)
            if not ip:
                raise RuntimeError('The saved Wi-Fi networks could not be turned back on')
        back = True
    except Exception as e:
        log.error(f'WiFi configure failed: {e}')
        result['error'] = str(e)
        restored = True
        if persisted:
            try:
                with writable_root():
                    backend.unpersist()
            except Exception as undo_error:
                restored = False
                result['error'] += f'; the saved change could not be taken back: {undo_error}'
                log.error(f'WiFi configure: the saved change could not be taken back: {undo_error}')
        back = undo_join(attempt, selected) and restored
        if not back and restored:
            result['error'] += '; the board is not back on its saved Wi-Fi yet'
        return result
    finally:
        if back:
            with contextlib.suppress(OSError):
                os.remove(WIFI_ATTEMPT_MARKER)
    result['connected'] = True
    result['ip'] = ip
    log.info(f'WiFi connected: {ssid} -> {ip}')
    if hostname and hostname != socket.gethostname():
        with writable_root():
            r = _run(['hostnamectl', 'set-hostname', '--', hostname], timeout=10)
        if r.returncode != 0:
            result['error'] = f'Joined, but the hostname could not be set (exit {r.returncode})'
            log.error(f'WiFi configure: {result["error"]}')
    return result


def in_saved_config(iface, ssid):
    """Whether the config file the running wpa_supplicant reloads (Netplan's in its run dir) has a network ssid."""
    conf = wpa_supplicant_conf(iface)
    if conf and os.path.dirname(conf) == '/run/netplan':
        conf = os.path.join(NETPLAN_DIRS[-1], os.path.basename(conf))
    text = read_conf(conf) if conf else None
    return ssid is not None and text is not None and ssid in {wpa_block_ssid(b) for b in wpa_conf_networks(text)}


def use_network(iface, net_id, ssid, client):
    """Have wpa_supplicant use net_id (ssid) alone and get a new address on it; raises with the reason."""
    if wpa_request(iface, 'SELECT_NETWORK', net_id) != 'OK':
        raise RuntimeError('wpa_supplicant could not switch to the network')
    ours = lambda st: st.get('id') == net_id and decode_c_escapes(st.get('ssid', '')) == ssid  # noqa: E731
    why = wait_for_association(iface, ours, net_id)
    if why == 'refused':
        raise RuntimeError(f'Could not join {ssid}; check the password')
    if why:
        raise RuntimeError(f'Could not join {ssid} in time')
    ip = fresh_ipv4(iface, ours, client)
    if not ip:
        raise RuntimeError(f'{ssid} gave the board no address in time')
    return ip


def saved_back_on(iface, saved, ssid):
    """select_network turned the saved networks off: back on, but an old entry for ssid goes (it was replaced
    on disk). False when wpa_supplicant did not take one of them."""
    replies = [wpa_request(iface, 'REMOVE_NETWORK' if s == ssid else 'ENABLE_NETWORK', n) for n, s in saved.items()]
    return all(r == 'OK' for r in replies)


def on_network(iface, net_id, ssid):
    """iface's leased address while it is on net_id (ssid); '' when it is not."""
    st = wpa_status(iface)
    if st.get('wpa_state') == 'COMPLETED' and st.get('id') == net_id and decode_c_escapes(st.get('ssid', '')) == ssid:
        return ipv4_address(iface, leased=True) or ''
    return ''


def undo_join(attempt, selected, renewal=None):
    """Drop the network being tried; wpa_supplicant rereads its config, which the attempt never changed, and
    the DHCP client runs again. True once the board is back on a saved network with an address, or was on none.
    renewal['on'] is the network an address was last asked for on (see fresh_ipv4)."""
    iface, net_id, client = attempt['iface'], attempt['id'], attempt['dhcp']
    if renewal is not None:
        renewal.clear()
    removed = True
    if net_id:
        nets = wpa_networks(iface)
        # Only while that id is still the attempt's (its SSID, or none yet) and the saved networks keep their ids: a
        # reload meanwhile numbers them again, and the id can be a saved one's; then the full reload and its check
        kept = nets is not None and all(nets.get(n, (None,))[0] == s for n, s in attempt['saved'].items())
        if nets is None:
            removed = False
        elif not kept:
            selected = True
        elif nets.get(net_id, (None,))[0] in (attempt['ssid'], ''):
            removed = wpa_request(iface, 'REMOVE_NETWORK', net_id) == 'OK'
    if not selected:
        return removed
    # A reload replaces every network with those in the saved config, so any of them counts
    reloaded = wpa_request(iface, 'RECONFIGURE') == 'OK'
    if not reloaded:
        # Without a reload only the networks that were on before come back, and only they count
        replies = [wpa_request(iface, 'ENABLE_NETWORK', n) for n in attempt['saved']]
        if not removed or any(r != 'OK' for r in replies):
            renew_dhcp(iface, client)
            return False
    on_saved = (lambda st: True) if reloaded else (  # noqa: E731
        lambda st: attempt['saved'].get(st.get('id')) == decode_c_escapes(st.get('ssid', '')))
    if not attempt['online']:
        return renew_dhcp(iface, client)
    if wait_for_association(iface, on_saved):
        renew_dhcp(iface, client)
        return False
    try:
        return bool(fresh_ipv4(iface, on_saved, client, renewal))
    except RuntimeError:
        renew_dhcp(iface, client)
        return False


# ============================================================
# API proxy: forward requests to the local Go server
# ============================================================

# Daemon start time — gates the proxy's connection-refused retries to the
# boot window. At boot the local API may legitimately still be coming up
# (slow SD, OTA restart) and retrying is right; mid-session a refused
# connection means the API is down NOW, and 3x15s retry attempts (~48s)
# just blow past the client's 30s timeout while blocking the serialized
# request pipeline behind it.
DAEMON_START_MONOTONIC = time.monotonic()
PROXY_RETRY_BOOT_WINDOW_S = 120


def proxy_api_request(method, path, body=None, retries=None, retry_delay=1.5):
    """Forward an API request to the local Go server.
    Retries on connection errors only during the boot window (see above).

    Returns {status, body, raw}: `body` is parsed JSON (or text) for the JSON
    reply path and logging; `raw` is the server's response bytes verbatim
    for binary frames, which must not re-serialize them."""
    import time
    if retries is None:
        in_boot_window = (
            time.monotonic() - DAEMON_START_MONOTONIC < PROXY_RETRY_BOOT_WINDOW_S
        )
        retries = 2 if in_boot_window else 0
    url = f'{API_BASE}{path}'
    last_error = None
    for attempt in range(1 + retries):
        try:
            data = json.dumps(body).encode() if body else None
            req = urllib.request.Request(url, data=data, method=method)
            req.add_header('Content-Type', 'application/json')
            resp = urllib.request.urlopen(req, timeout=15)
            response_body = resp.read()
            try:
                parsed = json.loads(response_body)
            except (json.JSONDecodeError, ValueError):
                parsed = response_body.decode('utf-8', errors='replace')
            return {'status': resp.getcode(), 'body': parsed, 'raw': response_body}
        except urllib.error.HTTPError as e:
            raw = e.read() if e.fp else b''
            body_text = raw.decode(errors='replace')
            try:
                parsed_body = json.loads(body_text)
            except (json.JSONDecodeError, ValueError):
                parsed_body = body_text
            return {'status': e.code, 'body': parsed_body, 'raw': raw}
        except (urllib.error.URLError, ConnectionRefusedError, OSError) as e:
            last_error = e
            if attempt < retries:
                log.warning(f'API proxy: {method} {path} attempt {attempt+1} failed ({e}), retrying in {retry_delay}s...')
                time.sleep(retry_delay)
            else:
                log.error(f'API proxy: {method} {path} failed after {retries+1} attempts: {e}')
        except Exception as e:
            return synthetic_response(500, {'error': str(e)})
    return synthetic_response(503, {'error': f'Local server unavailable: {last_error}'})


def synthetic_response(status, body):
    """A reply the daemon makes up itself, in the server's compact JSON."""
    return {'status': status, 'body': body,
            'raw': json.dumps(body, separators=(',', ':')).encode()}


# ============================================================
# Binary response frames
# ============================================================
#
# A client that sends {"bin": 1} gets every notification for that request as
# a binary frame instead of the JSON chunk wrapper (big-endian throughout):
#   frame   = 0xB1 | request id u16 | chunk index u16 | chunk count u16 | slice
#   payload = encoding u8 | HTTP status u16 | body     (slices concatenated)
# Encodings: 0 plain, 1 raw deflate (wbits -15), 2 zlib stream (wbits 15)
# with the preset dictionary named by the request's "zd". The zlib header's
# DICTID lets the app catch a dictionary mismatch. The decoded body is the
# local server's response bytes verbatim. 0xB1 is never '{', so the app tells
# binary frames from JSON ones by the first byte.

BIN_FRAME_MAGIC = 0xB1
BIN_FRAME_HEADER = struct.Struct('>BHHH')
BIN_ENC_PLAIN, BIN_ENC_DEFLATE, BIN_ENC_ZDICT = 0, 1, 2
# Below these sizes compression overhead outweighs the savings.
ZDICT_MIN_BODY = 64
DEFLATE_MIN_BODY = 256

# Preset deflate dictionaries by version. Frozen once shipped: the app bundles
# identical bytes, so a change is a new version. server/ble/zdict/v1.bin is
# the canonical copy (built by server/ble/tools/build_zdict.py); it is
# embedded here, zlib-compressed, so every install path that updates this
# script carries it.
# BEGIN ZDICT V1
ZDICT_V1_SHA256 = 'a38c4a31f48ecee01493407c80f7a92eea2095ee786171e29f35948f147b76b9'
ZDICT_V1_B85 = (
    'c-rkd{cqd2lK+Yz+z;=7#MP%Q8;1j2*WLIUCx-2`*WD`wTB2iZWJymSNpnH|_cudP5+%zYNz'
    ';dWdo6Zbi=5#MXNJR>A^9W^XZB<!51wS=q~1N12WgzqGx?tQ8GOiUU+bt{t7CLj`S}c?XT!x'
    '}KYT=z<ROe*4!l@QKI{ihXpqK_S+Zi#^U=lR^Vt3{z8roPan{671SCxnq37e#_-Z-2oXi#na'
    'FDEswHSULe>jH3K5JM&Y5w&UX!FnG`6(jSYG_{<%kgwSn&Yh#5q>!zjy_GVKa5Xi@crf39$y'
    'XNp94C2q)7q$X*{0U!!N^6FF?D#p1!~SZ+kKMeSAOyiZVs$(QtYM(olY5fRm348-%);TwfiS'
    'sor6>GMe4kzg+|P)%E-Uv=asijqeHT1hfxx6zdeM_~>j4`>IfGt|rU<@LLa|1$j=#%Zuv+1X'
    'ey9|8nx%#d2|R{pFZInUtp2?<b(P+0EkO^eIel7L(C2EwJIQu9uUKlhJSqO0buc<>mN*a2IT'
    ';-z?rsS7GX{JqN@b25gw+$FFVd?ODPM{APZ60Cbb4Q8IY<E=bpp9r~SYBcFDhaQp5t%;GeRJ'
    'O>Aw&Bu$y&3t@BRZ+rpg+fFVvWK%7EQCW2ibRopM;~igr_ZlMxdFd%gi;3fT9BHLF0Ze^d!h'
    'v%K#A!#Old&2R6v>ymlsEIB9d-Oyv5h6(J?ecu*1N{MMdKZZPy<*^%o{7QnJI?_M!?AC2~X>'
    '1%r#>^!@M!QqNsGn5TVly;xoir{fcMtqO55Uf#^?kCUs(;^LHrwzwFA@f{|$q=`>PWLv@G?)'
    '&9>{^7J8ILB$qtqxxk+tqLe=C`ybS4+^+@X#tVEaqJEZOVrKXXE*Bd3-^Q5K9Cf4R4l*{kUl'
    '=iqb?ofyM3)(hRiAH_YQ2`hhup8P2aJSHB(N%_`@#xE$KJzkZ%v?I*!NC)2V0JFM9KV8bnq!'
    'MVP>3=?}8+)_W^hrf*9x0+6KrIRFD(KvoAaL{y`CfZ!);2)o#V9~;Y^+_rZg3R~N_&2zC@jE'
    '82mnHUA9;lkqQ2>qH6VE5Gz1geB6nMps^3R#P4YMGnZZXRw4P$ak?F}V<x<RHKpOPSp?1XuF'
    '*G2}^ZlC?>!2o4{N>b)q80MpVCa+_<k0?zNpn|(rPEXpB0RC|$lBMAmb}onbK8_Jn=G@9*dV'
    'L7y^sb?)$ZL~g8m7cAU^Ts0l6*eUcZLhpEh(r1))Tm*B!O)dI{tW)J(o{i)w_rX48-X)5gXZ'
    'fG;qsS%_^w4S<JTN1$D5~FtE`N`92LHg{DhW;sw$om8*`+O5tTwrE?n4`1Wz=y43yj0P51Tj'
    '#;$cBt@gyL8jIa6L>Um9%l{=*;lYJqU3HCKG68ngFNW*87)Fb9vG}2X2QOD?2Glz2^js<%MF'
    'YXbIT@8RT0kFkocBfdRs3a%YwF)+@cWW3$Rl88^FL8BoFjX4~B@D9+i#?znv_Okx3B9zo8A0'
    'Bpu;!UT|A348*;L9WVA^;z8L=QZ_iV<ma<WT|GmwcGQ(OHr3TLv~Ih)th%-u8hMeDbS~POlJ'
    'p)EW?f0vu98$!5!IxcqMEwqu9}PjqEcMnL|O;5RO%<6K(3$s_d)&SKIDjc*r%u;lX>cfe)7h'
    'qeoU*Y?A6atSWdk*O)0NfPI_%Qb-TNI>MOf?vR<~DjLuJ5Oy8dWz>UC*azE(iepgd8<6KeC6'
    '&=U+a3chks#aU=og465IbRXyuCt8{fNSes$6=5j==bS5wIk2>Nqh_{rl5nA9)gR#+sz5X<zR'
    '=$GY?PBJTf`+q{*2lPR=}Sa^{}NffZps0eXE`1jX;>)PYcZgo=MBXd4%A(+0Fw8_;aUI#>6K'
    'N$74BlhA)aOiieLViMpEiD?Jybz;(5#iX{1Nwrn=-0bfYlhEBNCZYeJ00g)nnVBj-1MG$*(='
    'aZ>W0v3yWB~!74tfp4*5GfHGw?|70gZ*5FiuPW4qF{BMc=g`f%GvZf#W4kcqWa8EHESq^Ybi'
    '4_aKIiF?@z>*d@sZMzK8yK2j1z5Z!{u^dRU=A%?B7u+-FnVh-{=VOK9Xi+f#|(A}yRq5pvSH'
    'lg-uPk=jQzB^z?mAoML)NSZkP)_S==W9fNW8H1S;BKF?w54J}yaQWlyR!a&_?k9l3EF7&Iku'
    '`H1-8)sg`7{@RE4?JoDh#%xEHE0k2#@YPgL6t**wvZ^NN*C9!N~>aP=p3Qro2|Wmdh<p!KEN'
    'gYbNy?lI_J0o1>I0F@Wzn*mg1bM3xW)1VK$?+^Lbnn@DJp}wtjbalUX)ikg~*bVo2SKvzN@A'
    's}{_a5(B_8;`Fb*TN`wS+tDT^nGp)0d!-cK532=b8c<ZPl0dGhK+fRP=$SfEQ`kTEW|1-(Gg'
    '_@$F^*5#L_I{fM9iN$!s@1x$cK-yUY}dy>$b*cXnb$}<E!mqHc96w=$&gMH#MB<?tl!?;NMU'
    '3xbUQ&tT44U_$PjR%tEo5%;8VY=H^8)uuPSZG~51`e9Qnt(ps1?1|K7gexCJA)Ko%)fE0VVc'
    'rylvV_y9BAx%X~L|j%-XT?5qtM^$tnO!p6}x?(0`l-K{fO<irtH`w#!N7p8^&5Mk?YQc-w;4'
    'Rz26Ja>>s;%u+hSiZLS{c@ww5W98LcCe&@fVVGAyK0nD`Vka~$xx(YMK{-RatXY%=@CI6L4L'
    'Md8;cB!2IS8mP3r9#y6Ec>~Nn)?UaJve>^HXzXSvD-t+P9B}n{2{|TI)7TJg01diNIifdHnt'
    ')lO*wyl)83AV}~vMuGUe{WUOODJA}6`^uv;;_T83M@35rP(!0eHklxX1xHP!Ms<^#n6?DC*e'
    '4+kf0=aw*4Hkalau*+E$p+1#mp8)j`50T^jSW(^S4^2^zoVIr4&+BSSWyz&MNSN}sF7k%IdQ'
    '}6=xEMhj^MeFN5FFH-b&RVe1~+aqp)B!ibIDcSbgV{F}pnr>=@0boFGixz>1gSG}va$)!P}@'
    'W~Zm~4v}r$;9Tb?0d>6qjgHyd>BI4Q-ChUf#=Cggkqz0mdR;R=D4_Wwl7|k?NCIEu!O9amvU'
    'GzEC@(rnG5veS7N-F6G4x#;OIc8!*>t4QhB|jrx*@3qzCdDfmApja=QbS?-wVL}Jy!w}^fts'
    'ZrmF8UbciqIC&eO#f%G3)?1!+xB?c<}0q!6OB~?|wNuv;!mBaa6<1xv9iemy;v23N3`e0<>a'
    '*?@m^g48ElS&BnsV@Q&!Qx9LfRffQw^}cr^kj*IPBM&1?D>!46l&w}^CXVZgn~W6qx>)@0X4'
    '^^7utrdja%%Fy((z0zsu$Rb0lvnb~?TnoSMzNJ2GtI{VxzV)V`rBhQg}nZ^*y6`M>1^#BuW('
    '^sKI-Ys#C?U^l3I%X#dM{&V%w7Hqxwd>Z5b+!?im>2Eoqmf`;y^ZAJ?Y9;V?b7FZ)=g)+t7O'
    '&;IHb~B!+U@-aTj?g-t~wFKu&?Jz93y8+vrJWc{`Tr2i<<@Vz}mBk<T2^1EUKdMdhWPgDE+P'
    '|{QXQ-rPMa2YQ^0bF;&BSDN|KBtc|H!q3%UY)i7VmRCPko##HSH<3&u>Fa@SgGt$Z+jkhsK@'
    'z~}72X(NQ%CePmZBnOA{cY$9WrRb7Yhb4-s?v`BTwLn1Z;2P!B#L}Y3kG=>nD=moMjK$e^FZ'
    '$9vPVdFA<wiAj8ygV(d1gAm~JN+T<6A8zu?Bkbys}I7OuF5?{y8sK*=|*tCjfYx-h^+7zZ_c'
    't!s1-<BRm)QySIKElUIJZy?weU9;+tsTrDO;Y9{Wh%jN4r;xAw7YQUul?u&EH_MTP7BP^%5H'
    'H1y1+XO&I~z=>(okAa$Z-hdGnjUDI{y<iMgcd_6Gj<wOvrXBv>haEpc(?w2Q2*MDHSk~B`XO'
    'c<gJ9)aob4h15Itkrfvgy2i1U0Pe2_9Nrq(|NDa3VmI=iavV}5i4Q3Oax~<qdxZQ!F3AoD*j'
    'VTD4O1i`X1`s@^xqnOkU3&1+jRep*CVrE^l@uwBA@70lU0Qa4ezxI#i-2Lr=nKRac%=sC8B-'
    '^Wv1G+n48L}8t%2DUaUTOGR|{mwTk3iQ$>Nk*(%mMeKIlkPP#8ewxiicTo~poq0^X=@6F_y3'
    'MW`w)zg<Lb4h7y0mNw9glNLZ0)R#a}1S_ks>_%joMfTbYyksNX8)dDH0^}20vslR4Mp;_FJ8'
    'I!Iro209R74YA3&@?66JrGI+F9Uz=h&8MAhwfjGoL*sfjHUmiMK5-aayL;@9T!y*Us22GdAQ'
    'oEC1jD2(!PUyu`xjHX>HPdyt5#TB@pc6{TzJP|=!H)IC)C;LQ$G(ecuoq4(6?x#&$Q+CC~Ei'
    'NjP(v)k89aLm>Y6{AT--$$j-uCyMY((M`=NLK6Z&c$p}F>s5`Yi`76clCrzx;?emx4M1R!uT'
    'i2Sk0}p&~n8Kcie)tcbmnPy$bi6!O!Gxlk%kmeB5T9i{-z1)ectKJ>7T?xW8JlYwd>*K&*qe'
    '49SY(A;d@+ECHt%=jT7SF{OE`gtbLhkL?LJl<_3M=96jkVwvCdLOXm2Xj!VyZ)E54vQ=g41z'
    '-WVs=)Wb7H^Z=5XNA|$pDwMTS{mJ^1Nf>tZqIwAiRKJP-%NX0xIyu8{$}5W6vO1{qjt{N5Zl'
    '!(&2J{<&|{@Yo6R)U?jt<{8cHh^e>FfM;j!Z<hMSRj@rSHdKHGL%}lHi;d#qn#UIqk%CT|FL'
    'G{gxOZw8xlT2xf&C+{mPVc3B^org+G~gS!-MQmsOIQG4B$YUbzqSSM*6?@vO_+Nyc+eo$t1T'
    'uBX1jKhu-VAPrOy12v9vQGx{Dni02U}<S`R)6azjCO<eLR@%uhvZ9@i;`W%k&;cDy~sLtU+J'
    '^t(Ncxk7fIKZyvAU%$^^o}H9q_4J;hLa2s^Vu|PM3@3Pb-q%IyKwoDj{1<<Qz@=F0dy;+ea&'
    'oyy&{Fsj7>Vp%R|bt<)ObkDT0`MBZ&Vmi^|mT+<pEO(i4R4<wY!gHT0p}!MSmqyE<*Mw!4dp'
    '2hrnndPMsfe0B4xeZP?}G>a-OCj_)>F1X~*XxHb3Os4KZr13R&Nm8?pT6Gg>WeD0<ow9?O2^'
    ';|XBMG8EX$83{+kHAYN4H$C?Nl6LQ6dIow*kVR}W_(*njqq%gO}?k`%kpfxJc)t{bF>ywv@^'
    'jNH3}w<5LK;qqWR_YSs16+5iQl~>|8SE4a04elt7TL#i5@J8*aVo`HZJoH?aHq%cTDPARX?z'
    'vd>MXye-d7g?t~iumD>oo-{7QkMLQZfEO3|i^mWAI)3#QVj7i%l8VNC=;KlU=W?|+Wy4=bG+'
    '#^9_|mmj!4wZG+T_Bc1T~NF3hCfLP1&gIb&y|sNw6asi~t*Q>6?O7dV)waRVkhvFqvq5_O5|'
    'FanSH*B@@j+4=4JvlrQqa@sJdDzehW&9=@zX_tEB)_8~H?1vX|Sy3*;388TaZFrpX6HXa<>4'
    'if<GV;=Qg9E^|jRHv;gEtuHIw&!MJ3M<QAqmasvSony!`0@{-2TzZ2KiJ$8NA%P?L^PEtjXz'
    'c?>O1w<EujmN1Uz<Ljc3_rr`w1Fbru-1D@J^&594hfpl-Z%T8eN+;=6idUF?P;1Q|I}DFhpz'
    'a>FLysYFpWl`<%x)T$}2A=bm<r~JADV})IX`E}#s*NqDnNmX`{<%W@$GHmD3@ypnuXnY9cyG'
    'D89tR+$O@Pa{Yljj1nX-bNPP;L}rSL41E@A@-b*+tx5w22X{A~a)oQ8n+}<*Fu%;W>+m9w4t'
    '|%ahxg6J^Y8u(#v7ibV*Q-g_X`BwMdBPe(quF&EWWezl20o*U=EQTY|K)z4?<HhgOi@!eiU`'
    '8~9}f#;+csclO^@vewcR~$aAkk^o&6#cNNC~`g9kj1ziYxvn#%%j*f?OI|WB+f5N?8;Oupbr'
    '$E)X7z4L+r*%Mb&L}6^nKMWwVwfiy|NL?0h>1PtZ{n(`aNfvWSFfyX%w_6GCy!=lKzh)djhB'
    'n4vy+YY+Ad`uE&I*k@sl?BkFz<^YvBvF}z>%zMgQI{!=|X1Zl(IYm=xn$OQWjs+JWcq-qoIS'
    'x19l#Rhj^@itto{8rmm1E+OUy<{x7Ooz_6&aesTexVzE<H2?cK*HV&q|MUI<w%TAVpzuf63S'
    'X701|E_k3yfE&jT;-rg(sB9z<nUwq5>wNd=qD1L1e|Fn(bABLUsu>'
)
# END ZDICT V1


def load_zdicts():
    """Dictionaries that decode to their recorded digest; a bad one is left
    out, which only means its clients get encoding 1 instead."""
    zdicts = {}
    try:
        data = zlib.decompress(base64.b85decode(ZDICT_V1_B85))
        if hashlib.sha256(data).hexdigest() == ZDICT_V1_SHA256:
            zdicts[1] = data
        else:
            log.error('Deflate dictionary v1 failed its checksum; not using it')
    except Exception as e:
        log.error(f'Deflate dictionary v1 unavailable: {e}')
    return zdicts


ZDICTS = load_zdicts()


def encode_bin_payload(status, raw, zdict=None):
    """Build a binary-frame payload; returns (payload, encoding). Compresses
    only when that makes the body smaller."""
    encoding, body = BIN_ENC_PLAIN, raw
    candidate = None
    if zdict is not None and len(raw) > ZDICT_MIN_BODY:
        comp = zlib.compressobj(9, zlib.DEFLATED, 15, zdict=zdict)
        candidate, candidate_encoding = comp.compress(raw) + comp.flush(), BIN_ENC_ZDICT
    elif zdict is None and len(raw) > DEFLATE_MIN_BODY:
        comp = zlib.compressobj(9, zlib.DEFLATED, -15)
        candidate, candidate_encoding = comp.compress(raw) + comp.flush(), BIN_ENC_DEFLATE
    if candidate is not None and len(candidate) < len(raw):
        encoding, body = candidate_encoding, candidate
    return bytes([encoding]) + struct.pack('>H', status & 0xFFFF) + body, encoding


def bin_frames(request_id, payload, max_frame):
    """Split a payload into frames of at most `max_frame` bytes. Raises
    ValueError past the u16 chunk count."""
    slice_len = max(1, max_frame - BIN_FRAME_HEADER.size)
    count = max(1, -(-len(payload) // slice_len))
    if count > 0xFFFF:
        raise ValueError(f'{len(payload)}B needs {count} frames')
    rid = request_id & 0xFFFF
    return [
        BIN_FRAME_HEADER.pack(BIN_FRAME_MAGIC, rid, idx, count)
        + payload[idx * slice_len:(idx + 1) * slice_len]
        for idx in range(count)
    ]


# ============================================================
# D-Bus / BlueZ GATT Application
# ============================================================

class InvalidArgsException(dbus.exceptions.DBusException):
    _dbus_error_name = 'org.freedesktop.DBus.Error.InvalidArgs'

class NotSupportedException(dbus.exceptions.DBusException):
    _dbus_error_name = 'org.bluez.Error.NotSupported'

class NotPermittedException(dbus.exceptions.DBusException):
    _dbus_error_name = 'org.bluez.Error.NotPermitted'


class Application(dbus.service.Object):
    """BlueZ GATT Application."""

    def __init__(self, bus):
        self.path = '/'
        self.services = []
        dbus.service.Object.__init__(self, bus, self.path)
        self.add_service(WifiSetupService(bus, 0))
        self.add_service(APIProxyService(bus, 1))

    def get_path(self):
        return dbus.ObjectPath(self.path)

    def add_service(self, service):
        self.services.append(service)

    @dbus.service.method(DBUS_OM_IFACE, out_signature='a{oa{sa{sv}}}')
    def GetManagedObjects(self):
        response = {}
        for service in self.services:
            response[service.get_path()] = service.get_properties()
            chrcs = service.get_characteristics()
            for chrc in chrcs:
                response[chrc.get_path()] = chrc.get_properties()
                descs = chrc.get_descriptors()
                for desc in descs:
                    response[desc.get_path()] = desc.get_properties()
        log.info(f'GetManagedObjects called — returning {len(response)} objects: {list(response.keys())}')
        return response

    def reset_session_state(self):
        """Drop per-connection state when a central disconnects.

        Without this, a write that died mid-JSON poisons the reassembly
        buffer: the NEXT session's first write appends to the stale prefix,
        never parses, and silently discards until the 64KB cap trips. The
        resend cache must also go — request ids restart at 0 per client
        session, so a stale cache entry could replay the wrong response.
        """
        for service in self.services:
            for chrc in service.get_characteristics():
                if isinstance(getattr(chrc, 'write_buffer', None), bytearray) \
                        and chrc.write_buffer:
                    log.info(f'Clearing {len(chrc.write_buffer)}B stale write '
                             f'buffer on {chrc.uuid}')
                if hasattr(chrc, 'write_buffer'):
                    chrc.write_buffer = bytearray()
                if hasattr(chrc, '_resend_cache'):
                    chrc._resend_cache = {}
                    chrc._resend_counts = {}
                if hasattr(chrc, '_cached_networks'):
                    chrc._cached_networks = None
                    chrc._read_blob_data = None


class Service(dbus.service.Object):
    PATH_BASE = '/org/bluez/sentryusb/service'

    def __init__(self, bus, index, uuid, primary):
        self.path = self.PATH_BASE + str(index)
        self.bus = bus
        self.uuid = uuid
        self.primary = primary
        self.characteristics = []
        dbus.service.Object.__init__(self, bus, self.path)

    def get_properties(self):
        return {
            GATT_SERVICE_IFACE: {
                'UUID': dbus.String(self.uuid),
                'Primary': dbus.Boolean(self.primary),
                'Characteristics': dbus.Array(
                    self.get_characteristic_paths(), signature='o')
            }
        }

    def get_path(self):
        return dbus.ObjectPath(self.path)

    def add_characteristic(self, characteristic):
        self.characteristics.append(characteristic)

    def get_characteristic_paths(self):
        return [chrc.get_path() for chrc in self.characteristics]

    def get_characteristics(self):
        return self.characteristics

    @dbus.service.method(DBUS_PROP_IFACE, in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface):
        if interface != GATT_SERVICE_IFACE:
            raise InvalidArgsException()
        return self.get_properties()[GATT_SERVICE_IFACE]


class Characteristic(dbus.service.Object):

    def __init__(self, bus, index, uuid, flags, service):
        self.path = service.path + '/char' + str(index)
        self.bus = bus
        self.uuid = uuid
        self.service = service
        self.flags = flags
        self.descriptors = []
        self.value = []
        self.notifying = False
        dbus.service.Object.__init__(self, bus, self.path)

    def get_properties(self):
        return {
            GATT_CHRC_IFACE: {
                'Service': self.service.get_path(),
                'UUID': dbus.String(self.uuid),
                'Flags': dbus.Array(self.flags, signature='s'),
                'Descriptors': dbus.Array(
                    self.get_descriptor_paths(), signature='o')
            }
        }

    def get_path(self):
        return dbus.ObjectPath(self.path)

    def add_descriptor(self, descriptor):
        self.descriptors.append(descriptor)

    def get_descriptor_paths(self):
        return [desc.get_path() for desc in self.descriptors]

    def get_descriptors(self):
        return self.descriptors

    @dbus.service.method(DBUS_PROP_IFACE, in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface):
        if interface != GATT_CHRC_IFACE:
            raise InvalidArgsException()
        return self.get_properties()[GATT_CHRC_IFACE]

    @dbus.service.method(GATT_CHRC_IFACE, in_signature='a{sv}', out_signature='ay')
    def ReadValue(self, options):
        return self.value

    @dbus.service.method(GATT_CHRC_IFACE, in_signature='aya{sv}')
    def WriteValue(self, value, options):
        pass

    @dbus.service.method(GATT_CHRC_IFACE)
    def StartNotify(self):
        self.notifying = True

    @dbus.service.method(GATT_CHRC_IFACE)
    def StopNotify(self):
        self.notifying = False

    @dbus.service.signal(DBUS_PROP_IFACE, signature='sa{sv}as')
    def PropertiesChanged(self, interface, changed, invalidated):
        pass

    def send_notification(self, value):
        if not self.notifying:
            return
        self.value = value
        self.PropertiesChanged(
            GATT_CHRC_IFACE, {'Value': value}, [])


# ============================================================
# WiFi Setup Service
# ============================================================

class WifiSetupService(Service):
    def __init__(self, bus, index):
        Service.__init__(self, bus, index, WIFI_SERVICE_UUID, True)
        self.add_characteristic(WifiScanCharacteristic(bus, 0, self))
        self.add_characteristic(WifiConfigCharacteristic(bus, 1, self))
        self.add_characteristic(WifiStatusCharacteristic(bus, 2, self))
        self.add_characteristic(DeviceInfoCharacteristic(bus, 3, self))
        self.add_characteristic(AuthCharacteristic(bus, 4, self))


class WifiScanCharacteristic(Characteristic):
    """Returns JSON array of visible WiFi networks.

    ReadValue triggers an async scan and returns {"scanning": true}.
    When scan completes, a small {"wifi_results": true, "count": N}
    notification is sent (fits within any BLE MTU).  The client then
    does a second ReadValue to fetch the full cached results.

    BlueZ handles the ATT Read Blob procedure automatically — when the
    response exceeds the negotiated MTU, it issues follow-up reads with
    increasing offsets.  We keep the serialized bytes in _read_blob_data
    so subsequent calls with offset > 0 return the correct slice.
    This works reliably across all boards regardless of BLE hardware.
    """

    def __init__(self, bus, index, service):
        Characteristic.__init__(self, bus, index, WIFI_SCAN_UUID,
                                ['read', 'notify'], service)
        self._cached_networks = None
        self._scanning = False
        self._read_blob_data = None  # bytes kept for Read Blob continuation

    def ReadValue(self, options):
        offset = int(options.get('offset', 0))

        # Auth gate BEFORE the Read Blob continuation: the continuation
        # used to be served unauthenticated, so any BLE peer could read
        # the tail of a cached scan another (authenticated) client had
        # triggered. Low-sensitivity data (nearby SSIDs), but there's no
        # reason to leak it — the legitimate continuation reader is the
        # same authenticated device that did the offset=0 read.
        if not is_authenticated(options):
            data = json.dumps({'error': 'not_authenticated'}).encode()
            return dbus.Array([dbus.Byte(b) for b in data], signature='y')

        # Read Blob continuation — return remaining bytes from previous read
        if offset > 0 and self._read_blob_data is not None:
            log.debug(f'WiFi scan Read Blob offset={offset}/{len(self._read_blob_data)}')
            return dbus.Array(
                [dbus.Byte(b) for b in self._read_blob_data[offset:]],
                signature='y')

        # If cached results exist from a completed scan, return them
        if self._cached_networks is not None:
            networks = self._cached_networks
            self._cached_networks = None
            data = json.dumps(networks).encode()
            # Keep serialized bytes for Read Blob continuation
            self._read_blob_data = data
            log.info(f'WiFi scan: returning {len(networks)} cached networks ({len(data)} bytes)')
            return dbus.Array([dbus.Byte(b) for b in data], signature='y')

        # No cached results — trigger async scan (if not already running)
        if not self._scanning:
            self._scanning = True
            log.info('WiFi scan requested — scanning async, will notify when ready')
            # Worker thread, NOT the GLib main loop: scan_wifi_networks
            # blocks 6-15s (nmcli rescan + settle sleep + list), and on the
            # main loop that stalls every GATT read/write/notify for the
            # whole daemon. Same pattern as the API proxy's do_request.
            threading.Thread(target=self._scan_worker, daemon=True).start()

        data = json.dumps({'scanning': True}).encode()
        self._read_blob_data = None  # No blob data for short responses
        return dbus.Array([dbus.Byte(b) for b in data], signature='y')

    def _scan_worker(self):
        """Blocking scan in a worker thread, then publish on the main loop.

        D-Bus signal emission (send_notification) must happen on the GLib
        main context, so the worker hands results to _publish_scan via
        idle_add and does no D-Bus work itself.
        """
        networks = scan_wifi_networks()
        GLib.idle_add(self._publish_scan, networks)

    def _publish_scan(self, networks):
        """Cache results and deliver via two parallel paths.

        Path 1 (Read Blob): Cache results and send a "ready" notification.
                The client reads the characteristic; BlueZ handles ATT Read Blob
                to transfer data larger than the MTU.  Works on Pi 5, Pi Zero 2 W.
        Path 2 (Chunked notifications): Also send the data as chunked
                notifications, as fallback for boards where BlueZ does not
                handle Read Blob correctly (e.g. Pi 4B).
        The client accepts whichever path delivers complete data first.
        """
        self._scanning = False

        data_str = json.dumps(networks)
        total_bytes = len(data_str.encode())
        log.info(f'WiFi scan complete: {len(networks)} networks ({total_bytes} bytes)')

        # --- Path 1: Cache for Read Blob ---
        self._cached_networks = networks
        self._read_blob_data = None  # will be set on next ReadValue

        # Send "ready" notification with total byte count so client can
        # detect truncation if Read Blob fails.
        ready_msg = json.dumps({
            'wifi_results': True,
            'count': len(networks),
            'total_bytes': total_bytes,
        }).encode()
        def send_ready():
            self.send_notification(
                dbus.Array([dbus.Byte(b) for b in ready_msg], signature='y'))
            return False
        GLib.idle_add(send_ready)

        # --- Path 2: Chunked notifications as fallback ---
        # Use a conservative chunk size that fits in any MTU (min BLE MTU is 23,
        # but iOS typically negotiates >= 185).  We use 180 bytes of data per
        # chunk — after JSON wrapping this stays well under 250 bytes.
        CHUNK_DATA_SIZE = 180
        chunks = []
        remaining = data_str
        while remaining:
            chunks.append(remaining[:CHUNK_DATA_SIZE])
            remaining = remaining[CHUNK_DATA_SIZE:]

        total = len(chunks)
        log.info(f'WiFi scan: also sending {total} notification chunks as fallback')
        for idx, chunk_data in enumerate(chunks):
            chunk_msg = json.dumps({
                'wifi_chunks': True,
                'chunks': total,
                'chunk': idx,
                'data': chunk_data,
            }).encode()
            def send_chunk(msg=chunk_msg):
                self.send_notification(
                    dbus.Array([dbus.Byte(b) for b in msg], signature='y'))
                return False
            # 500ms head start for Read Blob, then 25ms stagger — the
            # client takes whichever path completes first.
            GLib.timeout_add(500 + 25 * idx, send_chunk)

        return False  # Don't repeat the timeout


class WifiConfigCharacteristic(Characteristic):
    """Receives WiFi credentials as JSON {ssid, password, hostname?}."""

    def __init__(self, bus, index, service):
        Characteristic.__init__(self, bus, index, WIFI_CONFIG_UUID,
                                ['write'], service)
        self.write_buffer = bytearray()

    def WriteValue(self, value, options):
        self.write_buffer.extend(bytes(value))
        # Try to parse as JSON — if incomplete, wait for more chunks
        try:
            config = json.loads(self.write_buffer.decode())
            self.write_buffer = bytearray()
        except (json.JSONDecodeError, UnicodeDecodeError):
            if len(self.write_buffer) > MAX_WRITE_BUFFER:
                log.warning('WiFi config buffer exceeded cap — discarding')
                self.write_buffer = bytearray()
            return

        # Find the WifiStatusCharacteristic to send notifications
        status_chrc = None
        for chrc in self.service.get_characteristics():
            if chrc.uuid == WIFI_STATUS_UUID:
                status_chrc = chrc
                break

        def notify_status(payload):
            if not status_chrc:
                return
            status_data = json.dumps(payload).encode()
            status_chrc.send_notification(
                dbus.Array([dbus.Byte(b) for b in status_data], signature='y'))

        # Every rejection MUST notify a status — a silent return leaves the
        # client's "Configuring WiFi..." spinner running until its timeout.
        if not is_authenticated(options):
            log.warning('WiFi config rejected: not authenticated')
            notify_status({'connected': False, 'ip': '',
                           'error': 'not_authenticated'})
            return

        ssid = config.get('ssid', '')
        password = config.get('password', '')
        hostname = config.get('hostname')

        # Open networks have no password — ssid alone is a valid config.
        if not ssid:
            log.warning('WiFi config missing ssid')
            notify_status({'connected': False, 'ip': '',
                           'error': 'missing_ssid'})
            return

        log.info(f'Configuring WiFi: ssid={ssid}, hostname={hostname}')

        # Send "connecting" status
        notify_status({'connected': False, 'ip': '', 'error': ''})

        # Worker thread, NOT the GLib main loop: configure_wifi blocks up to
        # ~45s (nmcli connect 30s + 15x1s IP wait), which would stall every
        # GATT operation for the whole daemon if run via GLib.timeout_add.
        # The result notification hops back to the main context via idle_add
        # (D-Bus emission is not thread-safe).
        def do_configure():
            result = configure_wifi(ssid, password, hostname)
            GLib.idle_add(lambda: (notify_status(result), False)[-1])

        threading.Thread(target=do_configure, daemon=True).start()


class WifiStatusCharacteristic(Characteristic):
    """Notifies WiFi connection result {connected, ip, error}."""

    def __init__(self, bus, index, service):
        Characteristic.__init__(self, bus, index, WIFI_STATUS_UUID,
                                ['read', 'notify'], service)

    def ReadValue(self, options):
        status = {'connected': False, 'ip': '', 'error': ''}
        try:
            ip_output = subprocess.check_output(
                ['ip', '-4', 'addr', 'show', 'wlan0'], text=True, timeout=3)
            for line in ip_output.split('\n'):
                if 'inet ' in line:
                    ip = line.strip().split(' ')[1].split('/')[0]
                    status['connected'] = True
                    status['ip'] = ip
                    break
        except Exception:
            pass
        data = json.dumps(status).encode()
        return dbus.Array([dbus.Byte(b) for b in data], signature='y')


class DeviceInfoCharacteristic(Characteristic):
    """Returns device info: hostname, version, setup_finished, device_suffix."""

    def __init__(self, bus, index, service):
        Characteristic.__init__(self, bus, index, DEVICE_INFO_UUID,
                                ['read'], service)

    def ReadValue(self, options):
        info = {
            'hostname': get_hostname(),
            'version': get_version(),
            'setup_finished': is_setup_finished(),
            'device_suffix': get_device_suffix(),
        }
        data = json.dumps(info).encode()
        return dbus.Array([dbus.Byte(b) for b in data], signature='y')


class AuthCharacteristic(Characteristic):
    """BLE authentication. Read returns {claimed, authenticated,
    web_auth_required}. Write accepts {action: 'set_pin'|'authenticate',
    pin: '...'}; set_pin also needs {username, password} (the web login)
    when web_auth_required."""

    def __init__(self, bus, index, service):
        Characteristic.__init__(self, bus, index, AUTH_UUID,
                                ['read', 'write', 'notify'], service)
        self.write_buffer = bytearray()

    def ReadValue(self, options):
        creds = load_web_credentials()
        info = {
            'claimed': is_claimed(),
            'authenticated': is_authenticated(options),
            # An unreadable config reads as required: the app asks for the
            # login, and set_pin then fails closed on the Pi.
            'web_auth_required': creds is None or web_auth_required(creds),
        }
        data = json.dumps(info).encode()
        return dbus.Array([dbus.Byte(b) for b in data], signature='y')

    def WriteValue(self, value, options):
        self.write_buffer.extend(bytes(value))
        try:
            msg = json.loads(self.write_buffer.decode())
            self.write_buffer = bytearray()
        except (json.JSONDecodeError, UnicodeDecodeError):
            if len(self.write_buffer) > MAX_WRITE_BUFFER:
                log.warning('Auth buffer exceeded cap — discarding')
                self.write_buffer = bytearray()
            return

        action = msg.get('action', '')
        pin = msg.get('pin', '')

        if action == 'set_pin':
            device = str(options.get('device', ''))
            if is_claimed():
                result = {'success': False, 'error': 'already_claimed'}
                log.warning('set_pin rejected: device already claimed')
            elif not device:
                # Can't rate-limit or authenticate a peer BlueZ didn't name.
                result = {'success': False, 'error': 'unknown_peer'}
            elif auth_rate_limited(device):
                result = {'success': False, 'error': 'too_many_attempts'}
                log.warning(f'set_pin blocked: too many attempts from {device}')
            elif not isinstance(pin, str) or len(pin) < 4 or len(pin) > 6:
                result = {'success': False, 'error': 'pin_must_be_4_to_6_digits'}
            else:
                result = self.claim(pin, msg, device, options)
        elif action == 'authenticate':
            device = options.get('device', '')
            if not is_claimed():
                result = {'success': False, 'error': 'not_claimed'}
            elif auth_rate_limited(str(device)):
                result = {'success': False, 'error': 'too_many_attempts'}
                log.warning(f'Authentication blocked: too many attempts from {device}')
            elif check_pin(pin):
                mark_authenticated(options)
                result = {'success': True}
            else:
                record_auth_failure(str(device))
                result = {'success': False, 'error': 'wrong_pin'}
                log.warning('Authentication failed: wrong pin')
        else:
            result = {'success': False, 'error': 'unknown_action'}

        data = json.dumps(result).encode()
        self.send_notification(
            dbus.Array([dbus.Byte(b) for b in data], signature='y'))

    def claim(self, pin, msg, device, options):
        """Claim an unclaimed Pi. With web login enabled the claimer must
        prove it, since BLE API requests skip the web server's own login
        check. Wrong logins count toward the same per-peer lockout as
        wrong PINs."""
        creds = load_web_credentials()
        if creds is None:
            log.warning('set_pin rejected: config unreadable')
            return {'success': False, 'error': 'web_login_unavailable'}
        if web_auth_required(creds):
            username = msg.get('username')
            password = msg.get('password')
            if not (isinstance(username, str) and isinstance(password, str)
                    and username and password):
                return {'success': False, 'error': 'web_login_required'}
            if not check_web_credentials(creds, username, password):
                record_auth_failure(device)
                log.warning('set_pin rejected: wrong web login')
                return {'success': False, 'error': 'wrong_web_login'}
        try:
            save_pin(pin, creds)
            mark_authenticated(options)
            return {'success': True}
        except Exception as e:
            log.error(f'Failed to save PIN: {e}')
            return {'success': False, 'error': 'save_failed'}


# ============================================================
# API Proxy Service
# ============================================================

class APIProxyService(Service):
    def __init__(self, bus, index):
        Service.__init__(self, bus, index, API_SERVICE_UUID, True)
        self.response_chrc = APIResponseCharacteristic(bus, 1, self)
        self.add_characteristic(APIRequestCharacteristic(bus, 0, self, self.response_chrc))
        self.add_characteristic(self.response_chrc)


class APIRequestCharacteristic(Characteristic):
    """Receives API requests as JSON {id, method, path, body?}.
    Forwards to local Go API and sends response via APIResponseCharacteristic."""

    # Pacing between chunk notifications: a small safety gap for BlueZ's TX
    # queue. Boards that drop at this rate are covered by the client's
    # {"resend": id} recovery below, not by slower pacing for everyone.
    CHUNK_STAGGER_MS = 20
    # How many recently-completed responses to keep for resend, per daemon.
    # Requests are serialized on the client, so 4 is already generous.
    RESEND_CACHE_SIZE = 4
    RESEND_MAX_PER_ID = 2

    def __init__(self, bus, index, service, response_chrc):
        Characteristic.__init__(self, bus, index, API_REQUEST_UUID,
                                ['write'], service)
        self.response_chrc = response_chrc
        self.write_buffer = bytearray()
        self._client_mtu = 185  # conservative default; updated from WriteValue options
        # id -> list of ready-to-send chunk byte strings, for {"resend": id}.
        # Insertion-ordered; oldest evicted past RESEND_CACHE_SIZE.
        self._resend_cache = {}
        self._resend_counts = {}

    def WriteValue(self, value, options):
        # Capture negotiated MTU from BlueZ for response chunking
        if 'mtu' in options:
            self._client_mtu = int(options['mtu'])
        self.write_buffer.extend(bytes(value))
        try:
            request = json.loads(self.write_buffer.decode())
            self.write_buffer = bytearray()
        except (json.JSONDecodeError, UnicodeDecodeError):
            if len(self.write_buffer) > MAX_WRITE_BUFFER:
                log.warning('API request buffer exceeded cap — discarding')
                self.write_buffer = bytearray()
            return

        if not is_authenticated(options):
            request_id = request.get('id', 0)
            err_response = json.dumps({'id': request_id, 'status': 403, 'body': {'error': 'not_authenticated'}}).encode()
            self.response_chrc.send_notification(
                dbus.Array([dbus.Byte(b) for b in err_response], signature='y'))
            return

        # Recovery path: a dropped notification leaves the client with an
        # incomplete chunk set. Rather than a per-chunk NACK protocol, the
        # client asks for the whole response again and we replay the cached
        # frames. Bounded per id so chronic RF loss can't loop forever.
        if 'resend' in request:
            self._handle_resend(request.get('resend'))
            return

        request_id = request.get('id', 0)
        method = request.get('method', 'GET')
        path = request.get('path', '/status')
        body = request.get('body')
        # Client opts into compressed responses. At phone MTU (~185) the
        # chunk count is the entire bill; deflating repetitive JSON cuts
        # it 8-15x. Clients that never send the flag get plain bodies.
        wants_gz = bool(request.get('gz'))
        # Binary frames (see bin_frames); "zd" names the preset dictionary
        # the app bundles. Without "bin" replies are exactly as before.
        wants_bin = bool(request.get('bin'))
        try:
            zdict = ZDICTS.get(int(request.get('zd') or 0))
        except (TypeError, ValueError):
            zdict = None

        log.info(f'API proxy: {method} {path} (id={request_id})')

        def do_request():
            t0 = time.monotonic()
            result = proxy_api_request(method, path, body)
            api_ms = int((time.monotonic() - t0) * 1000)
            # ATT notification overhead is 3 bytes.
            max_msg = self._client_mtu - 8
            if wants_bin:
                frames, size_note = self._bin_frames(request_id, result, zdict, max_msg)
            else:
                frames, size_note = self._json_frames(request_id, result, wants_gz, max_msg)

            # Per-request transfer economics: payload size, negotiated MTU,
            # frame count, local API time, and the pacing floor of the BLE
            # transfer. journalctl on these lines shows exactly where a
            # slow phone session spends its time.
            log.info(
                f'API proxy: {method} {path} id={request_id} -> '
                f"{result['status']} {size_note} "
                f'mtu={self._client_mtu} frames={len(frames)} '
                f'api={api_ms}ms xfer_floor={len(frames) * self.CHUNK_STAGGER_MS}ms'
            )

            # Cache + schedule on the main context (D-Bus emission and the
            # cache dict must not be touched from this worker thread).
            GLib.idle_add(self._store_and_send, request_id, frames)

        # Run the blocking HTTP proxy call in a background thread
        # so the GLib main loop stays responsive for BLE operations
        threading.Thread(target=do_request, daemon=True).start()

    def _bin_frames(self, request_id, result, zdict, max_msg):
        """Binary frames for one reply (worker thread: compression here keeps
        zlib off the GLib loop)."""
        raw = result.get('raw', b'')
        payload, encoding = encode_bin_payload(result['status'], raw, zdict)
        try:
            rid = int(request_id)
        except (TypeError, ValueError):
            rid = 0
        try:
            frames = bin_frames(rid, payload, max_msg)
        except ValueError as e:
            log.error(f'API proxy: id={request_id} reply too large for BLE: {e}')
            payload, encoding = encode_bin_payload(
                502, b'{"error":"Response too large for Bluetooth"}')
            frames = bin_frames(rid, payload, max_msg)
        return frames, f'{len(raw)}B enc={encoding} sent={len(payload) - 3}B'

    def _json_frames(self, request_id, result, wants_gz, max_msg):
        """JSON envelope frames: the reply format for clients without "bin"."""
        response = {
            'id': request_id,
            'status': result['status'],
            'body': result['body'],
        }
        # Compress the body alone (not the envelope) as raw DEFLATE —
        # wbits=-15 matches Apple's COMPRESSION_ZLIB so the app can
        # decode with NSData.decompressed(using: .zlib). Worker thread
        # only; zlib on the GLib loop would stall GATT.
        if wants_gz:
            body_bytes = json.dumps(result['body']).encode()
            if len(body_bytes) > 512:
                comp = zlib.compressobj(6, zlib.DEFLATED, -15)
                deflated = comp.compress(body_bytes) + comp.flush()
                response = {
                    'id': request_id,
                    'status': result['status'],
                    'gz': True,
                    'body_gz': base64.b64encode(deflated).decode('ascii'),
                }
        response_json = json.dumps(response).encode()

        # Send response, chunking if it exceeds the negotiated BLE MTU.
        if len(response_json) <= max_msg:
            frames = [response_json]
        else:
            # Binary-search split: find largest data slices whose
            # JSON-wrapped chunk messages fit within max_msg.
            remaining = response_json.decode('utf-8', errors='replace')
            chunks = []
            while remaining:
                test_msg = json.dumps({'id': request_id, 'chunks': 0, 'chunk': 0, 'data': remaining})
                if len(test_msg.encode()) <= max_msg:
                    chunks.append(remaining)
                    break
                lo, hi = 1, len(remaining)
                while lo < hi:
                    mid = (lo + hi + 1) // 2
                    test_msg = json.dumps({'id': request_id, 'chunks': 0, 'chunk': 0, 'data': remaining[:mid]})
                    if len(test_msg.encode()) <= max_msg:
                        lo = mid
                    else:
                        hi = mid - 1
                chunks.append(remaining[:lo])
                remaining = remaining[lo:]
            total = len(chunks)
            frames = [
                json.dumps({
                    'id': request_id,
                    'chunks': total,
                    'chunk': idx,
                    'data': chunk_data,
                }).encode()
                for idx, chunk_data in enumerate(chunks)
            ]

        return frames, f'{len(response_json)}B'

    def _store_and_send(self, request_id, frames):
        """Main-context only: cache the frames for resend, then send them."""
        self._resend_cache[request_id] = frames
        self._resend_counts.pop(request_id, None)
        while len(self._resend_cache) > self.RESEND_CACHE_SIZE:
            oldest = next(iter(self._resend_cache))
            self._resend_cache.pop(oldest, None)
            self._resend_counts.pop(oldest, None)
        self._send_frames(frames)
        return False

    def _send_frames(self, frames):
        for idx, frame in enumerate(frames):
            def send_one(msg=frame):
                self.response_chrc.send_notification(
                    dbus.Array([dbus.Byte(b) for b in msg], signature='y'))
                return False
            if idx == 0:
                GLib.idle_add(send_one)
            else:
                GLib.timeout_add(self.CHUNK_STAGGER_MS * idx, send_one)

    def _handle_resend(self, request_id):
        frames = self._resend_cache.get(request_id)
        if frames is None:
            # Unknown id (evicted, or pre-resend daemon restart) — nothing
            # to replay; the client falls back to its own request retry.
            log.warning(f'API proxy: resend requested for unknown id={request_id}')
            return
        count = self._resend_counts.get(request_id, 0)
        if count >= self.RESEND_MAX_PER_ID:
            log.warning(f'API proxy: resend budget exhausted for id={request_id}')
            return
        self._resend_counts[request_id] = count + 1
        log.info(f'API proxy: resending {len(frames)} frames for id={request_id} '
                 f'(attempt {count + 1}/{self.RESEND_MAX_PER_ID})')
        self._send_frames(frames)


class APIResponseCharacteristic(Characteristic):
    """Sends API responses as notifications."""

    def __init__(self, bus, index, service):
        Characteristic.__init__(self, bus, index, API_RESPONSE_UUID,
                                ['notify'], service)


# ============================================================
# BLE Advertisement
# ============================================================

class Advertisement(dbus.service.Object):
    PATH_BASE = '/org/bluez/sentryusb/advertisement'

    def __init__(self, bus, index, advertising_type, ad_manager,
                 service_manager=None, app=None, local_name=None):
        self.path = self.PATH_BASE + str(index)
        self.bus = bus
        self.ad_type = advertising_type
        self.ad_manager = ad_manager
        self.service_manager = service_manager
        self.app = app
        self.local_name = local_name
        # Only advertise primary service UUID.
        # A 31-byte LE advertisement payload cannot fit two 128-bit UUIDs
        # (2+16+16=34 bytes) plus a local name and flags — doing so causes
        # BlueZ / the HCI controller to return "Invalid Parameters (0x0d)".
        # The iOS app scans by WIFI_SERVICE_UUID only, so one UUID is enough.
        # The LocalName is placed in the scan response by BlueZ automatically.
        self.service_uuids = [WIFI_SERVICE_UUID]
        # Dedup guard: True while a _reregister is scheduled or running its
        # retry chain, so the Release path and the disconnect-poke path
        # can't stack parallel retry chains.
        self._reregister_pending = False
        dbus.service.Object.__init__(self, bus, self.path)

    def get_properties(self):
        props = {
            'Type': self.ad_type,
            'ServiceUUIDs': dbus.Array(self.service_uuids, signature='s'),
            # Without these BlueZ leaves the controller's default interval
            # (commonly ~1.28s). iOS/macOS duty-cycle their background
            # scans, so a slow interval can delay discovery by 30-60s.
            # The raw-HCI helper advertises at 100ms; match it here.
            # Values are milliseconds (BlueZ range 20ms-10.24s); ignored
            # harmlessly by BlueZ versions predating the property.
            'MinInterval': dbus.UInt32(100),
            'MaxInterval': dbus.UInt32(150),
        }
        if self.local_name:
            props['LocalName'] = dbus.String(self.local_name)
        properties = {
            LE_ADVERTISEMENT_IFACE: props
        }
        return properties

    def get_path(self):
        return dbus.ObjectPath(self.path)

    @dbus.service.method(DBUS_PROP_IFACE, in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface):
        if interface != LE_ADVERTISEMENT_IFACE:
            raise InvalidArgsException()
        return self.get_properties()[LE_ADVERTISEMENT_IFACE]

    @dbus.service.method(LE_ADVERTISEMENT_IFACE, in_signature='', out_signature='')
    def Release(self):
        log.info(f'Advertisement released: {self.path}')
        # BlueZ released the advertisement (happens after a connection or internal
        # timeout).  Schedule a re-registration so the Pi stays discoverable.
        self.ensure_registered(delay_ms=2000)

    def ensure_registered(self, delay_ms=1500):
        """Schedule a re-registration unless one is already in flight.

        Called from Release AND from the central-disconnect signal. The
        disconnect poke matters: BlueZ does not reliably call Release when
        the adapter's internal reset drops the advert after an iOS
        disconnect, and Release-path retries that start inside the reset
        window all fail and back off — leaving the Pi undiscoverable for
        minutes. Poking on disconnect starts a fresh chain the moment the
        peripheral slot frees.
        """
        if self._reregister_pending:
            return
        self._reregister_pending = True
        GLib.timeout_add(delay_ms, self._reregister)

    def _reregister(self, retry_count=0, deferrals=0):
        max_retries = 8
        # Defer while a central connect is in flight (no retry consumed) —
        # but only up to 20s. The car-side stack (keep-awake/telemetry)
        # refreshes the connecting flag on every dial, so an uncapped
        # deferral leaves the Pi undiscoverable to phones for as long as
        # the car link churns (27s observed at boot). Registering during
        # the chip race at worst errors and lands in the retry chain —
        # strictly better than staying dark.
        if connect_in_flight() and deferrals < 20:
            if deferrals == 0:
                log.info('Re-registration deferred: central connect in flight')
            GLib.timeout_add(1000, self._reregister, retry_count, deferrals + 1)
            return False
        if deferrals >= 20:
            log.warning('Central connect still in flight after 20s — registering advertisement anyway')
        log.info(f'Re-registering advertisement... (attempt {retry_count + 1})')

        def on_success():
            log.info('Advertisement registered')
            self._reregister_pending = False
            if not (self.service_manager and self.app):
                return
            # Always attempt GATT re-registration after advertisement Release.
            # The adapter internally resets on every iOS connect/disconnect
            # (visible as "Destroy Adv Monitor Manager" in bluetoothd logs),
            # silently dropping all GATT applications with no signal to the
            # daemon.  The reset can be fast enough (~1s) that the first
            # advertisement re-registration attempt succeeds without errors,
            # so we cannot rely on error detection to know GATT was dropped.
            # Re-registering unconditionally is safe: BlueZ returns AlreadyExists
            # if GATT is still registered (no disruption), and re-registers
            # cleanly if it was dropped.
            def on_gatt_ok():
                log.info('GATT application re-registered')
            def on_gatt_err(error):
                if 'AlreadyExists' in str(error):
                    pass  # GATT was still registered — no action needed
                else:
                    log.error(f'Failed to re-register GATT after advertisement release: {error}')
            self.service_manager.RegisterApplication(
                self.app.get_path(), {},
                reply_handler=on_gatt_ok,
                error_handler=on_gatt_err)

        def on_reregister_error(error):
            # A half-registered advert answers AlreadyExists — we ARE advertising.
            if 'AlreadyExists' in str(error):
                log.info('Advertisement already registered — treating as success')
                on_success()
                return
            if retry_count < max_retries:
                # Backoff capped at 10s: the failure mode is the adapter's
                # post-disconnect reset window (a few seconds), not load.
                delay = min(2000 * (2 ** retry_count), 10000)
                log.warning(f'Advertisement re-registration failed (attempt {retry_count + 1}/{max_retries + 1}): {error} — retrying in {delay}ms')
                GLib.timeout_add(delay, self._reregister, retry_count + 1)
            else:
                # Keep retrying at 60s — never leave the board undiscoverable
                # while the daemon lives.
                if retry_count == max_retries:
                    log.error(f'Advertisement re-registration failed after {max_retries + 1} attempts: {error} — retrying every 60s until it lands')
                else:
                    log.info(f'Advertisement re-registration still failing: {error} — next retry in 60s')
                GLib.timeout_add(60000, self._reregister, retry_count + 1)

        self.ad_manager.RegisterAdvertisement(
            self.get_path(), {},
            reply_handler=on_success,
            error_handler=on_reregister_error)
        return False  # don't repeat


# ============================================================
# Main
# ============================================================

def read_ble_adapter_from_config():
    """Read BLE_ADAPTER from /root/sentryusb.conf.

    Returns the value (e.g. 'hci1') or None if unset / file unreadable.
    The Rust telemetry sampler reads the same key from the same file,
    so swapping the adapter in settings affects both processes.
    """
    try:
        with open('/root/sentryusb.conf') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#'):
                    continue
                key, _, value = line.partition('=')
                if key.strip() == 'BLE_ADAPTER':
                    # Strip only ASCII whitespace to match the shell's C-locale
                    # [[:space:]]; a unicode space (e.g. NBSP) then survives,
                    # fails the hci/digit test, and falls to the hci0 default.
                    _ws = ' \t\n\r\f\v'
                    val = value.strip(_ws).strip('"').strip("'").strip(_ws)
                    # ASCII-only so a unicode digit can't diverge the two.
                    if val[:3] == 'hci' and val[3:].isascii() and val[3:].isdigit():
                        return val
                    if val.isascii() and val.isdigit():
                        return 'hci' + val
                    return None
    except (IOError, OSError):
        pass
    return None


def find_adapter(bus, preferred_hci=None, allow_fallback=True):
    """Find an LE-capable adapter. With preferred_hci set: return it if present;
    else allow_fallback=True uses the first LE adapter (dongle unplugged, don't
    crash), allow_fallback=False returns None so the caller waits for it. The
    wait avoids splitting GATT from the raw-HCI helper (which pins the configured
    adapter) across radios.
    """
    remote_om = dbus.Interface(
        bus.get_object(BLUEZ_SERVICE, '/'), DBUS_OM_IFACE)
    objects = remote_om.GetManagedObjects()
    le_paths = [
        path for path, interfaces in objects.items()
        if LE_ADVERTISING_MANAGER_IFACE in interfaces
    ]
    if preferred_hci:
        wanted = f'/org/bluez/{preferred_hci}'
        if wanted in le_paths:
            return wanted
        if not allow_fallback:
            return None
        log.warning(
            f'Preferred BLE adapter {preferred_hci} not found among '
            f'{[p.rsplit("/", 1)[-1] for p in le_paths]} — falling back'
        )
        return le_paths[0] if le_paths else None
    # No preference (unset or unparseable -> None): prefer hci0 deterministically
    # so it matches the shell helper's hci0 default; a garbage config on a
    # multi-radio board can't pin GATT to a different radio than the helper.
    if not le_paths:
        return None
    return '/org/bluez/hci0' if '/org/bluez/hci0' in le_paths else le_paths[0]


def wait_for_adapter(bus, preferred_hci=None, timeout_s=15, poll_interval_s=0.2):
    """Wait for BlueZ to expose an LE adapter, polling up to `timeout_s`.

    Absorbs both BlueZ-readiness waits internally so the unit doesn't have
    to block boot in ExecStartPre: a DBusException means org.bluez isn't on
    the bus yet (BlueZ still starting — ~6s on RK3399), and an empty result
    means the bus name is claimed but the adapter object isn't enumerated
    yet (a race seen on slow boots, busy SD cards, or service restarts after
    archiveloop's awake_stop / OOM kill). Both just keep the poll going.

    First-principle fix: wait for the dependency we actually need (the LE
    adapter object), not just the bus name. Polling once every 200ms for ~5
    iterations is effectively free and simpler than D-Bus InterfacesAdded
    signal subscription (which has its own race when the adapter already
    exists at subscribe time).
    """
    deadline = time.time() + timeout_s
    last_log = 0.0
    while time.time() < deadline:
        try:
            # Wait for the configured adapter (no fallback) so a late-enumerating
            # dongle is used, not hci0.
            path = find_adapter(bus, preferred_hci=preferred_hci, allow_fallback=False)
        except dbus.exceptions.DBusException:
            # org.bluez not on the bus yet — BlueZ still coming up.
            path = None
        if path:
            return path
        if time.time() - last_log >= 1.0:
            remaining = int(deadline - time.time())
            log.info(f'Waiting for BlueZ adapter... ({remaining}s remaining)')
            last_log = time.time()
        time.sleep(poll_interval_s)
    # Timed out: return None (main exits -> systemd re-waits) rather than use a
    # different adapter than configured. Onboard returned inside the loop already.
    return None

def ble_adv_mode():
    """'native' or 'helper' — who owns advertising. Written per boot by
    select-ble-adv-mode.sh; absent marker => helper (fail-safe)."""
    try:
        with open('/run/sentryusb/ble-adv-mode') as f:
            return 'native' if f.read().strip() == 'native' else 'helper'
    except Exception:
        return 'helper'


def enable_controller_advertising(adapter_path, advertise=True):
    """Set connectable + bondable (+ advertising if advertise=True) via btmgmt.
    advertise=False leaves the global 'advertising' flag OFF so a D-Bus adv or
    the raw-HCI helper is the sole advertiser.

    Kernel mgmt flags persist OFF after some restart paths (crash, manual
    restart, bond-dir reset). On Broadcom (BCM4345, BCM43436) the calls
    usually succeed first try. On AIC8800 (Radxa Zero 3W, OrangePi H618
    daughterboards) the kernel mgmt socket itself stays wedged for ~30-40s
    after boot while the chip firmware completes its handshake — every
    `btmgmt` call times out during that window. With the flags OFF the
    controller advertises only at PHY level but refuses incoming connections
    (Android sees GATT_CONN_TERMINATE_PEER_USER status=22 → "Connection
    rejected" in mobile pair flows).

    Strategy: first PROBE the mgmt socket by polling `btmgmt info` until it
    returns in < 1s (= socket responsive). This survives the AIC8800 dead
    zone without doing wasted set-commands that would just time out. Then
    issue connectable / bondable / advertising as fast follow-ups, verifying
    each via `btmgmt info` afterwards. Best-effort — daemon proceeds even
    on failure (logged at WARN).
    """
    hci = adapter_path.rsplit('/', 1)[-1]  # /org/bluez/hci0 -> hci0
    idx = hci[3:] if hci.startswith('hci') else ''
    if not idx.isdigit():
        log.warning(f'enable_controller_advertising: unrecognized adapter path {adapter_path}')
        return

    base_cmd = ['btmgmt', '--index', idx]
    required = ('connectable', 'bondable', 'advertising') if advertise \
        else ('connectable', 'bondable')

    def current_flags(timeout=3):
        try:
            # stdin=PIPE (closed immediately) is REQUIRED: under systemd the
            # service stdin is /dev/null, and btmgmt blocks forever reading it
            # even for a one-shot 'info' (busy-loops on /dev/null instead of
            # seeing EOF). A closed pipe gives an immediate EOF and btmgmt
            # returns in ~10ms. This was the real AIC8800 cold-start bug —
            # every btmgmt call timed out, so flags never got set.
            r = subprocess.run(base_cmd + ['info'], timeout=timeout,
                               capture_output=True, check=False, text=True,
                               stdin=subprocess.PIPE)
            for line in r.stdout.splitlines():
                if 'current settings' in line:
                    return set(line.split(':', 1)[1].split())
        except Exception:
            pass
        return set()

    # PROBE: wait for the kernel mgmt socket to become responsive before
    # issuing any set commands. On AIC8800 (Radxa/OrangePi Zero 3W) the socket
    # can still be settling for a few tens of seconds after the chip firmware
    # finishes its post-boot handshake. On Broadcom this loop exits on the
    # first iteration. Cap at 90s; past that something is more seriously wrong
    # and we proceed without flags rather than block the daemon forever.
    PROBE_CAP_S = 90
    probe_start = time.time()
    next_heartbeat = 30
    while time.time() - probe_start < PROBE_CAP_S:
        # 'powered' present means btmgmt actually reached the controller.
        # While the socket is settling current_flags() returns empty, so this
        # stays false.
        flags = current_flags(timeout=4)
        if 'powered' in flags:
            waited = time.time() - probe_start
            if waited > 1.0:
                log.info(f'btmgmt mgmt socket ready after {waited:.1f}s wait')
            break
        waited = time.time() - probe_start
        if waited >= next_heartbeat:
            log.info(f'btmgmt mgmt socket still settling ({waited:.0f}s) — '
                     'normal on AIC8800 cold boot, waiting')
            next_heartbeat += 30
        time.sleep(2)
    else:
        log.warning(f'btmgmt mgmt socket still unresponsive after {PROBE_CAP_S}s — flag set may fail')

    # Mgmt socket is responsive — set each flag with up to 3 quick retries.
    # 'advertising' is deferred while a connect is in flight; the adv helper
    # re-asserts it after. connectable/bondable are always safe to set.
    deferred_adv = False
    for flag in required:
        if flag == 'advertising' and connect_in_flight():
            deferred_adv = True
            log.info(f'Deferring "advertising" flag on {hci}: central connect in '
                     'flight (BCM4345C0 0x3c race); adv helper re-asserts it after')
            continue
        for attempt in range(1, 4):
            if flag in current_flags():
                if attempt > 1:
                    log.info(f'{flag} confirmed set on {hci} after {attempt - 1} retr{"y" if attempt == 2 else "ies"}')
                break
            try:
                subprocess.run(base_cmd + [flag, 'on'], timeout=5,
                               capture_output=True, check=False,
                               stdin=subprocess.PIPE)
            except Exception as e:
                log.warning(f'btmgmt {flag} on attempt {attempt}/3: {e}')
            if attempt < 3:
                time.sleep(2)
        else:
            log.warning(f'Could not enable {flag} on {hci} after 3 attempts — pair attempts may fail')

    check_required = tuple(f for f in required if not (f == 'advertising' and deferred_adv))
    missing = set(check_required) - current_flags()
    if missing:
        log.warning(f'Controller flags incomplete on {hci}: missing {sorted(missing)}')
    else:
        log.info(f'Controller flags fully set on {hci}: {" + ".join(required)}')

    # advertise=False: actively CLEAR the global 'advertising' flag (a leftover
    # one — pre-OTA daemon, force-native->helper flip — would compete with the
    # advertiser). Issue "advertising off" unconditionally (idempotent); a read
    # returns empty on mgmt timeout, so only a NON-EMPTY read lacking it confirms.
    if not advertise:
        cleared = False
        for attempt in range(1, 4):
            try:
                subprocess.run(base_cmd + ['advertising', 'off'], timeout=5,
                               capture_output=True, check=False,
                               stdin=subprocess.PIPE)
            except Exception as e:
                log.warning(f'btmgmt advertising off attempt {attempt}/3: {e}')
            flags = current_flags()
            if flags and 'advertising' not in flags:
                cleared = True
                break
            if attempt < 3:
                time.sleep(1)
        if cleared:
            log.info(f'Cleared global advertising flag on {hci} '
                     '(D-Bus advert or raw-HCI helper is the sole advertiser)')
        else:
            log.warning(f'Could not confirm global advertising cleared on {hci}')


def register_ad_cb():
    log.info('Advertisement registered')

def register_app_cb():
    log.info('GATT application registered')

def register_app_error_cb(error):
    log.error(f'Failed to register GATT application: {error}')
    sys.exit(1)  # non-zero so systemd Restart=on-failure triggers


def verify_gatt_objects(app):
    """Self-test: verify GATT objects are properly structured after registration."""
    try:
        objects = app.GetManagedObjects()
        service_uuids = []
        chrc_uuids = []
        for path, ifaces in objects.items():
            if GATT_SERVICE_IFACE in ifaces:
                service_uuids.append(ifaces[GATT_SERVICE_IFACE].get('UUID', '?'))
            if GATT_CHRC_IFACE in ifaces:
                chrc_uuids.append(ifaces[GATT_CHRC_IFACE].get('UUID', '?'))
        log.info(f'GATT self-test: {len(objects)} objects, '
                 f'{len(service_uuids)} services {service_uuids}, '
                 f'{len(chrc_uuids)} characteristics')
        if len(service_uuids) < 2:
            log.error(f'GATT self-test FAILED: expected 2 services, got {len(service_uuids)} — exiting for systemd restart')
            mainloop.quit()
            sys.exit(1)
        if len(chrc_uuids) < 7:
            log.error(f'GATT self-test FAILED: expected 7+ characteristics, got {len(chrc_uuids)} — exiting for systemd restart')
            mainloop.quit()
            sys.exit(1)
    except Exception as e:
        log.error(f'GATT self-test exception: {e}')
    return False  # don't repeat GLib timeout


def setup_connection_monitoring(bus, adapter_path, app=None, adv=None):
    """Subscribe to BlueZ D-Bus signals to log BLE central connect/disconnect
    events.  Without this, the daemon has no visibility into whether iOS
    actually established a connection — making pairing failures hard to debug.

    Also catches cases where iOS connects but GATT service discovery fails
    (seen as a connection log with no subsequent characteristic read logs).
    """
    def on_properties_changed(interface, changed, invalidated, path=None):
        if interface != 'org.bluez.Device1':
            return
        if path is None or not str(path).startswith(adapter_path):
            return
        if 'Connected' not in changed:
            return
        if changed['Connected']:
            log.info(f'BLE central connected: {path}')
        else:
            log.info(f'BLE central disconnected: {path}')
            # Drop this peer's auth + failed-attempt state so the next
            # session must re-enter the PIN (a reconnecting/spoofed
            # address can't inherit a prior session's authentication) and
            # the tracking sets don't grow unbounded.
            clear_peer_auth(str(path))
            # Drop per-connection reassembly buffers and resend caches so a
            # half-written request from the dead session can't poison the
            # next one (see Application.reset_session_state).
            if app is not None:
                app.reset_session_state()
            # Poke the advertisement back up now that the peripheral slot is
            # free — BlueZ does not reliably Release it after an adapter
            # reset, and waiting on the Release-path backoff tail left the
            # Pi undiscoverable for minutes. Native adv mode only (the
            # raw-HCI helper self-heals via its own 5s loop).
            if adv is not None:
                adv.ensure_registered()

    bus.add_signal_receiver(
        on_properties_changed,
        dbus_interface=DBUS_PROP_IFACE,
        signal_name='PropertiesChanged',
        path_keyword='path',
        bus_name=BLUEZ_SERVICE)


def setup_bluez_restart_detection(bus):
    """Exit when BlueZ (org.bluez) disappears or restarts on D-Bus.

    When bluetoothd crashes or is restarted by systemd, all registered GATT
    applications and advertisements are dropped silently.  The daemon's mainloop
    stays alive but BlueZ no longer serves our custom GATT — it falls back to
    PipeWire audio services (0x1844, 0x184D, 0x184F), causing iOS to cache the
    wrong GATT and fail BLE reconnection until Bluetooth is toggled.

    Exiting here lets systemd's Restart=always relaunch the daemon fresh, which
    re-registers GATT with the newly started bluetoothd.  Combined with
    BindsTo=bluetooth.service in the service unit, this ensures the daemon is
    always in sync with bluetoothd's lifecycle.
    """
    def on_name_owner_changed(name, old_owner, new_owner):
        if name != BLUEZ_SERVICE:
            return
        if old_owner and not new_owner:
            log.warning('BlueZ (org.bluez) disappeared — GATT registration lost, exiting for systemd restart')
            mainloop.quit()
            sys.exit(1)
        if not old_owner and new_owner:
            # BlueZ came back after being absent; our GATT registration is still
            # gone so exit to let systemd restart us cleanly against the new instance.
            log.info('BlueZ (org.bluez) reappeared — exiting for clean GATT re-registration')
            mainloop.quit()
            sys.exit(1)

    bus.add_signal_receiver(
        on_name_owner_changed,
        dbus_interface='org.freedesktop.DBus',
        signal_name='NameOwnerChanged',
        bus_name='org.freedesktop.DBus')


# ============================================================
# Android BLE pairing agent
# ============================================================
# Android's BLE stack triggers a BlueZ pairing request on first connect.
# Without a registered agent, BlueZ rejects it and the connection times out.
# iOS uses CoreBluetooth internally and is unaffected.
# Registering a NoInputNoOutput agent makes BlueZ auto-accept just-works
# pairing, so Android clients pair silently on first connection.

AGENT_PATH = "/com/sentryusb/PairingAgent"


class AutoPairAgent(dbus.service.Object):
    @dbus.service.method("org.bluez.Agent1", in_signature="o", out_signature="u")
    def RequestPasskey(self, device):
        return dbus.UInt32(0)

    @dbus.service.method("org.bluez.Agent1", in_signature="ou", out_signature="")
    def DisplayPasskey(self, device, passkey):
        pass

    @dbus.service.method("org.bluez.Agent1", in_signature="ou", out_signature="")
    def RequestConfirmation(self, device, passkey):
        pass

    @dbus.service.method("org.bluez.Agent1", in_signature="o", out_signature="")
    def RequestAuthorization(self, device):
        pass

    @dbus.service.method("org.bluez.Agent1", in_signature="os", out_signature="")
    def AuthorizeService(self, device, uuid):
        pass

    @dbus.service.method("org.bluez.Agent1", in_signature="", out_signature="")
    def Cancel(self):
        pass


def register_android_pairing_agent(bus):
    agent = AutoPairAgent(bus, AGENT_PATH)
    mgr = dbus.Interface(
        bus.get_object("org.bluez", "/org/bluez"),
        "org.bluez.AgentManager1")
    mgr.RegisterAgent(AGENT_PATH, "NoInputNoOutput")
    mgr.RequestDefaultAgent(AGENT_PATH)
    log.info("Android pairing agent registered (NoInputNoOutput)")
    return agent


def stop_while_starting(sig, frame):
    """SIGTERM/SIGINT before the main loop runs, while startup recovery is under way: its try ends first (see
    stop_wifi), then the daemon exits. The loop's own handler takes over once it runs."""
    log.info('Shutting down...')
    stop_wifi()
    raise SystemExit(0)


def guard_startup_recovery():
    """Before startup recovery starts, and only when it will (root left writable on any board, or a marker without
    NetworkManager): a stop that comes before the main loop runs no longer kills it in the middle."""
    if os.path.exists(ROOTFS_STATE) or (wifi_without_nm() and os.path.exists(WIFI_ATTEMPT_MARKER)):
        signal.signal(signal.SIGINT, stop_while_starting)
        signal.signal(signal.SIGTERM, stop_while_starting)


def main():
    maybe_install_dbus_policy()
    global mainloop, API_BASE
    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    bus = dbus.SystemBus()

    # Claim a well-known bus name so the D-Bus policy file takes effect.
    # This allows BlueZ to call GetManagedObjects and GATT methods on us
    # even on systems with strict D-Bus policies (e.g. Pi 5 / Bookworm).
    try:
        bus_name = dbus.service.BusName('com.sentryusb.ble', bus,
                                        do_not_queue=True)
        log.info('Claimed D-Bus bus name: com.sentryusb.ble')
    except dbus.exceptions.NameExistsException:
        log.warning('D-Bus bus name com.sentryusb.ble already claimed, using unique name')
    except Exception as e:
        log.warning(f'Could not claim D-Bus bus name: {e} — using unique name')

    # Detect which port the Go API server is on (80 production, 8788 dev)
    API_BASE = detect_api_base()
    # Kick the version-cache refresh now so the first DeviceInfo read after
    # a connect returns a real version instead of 'unknown'.
    get_version()
    guard_startup_recovery()
    recover_wifi_attempt()

    # Wait up to 15s for BlueZ to expose the LE adapter — see wait_for_adapter()
    # docstring for race-condition rationale. Single-shot find_adapter() loses
    # the race on slow boots, busy SD cards, or service restarts after archiveloop.
    #
    # `BLE_ADAPTER` in /root/sentryusb.conf selects a preferred adapter
    # (e.g. `hci1` when the user has plugged in an external USB BLE
    # dongle). Same key the Rust telemetry sampler reads. If unset
    # or unavailable, we use the first LE-capable adapter (hci0 onboard).
    preferred = read_ble_adapter_from_config()
    if preferred:
        log.info(f'Config requests BLE adapter: {preferred}')
    adapter_path = wait_for_adapter(bus, preferred_hci=preferred, timeout_s=30)
    if not adapter_path:
        log.error('No Bluetooth LE adapter found after 30s — BlueZ may be misconfigured')
        sys.exit(1)

    log.info(f'Using adapter: {adapter_path}')

    # Re-enable controller-level flags now that BlueZ is provably up (was a unit
    # Never set the global mgmt 'advertising' flag: RegisterAdvertisement (native)
    # or the raw-HCI helper (helper mode) advertises. On legacy-adv chips the flag
    # truncates the name (crams name+UUID into the 31-byte primary packet).
    adv_mode = ble_adv_mode()
    log.info(f'BLE advertising mode: {adv_mode}')
    enable_controller_advertising(adapter_path, advertise=False)

    # Exit (triggering systemd restart) if bluetoothd restarts, which drops
    # our GATT registration and causes iOS to see stale/wrong services.
    setup_bluez_restart_detection(bus)

    # Register a NoInputNoOutput pairing agent so Android devices can pair
    # silently without a PIN prompt.  iOS uses CoreBluetooth internals and
    # doesn't need this, but Android's BLE stack requests a pairing confirmation
    # that BlueZ will reject (timing out the connection) unless an agent is
    # registered.  NoInputNoOutput tells BlueZ the Pi has no keyboard/display,
    # causing it to auto-accept the just-works pairing automatically.
    _pairing_agent = register_android_pairing_agent(bus)

    # Power on adapter and set unique BLE name
    adapter_props = dbus.Interface(
        bus.get_object(BLUEZ_SERVICE, adapter_path), DBUS_PROP_IFACE)
    adapter_props.Set('org.bluez.Adapter1', 'Powered', dbus.Boolean(True))
    ble_name = f'SentryUSB-{get_device_suffix()}'
    adapter_props.Set('org.bluez.Adapter1', 'Alias', dbus.String(ble_name))
    log.info(f'BLE adapter alias set to: {ble_name}')

    # Characteristics are unencrypted (app-PIN auth), so no bond is required.
    # Disable pairing so the phone OS doesn't re-offer it on every connect.
    try:
        adapter_props.Set('org.bluez.Adapter1', 'Pairable', dbus.Boolean(False))
    except Exception as e:
        log.warning(f'could not set Pairable=False: {e}')

    # Update Avahi mDNS service name to match the unique BLE name
    update_avahi_service_name(ble_name)

    # Register GATT application
    service_manager = dbus.Interface(
        bus.get_object(BLUEZ_SERVICE, adapter_path), GATT_MANAGER_IFACE)

    app = Application(bus)

    service_manager.RegisterApplication(
        app.get_path(), {},
        reply_handler=register_app_cb,
        error_handler=register_app_error_cb)

    # Register advertisement
    ad_manager = dbus.Interface(
        bus.get_object(BLUEZ_SERVICE, adapter_path), LE_ADVERTISING_MANAGER_IFACE)

    adv = Advertisement(bus, 0, 'peripheral', ad_manager,
                        service_manager=service_manager, app=app,
                        local_name=ble_name)

    # Subscribe to BlueZ D-Bus signals so connection events are logged,
    # per-connection state (auth, write buffers, resend caches) is dropped
    # on disconnect, and — in native adv mode — the advertisement is poked
    # back up as soon as the peripheral slot frees. Registered after both
    # `app` and `adv` exist since it needs them.
    setup_connection_monitoring(
        bus, adapter_path, app,
        adv=adv if adv_mode == 'native' else None)

    # Defer initial advertisement registration while a connect is in flight.
    def register_initial_adv():
        if connect_in_flight():
            log.info('Initial advertisement deferred: central connect in flight')
            GLib.timeout_add(1000, register_initial_adv)
            return False
        def on_initial_error(error):
            # Transient BlueZ failure at boot must not leave the board dark until
            # a daemon restart — reuse the Release-path retry machinery.
            log.warning(f'Initial advertisement registration failed ({error}) — scheduling retries; GATT stays up')
            adv.ensure_registered(delay_ms=2000)
        ad_manager.RegisterAdvertisement(
            adv.get_path(), {},
            reply_handler=register_ad_cb,
            error_handler=on_initial_error)
        return False
    # Helper mode: GATT only — the raw-HCI helper is the sole advertiser.
    if adv_mode == 'native':
        register_initial_adv()
    else:
        log.info('BLE adv mode=helper: not registering a BlueZ advertisement '
                 '(sentryusb-ble-adv.sh is the sole advertiser); GATT stays up')

    log.info(f'SentryUSB BLE peripheral started: {ble_name}')
    log.info(f'WiFi Setup Service: {WIFI_SERVICE_UUID}')
    log.info(f'API Proxy Service:  {API_SERVICE_UUID}')

    # Run self-test after 3s to verify GATT objects are properly registered
    GLib.timeout_add(3000, verify_gatt_objects, app)

    mainloop = GLib.MainLoop()

    def signal_handler(sig, frame):
        log.info('Shutting down...')
        mainloop.quit()

    signal.signal(signal.SIGINT, signal_handler)
    signal.signal(signal.SIGTERM, signal_handler)

    try:
        mainloop.run()
    except KeyboardInterrupt:
        pass
    stop_wifi()


if __name__ == '__main__':
    main()
