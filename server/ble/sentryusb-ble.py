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
import fcntl
import dbus
import dbus.exceptions
import dbus.mainloop.glib
import dbus.service
import hashlib
import json
import re
import subprocess
import os
import sys
import signal
import hashlib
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
    """Scan for visible WiFi networks using nmcli."""
    try:
        # Ensure WiFi radio is unblocked
        subprocess.run(['rfkill', 'unblock', 'wifi'],
                       capture_output=True, timeout=3)
        # Trigger a fresh scan
        subprocess.run(['nmcli', 'device', 'wifi', 'rescan'],
                       capture_output=True, timeout=10)
        # Wait for the scan to complete before listing results —
        # nmcli rescan returns immediately but the actual scan takes a few seconds.
        # Without this delay, wifi list returns stale/empty cached results.
        import time
        time.sleep(3)
        output = subprocess.check_output(
            ['nmcli', '-t', '-f', 'SSID,SIGNAL,SECURITY', 'device', 'wifi', 'list'],
            text=True, timeout=10, stderr=subprocess.DEVNULL
        )
        seen = {}
        for line in output.strip().split('\n'):
            if not line.strip():
                continue
            parts = line.split(':')
            if len(parts) < 3:
                continue
            ssid = parts[0].strip()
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
    """Configure WiFi via NetworkManager and optionally set hostname."""
    result = {'connected': False, 'ip': '', 'error': ''}
    try:
        cmd = ['nmcli', 'device', 'wifi', 'connect', ssid]
        if password:
            cmd += ['password', password]
        # The hostname and NetworkManager's saved profile both live on root.
        with writable_root():
            if hostname:
                subprocess.run(['hostnamectl', 'set-hostname', hostname], capture_output=True, timeout=5)

            # Delete any stale connection profile for this SSID — avoids
            # "802-11-wireless-security.key-mgmt: property is missing" errors
            # when a previous connection attempt left a broken profile.
            subprocess.run(['nmcli', 'connection', 'delete', ssid],
                           capture_output=True, timeout=5)

            # Connect via NetworkManager
            connect_result = subprocess.run(
                cmd, capture_output=True, text=True, timeout=30
            )
        if connect_result.returncode != 0:
            err_msg = connect_result.stderr.strip() or connect_result.stdout.strip()
            result['error'] = err_msg or 'nmcli connect failed'
            log.error(f'WiFi connect failed: {err_msg}')
            return result

        # Wait for IP address (up to 15 seconds)
        import time
        for _ in range(15):
            time.sleep(1)
            try:
                ip_output = subprocess.check_output(
                    ['ip', '-4', 'addr', 'show', 'wlan0'], text=True, timeout=3
                )
                for line in ip_output.split('\n'):
                    if 'inet ' in line:
                        ip = line.strip().split(' ')[1].split('/')[0]
                        result['connected'] = True
                        result['ip'] = ip
                        log.info(f'WiFi connected: {ssid} -> {ip}')
                        return result
            except Exception:
                pass

        result['error'] = 'Connection timed out'
    except Exception as e:
        result['error'] = str(e)
        log.error(f'WiFi configure failed: {e}')
    return result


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


if __name__ == '__main__':
    main()
