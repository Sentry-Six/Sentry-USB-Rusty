#!/usr/bin/env python3
"""WiFi scan and join without NetworkManager, with D-Bus, GLib and the board's tools stubbed out."""
import contextlib
import errno
import fcntl
import hashlib
import inspect
import itertools
import json
import importlib.util
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import types
import unittest
import unittest.mock

REPO = Path(__file__).resolve().parents[1]


def install_stubs():
    class DBusObject:
        def __init__(self, *args, **kwargs):
            pass

    def decorator(*args, **kwargs):
        return lambda f: f

    dbus = types.ModuleType('dbus')
    dbus.service = types.ModuleType('dbus.service')
    dbus.service.Object = DBusObject
    dbus.service.method = decorator
    dbus.service.signal = decorator
    dbus.exceptions = types.ModuleType('dbus.exceptions')
    dbus.exceptions.DBusException = Exception
    dbus.mainloop = types.ModuleType('dbus.mainloop')
    dbus.mainloop.glib = types.ModuleType('dbus.mainloop.glib')
    dbus.Array = lambda items, signature=None: list(items)
    dbus.Byte = int
    dbus.String = str
    dbus.ObjectPath = str
    for name in ('', '.service', '.exceptions', '.mainloop', '.mainloop.glib'):
        sys.modules['dbus' + name] = eval('dbus' + name)

    glib = types.SimpleNamespace(idle_add=lambda *a: None, timeout_add=lambda *a: None)
    gi = types.ModuleType('gi')
    gi.repository = types.ModuleType('gi.repository')
    gi.repository.GLib = glib
    sys.modules['gi'] = gi
    sys.modules['gi.repository'] = gi.repository


install_stubs()
spec = importlib.util.spec_from_file_location('sentryusb_ble', REPO / 'server/ble/sentryusb-ble.py')
ble = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ble)
ble.log.disabled = True

try:
    import yaml
except ImportError:
    yaml = None

IW_SCAN = """BSS 02:00:00:00:00:01(on wlan0) -- associated
\tlast seen: 120.110s [boottime]
\tfreq: 5180
\tbeacon interval: 100 TUs
\tcapability: ESS Privacy SpectrumMgmt (0x0111)
\tsignal: -48.00 dBm
\tSSID: ExampleHome
\tRSN:\t * Version: 1
\t\t * Group cipher: CCMP
\tBSS Load:
\t\t * station count: 3
BSS 02:00:00:00:00:02(on wlan0)
\tcapability: ESS Privacy ShortSlotTime (0x0411)
\tsignal: -71.00 dBm
\tSSID: ExampleHome
BSS 02:00:00:00:00:03(on wlan0)
\tcapability: ESS ShortSlotTime (0x0401)
\tsignal: -64.00 dBm
\tSSID: Open Cafe
BSS 02:00:00:00:00:04(on wlan0)
\tcapability: ESS Privacy (0x0011)
\tsignal: -80.00 dBm
\tSSID:
BSS 02:00:00:00:00:05(on wlan0)
\tcapability: ESS (0x0001)
\tsignal: -90.00 dBm
\tSSID: \\x00\\x00\\x00
BSS 02:00:00:00:00:06(on wlan0)
\tcapability: ESS (0x0001)
\tsignal: -58.00 dBm
\tSSID: \\x20Caf\\xc3\\xa9 Corner\\x5c
\tWPA:\t * Version: 1
BSS 02:00:00:00:00:07(on wlan0)
\tcapability: ESS Privacy (0x0011)
\tsignal: 55/100
\tSSID: Example Guest
BSS 02:00:00:00:00:08(on wlan0)
\tcapability: ESS Privacy (0x0011)
\tsignal: -97.00 dBm
\tSSID: Two  Spaces Inside
"""

class IwScanTest(unittest.TestCase):
    def test_scan_output_in_nmcli_shape(self):
        nets = ble.parse_iw_scan(IW_SCAN)
        self.assertEqual([n['ssid'] for n in nets],
                         ['ExampleHome', ' Café Corner\\', 'Open Cafe', 'Example Guest', 'Two  Spaces Inside'])
        self.assertEqual(nets[0], {'ssid': 'ExampleHome', 'signal': 87, 'encrypted': True})
        self.assertEqual(nets[1], {'ssid': ' Café Corner\\', 'signal': 70, 'encrypted': True})
        self.assertEqual(nets[2], {'ssid': 'Open Cafe', 'signal': 60, 'encrypted': False})
        self.assertEqual(nets[3], {'ssid': 'Example Guest', 'signal': 55, 'encrypted': True})
        self.assertEqual(nets[4]['signal'], 5)

    def test_signal_scale_matches_networkmanager(self):
        self.assertEqual(ble.level_to_quality(-30), 100)
        self.assertEqual(ble.level_to_quality(-40), 100)
        self.assertEqual(ble.level_to_quality(-70), 50)
        self.assertEqual(ble.level_to_quality(-100), 0)
        self.assertEqual(ble.level_to_quality(-110), 0)
        self.assertEqual(ble.level_to_quality(70), 70)

    def test_empty_or_missing_output(self):
        self.assertEqual(ble.parse_iw_scan(''), [])
        self.assertEqual(ble.parse_iw_scan('command failed: Network is down (-100)\n'), [])

    def test_ssid_field_keeps_its_spaces(self):
        self.assertEqual(ble._iw_field('\tSSID: a b ', 'SSID'), 'a b ')
        self.assertEqual(ble._iw_field('\tSSID: ', 'SSID'), '')
        self.assertEqual(ble._iw_field('\tSSID:', 'SSID'), '')
        self.assertIsNone(ble._iw_field('\t\t * SSID List', 'SSID'))

    def test_station_interface_from_iw_dev(self):
        text = ("phy#0\n\tInterface ap0\n\t\tifindex 4\n\t\ttype AP\n"
                "\tInterface wlan0\n\t\tifindex 3\n\t\taddr 02:00:00:00:00:09\n\t\ttype managed\n")
        self.assertEqual(ble.parse_iw_dev_interface(text), 'wlan0')
        p2p = ("phy#0\n\tInterface wlx020000000009\n\t\ttype managed\n"
               "\tUnnamed/non-netdev interface\n\t\twdev 0x2\n\t\ttype P2P-device\n")
        self.assertEqual(ble.parse_iw_dev_interface(p2p), 'wlx020000000009')
        self.assertIsNone(ble.parse_iw_dev_interface('phy#0\n\tInterface ap0\n\t\ttype AP\n'))
        self.assertIsNone(ble.parse_iw_dev_interface(''))
        mesh = 'phy#0\n\tInterface mesh0\n\t\ttype mesh point\n\tInterface wlan1\n\t\ttype managed\n'
        self.assertEqual(ble.parse_iw_dev_interface(mesh), 'wlan1')
        self.assertIsNone(ble.parse_iw_dev_interface('phy#0\n\tInterface wlan0\n\t\tifindex 3\n'))


WPA_CONF = """ctrl_interface=DIR=/run/wpa_supplicant GROUP=netdev
update_config=1
country=US

network={
\tssid="ExampleHome"
\tscan_ssid=1
\tkey_mgmt=WPA-PSK
\tpsk="old-passphrase"
}

network={
\tssid="Example Guest"
\tscan_ssid=1
\tkey_mgmt=WPA-PSK
\tpsk="guest-passphrase"
\tpriority=4
}
"""

NETPLAN_WIFI = """network:
  version: 2
  renderer: networkd
  wifis:
    wlan0:
      dhcp4: yes
      dhcp6: yes
      optional: false
      access-points:
        "ExampleHome":
          password: 0123456789
          band: "5GHz"
"""

NETPLAN_ETHERNET = """network:
  version: 2
  renderer: networkd
  ethernets:
    all-eth-interfaces:
      match:
        name: "e*"
      dhcp4: yes
"""

DIETPI_DB = """#---------------------------------------------------------------
# Entry 0
aWIFI_SSID[0]='ExampleHome'
aWIFI_KEY[0]='old-passphrase'
aWIFI_KEYMGR[0]='WPA-PSK'
aWIFI_PROTO[0]=''
aWIFI_CERT[0]=''
#---------------------------------------------------------------
# Entry 1
aWIFI_SSID[1]='Example'\\''s Guest'
aWIFI_KEY[1]='guest-passphrase'
aWIFI_KEYMGR[1]='WPA-PSK'
"""

def derived_psk(ssid, passphrase):
    """wpa_passphrase's key, worked out here apart from the daemon's own code."""
    return hashlib.pbkdf2_hmac('sha1', passphrase.encode(), ssid.encode(), 4096, 32).hex()


DIETPI_CONF_HEAD = """# WiFi country code, set here in case the access point does send one
country=GB
ctrl_interface=DIR=/run/wpa_supplicant GROUP=netdev
update_config=1
"""


def dietpi_conf_block(ssid, key, keymgr):
    """A network block as dietpi-wifidb writes it from a slot."""
    lines = [f'\tssid="{ssid}"', '\tscan_ssid=1', f'\tkey_mgmt={keymgr}']
    if keymgr.upper() == 'WPA-PSK':
        lines.append('\tpsk=' + (key if len(key) == 64 else derived_psk(ssid, key)))
    return 'network={\n' + ''.join(line + '\n' for line in lines) + '}\n'


# What dietpi-wifidb writes from DIETPI_DB
DIETPI_CONF = (DIETPI_CONF_HEAD + dietpi_conf_block('ExampleHome', 'old-passphrase', 'WPA-PSK')
               + dietpi_conf_block("Example's Guest", 'guest-passphrase', 'WPA-PSK'))


def dietpi_db_entry(i, ssid, key, keymgr):
    """A db entry as dietpi-wifidb writes it: every field, the ones Bluetooth setup does not use empty."""
    quote = lambda v: "'" + v.replace("'", "'\\''") + "'"  # noqa: E731
    fields = [('SSID', ssid), ('KEY', key), ('KEYMGR', keymgr)] + [(f, '') for f in (
        'PROTO', 'PAIRWISE', 'AUTH_ALG', 'EAP', 'IDENTITY', 'PASSWORD', 'PHASE1', 'PHASE2', 'CERT')]
    return f'#---\n# Entry {i}\n' + ''.join(f'aWIFI_{f}[{i}]={quote(v)}\n' for f, v in fields)


def dietpi_wifidb_apply(db, conf):
    """dietpi-wifidb 1 as the daemon sees it: wpa_supplicant.conf written again from the db, slot by slot, a
    plaintext WPA-PSK key turned into its 64-hex form, and the db written again whole with those keys."""
    script = ('. "$1" && for i in 0 1 2 3 4; do printf "%s\\0%s\\0%s\\0" "${aWIFI_SSID[$i]}" "${aWIFI_KEY[$i]}" '
              '"${aWIFI_KEYMGR[$i]}"; done')
    out = subprocess.run(['bash', '-c', script, '_', str(db)], capture_output=True, text=True, check=True).stdout
    fields = out.split('\0')[:15]
    slots = [fields[i:i + 3] for i in range(0, 15, 3)]
    for slot in slots:
        if slot[0] and slot[2].upper() == 'WPA-PSK' and len(slot[1]) != 64:
            slot[1] = derived_psk(slot[0], slot[1])
    Path(conf).write_text(DIETPI_CONF_HEAD + ''.join(dietpi_conf_block(*slot) for slot in slots if slot[0]))
    Path(db).write_text(''.join(dietpi_db_entry(i, *slot) for i, slot in enumerate(slots)))

# /etc/network/interfaces as the WiFi access point setup writes it (crates/setup/src/network.rs)
AP_INTERFACES = """source-directory /etc/network/interfaces.d

auto lo
auto ap0
auto wlan0
iface lo inet loopback

allow-hotplug ap0
iface ap0 inet static
    address 192.168.66.1
    netmask 255.255.255.0
    hostapd /etc/hostapd/hostapd.conf

allow-hotplug wlan0
iface wlan0 inet manual
    wpa-roam /etc/wpa_supplicant/wpa_supplicant.conf
iface AP1 inet dhcp
"""

NETPLAN_SUPPLICANT = (100, 'wpa_supplicant', ['/sbin/wpa_supplicant', '-c', '/run/netplan/wpa-wlan0.conf', '-iwlan0'])


def ifupdown_supplicant(conf):
    return (100, 'wpa_supplicant', ['/sbin/wpa_supplicant', '-s', '-B', '-P', '/run/wpa_supplicant.wlan0.pid',
                                    '-i', 'wlan0', '-D', 'nl80211,wext', '-c', conf])


DHCLIENT = (200, 'dhclient', ['/sbin/dhclient', '-4', '-v', '-i', '-pf', '/run/dhclient.wlan0.pid',
                              '-lf', '/var/lib/dhcp/dhclient.wlan0.leases', 'wlan0'])


class FakeTools:
    """Records the commands the daemon runs and answers like the real tools."""

    def __init__(self, link_up=True, scan_rc=0, scan_err='', scan_output=IW_SCAN, link_up_rc=0,
                 ip='192.0.2.20', lease='198.51.100.7', networkd=True, fail=None, flush_keeps=False,
                 netplan_version='1.1.2-2', iw_dev='\tInterface wlan0\n\t\ttype managed\n', static=None,
                 network_file=None, dump_output=IW_SCAN, wifidb=None):
        self.calls = []
        self.wifidb = wifidb        # what dietpi-wifidb 1 does
        self.link_up = link_up
        self.scan_rc = scan_rc
        self.scan_err = scan_err
        self.scan_output = scan_output
        self.link_up_rc = link_up_rc
        self.ip = ip                # address on wlan0 now, from DHCP
        self.lease = lease          # address DHCP hands out once asked again
        self.static = static        # fixed address (no lifetime) on wlan0 from the start
        self.static_on = bool(static)
        self.network_file = network_file
        self.dump_output = dump_output
        self.networkd = networkd
        self.fail = fail or {}      # command line -> stderr, answered with exit code 1
        self.flush_keeps = flush_keeps
        self.netplan_version = netplan_version
        self.iw_dev = iw_dev
        self.kwargs = {}

    def run(self, cmd, timeout=10, **kwargs):
        line = ' '.join(cmd)
        self.calls.append(line)
        self.kwargs[line] = kwargs
        done = lambda out='', rc=0, err='': subprocess.CompletedProcess(cmd, rc, out, err)
        if line in self.fail:
            return done(rc=1, err=self.fail[line])
        if self.wifidb and cmd[0].endswith('dietpi-wifidb') and cmd[1:] == ['1']:
            self.wifidb()
            return done()
        if cmd[0] == 'bash':
            return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        if line == 'dpkg-query -W -f ${Version} netplan.io':
            return done(self.netplan_version)
        if line == 'iw dev':
            return done(self.iw_dev)
        if cmd[:3] == ['ip', '-o', 'link']:
            flags = 'BROADCAST,MULTICAST,UP,LOWER_UP' if self.link_up else 'BROADCAST,MULTICAST'
            return done(f'3: wlan0: <{flags}> mtu 1500\n')
        if line == 'ip link set dev wlan0 up':
            if self.link_up_rc:
                return done(rc=self.link_up_rc, err='RTNETLINK answers: Operation not possible due to RF-kill')
            self.link_up = True
        if line == 'ip link set dev wlan0 down':
            self.link_up = False
        if line == 'iw dev wlan0 scan':
            return done(self.scan_output, self.scan_rc, self.scan_err)
        if line == 'iw dev wlan0 scan dump':
            return done(self.dump_output)
        if line == 'ip -4 -o addr show dev wlan0':
            rows = [f'4: wlan0    inet {self.static}/24 brd 192.0.2.255 scope global wlan0\\       valid_lft forever '
                    'preferred_lft forever'] if self.static_on else []
            if self.ip:
                rows.append(f'4: wlan0    inet {self.ip}/24 brd 192.0.2.255 scope global dynamic wlan0\\       '
                            'valid_lft 86400sec preferred_lft 86400sec')
            return done(''.join(r + '\n' for r in rows))
        if line == 'ip -4 addr flush dev wlan0' and not self.flush_keeps:
            self.ip, self.static_on = None, False
        if line == 'ip -4 addr flush dev wlan0 dynamic' and not self.flush_keeps:
            self.ip = None
        if line == 'networkctl status --no-pager wlan0':
            return done(f'● 3: wlan0\n      Link File: /usr/lib/systemd/network/99-default.link\n'
                        f'   Network File: {self.network_file}\n          State: routable (configured)\n'
                        if self.network_file else '● 3: wlan0\n   Network File: n/a\n')
        if line == 'networkctl list --no-legend --no-pager':
            setup = 'configured' if self.networkd else 'unmanaged'
            return done(f'  1 lo    loopback carrier  unmanaged\n  2 eth0  ether    routable  configured\n'
                        f'  3 wlan0 wlan     routable  {setup}\n')
        if line in ('networkctl reconfigure wlan0', 'dhcpcd -n wlan0', 'dhcpcd -4 -n wlan0') or (
                '-nw' in cmd and 'dhclient' in line):
            self.ip = self.lease
        return done()


class FakeWpa:
    """A running wpa_supplicant's control socket, answering in its own format: saved networks from its config
    file, and a network being tried that joins, is refused (wrong password) or never shows up."""

    def __init__(self, saved=('ExampleHome', 'Example Guest'), on='0', outcome='join', back=True, refuse_key=None):
        self.saved = list(saved)
        self.outcome = outcome
        self.back = back
        self.refuse_key = refuse_key
        self.up = True
        self.reconfigure_ok = True
        self.enable_ok = True
        self.remove_ok = True
        self.silent = set()
        self.lost = set()            # done, but the reply never comes
        self.impostor = False
        self.page = 100             # rows in one LIST_NETWORKS reply
        self.calls = []
        self.reload()
        self.on = on

    def reload(self):
        self.nets = {str(n): {'ssid': s, 'disabled': False, 'held': False} for n, s in enumerate(self.saved)}
        self.next_id = len(self.saved)
        self.on = self.trying = None
        self.polls = 0

    def tick(self):
        if self.trying is None:
            return
        self.polls += 1
        if self.polls < 2:
            return
        if self.trying == 'saved':
            self.on, self.trying = '0', None
        elif self.outcome == 'join':
            self.on, self.trying = self.trying, None
            if self.impostor:
                self.nets[self.on]['ssid'] = 'Impostor'
        elif self.outcome == 'refuse':
            self.nets[self.trying]['held'] = True

    def send(self, iface, command, timeout=10):
        line = command.decode()
        self.calls.append(line)
        if not self.up or iface != 'wlan0' or line.split(' ')[0] in self.silent:
            return None
        reply = (self.answer(*line.split(' ')) + '\n').encode()
        return None if line.split(' ')[0] in self.lost else reply

    def answer(self, cmd, *args):
        if cmd == 'PING':
            return 'PONG'
        if cmd == 'STATUS':
            self.tick()
            if self.on is None:
                return 'wpa_state=SCANNING\naddress=02:00:00:00:00:09\nuuid=00000000-0000-0000-0000-000000000000'
            return (f'bssid=02:00:00:00:00:01\nfreq=5180\nssid={self.nets[self.on]["ssid"]}\nid={self.on}\n'
                    'mode=station\npairwise_cipher=CCMP\ngroup_cipher=CCMP\nkey_mgmt=SAE\nwpa_state=COMPLETED\n'
                    'address=02:00:00:00:00:09')
        if cmd == 'LIST_NETWORKS':
            last = int(args[0][len('LAST_ID='):]) if args else -1
            rows = ['network id / ssid / bssid / flags']
            for n, net in self.nets.items():
                if int(n) <= last or len(rows) > self.page:
                    continue
                flags = (('[CURRENT]' if n == self.on else '') + ('[DISABLED]' if net['disabled'] else '')
                         + ('[TEMP-DISABLED]' if net['held'] else ''))
                rows.append(f'{n}\t{net["ssid"]}\tany\t{flags}')
            return '\n'.join(rows)
        if cmd == 'ADD_NETWORK':
            n = str(self.next_id)
            self.next_id += 1
            self.nets[n] = {'ssid': '', 'disabled': True, 'held': False}
            return n
        if cmd == 'SET_NETWORK':
            if args[1] == self.refuse_key:
                return 'FAIL'
            value = ' '.join(args[2:])
            if args[1] == 'ssid':
                self.nets[args[0]]['ssid'] = value[1:-1] if value.startswith('"') else bytes.fromhex(value).decode()
            return 'OK'
        if cmd == 'SELECT_NETWORK':
            for n, net in self.nets.items():
                net['disabled'] = n != args[0]
            self.on, self.trying, self.polls = None, args[0], 0
            return 'OK'
        if cmd == 'REMOVE_NETWORK':
            if not self.remove_ok:
                return 'FAIL'
            self.nets.pop(args[0], None)
            if self.on == args[0]:
                self.on = None
            return 'OK'
        if cmd == 'ENABLE_NETWORK':
            if not self.enable_ok:
                return 'FAIL'
            for n, net in self.nets.items():
                if args[0] in ('all', n):
                    net['disabled'] = False
            if self.on is None and self.trying is None and self.back and '0' in self.nets:
                self.trying, self.polls = 'saved', 0
            return 'OK'
        if cmd == 'RECONFIGURE':
            if not self.reconfigure_ok:
                return 'FAIL'
            self.restart()
            return 'OK'
        return 'UNKNOWN COMMAND'

    def restart(self):
        """What a reload or a restart does: the saved config again, and the first saved network a moment later."""
        self.reload()
        self.trying = 'saved' if self.back else None

    def sent(self, prefix):
        return [c for c in self.calls if c.startswith(prefix)]


class FakeTime:
    """A clock that moves only when the daemon sleeps."""

    def __init__(self):
        self.now = 1000.0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds

    def time(self):
        return self.now


class Patched(unittest.TestCase):
    """An Armbian board without NetworkManager: the daemon's tools, sysfs, /proc, control socket and clock
    are fakes, and its paths point into a temp dir."""

    NAMES = ('_run', '_wpa_send', 'processes', 'net_interfaces', 'wifi_rfkill_ids', 'rfkill_blocked',
             'writable_root', 'wifi_backend', 'socket', 'time', 'subprocess', 'NETPLAN_ETC', 'NETPLAN_DIRS',
             'DIETPI_WIFI_DB', 'DIETPI_WIFIDB', 'DIETPI_WPA_CONF', 'WIFI_ATTEMPT_MARKER', 'ARMBIAN_RELEASE',
             'DIETPI_VERSION', 'ROOTFS_STATE', 'WPA_CTRL_DIR', 'SYSTEMD_DIR', '_WPA_CLIENT_IDS',
             'recover_wifi_attempt', 'NETWORKD_DIRS', '_recovery', '_recovery_lock', 'DHCPCD_CONF', 'PROC_DIR',
             'IFUPDOWN_INTERFACES', 'IFUPDOWN_INTERFACES_D', 'DIETPI_WIFI_TXT', 'os', 'NETWORKD_AP_OWNER',
             'NETWORKD_AP_LOCK', '_wifi_stopping', 'ROOTFS_LOCK', 'ROOTFS_HOLDERS', '_remount', 'VOLATILE_DIRS',
             '_proc_mounts')

    def setUp(self):
        self.saved = {n: getattr(ble, n) for n in self.NAMES}
        self.saved_which = ble.shutil.which
        self.addCleanup(self.restore)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.missing = {'nmcli'}
        ble.shutil.which = lambda tool: None if tool in self.missing else '/usr/sbin/' + tool
        self.clock = FakeTime()
        ble.time = self.clock
        ble.writable_root = contextlib.nullcontext
        ble.wifi_rfkill_ids = lambda iface: ['0']
        self.blocked, self.hard_blocked = [], []
        ble.rfkill_blocked = lambda ids, kind='soft': list(self.blocked if kind == 'soft' else self.hard_blocked)
        ble.net_interfaces = lambda: {'lo', 'eth0', 'wlan0'}
        self.procs = [NETPLAN_SUPPLICANT]
        ble.processes = lambda: iter(list(self.procs))
        ble.socket = types.SimpleNamespace(gethostname=lambda: 'sentryusb')
        self.wpa = FakeWpa()
        ble._wpa_send = self.wpa.send
        for d in ('lib-netplan', 'etc-netplan', 'run-netplan'):
            (self.dir / d).mkdir()
        # The config the running wpa_supplicant reloads holds the saved networks
        (self.dir / 'run-netplan' / 'wpa-wlan0.conf').write_text(
            'network={\n\tssid="ExampleHome"\n}\nnetwork={\n\tssid="Example Guest"\n}\n')
        ble.NETPLAN_ETC = str(self.dir / 'etc-netplan')
        ble.NETPLAN_DIRS = tuple(str(self.dir / d) for d in ('lib-netplan', 'etc-netplan', 'run-netplan'))
        ble.DIETPI_WIFI_DB = str(self.dir / 'dietpi-wifi.db')
        ble.DIETPI_WIFIDB = str(self.dir / 'dietpi-wifidb')
        ble.DIETPI_WPA_CONF = str(self.dir / 'wpa_supplicant.conf')
        ble.WIFI_ATTEMPT_MARKER = str(self.dir / 'wifi-attempt')
        ble.ARMBIAN_RELEASE = str(self.dir / 'armbian-release')
        ble.DIETPI_VERSION = str(self.dir / 'dietpi-version')
        ble.ROOTFS_STATE = str(self.dir / 'rootfs.state')
        ble.ROOTFS_LOCK = str(self.dir / 'rootfs.lock')
        ble.ROOTFS_HOLDERS = str(self.dir / 'rootfs.holders')
        # Remounts are recorded, not made; the temp dir counts as lasting
        self.remounts = []
        ble._remount = lambda mount_point, read_only: (self.remounts.append((mount_point, read_only)), True)[1]
        ble.VOLATILE_DIRS, ble._proc_mounts = (), lambda: ''
        ble.SYSTEMD_DIR = str(self.dir / 'no-systemd')
        ble.DHCPCD_CONF = str(self.dir / 'dhcpcd.conf')
        ble.PROC_DIR = str(self.dir / 'proc')
        ble.IFUPDOWN_INTERFACES = str(self.dir / 'interfaces')
        ble.IFUPDOWN_INTERFACES_D = str(self.dir / 'interfaces.d')
        ble.DIETPI_WIFI_TXT = str(self.dir / 'dietpi-wifi.txt')
        ble.NETWORKD_AP_OWNER = str(self.dir / 'networkd-ap-owner')
        ble.NETWORKD_AP_LOCK = str(self.dir / 'networkd-ap.lock')
        # A process the daemon stops leaves /proc (unless a test keeps it there)
        self.kill_clears_proc, self.killed = True, []

        def kill(pid, sig):
            self.killed.append(pid)
            os.kill(pid, sig)
            if self.kill_clears_proc:
                shutil.rmtree(Path(ble.PROC_DIR) / str(pid), ignore_errors=True)
        ble.os = types.SimpleNamespace(**{**vars(os), 'kill': kill})
        ble.NETWORKD_DIRS = tuple(str(self.dir / d) for d in ('etc-network', 'run-network', 'lib-network'))
        self.recoveries = []
        ble.recover_wifi_attempt = lambda: self.recoveries.append(True)
        Path(ble.ARMBIAN_RELEASE).write_text('BOARD=example\n')
        self.network_file = self.dir / '10-netplan-wlan0.network'
        self.network_file.write_text('[Match]\nName=wlan0\n\n[Network]\nDHCP=ipv4\nLinkLocalAddressing=ipv6\n')

    def restore(self):
        for n, v in self.saved.items():
            setattr(ble, n, v)
        ble.shutil.which = self.saved_which

    def use(self, tools):
        tools.network_file = tools.network_file or self.network_file
        ble._run = tools.run
        return tools

    def fake_proc(self, pid, comm, uids='0\t0\t0\t0', exe=None, argv=None):
        """/proc/<pid> as the daemon reads it."""
        d = Path(ble.PROC_DIR) / str(pid)
        d.mkdir(parents=True)
        (d / 'comm').write_text(comm + '\n')
        (d / 'status').write_text(f'Name:\t{comm}\nUid:\t{uids}\n')
        (d / 'cmdline').write_bytes(b''.join(a.encode() + b'\0' for a in argv or [comm]))
        os.symlink(exe or ble.shutil.which(comm), d / 'exe')

    def dhclient_child(self):
        """A real process that stands in for root's dhclient."""
        child = subprocess.Popen(['sleep', '30'])
        self.addCleanup(lambda: child.poll() is None and (child.kill(), child.wait()))
        self.fake_proc(child.pid, 'dhclient')
        return child


class NmcliPath:
    """subprocess as the unchanged nmcli code sees it on a board without nmcli."""
    DEVNULL = subprocess.DEVNULL
    CompletedProcess = subprocess.CompletedProcess
    TimeoutExpired = subprocess.TimeoutExpired

    def __init__(self):
        self.calls = []

    def run(self, cmd, **kwargs):
        self.calls.append(cmd[0])
        if cmd[0] == 'nmcli':
            raise FileNotFoundError(2, 'No such file or directory', 'nmcli')
        return subprocess.CompletedProcess(cmd, 0, b'', b'')

    def check_output(self, cmd, **kwargs):
        self.calls.append(cmd[0])
        raise FileNotFoundError(2, 'No such file or directory', cmd[0])


class ScopeTest(Patched):
    def test_armbian_and_dietpi_without_networkmanager(self):
        self.assertTrue(ble.wifi_without_nm())
        os.remove(ble.ARMBIAN_RELEASE)
        self.assertFalse(ble.wifi_without_nm())
        Path(ble.DIETPI_VERSION).write_text('G_DIETPI_VERSION_CORE=10\n')
        self.assertTrue(ble.wifi_without_nm())
        self.missing = set()
        self.assertFalse(ble.wifi_without_nm())

    def test_other_boards_without_networkmanager_keep_the_nmcli_path(self):
        os.remove(ble.ARMBIAN_RELEASE)
        tools = self.use(FakeTools())
        old = ble.subprocess = NmcliPath()
        self.assertEqual(ble.scan_wifi_networks(), [])
        result = ble.configure_wifi('ExampleHome', 'passphrase')
        self.assertFalse(result['connected'])
        self.assertIn('nmcli', result['error'])
        self.assertIn('nmcli', old.calls)
        self.assertEqual(tools.calls, [])
        self.assertEqual(self.wpa.calls, [])


class ScanWithoutNetworkManagerTest(Patched):
    def test_scan_uses_iw_and_leaves_an_up_radio_alone(self):
        tools = self.use(FakeTools(link_up=True))
        nets = ble.scan_wifi_networks()
        self.assertEqual(nets[0]['ssid'], 'ExampleHome')
        self.assertIn('iw dev wlan0 scan', tools.calls)
        self.assertFalse([c for c in tools.calls if c.startswith('ip link set') or c.startswith('rfkill')])

    def test_scan_leaves_a_link_whose_state_cannot_be_told(self):
        for tools in (FakeTools(link_up=False, fail={'ip -o link show dev wlan0': 'Cannot open netlink socket'}),
                      FakeTools(link_up=False)):
            if not tools.fail:
                real_run = tools.run
                tools.run = lambda cmd, timeout=10, real_run=real_run, **kw: (
                    subprocess.CompletedProcess(cmd, 0, '', '') if cmd[:3] == ['ip', '-o', 'link']
                    else real_run(cmd, timeout, **kw))
            self.use(tools)
            self.blocked = ['0']
            self.assertEqual(ble.scan_wifi_networks(), [])
            self.assertFalse([c for c in tools.calls if c.startswith(('ip link set', 'iw dev wlan0 scan'))])
            self.assertEqual(tools.calls[-1], 'rfkill block 0')

    def test_scan_needs_a_station_interface(self):
        tools = FakeTools(link_up=False)
        real_run = tools.run
        tools.run = lambda cmd, timeout=10, **kw: (
            subprocess.CompletedProcess(cmd, 1, tools.iw_dev, 'command failed') if cmd == ['iw', 'dev']
            else real_run(cmd, timeout, **kw))
        for tools in (tools, FakeTools(link_up=False, iw_dev='phy#0\n\tInterface wlan0\n\t\ttype AP\n'),
                      FakeTools(link_up=False, iw_dev='')):
            self.use(tools)
            self.blocked = ['0']
            self.assertEqual(ble.scan_wifi_networks(), [])
            self.assertEqual([c for c in tools.calls if c != 'iw dev'], [])

    def test_scan_puts_a_down_and_blocked_radio_back(self):
        tools = self.use(FakeTools(link_up=False))
        self.blocked = ['0']
        ble.scan_wifi_networks()
        calls = tools.calls
        self.assertLess(calls.index('rfkill unblock 0'), calls.index('ip link set dev wlan0 up'))
        self.assertLess(calls.index('ip link set dev wlan0 up'), calls.index('iw dev wlan0 scan'))
        self.assertLess(calls.index('iw dev wlan0 scan'), calls.index('ip link set dev wlan0 down'))
        self.assertEqual(calls[-1], 'rfkill block 0')

    def test_each_radio_keeps_its_own_rfkill_state(self):
        tools = self.use(FakeTools())
        ble.wifi_rfkill_ids = lambda iface: ['0', '1']
        self.blocked = ['1']
        ble.scan_wifi_networks()
        self.assertEqual([c for c in tools.calls if c.startswith('rfkill')], ['rfkill unblock 1', 'rfkill block 1'])

    def test_link_that_cannot_come_up_is_reported(self):
        tools = self.use(FakeTools(link_up=False, link_up_rc=2))
        with self.assertLogs(ble.log, level='ERROR') as logs:
            ble.log.disabled = False
            try:
                self.assertEqual(ble.scan_wifi_networks(), [])
            finally:
                ble.log.disabled = True
        self.assertIn('RF-kill', logs.output[0])
        self.assertNotIn('iw dev wlan0 scan', tools.calls)

    def test_radio_that_will_not_go_back_is_tried_twice_and_reported(self):
        tools = self.use(FakeTools(link_up=False, fail={'ip link set dev wlan0 down': 'Operation not permitted'}))
        self.blocked = ['0']
        with self.assertLogs(ble.log, level='ERROR') as logs:
            ble.log.disabled = False
            try:
                ble.scan_wifi_networks()
            finally:
                ble.log.disabled = True
        self.assertEqual(tools.calls.count('ip link set dev wlan0 down'), 2)
        self.assertEqual(tools.calls.count('rfkill block 0'), 1)
        self.assertIn('ip link set dev wlan0 down failed', logs.output[0])

    def test_busy_radio_falls_back_to_the_last_scan(self):
        tools = self.use(FakeTools(scan_rc=240, scan_err='command failed: Device or resource busy (-16)'))
        nets = ble.scan_wifi_networks()
        self.assertEqual(tools.calls.count('iw dev wlan0 scan'), 3)
        self.assertIn('iw dev wlan0 scan dump', tools.calls)
        self.assertEqual(len(nets), 5)

    def test_scan_that_runs_too_long_gives_the_results_so_far(self):
        timed_out = "Command '['iw', 'dev', 'wlan0', 'scan']' timed out after 25 seconds"
        tools = self.use(FakeTools(scan_rc=127, scan_err=timed_out))
        self.assertEqual(len(ble.scan_wifi_networks()), 5)
        self.assertEqual(tools.calls.count('iw dev wlan0 scan'), 3)
        self.assertIn('iw dev wlan0 scan dump', tools.calls)
        self.use(FakeTools(scan_rc=127, scan_err=timed_out, dump_output=''))
        self.assertEqual(ble.scan_wifi_networks(), [])

    def test_a_scan_that_runs_out_every_time_still_ends_inside_a_stop(self):
        # Each command takes all the time it is given, and putting the radio back takes both tries
        timed_out = "Command '['iw', 'dev', 'wlan0', 'scan']' timed out after 25 seconds"
        tools = self.use(FakeTools(link_up=False, scan_rc=127, scan_err=timed_out,
                                   fail={'ip link set dev wlan0 down': 'timed out', 'rfkill block 0': 'timed out'}))
        self.blocked = ['0']
        start, back, real = self.clock.now, [], tools.run

        def run(cmd, timeout=10, **kwargs):
            if cmd == ['ip', 'link', 'set', 'dev', 'wlan0', 'down']:
                back.append(self.clock.now)
            self.clock.now += timeout
            return real(cmd, timeout, **kwargs)
        ble._run = run
        self.assertEqual(len(ble.scan_wifi_networks_iw()), 5)
        self.assertLessEqual(back[0] - start, ble.WIFI_SCAN_S)
        self.assertLess(self.clock.now - start, ble.WIFI_STOP_WAIT_S)
        self.assertEqual(tools.calls[-4:], ['ip link set dev wlan0 down'] * 2 + ['rfkill block 0'] * 2)

    def test_other_scan_errors_give_no_stale_list(self):
        tools = self.use(FakeTools(scan_rc=161, scan_err='command failed: Operation not supported (-95)'))
        self.assertEqual(ble.scan_wifi_networks(), [])
        self.assertNotIn('iw dev wlan0 scan dump', tools.calls)

    def test_empty_scan_is_not_retried_from_the_cache(self):
        tools = self.use(FakeTools(scan_output=''))
        self.assertEqual(ble.scan_wifi_networks(), [])
        self.assertNotIn('iw dev wlan0 scan dump', tools.calls)

    def test_no_iw_gives_an_empty_list(self):
        tools = self.use(FakeTools())
        ble.shutil.which = lambda tool: None
        self.assertEqual(ble.scan_wifi_networks(), [])
        self.assertEqual(tools.calls, [])

    def test_scan_waits_out_nothing_while_a_change_runs(self):
        tools = self.use(FakeTools())
        with ble._wifi_lock:
            self.assertEqual(ble.scan_wifi_networks(), [])
        self.assertEqual(tools.calls, [])

    def test_no_scan_while_away_mode_has_the_radio_or_starts(self):
        tools = self.use(FakeTools(link_up=False))
        Path(ble.NETWORKD_AP_OWNER).write_text('wlan0 1\n')
        self.assertEqual(ble.scan_wifi_networks_iw(), [])
        Path(ble.NETWORKD_AP_OWNER).unlink()
        fd = os.open(ble.NETWORKD_AP_LOCK, os.O_WRONLY | os.O_CREAT, 0o600)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX)
        self.assertEqual(ble.scan_wifi_networks_iw(), [])
        self.assertFalse([c for c in tools.calls if 'scan' in c or c.startswith(('ip link set', 'rfkill'))])
        fcntl.flock(fd, fcntl.LOCK_UN)
        self.assertTrue(ble.scan_wifi_networks_iw())

    def test_a_stop_waits_for_a_scan_and_its_cleanup(self):
        tools = self.use(FakeTools(link_up=False))
        during, real = [], tools.run

        def run(cmd, timeout=10, **kwargs):
            if cmd[:3] == ['iw', 'dev', 'wlan0'] and 'scan' in cmd:
                during.append(ble.wifi_settled(0))
            return real(cmd, timeout, **kwargs)
        ble._run = run
        self.assertTrue(ble.scan_wifi_networks_iw())
        self.assertEqual(set(during), {False})
        self.assertTrue(ble.wifi_settled(0))

class CredentialsTest(unittest.TestCase):
    def test_rules(self):
        self.assertIsNone(ble.wifi_credentials_problem('ExampleHome', 'passphrase'))
        self.assertIsNone(ble.wifi_credentials_problem('Open Cafe', ''))
        self.assertIsNone(ble.wifi_credentials_problem('ExampleHome', 'a' * 64))
        self.assertIsNone(ble.wifi_credentials_problem('x' * 32, 'passphrase'))
        self.assertIsNotNone(ble.wifi_credentials_problem('', 'passphrase'))
        self.assertIsNotNone(ble.wifi_credentials_problem('x' * 33, 'passphrase'))
        self.assertIsNotNone(ble.wifi_credentials_problem('Example\nHome', 'passphrase'))
        self.assertIsNotNone(ble.wifi_credentials_problem('ExampleHome', 'short'))
        self.assertIsNotNone(ble.wifi_credentials_problem('ExampleHome', 'x' * 64))
        self.assertIsNotNone(ble.wifi_credentials_problem('ExampleHome', 'pass\nphrase'))
        for ssid, password in (('Example\ud800Home', 'passphrase'), ('ExampleHome', 'pass\udfffphrase')):
            self.assertEqual(ble.wifi_credentials_problem(ssid, password), 'Network name and password must be valid text')

    def test_psk_matches_the_ieee_test_vector(self):
        self.assertEqual(ble.wpa_psk('IEEE', 'password'),
                         'f42c6fc52df0ebef9ebb4b90b38a5f902e83fe1b135a70e23aed762e9710a12e')
        self.assertEqual(ble.wpa_psk('IEEE', 'AB' * 32), 'ab' * 32)

    def test_a_stop_waits_for_a_join_or_undo_under_way(self):
        self.assertTrue(ble.wifi_settled(0))
        started, release = threading.Event(), threading.Event()

        def work():
            with ble.wifi_operation():
                started.set()
                release.wait(5)
        t = threading.Thread(target=work)
        t.start()
        started.wait(5)
        self.assertFalse(ble.wifi_settled(0.05))
        threading.Timer(0.1, release.set).start()
        self.assertTrue(ble.wifi_settled(5))
        t.join(5)

class WholeValueTest(Patched):
    def test_a_last_newline_does_not_pass_a_check(self):
        self.assertIsNotNone(ble.wifi_credentials_problem('ExampleHome', 'a' * 64 + '\n'))
        self.assertEqual(ble.wpa_psk('ExampleHome', 'A' * 64), 'a' * 64)
        self.assertNotEqual(ble.wpa_psk('ExampleHome', 'a' * 63 + '\n'), 'a' * 63 + '\n')
        self.assertFalse(ble.netplan_keeps('a' * 64))
        ble.save_attempt({'iface': 'wlan0\n', 'ssid': 'Open Cafe', 'id': None, 'online': True,
                          'dhcp': ['networkd', None], 'saved': {}})
        self.assertEqual(ble.load_attempt_marker(), {})
        tools = self.use(FakeTools())
        ble.wifi_backend = lambda iface: None
        result = ble.configure_wifi_without_nm('Open Cafe', 'passphrase', 'sentryusb\n')
        self.assertEqual(result['error'], 'Hostname must be letters, digits and hyphens')
        self.assertFalse([c for c in tools.calls if c.startswith('hostnamectl')])





class WifiConfigWriteTest(Patched):
    def setUp(self):
        super().setUp()
        self.sent, self.done = [], threading.Event()
        status = types.SimpleNamespace(uuid=ble.WIFI_STATUS_UUID,
                                       send_notification=lambda value: self.sent.append(json.loads(bytes(value))))
        service = types.SimpleNamespace(path='/test/service', get_characteristics=lambda: [status])
        self.config = ble.WifiConfigCharacteristic(None, 0, service)
        saved = (ble.is_authenticated, ble.GLib.idle_add, ble.wifi_credentials_problem, ble._join_wifi)

        def put_back():
            ble.is_authenticated, ble.GLib.idle_add, ble.wifi_credentials_problem, ble._join_wifi = saved
        self.addCleanup(put_back)
        ble.is_authenticated = lambda options: True
        ble.GLib.idle_add = lambda fn: (fn(), self.done.set())

    def write(self, text):
        self.config.WriteValue(list(text.encode()), {})
        self.assertTrue(self.done.wait(5), 'no status after the join')
        return self.sent

    def test_text_that_cannot_be_encoded_gets_a_status(self):
        self.use(FakeTools())
        for body in ('{"ssid": "Example\\ud800Home", "password": "passphrase"}',
                     '{"ssid": "ExampleHome", "password": "pass\\udfffphrase"}'):
            self.sent.clear()
            self.done.clear()
            self.assertEqual(self.write(body)[1:], [{'connected': False, 'ip': '',
                                                    'error': 'Network name and password must be valid text'}])
        self.assertEqual(self.wpa.calls, [])

    def test_a_failed_join_still_gets_a_status(self):
        def fails(error):
            raise error
        real_check, real_join = ble.wifi_credentials_problem, ble._join_wifi
        for check, join, error in ((lambda *a: 1 / 0, real_join, 'division by zero'),
                                   (real_check, lambda *a: fails(RuntimeError()), 'Wi-Fi setup failed'),
                                   (real_check, lambda ssid, password, hostname, result: result, 'Wi-Fi setup failed')):
            ble.wifi_credentials_problem, ble._join_wifi = check, join
            self.sent.clear()
            self.done.clear()
            self.assertEqual(self.write('{"ssid": "ExampleHome", "password": "passphrase"}')[1:],
                             [{'connected': False, 'ip': '', 'error': error}])


class WpaConfTest(unittest.TestCase):
    def test_network_block_replaced_others_kept(self):
        text = ble.wpa_conf_with_network(WPA_CONF, 'ExampleHome', 'new-passphrase')
        self.assertTrue(text.startswith('ctrl_interface=DIR=/run/wpa_supplicant GROUP=netdev\nupdate_config=1\ncountry=US\n'))
        self.assertNotIn('old-passphrase', text)
        self.assertIn('ssid="Example Guest"', text)
        self.assertEqual(text.count('ssid="ExampleHome"'), 1)
        psk = ble.wpa_psk('ExampleHome', 'new-passphrase')
        self.assertTrue(text.endswith('network={\n\tssid="ExampleHome"\n\tscan_ssid=1\n\tkey_mgmt=WPA-PSK\n'
                                      f'\tpsk={psk}\n\tpriority=5\n}}\n'))
        self.assertNotIn('new-passphrase', text)
        opened = ble.wpa_conf_with_network(WPA_CONF, 'Open Cafe', '')
        self.assertTrue(opened.endswith('network={\n\tssid="Open Cafe"\n\tscan_ssid=1\n\tkey_mgmt=NONE\n\tpriority=5\n}\n'))
        self.assertIn('old-passphrase', opened)

    def test_ssids_with_quotes_backslashes_or_non_ascii_go_hex(self):
        for ssid in ('Café 5G', 'Say "hi"', 'Back\\slash'):
            text = ble.wpa_conf_with_network('', ssid, 'passphrase')
            self.assertIn('\tssid=' + ssid.encode().hex() + '\n', text)
            again = ble.wpa_conf_with_network(text, ssid, 'other-passphrase')
            self.assertEqual(again.count('network={'), 1)

    def test_existing_blocks_matched_as_wpa_supplicant_reads_them(self):
        # Quoted values are taken raw (first to last quote); P"..." values are C-escaped
        conf = ('network={\n\tssid="Say "hi""\n\tpsk="one-passphrase"\n}\n'
                'network={\n\tssid=P"Back\\\\slash \\"5G\\""\n\tpsk="two-passphrase"\n}\n')
        self.assertEqual(ble.wpa_block_ssid(['\tssid="Say "hi""']), 'Say "hi"')
        self.assertEqual(ble.wpa_block_ssid(['\tssid=P"Back\\\\slash \\"5G\\""']), 'Back\\slash "5G"')
        replaced = ble.wpa_conf_with_network(conf, 'Back\\slash "5G"', 'new-passphrase')
        self.assertNotIn('two-passphrase', replaced)
        self.assertIn('one-passphrase', replaced)

    def test_lines_are_read_as_wpa_supplicant_reads_them(self):
        for line, read in (('\tssid="Cafe #1" # main\n', 'ssid="Cafe #1"'), ('}  # home\n', '}'),
                           ('# network={\n', ''), ('\tpriority=5 #top\r\n', 'priority=5'),
                           ('\tpsk="pa#ss"\n', 'psk="pa#ss"'), ('\tssid="a"#b"\n', 'ssid="a"'),
                           ('\tssid="open # quote\n', 'ssid="open')):
            self.assertEqual(ble.wpa_conf_line(line), read, line)

    def test_block_that_ends_in_a_comment_takes_no_other_block_with_it(self):
        guest = 'network={ # guest\n\tssid="Example Guest" # theirs\n\tpsk="guest-passphrase"\n\tpriority=3 # x\n}\n'
        home = 'network={\n\tssid="ExampleHome" # main\n\tpsk="old-passphrase"\n\tpriority=9\n} # home\n'
        cafe = 'network={\n\tssid="Cafe #1"\n\tpsk="cafe-passphrase"\n}\n'
        text = ble.wpa_conf_with_network(home + guest + cafe, 'ExampleHome', 'new-passphrase')
        self.assertTrue(text.startswith(guest + cafe))
        self.assertNotIn('old-passphrase', text)
        self.assertIn('\tpriority=4\n}\n', text)
        again = ble.wpa_conf_with_network(text, 'Cafe #1', 'other-passphrase')
        self.assertNotIn('cafe-passphrase', again)
        self.assertIn('guest-passphrase', again)

    def test_c_escape_decoding(self):
        self.assertEqual(ble.decode_c_escapes('ExampleHome'), 'ExampleHome')
        self.assertEqual(ble.decode_c_escapes('Caf\\xc3\\xa9 \\"5G\\"'), 'Café "5G"')
        self.assertEqual(ble.decode_c_escapes('back\\\\slash'), 'back\\slash')
        self.assertEqual(ble.decode_c_escapes('tab\\there\\101'), 'tab\there' + 'A')


    def test_escapes_read_as_printf_decode_reads_them(self):
        # wpa_supplicant's printf_decode: an unknown escape keeps only its character, \x takes one or two hex
        # digits, octal one to three, a last lone backslash goes
        for text, value in (('Lab\\b', 'Labb'), ('a\\x4', 'a\x04'), ('a\\x41b', 'aAb'), ('a\\xZ', 'aZ'),
                            ('ab\\', 'ab'), ('\\101\\60', 'A0'), ('\\"q\\"', '"q"'), ('t\\tn\\n', 't\tn\n'),
                            ('\\e\\\\', '\x1b\\'), ('caf\\xc3\\xa9', 'café')):
            self.assertEqual(ble.decode_c_escapes(text), value, text)

    def test_a_p_quoted_name_is_read_as_wpa_supplicant_reads_it(self):
        conf = 'network={\n\tssid=P"Lab\\b"\n\tkey_mgmt=NONE\n}\n'
        # Labb's block: a network named with a real backslash is another one and leaves it
        self.assertIn('ssid=P"Lab\\b"', ble.wpa_conf_with_network(conf, 'Lab\\b', 'passphrase'))
        self.assertNotIn('ssid=P"Lab\\b"', ble.wpa_conf_with_network(conf, 'Labb', 'passphrase'))

    def test_lines_end_at_a_line_feed_alone(self):
        conf = ('network={\n\tssid="A\vB\u2028C\x1cD"\n\tkey_mgmt=NONE\n}\r\n'
                'network={\r\n\tssid="E"\r\n\tkey_mgmt=NONE\r\n}\n')
        self.assertEqual([ble.wpa_block_ssid(b) for b in ble.wpa_conf_networks(conf)], ['A\vB\u2028C\x1cD', 'E'])
        self.assertTrue(ble.wpa_conf_whole(conf))
        self.assertIn('ssid="A\vB\u2028C\x1cD"', ble.wpa_conf_with_network(conf, 'E', ''))
        self.assertFalse(ble.wpa_conf_whole(conf[:-2]))
        self.assertFalse(ble.wpa_conf_whole('}\n' + conf))



class ProcessTest(Patched):
    def test_config_file_of_the_running_wpa_supplicant(self):
        self.assertEqual(ble.wpa_supplicant_conf('wlan0'), '/run/netplan/wpa-wlan0.conf')
        self.procs = [ifupdown_supplicant('/etc/wpa_supplicant/wpa_supplicant.conf')]
        self.assertEqual(ble.wpa_supplicant_conf('wlan0'), '/etc/wpa_supplicant/wpa_supplicant.conf')
        self.procs = [(9, 'wpa_supplicant', ['wpa_supplicant', '-iwlan1', '-c/etc/wlan1.conf', '-N',
                                             '-i', 'wlan0', '-c', '/etc/wlan0.conf'])]
        self.assertEqual(ble.wpa_supplicant_conf('wlan0'), '/etc/wlan0.conf')
        self.procs = [(9, 'wpa_supplicant', ['wpa_supplicant', '-u', '-s', '-O', '/run/wpa_supplicant'])]
        self.assertIsNone(ble.wpa_supplicant_conf('wlan0'))
        self.procs = [(9, 'wpa_supplicant', ['wpa_supplicant', '-i', 'wlan0', '-c', 'wlan0.conf'])]
        self.assertIsNone(ble.wpa_supplicant_conf('wlan0'))
        self.procs = []
        self.assertIsNone(ble.wpa_supplicant_conf('wlan0'))

    def test_control_socket_request_and_reply(self):
        import socket
        import threading
        ble.socket = socket
        ble._wpa_send = self.saved['_wpa_send']
        ble.WPA_CTRL_DIR = str(self.dir)
        server = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        self.addCleanup(server.close)
        server.bind(str(self.dir / 'wlan0'))
        server.settimeout(5)
        got = []

        def answer():
            data, sender = server.recvfrom(4096)
            got.append((data, sender))
            server.sendto(b'OK\n', sender)
        worker = threading.Thread(target=answer, daemon=True)
        worker.start()
        ble._WPA_CLIENT_IDS = itertools.count(1000)
        taken = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        self.addCleanup(taken.close)
        taken.bind(f'\0sentryusb-ble-{os.getpid()}-1000')
        self.assertEqual(ble.wpa_request('wlan0', 'SET_NETWORK', '2', 'psk', '"pass word"'), 'OK')
        worker.join(5)
        self.assertEqual(got, [(b'SET_NETWORK 2 psk "pass word"', f'\0sentryusb-ble-{os.getpid()}-1001'.encode())])
        self.assertIsNone(ble.wpa_request('wlan1', 'PING'))

    def test_socket_that_cannot_be_made_is_no_reply(self):
        def no_socket(*args):
            raise OSError(24, 'Too many open files')
        ble.socket = types.SimpleNamespace(socket=no_socket, AF_UNIX=1, SOCK_DGRAM=2)
        ble._wpa_send = self.saved['_wpa_send']
        self.assertIsNone(ble.wpa_request('wlan0', 'PING'))

    def test_network_rows_without_flags_are_kept(self):
        self.wpa.on = None
        self.assertEqual(ble.wpa_networks('wlan0'), {'0': ('ExampleHome', ''), '1': ('Example Guest', '')})

    def test_every_page_of_the_network_list_is_read(self):
        self.wpa = FakeWpa(saved=('ExampleHome', 'Example Guest', 'Open Cafe'), on=None)
        self.wpa.page = 1
        ble._wpa_send = self.wpa.send
        self.assertEqual(ble.wpa_networks('wlan0'), {'0': ('ExampleHome', ''), '1': ('Example Guest', ''),
                                                     '2': ('Open Cafe', '')})
        self.assertEqual(self.wpa.calls, ['LIST_NETWORKS', 'LIST_NETWORKS LAST_ID=0', 'LIST_NETWORKS LAST_ID=1',
                                          'LIST_NETWORKS LAST_ID=2'])

    def test_network_list_that_is_cut_short_or_wrong_is_no_list(self):
        header = 'network id / ssid / bssid / flags'
        for reply in ('FAIL', '', header + '\n0\tExampleHome\tany', header + '\nx\tExampleHome\tany\t'):
            ble._wpa_send = lambda iface, command, timeout=10, reply=reply: reply.encode() + b'\n'
            self.assertIsNone(ble.wpa_networks('wlan0'), reply)
        ble._wpa_send = lambda iface, command, timeout=10: (header + '\n0\tExampleHome\tany\t\n').encode()
        self.assertIsNone(ble.wpa_networks('wlan0'))
        self.wpa = FakeWpa(on=None)
        self.wpa.page = 1
        send, start = self.wpa.send, self.clock.now

        def slow(iface, command, timeout=10):
            self.clock.sleep(min(3, timeout))
            return send(iface, command, timeout) if timeout >= 3 else None
        ble._wpa_send = slow
        self.assertIsNone(ble.wpa_networks('wlan0', 8))
        self.assertLessEqual(self.clock.now - start, 8.5)

    def test_one_deadline_covers_the_send_and_the_reply(self):
        ble._wpa_send = self.saved['_wpa_send']
        timeouts, clock, send_takes = [], self.clock, [7]

        class Socket:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def bind(self, name):
                pass

            def connect(self, path):
                pass

            def settimeout(self, value):
                timeouts.append(value)

            def send(self, data):
                clock.sleep(send_takes[0])

            def recv(self, size):
                return b'PONG\n'
        ble.socket = types.SimpleNamespace(socket=lambda *a: Socket(), AF_UNIX=1, SOCK_DGRAM=2)
        self.assertEqual(ble.wpa_request('wlan0', 'PING', timeout=8), 'PONG')
        self.assertEqual(timeouts, [8, 1])
        timeouts.clear()
        send_takes[0] = 9
        self.assertIsNone(ble.wpa_request('wlan0', 'PING', timeout=8))
        self.assertEqual(timeouts, [8])

    def test_only_root_processes_of_the_real_binary_count(self):
        which = ble.shutil.which
        self.fake_proc(10, 'dhclient', argv=['dhclient', '-4', 'wlan0'])
        self.fake_proc(11, 'dhclient', uids='1000\t1000\t1000\t1000')
        self.fake_proc(12, 'dhclient', uids='1000\t0\t0\t0')
        self.fake_proc(13, 'dhclient', exe=str(self.dir / 'dhclient'))
        self.fake_proc(14, 'dhclient', exe=which('dhclient') + ' (deleted)')
        self.fake_proc(15, 'python3', exe='/usr/bin/python3')
        self.fake_proc(16, 'wpa_supplicant', argv=['wpa_supplicant', '-i', 'wlan0', '-c', '/etc/wlan0.conf'])
        self.fake_proc(17, 'wpa_supplicant', uids='1000\t1000\t1000\t1000',
                       argv=['wpa_supplicant', '-i', 'wlan0', '-c', '/etc/shadow'])
        found = sorted(self.saved['processes']())
        self.assertEqual(found, [(10, 'dhclient', ['dhclient', '-4', 'wlan0']), (14, 'dhclient', ['dhclient']),
                                 (16, 'wpa_supplicant', ['wpa_supplicant', '-i', 'wlan0', '-c', '/etc/wlan0.conf'])])
        ble.processes = self.saved['processes']
        self.assertEqual(ble.wpa_supplicant_conf('wlan0'), '/etc/wlan0.conf')
        self.assertFalse(ble.trusted_process(99, 'dhclient'))
        ble.shutil.which = lambda tool: None
        self.assertFalse(ble.trusted_process(10, 'dhclient'))
        ble.shutil.which = which

    def test_dhclient_is_started_again_only_with_options_it_can_be_trusted_with(self):
        self.assertEqual(ble.dhclient_args(DHCLIENT[2], 'wlan0'), DHCLIENT[2][1:])
        self.assertEqual(ble.dhclient_args(['dhclient', '-nw', 'wlan0'], 'wlan0'), ['-nw', 'wlan0'])
        for extra in (['-sf', '/tmp/x.sh'], ['-cf', '/tmp/x.conf'], ['-e', 'X=1'], ['-6'], ['-pf', '/etc/x'],
                      ['-lf', '/var/lib/dhcp/../../etc/shadow'], ['--version'], ['eth0'], ['wlan0'], ['-pf']):
            self.assertIsNone(ble.dhclient_args(['/sbin/dhclient', 'wlan0'] + extra, 'wlan0'), extra)
        self.assertIsNone(ble.dhclient_args(['/sbin/dhclient', '-4'], 'wlan0'))
        tools = self.use(FakeTools(networkd=False))
        child = self.dhclient_child()
        self.procs = [(child.pid, 'dhclient', ['/sbin/dhclient', '-sf', '/tmp/x.sh', 'wlan0'])]
        self.assertFalse(ble.renew_dhcp('wlan0', ('dhclient', DHCLIENT[2])))
        self.assertIsNone(child.poll())
        self.assertFalse([c for c in tools.calls if 'dhclient' in c])
        stranger = subprocess.Popen(['sleep', '30'])
        self.addCleanup(lambda: (stranger.kill(), stranger.wait()))
        self.procs = [(stranger.pid, 'dhclient', DHCLIENT[2])]
        self.assertTrue(ble.renew_dhcp('wlan0', ('dhclient', DHCLIENT[2])))
        self.assertIsNone(stranger.poll())
        self.assertEqual(tools.calls[-1].split()[0], '/usr/sbin/dhclient')

    def test_dhcp_client_of_the_wifi_interface(self):
        self.use(FakeTools(networkd=True))
        self.assertEqual(ble.dhcp_client('wlan0')[0], 'networkd')
        self.use(FakeTools(networkd=False))
        eth = (201, 'dhclient', ['/sbin/dhclient', '-pf', '/run/dhclient.eth0.pid', 'eth0'])
        self.procs = [eth]
        self.assertIsNone(ble.dhcp_client('wlan0'))
        self.procs = [eth, DHCLIENT]
        self.assertEqual(ble.dhcp_client('wlan0'), ('dhclient', 200, DHCLIENT[2]))
        self.procs = [(301, 'dhcpcd', ['dhcpcd: eth0 [ip4]'])]
        self.assertIsNone(ble.dhcp_client('wlan0'))
        self.procs = [(302, 'dhcpcd', ['dhcpcd: [manager] [ip4] [ip6]'])]
        self.assertEqual(ble.dhcp_client('wlan0')[0], 'dhcpcd')
        self.procs = [(302, 'dhcpcd', ['dhcpcd: [manager] [ip4] [ip6]']), DHCLIENT]
        self.assertEqual(ble.dhcp_client('wlan0'), ('dhclient', 200, DHCLIENT[2]))
        self.procs = [(303, 'dhcpcd', ['dhcpcd: wlan0 [ip4]'])]
        self.assertEqual(ble.dhcp_client('wlan0')[0], 'dhcpcd')
        v6 = (204, 'dhclient', ['/sbin/dhclient', '-6', '-pf', '/run/dhclient6.wlan0.pid', 'wlan0'])
        self.procs = [v6]
        self.assertIsNone(ble.dhcp_client('wlan0'))
        self.procs = [v6, DHCLIENT]
        self.assertEqual(ble.dhcp_client('wlan0'), ('dhclient', 200, DHCLIENT[2]))

    def test_dhcpcd_for_ipv6_alone_is_not_the_ipv4_client(self):
        self.use(FakeTools(networkd=False))
        for argv in (['dhcpcd: wlan0 [ip6]'], ['dhcpcd: [manager] [ip6]'], ['/sbin/dhcpcd', '-6', 'wlan0'],
                     ['/sbin/dhcpcd', '--ipv6only', 'wlan0']):
            self.procs = [(305, 'dhcpcd', argv)]
            self.assertIsNone(ble.dhcp_client('wlan0'), argv)
        self.procs = [(306, 'dhcpcd', ['dhcpcd: wlan0 [ip4] [ip6]'])]
        self.assertEqual(ble.dhcp_client('wlan0')[0], 'dhcpcd')

    def test_dhclient_is_replaced_only_once_it_is_gone(self):
        tools = self.use(FakeTools(networkd=False))
        started = ' '.join(['/usr/sbin/dhclient', '-nw'] + DHCLIENT[2][1:])
        # It outlives the stop: no second one beside it
        self.kill_clears_proc = False
        old = self.dhclient_child()
        self.procs = [(old.pid, 'dhclient', DHCLIENT[2])]
        self.assertFalse(ble.renew_dhcp('wlan0', ('dhclient', DHCLIENT[2])))
        self.assertNotIn(started, tools.calls)
        # What runs as its pid now cannot be told for it: left alone
        other = subprocess.Popen(['sleep', '30'])
        self.addCleanup(lambda: other.poll() is None and (other.kill(), other.wait()))
        self.fake_proc(other.pid, 'dhclient', uids='1000\t1000\t1000\t1000')
        self.procs = [(other.pid, 'dhclient', DHCLIENT[2])]
        self.assertFalse(ble.renew_dhcp('wlan0', ('dhclient', DHCLIENT[2])))
        self.assertNotIn(other.pid, self.killed)
        self.assertNotIn(started, tools.calls)

    def test_each_dhcp_client_is_asked_its_own_way(self):
        tools = self.use(FakeTools(networkd=True))
        self.assertTrue(ble.renew_dhcp('wlan0', ('networkd', None)))
        self.assertIn('networkctl reconfigure wlan0', tools.calls)
        tools = self.use(FakeTools(networkd=False))
        # dhcpcd restricted to IPv4 is asked with -4, as dhcpcd(8) wants of every later command
        for argv, cmd in ((['dhcpcd: wlan0 [ip4]'], 'dhcpcd -4 -n wlan0'), (['dhcpcd: [manager] [ip4]'], 'dhcpcd -4 -n wlan0'),
                          (['/sbin/dhcpcd', '-4', '-q', 'wlan0'], 'dhcpcd -4 -n wlan0'),
                          (['dhcpcd: wlan0 [ip4] [ip6]'], 'dhcpcd -n wlan0'), (['/sbin/dhcpcd', '-q', '-b'], 'dhcpcd -n wlan0')):
            tools.calls.clear()
            self.assertTrue(ble.renew_dhcp('wlan0', ('dhcpcd', argv)))
            self.assertEqual(tools.calls, [cmd], argv)
        self.assertFalse(ble.renew_dhcp('wlan0', ('dhclient', None)))

    def test_dhclient_gets_a_unit_of_its_own_under_systemd(self):
        tools = self.use(FakeTools(networkd=False))
        self.procs = []
        ble.SYSTEMD_DIR = str(self.dir)
        self.assertTrue(ble.renew_dhcp('wlan0', ('dhclient', DHCLIENT[2])))
        self.assertEqual(tools.calls[-1], 'systemd-run --quiet --collect --service-type=forking '
                                          f'--unit=sentryusb-dhclient-wlan0-{int(self.clock.now * 1000)} -- '
                                          '/usr/sbin/dhclient -nw -4 -v -i -pf /run/dhclient.wlan0.pid '
                                          '-lf /var/lib/dhcp/dhclient.wlan0.leases wlan0')
        # Without systemd-run a dhclient started here would go with this service: the running one is left alone
        self.missing = {'nmcli', 'systemd-run'}
        old = self.dhclient_child()
        self.procs = [(old.pid, 'dhclient', DHCLIENT[2])]
        tools.calls.clear()
        self.assertFalse(ble.renew_dhcp('wlan0', ('dhclient', DHCLIENT[2])))
        self.assertEqual((tools.calls, self.killed, old.poll()), ([], [], None))
        # Outside systemd it is started directly
        ble.SYSTEMD_DIR = str(self.dir / 'no-systemd')
        self.assertTrue(ble.renew_dhcp('wlan0', ('dhclient', DHCLIENT[2])))
        self.assertTrue(tools.calls[-1].startswith('/usr/sbin/dhclient -nw '))

    def test_networkd_counts_only_with_dhcpv4_on(self):
        tools = self.use(FakeTools())
        for setting, on in (('DHCP=ipv4', True), ('DHCP=yes', True), ('DHCP = true', True), ('DHCP=no', False),
                            ('DHCP=ipv6', False), ('', False)):
            self.network_file.write_text(f'[Match]\nName=wlan0\n[Network]\n{setting}\n')
            self.assertEqual(ble.dhcp_client('wlan0') is not None, on, setting)
        tools.network_file = str(self.dir / 'missing.network')
        self.assertIsNone(ble.dhcp_client('wlan0'))

    def test_networkd_drop_ins_count(self):
        self.use(FakeTools())

        def dropin(where, name, setting):
            d = self.dir / where / (self.network_file.name + '.d')
            d.mkdir(parents=True, exist_ok=True)
            (d / name).write_text(f'[Network]\n{setting}\n')
        dropin('lib-network', '50-off.conf', 'DHCP=no')
        self.assertIsNone(ble.dhcp_client('wlan0'))
        dropin('etc-network', '50-off.conf', 'DHCP=ipv4')
        self.assertIsNotNone(ble.dhcp_client('wlan0'))
        dropin('run-network', '60-later.conf', 'DHCP=ipv6')
        self.assertIsNone(ble.dhcp_client('wlan0'))
        dropin('run-network', '60-later.conf', '[Link]\nDHCP=no')
        self.assertIsNotNone(ble.dhcp_client('wlan0'))
        (self.dir / 'run-network' / (self.network_file.name + '.d') / '70-bare.conf').write_text('DHCP=no\n')
        self.assertIsNotNone(ble.dhcp_client('wlan0'))

    def test_dhclient_that_is_gone_is_started_from_its_saved_arguments(self):
        tools = self.use(FakeTools(networkd=False))
        self.procs = []
        self.assertTrue(ble.renew_dhcp('wlan0', ('dhclient', DHCLIENT[2])))
        self.assertEqual(tools.calls[-1], '/usr/sbin/dhclient -nw -4 -v -i -pf /run/dhclient.wlan0.pid '
                                          '-lf /var/lib/dhcp/dhclient.wlan0.leases wlan0')

    def test_dhclient_is_started_again_the_way_ifup_started_it(self):
        tools = self.use(FakeTools(networkd=False))
        old = self.dhclient_child()
        self.procs = [(old.pid, 'dhclient', DHCLIENT[2])]
        self.assertTrue(ble.renew_dhcp('wlan0', ('dhclient', ['/sbin/dhclient', 'wlan0'])))
        self.assertEqual(old.wait(timeout=5), -15)
        self.assertFalse((Path(ble.PROC_DIR) / str(old.pid)).exists())
        started = ('/usr/sbin/dhclient -nw -4 -v -i -pf /run/dhclient.wlan0.pid '
                   '-lf /var/lib/dhcp/dhclient.wlan0.leases wlan0')
        self.assertIn(started, tools.calls)
        self.procs = [(old.pid, 'dhclient', started.split())]
        tools.calls.clear()
        ble.renew_dhcp('wlan0', ('dhclient', DHCLIENT[2]))
        self.assertEqual(tools.calls[-1], started)

    def test_a_dhcpcd_that_names_no_family_counts_only_with_a_lease(self):
        tools = self.use(FakeTools(networkd=False, ip=None))
        # Manager mode with privilege separation: root's process is the proxy, its title names no family
        self.procs = [NETPLAN_SUPPLICANT, (303, 'dhcpcd', ['dhcpcd: [privileged proxy]'])]
        self.assertIsNone(ble.dhcp_client('wlan0'))
        tools.ip = '192.0.2.20'
        self.assertEqual(ble.dhcp_client('wlan0'), ('dhcpcd', 303, ['dhcpcd: [privileged proxy]']))
        tools.ip = None
        self.procs.append((304, 'dhcpcd', ['dhcpcd: [manager] [ip4] [ip6]']))
        self.assertEqual(ble.dhcp_client('wlan0')[1], 304)
        self.procs[-1] = (304, 'dhcpcd', ['/sbin/dhcpcd', '-q', '-b'])
        self.assertEqual(ble.dhcp_client('wlan0')[1], 304)


@unittest.skipIf(yaml is None, 'python3-yaml not installed')
class NetplanTest(Patched):
    def put(self, name, text, mode=0o600, where='etc-netplan'):
        path = self.dir / where / name
        path.write_text(text)
        os.chmod(path, mode)
        return path

    def prepared(self, ssid):
        backend = ble.NetplanWifi('wlan0')
        return backend, backend.prepare(ssid)

    def aps(self, path):
        return yaml.safe_load(path.read_text())['network']['wifis']['wlan0']['access-points']

    def test_a_file_that_would_not_outlive_a_reboot_is_not_saved_in(self):
        self.use(FakeTools())
        volatile = self.dir / 'volatile'
        volatile.mkdir()
        (volatile / '20-wifi.yaml').write_text(NETPLAN_WIFI)
        os.symlink(volatile / '20-wifi.yaml', self.dir / 'etc-netplan' / '20-wifi.yaml')
        self.assertIsNone(self.prepared('Open Cafe')[1])
        ble.VOLATILE_DIRS = (str(volatile),)
        self.assertIn('does not outlive a reboot', self.prepared('Open Cafe')[1])

    def test_volatile_places_are_told_by_path_and_by_mount(self):
        ble.VOLATILE_DIRS = ('/run', '/tmp', '/dev/shm')
        # Mounts at a path of their own: the test's temp folder may itself be under /tmp
        top = '/sentryusb-test-mounts'
        mounts = ('/dev/root / ext4 rw 0 0\ntmpfs /run tmpfs rw 0 0\n'
                  f'tmpfs {top}/ram\\040disk tmpfs rw 0 0\n/dev/sda1 {top}/ram\\040disk/kept ext4 rw 0 0\n')
        ble._proc_mounts = lambda: mounts
        for path in ('/run/netplan/x.yaml', '/tmp/x', '/dev/shm/x', f'{top}/ram disk/x'):
            self.assertTrue(ble.volatile(path), path)
        for path in ('/etc/netplan/x.yaml', '/etc/wpa_supplicant/wpa_supplicant.conf', f'{top}/ram disk/kept/x',
                     '/running/x'):
            self.assertFalse(ble.volatile(path), path)
        # A link is followed to where it points
        os.symlink('/run/x.conf', self.dir / 'link.conf')
        self.assertTrue(ble.volatile(str(self.dir / 'link.conf')))

    def test_backend_told_by_the_running_wpa_supplicant(self):
        backend = ble.wifi_backend('wlan0')
        self.assertIsInstance(backend, ble.NetplanWifi)
        self.assertEqual(backend.netdef, 'wlan0')

    def test_network_settings_match_what_netplan_writes(self):
        self.use(FakeTools())
        self.assertEqual(ble.NetplanWifi('wlan0').network('ExampleHome', 'pass word#1'),
                         [('ssid', '"ExampleHome"'), ('key_mgmt', 'WPA-PSK WPA-PSK-SHA256 SAE'), ('ieee80211w', '1'),
                          ('psk', '"pass word#1"')])
        self.assertEqual(ble.NetplanWifi('wlan0').network('Open Cafe', ''), [('ssid', '"Open Cafe"'), ('key_mgmt', 'NONE')])

        def wpa2(password):
            return [('ssid', '"ExampleHome"'), ('key_mgmt', 'WPA-PSK'), ('psk', ble.wpa_psk('ExampleHome', password))]
        for password in ('pass word"#', 'back\\slash', 'Café-pass', 'AB' * 32):
            self.assertEqual(ble.NetplanWifi('wlan0').network('ExampleHome', password), wpa2(password))
        for older in ('0.106-2+deb12u1', ''):
            self.use(FakeTools(netplan_version=older))
            self.assertEqual(ble.NetplanWifi('wlan0').network('ExampleHome', 'passphrase'), wpa2('passphrase'))

    def test_saved_access_point_limits_are_what_netplan_writes(self):
        five = ' '.join(str(5000 + 5 * c) for c in sorted(ble._NETPLAN_BANDS['5GHz']))
        for entry, limits in (({}, []), (None, []), ({'channel': '6'}, []),
                              ({'bssid': '02:00:00:00:00:01'}, [('bssid', '02:00:00:00:00:01')]),
                              ({'hidden': 'true'}, [('scan_ssid', '1')]), ({'hidden': 'no'}, []),
                              ({'band': '5GHz'}, [('freq_list', five)]),
                              ({'band': '2.4GHz', 'channel': '6'}, [('freq_list', '2437')]),
                              ({'band': '2.4G', 'channel': '14'}, [('freq_list', '2484')]),
                              ({'band': '5G', 'channel': '36', 'mode': 'infrastructure'}, [('freq_list', '5180')])):
            self.assertEqual(ble.netplan_ap_limits(entry), limits, entry)
        for entry in ({'mode': 'adhoc'}, {'mode': 'ap'}, {'band': '6GHz'}, {'band': '5GHz', 'channel': '15'},
                      {'band': '5GHz', 'channel': 'x'}, {'bssid': 'not-a-mac'}, {'bssid': '02:00:00:00:00:01 1'}):
            self.assertIsNone(ble.netplan_ap_limits(entry), entry)

    def test_access_point_netplan_limits_in_a_way_bluetooth_cannot_is_refused(self):
        self.put('20-wifi.yaml', NETPLAN_WIFI.replace('          band: "5GHz"\n', '          mode: adhoc\n'))
        self.assertEqual(self.prepared('ExampleHome')[1], 'ExampleHome is saved in Netplan with settings Bluetooth '
                                                          'setup cannot use; change it with armbian-config')
        self.assertIsNone(self.prepared('Example Guest')[1])

    def test_limits_added_while_the_network_was_tried_stop_the_save(self):
        wifi = self.put('20-wifi.yaml', NETPLAN_WIFI)
        backend, _ = self.prepared('ExampleHome')
        self.use(FakeTools())
        wifi.write_text(NETPLAN_WIFI.replace('          band: "5GHz"\n', '          band: "2.4GHz"\n'))
        with self.assertRaisesRegex(RuntimeError, 'changed while the network was tried'):
            backend.persist('ExampleHome', 'new-passphrase')

    def test_password_netplan_may_not_keep_is_saved_as_its_wpa2_key(self):
        wifi = self.put('20-wifi.yaml', NETPLAN_WIFI)
        backend, _ = self.prepared('ExampleHome')
        self.use(FakeTools())
        backend.persist('ExampleHome', 'pass word"#')
        self.assertEqual(self.aps(wifi)['ExampleHome'],
                         {'auth': {'key-management': 'psk', 'password': ble.wpa_psk('ExampleHome', 'pass word"#')},
                          'band': '5GHz'})
        self.assertNotIn('pass word', wifi.read_text())

    def test_names_netplan_cannot_write_are_refused(self):
        self.put('20-wifi.yaml', NETPLAN_WIFI)
        for ssid in ('Back\\slash', 'Say "hi" #2'):
            self.assertEqual(self.prepared(ssid)[1], 'This network name cannot be saved in Netplan')
        self.assertIsNone(self.prepared('Say "hi"')[1])

    def test_names_wpa_supplicant_would_read_back_otherwise_are_refused(self):
        self.put('20-wifi.yaml', NETPLAN_WIFI)
        for ssid in ('bs\bx', 'form\ffeed', 'v\vtab'):
            self.assertEqual(self.prepared(ssid)[1], 'This network name cannot be saved in Netplan', repr(ssid))
        self.assertIsNone(self.prepared('tab\tok')[1])

    def test_channel_0_is_the_whole_band(self):
        five = ' '.join(str(5000 + 5 * c) for c in sorted(ble._NETPLAN_BANDS['5GHz']))
        self.assertEqual(ble.netplan_ap_limits({'band': '5GHz', 'channel': '0'}), [('freq_list', five)])
        self.put('20-wifi.yaml', NETPLAN_WIFI.replace('          band: "5GHz"\n',
                                                      '          band: "5GHz"\n          channel: 0\n'))
        backend, refused = self.prepared('ExampleHome')
        self.assertIsNone(refused)
        self.assertEqual(backend.limits, [('freq_list', five)])

    def test_file_with_yaml_anchors_is_refused(self):
        shared = NETPLAN_WIFI.replace('    wlan0:\n', '    wlan0: &wifi\n') + '    wlan1: *wifi\n'
        wifi = self.put('20-wifi.yaml', shared)
        self.assertEqual(self.prepared('Example Guest')[1],
                         f'{wifi} uses YAML anchors; change Wi-Fi with armbian-config')
        self.put('20-wifi.yaml', NETPLAN_WIFI.replace('band: "5GHz"', 'band: &b "5GHz"'))
        self.assertIn('uses YAML anchors', self.prepared('Example Guest')[1])

    def test_network_named_in_another_file_meanwhile_stops_the_save(self):
        wifi = self.put('20-wifi.yaml', NETPLAN_WIFI)
        backend, _ = self.prepared('Example Guest')
        tools = self.use(FakeTools())
        before = wifi.read_text()
        self.put('30-later.yaml', NETPLAN_WIFI.replace('"ExampleHome"', '"Example Guest"')
                 .replace('band: "5GHz"', 'bssid: "02:00:00:00:00:02"'))
        with self.assertRaisesRegex(RuntimeError, 'changed while the network was tried'):
            backend.persist('Example Guest', 'guest-passphrase')
        self.assertEqual(wifi.read_text(), before)
        self.assertNotIn('netplan generate', tools.calls)

    def test_entries_without_a_value_stay_as_they_were(self):
        wifi = self.put('20-wifi.yaml', NETPLAN_WIFI.replace('      access-points:\n',
                                                             '      access-points:\n        "Empty":\n'))
        backend, _ = self.prepared('Example Guest')
        self.use(FakeTools())
        backend.persist('Example Guest', 'guest-passphrase')
        self.assertIn('        "Empty":\n', wifi.read_text())
        self.assertIsNone(self.aps(wifi)['Empty'])

    def test_network_added_to_the_wifi_file_others_kept(self):
        self.put('10-dhcp-all-interfaces.yaml', NETPLAN_ETHERNET)
        wifi = self.put('20-wifi.yaml', NETPLAN_WIFI, mode=0o644)
        backend, refused = self.prepared('Example Guest')
        self.assertIsNone(refused)
        self.assertEqual(backend.path, str(wifi))
        tools = self.use(FakeTools())
        backend.persist('Example Guest', '12345678')
        self.assertEqual(tools.calls, ['netplan generate'])
        text = wifi.read_text()
        for line in ('  version: 2\n', '      dhcp4: yes\n', '      optional: false\n',
                     '          password: 0123456789\n', '        "Example Guest":\n',
                     '          password: "12345678"\n'):
            self.assertIn(line, text)
        self.assertEqual(self.aps(wifi)['ExampleHome'], {'password': '0123456789', 'band': '5GHz'})
        self.assertEqual(os.stat(wifi).st_mode & 0o777, 0o600)
        self.assertEqual((self.dir / 'etc-netplan' / '10-dhcp-all-interfaces.yaml').read_text(), NETPLAN_ETHERNET)

    def test_known_network_gets_the_new_password_and_keeps_its_band(self):
        with_auth = NETPLAN_WIFI.replace('          band: "5GHz"\n',
                                         '          band: "5GHz"\n          auth:\n            key-management: sae\n')
        wifi = self.put('20-wifi.yaml', with_auth)
        backend, _ = self.prepared('ExampleHome')
        self.use(FakeTools())
        backend.persist('ExampleHome', 'new-passphrase')
        self.assertEqual(self.aps(wifi), {'ExampleHome': {'password': 'new-passphrase', 'band': '5GHz'}})
        self.assertIn('        "ExampleHome":\n          password: "new-passphrase"\n          band: "5GHz"\n',
                      wifi.read_text())

    def test_quoted_values_stay_quoted_and_plain_ones_plain(self):
        looks_typed = ('12345678', 'yes', 'on', 'null', '~', '0x1A', '1e3')
        aps = ''.join(f'        "{v}":\n          password: \'{v}\'\n' for v in looks_typed)
        wifi = self.put('20-wifi.yaml', NETPLAN_WIFI.replace('      access-points:\n', '      access-points:\n' + aps))
        backend, _ = self.prepared('Open Cafe')
        self.use(FakeTools())
        backend.persist('Open Cafe', 'passphrase')
        text = wifi.read_text()
        for v in looks_typed:
            self.assertIn(f'        "{v}":\n          password: "{v}"\n', text)
            self.assertEqual(self.aps(wifi)[v], {'password': v})
        network = yaml.safe_load(text)['network']
        self.assertEqual((network['version'], network['wifis']['wlan0']['dhcp4']), (2, True))
        self.assertIn('          password: 0123456789\n', text)

    def test_awkward_names_and_line_separators_stay_quoted(self):
        wifi = self.put('20-wifi.yaml', NETPLAN_WIFI)
        ssid = 'Café: "5G"\u2028 '
        backend, _ = self.prepared(ssid)
        self.use(FakeTools())
        backend.persist(ssid, 'pa#ss: word')
        loaded = yaml.load(wifi.read_text(), Loader=yaml.BaseLoader)
        self.assertEqual(loaded['network']['wifis']['wlan0']['access-points'][ssid], {'password': 'pa#ss: word'})
        self.assertNotIn('\u2028', wifi.read_text())

    def test_open_network_has_no_password(self):
        wifi = self.put('20-wifi.yaml', NETPLAN_WIFI)
        backend, _ = self.prepared('Open Cafe')
        self.use(FakeTools())
        backend.persist('Open Cafe', '')
        self.assertEqual(self.aps(wifi)['Open Cafe'], {})

    def test_file_naming_the_network_is_the_one_changed(self):
        named = self.put('20-wifi.yaml', NETPLAN_WIFI)
        self.put('30-wifis-dhcp.yaml', NETPLAN_WIFI.replace('ExampleHome', 'Example Guest'))
        backend, refused = self.prepared('ExampleHome')
        self.assertEqual((backend.path, refused), (str(named), None))
        backend, refused = self.prepared('Open Cafe')
        self.assertEqual((backend.path, refused), (str(self.dir / 'etc-netplan' / '30-wifis-dhcp.yaml'), None))

    def test_network_in_two_files_is_refused(self):
        self.put('20-wifi.yaml', NETPLAN_WIFI)
        self.put('30-wifis-dhcp.yaml', NETPLAN_WIFI)
        _, refused = self.prepared('ExampleHome')
        self.assertIn('more than one', refused)

    def test_wifi_beside_other_settings_is_never_rewritten(self):
        mixed = NETPLAN_ETHERNET + '  wifis:\n    wlan0:\n      access-points:\n        "ExampleHome":\n          password: "secret-pass"\n'
        self.put('50-mixed.yaml', mixed)
        _, refused = self.prepared('Example Guest')
        self.assertIn('50-mixed.yaml', refused)
        self.assertIn('armbian-config', refused)

    def test_wifi_outside_etc_netplan_is_refused(self):
        self.put('20-wifi.yaml', NETPLAN_WIFI, where='run-netplan')
        _, refused = self.prepared('ExampleHome')
        self.assertIn('run-netplan', refused)
        self.put('20-wifi.yaml', NETPLAN_WIFI)
        _, refused = self.prepared('ExampleHome')
        self.assertIn('run-netplan', refused)

    def test_no_wifi_or_unreadable_files_are_refused(self):
        self.put('10-dhcp-all-interfaces.yaml', NETPLAN_ETHERNET)
        _, refused = self.prepared('ExampleHome')
        self.assertEqual(refused, 'Wi-Fi is not set up in Netplan')
        self.put('20-wifi.yaml', 'network: [unclosed\n')
        _, refused = self.prepared('ExampleHome')
        self.assertIn('cannot be read', refused)

    def test_save_is_taken_back_whole(self):
        wifi = self.put('20-wifi.yaml', NETPLAN_WIFI, mode=0o640)
        backend, _ = self.prepared('Example Guest')
        tools = self.use(FakeTools())
        backend.persist('Example Guest', 'guest-passphrase')
        backend.unpersist()
        self.assertEqual(wifi.read_text(), NETPLAN_WIFI)
        self.assertEqual(os.stat(wifi).st_mode & 0o777, 0o640)
        self.assertEqual(tools.calls, ['netplan generate', 'netplan generate'])

    def test_failed_generate_puts_the_file_back(self):
        wifi = self.put('20-wifi.yaml', NETPLAN_WIFI, mode=0o640)
        backend, _ = self.prepared('Example Guest')
        tools = self.use(FakeTools(fail={'netplan generate': 'Error in network definition: password: "secret"'}))
        for step in (lambda: backend.persist('Example Guest', '12345678'), backend.unpersist):
            with self.assertRaises(RuntimeError) as failed:
                step()
            self.assertEqual(str(failed.exception), 'netplan generate failed (exit 1)')
        self.assertEqual(wifi.read_text(), NETPLAN_WIFI)
        self.assertEqual(os.stat(wifi).st_mode & 0o777, 0o640)
        self.assertEqual(tools.calls, ['netplan generate', 'netplan generate'])
        self.use(FakeTools())
        backend.unpersist()
        self.assertIsNone(ble.NetplanWifi('wlan0').unpersist())


    def test_a_file_that_sets_a_key_twice_is_refused_at_prepare_and_save(self):
        self.use(FakeTools())
        wifi = self.dir / 'etc-netplan' / '20-wifi.yaml'
        twice = ('network:\n  version: 2\n  wifis:\n    wlan0:\n      dhcp4: yes\n      access-points:\n'
                 '        Home:\n          password: "home-password"\n    wlan0:\n      access-points:\n'
                 '        Guest:\n          password: "guest-password"\n')
        wifi.write_text(twice)
        backend = ble.NetplanWifi('wlan0')
        self.assertIn('sets the same key twice', backend.prepare('Open Cafe'))
        # In any of Netplan's files, at any depth
        wifi.write_text(NETPLAN_WIFI)
        other = self.dir / 'lib-netplan' / '10-eth.yaml'
        other.write_text('network:\n  ethernets:\n    eth0:\n      dhcp4: yes\n      dhcp4: no\n')
        self.assertIn('sets the same key twice', backend.prepare('Open Cafe'))
        other.unlink()
        self.assertIsNone(backend.prepare('Open Cafe'))
        # Again at the save
        wifi.write_text(NETPLAN_WIFI.replace('          band: "5GHz"\n', '          band: "5GHz"\n          band: "2.4GHz"\n'))
        with self.assertRaisesRegex(RuntimeError, 'sets the same key twice'):
            backend.persist('Open Cafe', 'passphrase')




class DietPiTest(Patched):
    def setUp(self):
        super().setUp()
        os.remove(ble.ARMBIAN_RELEASE)
        Path(ble.DIETPI_VERSION).write_text('G_DIETPI_VERSION_CORE=10\n')
        self.db = Path(ble.DIETPI_WIFI_DB)
        self.db.write_text(DIETPI_DB)
        os.chmod(self.db, 0o600)
        self.conf = Path(ble.DIETPI_WPA_CONF)
        self.conf.write_text(DIETPI_CONF)
        Path(ble.DIETPI_WIFIDB).write_text('#!/bin/bash\n')
        os.chmod(ble.DIETPI_WIFIDB, 0o755)
        self.procs = [ifupdown_supplicant(ble.DIETPI_WPA_CONF), DHCLIENT]

    def use(self, tools):
        tools.wifidb = tools.wifidb or (lambda: dietpi_wifidb_apply(self.db, self.conf))
        return super().use(tools)

    def slots(self, field):
        script = f'. "$1" && for i in 0 1 2 3 4; do printf "%s\\0" "${{aWIFI_{field}[$i]}}"; done'
        out = subprocess.run(['bash', '-c', script, '_', str(self.db)], capture_output=True, text=True, check=True)
        return out.stdout.split('\0')[:5]

    def test_backend_told_by_the_running_wpa_supplicant(self):
        self.assertIsInstance(ble.wifi_backend('wlan0'), ble.DietpiWifiDb)
        os.remove(self.db)
        backend = ble.wifi_backend('wlan0')
        self.assertIsInstance(backend, ble.WpaConfWifi)
        self.assertEqual(backend.conf, ble.DIETPI_WPA_CONF)
        self.procs = [ifupdown_supplicant(str(self.dir / 'missing.conf'))]
        self.assertIsNone(ble.wifi_backend('wlan0'))

    def test_wifi_set_up_with_the_access_point_is_refused(self):
        self.use(FakeTools())
        backends = (ble.DietpiWifiDb(), ble.WpaConfWifi(str(self.conf)))
        interfaces, extra = Path(ble.IFUPDOWN_INTERFACES), Path(ble.IFUPDOWN_INTERFACES_D) / 'wlan0'
        interfaces.write_text(AP_INTERFACES)
        for backend in backends:
            self.assertEqual(backend.prepare('Open Cafe'), ble.WIFI_WITH_AP)
        interfaces.write_text(AP_INTERFACES.replace('    wpa-roam', '#    wpa-roam'))
        for backend in backends:
            self.assertIsNone(backend.prepare('Open Cafe'))
        extra.parent.mkdir()
        extra.write_text('iface wlan0 inet manual\n\twpa-roam /etc/wpa_supplicant/wpa_supplicant.conf\n')
        self.assertEqual(backends[0].prepare('Open Cafe'), ble.WIFI_WITH_AP)
        extra.unlink()
        self.conf.write_text(DIETPI_CONF.replace('\tscan_ssid=1\n', '\tscan_ssid=1\n\tid_str="AP1"\n', 1))
        for backend in backends:
            self.assertEqual(backend.prepare('Open Cafe'), ble.WIFI_WITH_AP)

    def test_waiting_dietpi_wifi_txt_is_refused_before_and_at_the_save(self):
        self.use(FakeTools())
        waiting = Path(ble.DIETPI_WIFI_TXT)
        waiting.write_text("aWIFI_SSID[0]='Other'\n")
        refused = ble.DietpiWifiDb().prepare('Open Cafe')
        self.assertIn('/boot/dietpi-wifi.txt', refused)
        waiting.unlink()
        backend = ble.DietpiWifiDb()
        self.assertIsNone(backend.prepare('Open Cafe'))
        waiting.write_text("aWIFI_SSID[0]='Other'\n")
        with self.assertRaisesRegex(RuntimeError, 'dietpi-wifi.txt'):
            backend.persist('Open Cafe', 'passphrase')
        self.assertEqual(self.db.read_text(), DIETPI_DB)

    def test_network_only_in_the_config_is_refused(self):
        self.use(FakeTools())
        backend = ble.DietpiWifiDb()
        self.conf.write_text(DIETPI_CONF + 'network={\n\tssid="Hand Added"\n\tkey_mgmt=NONE\n}\n')
        self.assertIn("not, and saving would remove them", backend.prepare('Open Cafe'))
        # The network being set up may be one of them: it goes into the db now
        self.assertIsNone(backend.prepare('Hand Added'))
        self.conf.write_text(DIETPI_CONF + 'network={\n\tssid=c3\n\tkey_mgmt=NONE\n}\n')
        self.assertIsNotNone(backend.prepare('Open Cafe'))

    def test_missing_or_not_executable_dietpi_wifidb_is_refused(self):
        self.use(FakeTools())
        os.chmod(ble.DIETPI_WIFIDB, 0o644)
        self.assertIsInstance(ble.wifi_backend('wlan0'), ble.DietpiWifiDb)
        self.assertEqual(ble.DietpiWifiDb().prepare('Open Cafe'), 'Missing on this board: dietpi-wifidb')
        os.remove(ble.DIETPI_WIFIDB)
        self.assertIsInstance(ble.wifi_backend('wlan0'), ble.DietpiWifiDb)
        self.assertEqual(ble.DietpiWifiDb().prepare('Open Cafe'), 'Missing on this board: dietpi-wifidb')

    def test_priorities_read_as_wpa_supplicant_reads_them(self):
        for text, value in (('5', 5), ('0x10', 16), ('0X1f', 31), ('010', 8), (' 7', 7), ('+3', 3), ('-2', -2),
                            ('0', 0), ('2147483647', 2 ** 31 - 1)):
            self.assertEqual(ble.wpa_int(text), value, text)
        for text in ('08', '0x', '1.5', '7 ', '', 'x', '2147483648', '1e3'):
            self.assertIsNone(ble.wpa_int(text), text)
        own = ble.WpaConfWifi(str(self.conf))
        self.conf.write_text(WPA_CONF.replace('priority=4', 'priority=0x10'))
        self.assertIsNone(own.prepare('Open Cafe'))
        own.persist('Open Cafe', 'passphrase')
        self.assertIn('\tpriority=17\n', self.conf.read_text())
        for bad in ('priority=08', 'priority=2147483647'):
            self.conf.write_text(WPA_CONF.replace('priority=4', bad))
            self.assertIn('cannot go above', own.prepare('Open Cafe'), bad)
            with self.assertRaisesRegex(RuntimeError, 'cannot go above'):
                own.persist('Open Cafe', 'passphrase')

    def test_slot_of_the_network_or_the_first_free_one(self):
        self.use(FakeTools())
        backend = ble.DietpiWifiDb()
        self.assertIsNone(backend.prepare('ExampleHome'))
        self.assertEqual(backend.slot, 0)
        self.assertIsNone(backend.prepare("Example's Guest"))
        self.assertEqual(backend.slot, 1)
        self.assertIsNone(backend.prepare('Open Cafe'))
        self.assertEqual(backend.slot, 2)

    def test_full_slots_are_refused_not_evicted(self):
        self.use(FakeTools())
        self.db.write_text(''.join(f"aWIFI_SSID[{i}]='Net{i}'\naWIFI_KEYMGR[{i}]='NONE'\n" for i in range(5)))
        self.conf.write_text(''.join(f'network={{\n\tssid="Net{i}"\n\tscan_ssid=1\n\tkey_mgmt=NONE\n}}\n' for i in range(5)))
        before = self.db.read_text()
        refused = ble.DietpiWifiDb().prepare('Open Cafe')
        self.assertIn('All 5', refused)
        self.assertEqual(self.db.read_text(), before)
        self.assertIsNone(ble.DietpiWifiDb().prepare('Net3'))

    def test_names_dietpi_cannot_write_are_refused(self):
        self.use(FakeTools())
        self.assertEqual(ble.DietpiWifiDb().prepare('Say "hi" #2'), 'This network name cannot be saved by dietpi-wifidb')
        self.assertIsNone(ble.DietpiWifiDb().prepare('Say "hi"'))

    def test_unreadable_db_is_refused(self):
        self.use(FakeTools())
        self.db.write_text('aWIFI_SSID[0]=(\n')
        self.assertIn('cannot be read', ble.DietpiWifiDb().prepare('Open Cafe'))

    def test_network_goes_into_its_slot_and_dietpi_writes_the_config(self):
        tools = self.use(FakeTools())
        backend = ble.DietpiWifiDb()
        backend.prepare("Café's 5G")
        backend.persist("Café's 5G", 'new-passphrase')
        self.assertEqual(self.slots('SSID'), ['ExampleHome', "Example's Guest", "Café's 5G", '', ''])
        self.assertEqual(self.slots('KEY')[2], ble.wpa_psk("Café's 5G", 'new-passphrase'))
        self.assertEqual(self.slots('KEYMGR')[:3], ['WPA-PSK', 'WPA-PSK', 'WPA-PSK'])
        # dietpi-wifidb writes the other keys in their 64-hex form
        self.assertEqual(self.slots('KEY')[0], derived_psk('ExampleHome', 'old-passphrase'))
        self.assertNotIn('new-passphrase', self.db.read_text())
        self.assertEqual(os.stat(self.db).st_mode & 0o777, 0o600)
        apply = f'{ble.DIETPI_WIFIDB} 1'
        # dietpi-wifidb, then the slots read again to see it saved this network
        self.assertEqual(tools.calls[-2], apply)
        self.assertTrue(tools.calls[-1].startswith('bash -c'))
        self.assertEqual(tools.kwargs[apply]['env']['G_INTERACTIVE'], '0')
        self.assertIs(tools.kwargs[apply]['stdin'], subprocess.DEVNULL)

    def test_settings_dietpi_took_in_meanwhile_stay_and_the_save_fails(self):
        apply = f'{ble.DIETPI_WIFIDB} 1'
        tools = self.use(FakeTools())
        real_run = tools.run

        def run(cmd, timeout=10, **kwargs):
            if ' '.join(cmd) == apply:
                # A /boot/dietpi-wifi.txt that came meanwhile goes in place of the db
                self.db.write_text("aWIFI_SSID[0]='From The Card'\n")
                self.conf.write_text('network={\n\tssid="From The Card"\n\tkey_mgmt=NONE\n}\n')
            return real_run(cmd, timeout, **kwargs)
        ble._run = run
        backend = ble.DietpiWifiDb()
        self.assertIsNone(backend.prepare('Open Cafe'))
        with self.assertRaisesRegex(RuntimeError, 'DietPi applied other Wi-Fi settings'):
            backend.persist('Open Cafe', 'passphrase')
        backend.unpersist()
        self.assertEqual(self.slots('SSID'), ['From The Card', '', '', '', ''])
        self.assertIn('From The Card', self.conf.read_text())
        # The same name in the same slot with another key is not this network either
        for card in ("aWIFI_SSID[2]='Open Cafe'\naWIFI_KEY[2]='other-passphrase'\naWIFI_KEYMGR[2]='WPA-PSK'\n",
                     "aWIFI_SSID[2]='Open Cafe'\naWIFI_KEYMGR[2]='NONE'\n"):
            self.db.write_text(DIETPI_DB)
            self.conf.write_text(DIETPI_CONF)

            def run(cmd, timeout=10, card=card, **kwargs):
                if ' '.join(cmd) == apply:
                    self.db.write_text(DIETPI_DB + card)
                return real_run(cmd, timeout, **kwargs)
            ble._run = run
            backend = ble.DietpiWifiDb()
            self.assertIsNone(backend.prepare('Open Cafe'))
            with self.assertRaisesRegex(RuntimeError, 'DietPi applied other Wi-Fi settings'):
                backend.persist('Open Cafe', 'passphrase')

    def test_slot_taken_while_the_network_was_tried_is_not_overwritten(self):
        self.use(FakeTools())
        backend = ble.DietpiWifiDb()
        backend.prepare('Open Cafe')
        with open(self.db, 'a') as f:
            f.write("aWIFI_SSID[2]='Added Meanwhile'\naWIFI_KEYMGR[2]='NONE'\n")
        # In the db alone: dietpi-wifidb would add it to the config
        with self.assertRaisesRegex(RuntimeError, "has networks wpa_supplicant.conf does not"):
            backend.persist('Open Cafe', 'passphrase')
        with open(self.conf, 'a') as f:
            f.write(dietpi_conf_block('Added Meanwhile', '', 'NONE'))
        backend.persist('Open Cafe', 'passphrase')
        self.assertEqual(self.slots('SSID')[2:4], ['Added Meanwhile', 'Open Cafe'])

    def test_known_network_gets_its_slot_rewritten(self):
        self.use(FakeTools())
        backend = ble.DietpiWifiDb()
        backend.prepare('ExampleHome')
        backend.persist('ExampleHome', '')
        self.assertEqual(self.slots('SSID')[:2], ['ExampleHome', "Example's Guest"])
        self.assertEqual((self.slots('KEY')[0], self.slots('KEYMGR')[0], self.slots('PROTO')[0]), ('', 'NONE', ''))

    def test_failed_apply_puts_both_files_back(self):
        apply = f'{ble.DIETPI_WIFIDB} 1'
        tools = self.use(FakeTools(fail={apply: "aWIFI_KEY[0]='old-passphrase' is not valid"}))
        backend = ble.DietpiWifiDb()
        backend.prepare('Open Cafe')
        real_run = tools.run

        def run(cmd, timeout=10, **kwargs):
            if ' '.join(cmd) == apply:
                self.db.write_text('')
                self.conf.write_text('country=GB\n')
            return real_run(cmd, timeout, **kwargs)
        ble._run = run
        with self.assertRaises(RuntimeError) as failed:
            backend.persist('Open Cafe', '')
        self.assertEqual(str(failed.exception), 'dietpi-wifidb failed (exit 1)')
        backend.unpersist()
        self.assertEqual(self.db.read_text(), DIETPI_DB)
        self.assertEqual(self.conf.read_text(), DIETPI_CONF)
        ble.DietpiWifiDb().unpersist()

    def test_save_is_taken_back_whole(self):
        self.use(FakeTools())
        backend = ble.DietpiWifiDb()
        backend.prepare('Open Cafe')
        backend.persist('Open Cafe', 'passphrase')
        self.conf.write_text('country=GB\n')
        backend.unpersist()
        self.assertEqual((self.db.read_text(), self.conf.read_text()), (DIETPI_DB, DIETPI_CONF))
        own = ble.WpaConfWifi(str(self.conf))
        own.persist('Open Cafe', 'passphrase')
        own.unpersist()
        self.assertEqual(self.conf.read_text(), DIETPI_CONF)

    def test_without_the_db_the_block_goes_into_the_config_on_top(self):
        self.conf.write_text(WPA_CONF)
        os.chmod(self.conf, 0o644)
        backend = ble.WpaConfWifi(str(self.conf))
        self.assertIsNone(backend.prepare('ExampleHome'))
        backend.persist('ExampleHome', 'new-passphrase')
        text = self.conf.read_text()
        self.assertNotIn('old-passphrase', text)
        self.assertIn('guest-passphrase', text)
        self.assertIn('\tpriority=5\n', text)
        self.assertEqual(os.stat(self.conf).st_mode & 0o777, 0o600)
        self.conf.write_bytes(WPA_CONF.encode().replace(b'Example Guest', b'Caf\xe9'))
        backend.persist('Open Cafe', '')
        self.assertIn(b'ssid="Caf\xe9"', self.conf.read_bytes())


    def test_a_network_set_otherwise_in_the_config_is_refused(self):
        self.use(FakeTools())
        backend = ble.DietpiWifiDb()
        old_key = derived_psk('ExampleHome', 'old-passphrase')
        # A key fixed in wpa_supplicant.conf alone: dietpi-wifidb would put the db's old one back
        self.conf.write_text(DIETPI_CONF.replace(old_key, derived_psk('ExampleHome', 'fixed-passphrase')))
        self.assertIn('different settings for ExampleHome', backend.prepare('Open Cafe'))
        # The same key, written as its passphrase, is the same login
        self.conf.write_text(DIETPI_CONF.replace('psk=' + old_key, 'psk="old-passphrase"'))
        self.assertIsNone(backend.prepare('Open Cafe'))
        # A login setting dietpi-wifidb does not write for the slot, or a slot kind it writes with others
        self.conf.write_text(DIETPI_CONF.replace('\tscan_ssid=1\n', '\tscan_ssid=1\n\tieee80211w=2\n', 1))
        self.assertIn('different settings for ExampleHome', backend.prepare('Open Cafe'))
        self.conf.write_text(DIETPI_CONF.replace('\tkey_mgmt=WPA-PSK\n', '\tkey_mgmt=SAE\n', 1))
        self.assertIn('different settings for ExampleHome', backend.prepare('Open Cafe'))
        self.conf.write_text(DIETPI_CONF)
        self.db.write_text(DIETPI_DB.replace("aWIFI_KEYMGR[0]='WPA-PSK'", "aWIFI_KEYMGR[0]='WEP'"))
        self.assertIn('different settings for ExampleHome', backend.prepare('Open Cafe'))
        # The network being set up is written again whatever it had
        self.db.write_text(DIETPI_DB)
        self.conf.write_text(DIETPI_CONF.replace(old_key, '0' * 64))
        self.assertIsNone(backend.prepare('ExampleHome'))

    def test_settings_dietpi_wifidb_would_not_keep_are_refused(self):
        self.use(FakeTools())
        backend = ble.DietpiWifiDb()
        for extra in ('\tbssid=02:00:00:00:00:01\n', '\tpriority=7\n', '\tdisabled=1\n'):
            self.conf.write_text(DIETPI_CONF.replace('\tscan_ssid=1\n', '\tscan_ssid=1\n' + extra, 1))
            self.assertIn('different settings for ExampleHome', backend.prepare('Open Cafe'))
            # The network being set up is written again as it was tried
            self.assertIsNone(backend.prepare('ExampleHome'))
        # A comment sets nothing
        self.conf.write_text(DIETPI_CONF.replace('\tscan_ssid=1\n', '\tscan_ssid=1\n\t# note\n', 1))
        self.assertIsNone(backend.prepare('Open Cafe'))

    def test_a_save_that_changed_the_other_settings_goes_back(self):
        # A setting of the config's own outside the networks: dietpi-wifidb writes only its own
        conf = DIETPI_CONF.replace('update_config=1\n', 'update_config=1\np2p_disabled=1\n')
        self.conf.write_text(conf)
        self.use(FakeTools())
        backend = ble.DietpiWifiDb()
        self.assertIsNone(backend.prepare('Open Cafe'))
        with self.assertRaises(RuntimeError) as e:
            backend.persist('Open Cafe', 'passphrase')
        self.assertIn('changed other settings', str(e.exception))
        backend.unpersist()
        self.assertEqual((self.conf.read_text(), self.db.read_text()), (conf, DIETPI_DB))
        # Its own lines in another order or with comments are the same settings
        self.conf.write_text(DIETPI_CONF.replace('country=GB\n', '').replace('update_config=1\n',
                                                                            'update_config=1\ncountry=GB # here\n'))
        backend.persist('Open Cafe', 'passphrase')

    def test_a_plain_config_with_a_block_left_open_is_refused(self):
        self.use(FakeTools())
        own = ble.WpaConfWifi(str(self.conf))
        self.conf.write_text(WPA_CONF + 'network={\n\tssid="Half"\n')
        self.assertIn('not closed', own.prepare('Open Cafe'))
        self.conf.write_text(WPA_CONF)
        self.assertIsNone(own.prepare('Open Cafe'))

    def test_a_block_naming_its_ssid_twice_is_refused_by_both(self):
        self.use(FakeTools())
        twice = DIETPI_CONF.replace('\tssid="ExampleHome"\n', '\tssid="Example\'s Guest"\n\tssid="ExampleHome"\n', 1)
        self.conf.write_text(twice)
        self.assertIn('more than one ssid line', ble.DietpiWifiDb().prepare("Example's Guest"))
        self.assertIn('more than one ssid line', ble.WpaConfWifi(str(self.conf)).prepare("Example's Guest"))

    def test_another_network_scanned_otherwise_is_refused(self):
        self.use(FakeTools())
        for scan in ('\tscan_ssid=0\n', ''):
            self.conf.write_text(DIETPI_CONF.replace('\tscan_ssid=1\n', scan, 1))
            self.assertIn('different settings for ExampleHome', ble.DietpiWifiDb().prepare('Open Cafe'))
        self.conf.write_text(DIETPI_CONF.replace('\tscan_ssid=1\n', '\tscan_ssid=0\n\tscan_ssid=1\n', 1))
        self.assertIsNone(ble.DietpiWifiDb().prepare('Open Cafe'))

    def test_a_network_in_the_db_alone_is_refused(self):
        self.use(FakeTools())
        # Taken out of wpa_supplicant.conf by hand: dietpi-wifidb would put it back
        self.conf.write_text(DIETPI_CONF_HEAD + dietpi_conf_block('ExampleHome', 'old-passphrase', 'WPA-PSK'))
        self.assertIn("has networks wpa_supplicant.conf does not", ble.DietpiWifiDb().prepare('Open Cafe'))
        # Setting that network up again puts it back as tried
        self.assertIsNone(ble.DietpiWifiDb().prepare("Example's Guest"))

    def test_a_key_the_helper_could_not_convert_fails_the_save_and_both_go_back(self):
        def wifidb():
            # wpa_passphrase or mawk missing: the other network's key comes out empty in both files
            dietpi_wifidb_apply(self.db, self.conf)
            guest = derived_psk("Example's Guest", 'guest-passphrase')
            self.conf.write_text(self.conf.read_text().replace(guest, ''))
            self.db.write_text(self.db.read_text().replace(guest, ''))
        self.use(FakeTools(wifidb=wifidb))
        backend = ble.DietpiWifiDb()
        self.assertIsNone(backend.prepare('Open Cafe'))
        with self.assertRaisesRegex(RuntimeError, 'did not write all of wpa_supplicant.conf'):
            backend.persist('Open Cafe', 'passphrase')
        backend.unpersist()
        self.assertEqual((self.db.read_text(), self.conf.read_text()), (DIETPI_DB, DIETPI_CONF))

    def test_a_db_the_helper_cut_short_is_a_failed_save_not_other_settings(self):
        for cut in (lambda t: '', lambda t: t[:t.index('# Entry 1')]):
            self.db.write_text(DIETPI_DB)
            self.conf.write_text(DIETPI_CONF)

            def wifidb(cut=cut):
                dietpi_wifidb_apply(self.db, self.conf)
                self.db.write_text(cut(self.db.read_text()))
            self.use(FakeTools(wifidb=wifidb))
            backend = ble.DietpiWifiDb()
            self.assertIsNone(backend.prepare('Open Cafe'))
            with self.assertRaisesRegex(RuntimeError, 'did not write all of .*dietpi-wifi.db'):
                backend.persist('Open Cafe', 'passphrase')
            backend.unpersist()
            self.assertEqual((self.db.read_text(), self.conf.read_text()), (DIETPI_DB, DIETPI_CONF))

    def test_files_that_would_not_outlive_a_reboot_are_refused(self):
        self.use(FakeTools())
        ble.VOLATILE_DIRS = (str(self.dir),)
        self.assertIn('does not outlive a reboot', ble.DietpiWifiDb().prepare('Open Cafe'))
        self.assertIn('does not outlive a reboot', ble.WpaConfWifi(str(self.conf)).prepare('Open Cafe'))

    def test_a_network_saved_twice_is_refused_untouched(self):
        # Two places named Guest, set up with dietpi-config: WPA-PSK at one, open at the other
        db = (dietpi_db_entry(0, 'ExampleHome', 'old-passphrase', 'WPA-PSK') + dietpi_db_entry(1, 'Guest', 'guest-passphrase', 'WPA-PSK')
              + dietpi_db_entry(2, 'Guest', '', 'NONE') + dietpi_db_entry(3, '', '', '') + dietpi_db_entry(4, '', '', ''))
        conf = (DIETPI_CONF_HEAD + dietpi_conf_block('ExampleHome', 'old-passphrase', 'WPA-PSK')
                + dietpi_conf_block('Guest', 'guest-passphrase', 'WPA-PSK') + dietpi_conf_block('Guest', '', 'NONE'))
        self.db.write_text(db)
        self.conf.write_text(conf)
        tools = self.use(FakeTools(networkd=False))
        self.assertIn('Guest is saved more than once', ble.DietpiWifiDb().prepare('Guest'))
        ble.wifi_backend = self.saved['wifi_backend']
        result = ble.configure_wifi_without_nm('Guest', '')
        self.assertIn('Guest is saved more than once', result['error'])
        self.assertEqual([c for c in self.wpa.calls if c.split()[0] not in ('PING', 'STATUS', 'LIST_NETWORKS')], [])
        self.assertNotIn(f'{ble.DIETPI_WIFIDB} 1', tools.calls)
        self.assertEqual((self.db.read_text(), self.conf.read_text()), (db, conf))
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        # Twice in the db alone
        self.conf.write_text(conf.replace(dietpi_conf_block('Guest', '', 'NONE'), ''))
        self.assertIn('Guest is saved more than once', ble.DietpiWifiDb().prepare('Guest'))
        self.conf.write_text(conf)
        # Twice in the config alone, or in the plain config
        self.db.write_text(db.replace("aWIFI_SSID[2]='Guest'", "aWIFI_SSID[2]=''"))
        self.assertIn('Guest is saved more than once', ble.DietpiWifiDb().prepare('Guest'))
        self.assertIn('Guest is saved more than once', ble.WpaConfWifi(str(self.conf)).prepare('Guest'))
        self.assertEqual(self.conf.read_text(), conf)
        # Other networks are not held up by it
        self.assertIsNone(ble.WpaConfWifi(str(self.conf)).prepare('Open Cafe'))

    def test_the_check_after_the_helper_expects_what_was_there_before_the_save(self):
        # The save's own write changes another slot: what the slots were before the save says it should not
        real = ble._rewrite
        self.addCleanup(setattr, ble, '_rewrite', real)
        ble._rewrite = lambda state, data: real(state, data + (b"aWIFI_KEY[0]='overwritten-passphrase'\n"
                                                               if state['path'] == ble.DIETPI_WIFI_DB else b''))
        self.use(FakeTools())
        backend = ble.DietpiWifiDb()
        self.assertIsNone(backend.prepare('Open Cafe'))
        with self.assertRaisesRegex(RuntimeError, 'did not write all of wpa_supplicant.conf'):
            backend.persist('Open Cafe', 'passphrase')
        backend.unpersist()
        self.assertEqual((self.db.read_text(), self.conf.read_text()), (DIETPI_DB, DIETPI_CONF))

    def test_a_config_dietpi_wifidb_did_not_write_whole_fails_the_save_and_goes_back(self):
        mine = derived_psk('Open Cafe', 'passphrase')
        for broken in (lambda t: t[:t.rindex('}')], lambda t: t.replace('ssid="Open Cafe"', 'ssid="Other"'),
                       lambda t: t.replace(mine, derived_psk('Open Cafe', 'other-passphrase')),
                       lambda t: t.replace('ssid="ExampleHome"', 'ssid="Gone"')):
            self.db.write_text(DIETPI_DB)
            self.conf.write_text(DIETPI_CONF)

            def wifidb(broken=broken):
                dietpi_wifidb_apply(self.db, self.conf)
                self.conf.write_text(broken(self.conf.read_text()))
            self.use(FakeTools(wifidb=wifidb))
            backend = ble.DietpiWifiDb()
            self.assertIsNone(backend.prepare('Open Cafe'))
            with self.assertRaisesRegex(RuntimeError, 'did not write all of wpa_supplicant.conf'):
                backend.persist('Open Cafe', 'passphrase')
            backend.unpersist()
            self.assertEqual((self.db.read_text(), self.conf.read_text()), (DIETPI_DB, DIETPI_CONF))

    def test_a_db_that_cannot_be_read_back_is_put_back(self):
        def wifidb():
            dietpi_wifidb_apply(self.db, self.conf)
            tools.fail[[c for c in tools.calls if c.startswith('bash ')][-1]] = 'dietpi-wifi.db: Permission denied'
        tools = self.use(FakeTools(wifidb=wifidb))
        backend = ble.DietpiWifiDb()
        self.assertIsNone(backend.prepare('Open Cafe'))
        with self.assertRaisesRegex(RuntimeError, 'could not be read back'):
            backend.persist('Open Cafe', 'passphrase')
        # Not taken for settings DietPi applied meanwhile: both files go back
        backend.unpersist()
        self.assertEqual((self.db.read_text(), self.conf.read_text()), (DIETPI_DB, DIETPI_CONF))

    def test_a_name_with_a_vertical_tab_does_not_stop_later_joins(self):
        self.use(FakeTools())
        backend = ble.DietpiWifiDb()
        self.assertIsNone(backend.prepare('A\vB'))
        backend.persist('A\vB', 'passphrase')
        self.assertIn('ssid="A\vB"', self.conf.read_text())
        self.assertIsNone(ble.DietpiWifiDb().prepare('Open Cafe'))



class Backend:
    """Where a joined network is saved, as a fake."""
    tools = ()

    def __init__(self, refuse=None, fail=None):
        self.refuse, self.fail, self.saved, self.taken_back = refuse, fail, [], 0

    def network(self, ssid, password):
        return ble.NetplanWifi('wlan0').network(ssid, password)

    def prepare(self, ssid):
        return self.refuse

    def persist(self, ssid, password):
        if self.fail:
            raise RuntimeError(self.fail)
        self.saved.append((ssid, password))

    def unpersist(self):
        self.taken_back += 1


class JoinTest(Patched):
    def join(self, backend=None, tools=None, ssid='Open Cafe', password='passphrase', hostname=None):
        self.backend = backend or Backend()
        ble.wifi_backend = lambda iface: self.backend
        self.tools = self.use(tools or FakeTools())
        return ble.configure_wifi_without_nm(ssid, password, hostname)

    def assert_untouched(self):
        self.assertEqual([c for c in self.wpa.calls if c.split()[0] not in ('PING', 'STATUS', 'LIST_NETWORKS')], [])
        self.assertEqual(self.backend.saved, [])
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def assert_dropped(self, kept=False):
        self.assertIn('REMOVE_NETWORK 2', self.wpa.calls)
        self.assertIn('RECONFIGURE', self.wpa.calls)
        self.assertEqual(self.backend.saved, [])
        self.assertNotIn('2', self.wpa.nets)
        # Kept only when the board did not get back, so that the next start tries again
        self.assertEqual(os.path.exists(ble.WIFI_ATTEMPT_MARKER), kept)

    def test_joined_with_a_new_address_then_saved(self):
        result = self.join()
        self.assertEqual(result, {'connected': True, 'ip': '198.51.100.7', 'error': ''})
        self.assertEqual(self.backend.saved, [('Open Cafe', 'passphrase')])
        self.assertEqual(self.wpa.calls[self.wpa.calls.index('ADD_NETWORK'):][:7],
                         ['ADD_NETWORK', 'SET_NETWORK 2 ssid "Open Cafe"',
                          'SET_NETWORK 2 key_mgmt WPA-PSK WPA-PSK-SHA256 SAE', 'SET_NETWORK 2 ieee80211w 1',
                          'SET_NETWORK 2 psk "passphrase"', 'SELECT_NETWORK 2', 'STATUS'])
        self.assertEqual(self.wpa.on, '2')
        self.assertEqual(self.wpa.sent('ENABLE_NETWORK'), ['ENABLE_NETWORK 0', 'ENABLE_NETWORK 1'])
        self.assertNotIn('RECONFIGURE', self.wpa.calls)
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_board_with_the_access_point_is_refused_untouched(self):
        os.remove(ble.ARMBIAN_RELEASE)
        Path(ble.DIETPI_VERSION).write_text('G_DIETPI_VERSION_CORE=10\n')
        Path(ble.DIETPI_WIFI_DB).write_text(DIETPI_DB)
        Path(ble.DIETPI_WPA_CONF).write_text(DIETPI_CONF)
        Path(ble.DIETPI_WIFIDB).write_text('#!/bin/bash\n')
        os.chmod(ble.DIETPI_WIFIDB, 0o755)
        Path(ble.IFUPDOWN_INTERFACES).write_text(AP_INTERFACES)
        self.procs = [ifupdown_supplicant(ble.DIETPI_WPA_CONF), DHCLIENT]
        ble.wifi_backend = self.saved['wifi_backend']
        tools = self.use(FakeTools(networkd=False))
        result = ble.configure_wifi_without_nm('Open Cafe', 'passphrase')
        self.assertEqual(result['error'], ble.WIFI_WITH_AP)
        self.assertEqual([c for c in self.wpa.calls if c.split()[0] not in ('PING', 'STATUS', 'LIST_NETWORKS')], [])
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        self.assertNotIn(f'{ble.DIETPI_WIFIDB} 1', tools.calls)
        self.assertEqual(Path(ble.DIETPI_WIFI_DB).read_text(), DIETPI_DB)

    def test_reported_address_is_the_one_of_the_final_check(self):
        backend = Backend()
        persist = backend.persist

        def persist_and_get_another_address(ssid, password):
            persist(ssid, password)
            self.tools.ip = '198.51.100.99'
        backend.persist = persist_and_get_another_address
        self.assertEqual(self.join(backend=backend), {'connected': True, 'ip': '198.51.100.99', 'error': ''})

    def test_lease_counts_only_on_the_network_it_was_asked_for_on(self):
        tools = FakeTools(ip=None)
        real_run = tools.run

        def run(cmd, timeout=10, **kwargs):
            r = real_run(cmd, timeout, **kwargs)
            # The board moves to another saved network right after it asked on the first one
            if cmd == ['networkctl', 'reconfigure', 'wlan0'] and self.wpa.on == '0':
                self.wpa.on = '1'
            return r
        tools.run = run
        self.use(tools)
        renewal = {}
        self.assertEqual(ble.fresh_ipv4('wlan0', lambda st: True, ('networkd', None), renewal), '198.51.100.7')
        self.assertEqual(tools.calls.count('ip -4 addr flush dev wlan0 dynamic'), 2)
        self.assertEqual(tools.calls.count('networkctl reconfigure wlan0'), 2)
        self.assertEqual(renewal, {'on': ('1', 'Example Guest')})

    def test_request_that_fails_leaves_no_network_on_record(self):
        tools = FakeTools(ip=None)
        real_run = tools.run

        def run(cmd, timeout=10, **kwargs):
            r = real_run(cmd, timeout, **kwargs)
            if cmd == ['networkctl', 'reconfigure', 'wlan0'] and self.wpa.on == '0':
                self.wpa.on = '1'
                tools.fail['networkctl reconfigure wlan0'] = 'failed'
            return r
        tools.run = run
        self.use(tools)
        renewal = {}
        with self.assertRaisesRegex(RuntimeError, 'Could not ask for an address'):
            ble.fresh_ipv4('wlan0', lambda st: True, ('networkd', None), renewal)
        self.assertEqual(renewal, {})

    def test_rejoining_a_saved_network_drops_its_old_entry(self):
        self.join(ssid='Example Guest')
        self.assertEqual(self.wpa.sent('ENABLE_NETWORK'), ['ENABLE_NETWORK 0'])
        self.assertEqual(self.wpa.sent('REMOVE_NETWORK'), ['REMOVE_NETWORK 1'])

    def test_marker_names_the_dhcp_client_before_anything_changes(self):
        seen = []
        send = self.wpa.send

        def spy(iface, command, timeout=10):
            word = command.decode().split(' ')[0]
            if word in ('ADD_NETWORK', 'SELECT_NETWORK', 'ENABLE_NETWORK'):
                seen.append((word, json.loads(Path(ble.WIFI_ATTEMPT_MARKER).read_text())))
            return send(iface, command, timeout)
        ble._wpa_send = spy
        self.join()
        marker = {'iface': 'wlan0', 'ssid': 'Open Cafe', 'id': None, 'online': True, 'dhcp': ['networkd', None],
                  'saved': {'0': 'ExampleHome', '1': 'Example Guest'}}
        added = dict(marker, id='2')
        self.assertEqual(seen, [('ADD_NETWORK', marker), ('SELECT_NETWORK', added), ('ENABLE_NETWORK', added),
                                ('ENABLE_NETWORK', added)])
        self.assertFalse(Path(ble.WIFI_ATTEMPT_MARKER).exists())

    def test_hard_blocked_radio_is_refused_untouched(self):
        self.hard_blocked = ['0']
        self.assertEqual(self.join()['error'], ble.WIFI_OFF)
        self.assert_untouched()

    def test_join_waits_while_a_recovery_is_owed(self):
        owed = {'iface': 'wlan0', 'ssid': 'Other', 'id': '5', 'online': True, 'dhcp': ['networkd', None],
                'saved': {'0': 'ExampleHome'}}
        ble.save_attempt(owed)
        self.assertEqual(self.join()['error'], ble.WIFI_RECOVERING)
        self.assertEqual(self.wpa.calls, [])
        self.assertEqual(ble.load_attempt_marker(), owed)
        ble.save_attempt(dict(owed, iface='wlan1'))
        self.assertEqual(self.join()['error'], ble.WIFI_RECOVERING)
        ble.open = lambda path, *a, **kw: (_ for _ in ()).throw(OSError(errno.EMFILE, 'Too many open files'))
        self.addCleanup(lambda: vars(ble).pop('open', None))
        self.assertEqual(self.join()['error'], ble.WIFI_RECOVERING)
        del ble.open
        self.assertEqual(self.wpa.calls, [])
        Path(ble.WIFI_ATTEMPT_MARKER).write_text('not json')
        self.assertEqual(self.join()['error'], ble.WIFI_RECOVERING)
        self.assertEqual(self.wpa.calls, [])
        os.remove(ble.WIFI_ATTEMPT_MARKER)
        self.assertTrue(self.join()['connected'])

    def test_unreadable_state_before_the_join_is_refused(self):
        for silent in ('STATUS', 'LIST_NETWORKS'):
            self.wpa = FakeWpa()
            self.wpa.silent = {silent}
            ble._wpa_send = self.wpa.send
            self.assertEqual(self.join()['error'], "Could not read the board's Wi-Fi state; try again")
            self.assert_untouched()
        self.wpa = FakeWpa()
        ble._wpa_send = self.wpa.send
        result = self.join(tools=FakeTools(fail={'ip -4 -o addr show dev wlan0': 'Cannot open netlink socket'}))
        self.assertEqual(result['error'], "Could not read the board's Wi-Fi state; try again")
        self.assert_untouched()

    def test_failed_way_back_keeps_recovering_in_the_background(self):
        self.wpa.outcome = 'nothing'
        self.wpa.back = False
        self.join()
        self.assertEqual(self.recoveries, [True])
        self.assertTrue(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_failed_take_back_of_the_save_is_reported_and_kept_for_recovery(self):
        wpa = self.wpa
        backend = Backend()

        def persist(ssid, password):
            backend.saved.append((ssid, password))
            wpa.restart()
            wpa.outcome = 'nothing'

        def unpersist():
            raise OSError(30, 'Read-only file system')
        backend.persist, backend.unpersist = persist, unpersist
        result = self.join(backend=backend)
        self.assertFalse(result['connected'])
        self.assertIn('; the saved change could not be taken back: [Errno 30] Read-only file system', result['error'])
        self.assertEqual(wpa.on, '0')
        self.assertTrue(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        self.assertEqual(self.recoveries, [True])

    def test_failed_turn_back_on_after_a_rejoin_takes_the_save_back(self):
        wpa = self.wpa
        backend = Backend()

        def persist(ssid, password):
            backend.saved.append((ssid, password))
            wpa.saved.append(ssid)
            wpa.restart()
            wpa.enable_ok = False
        backend.persist = persist
        result = self.join(backend=backend)
        self.assertFalse(result['connected'])
        self.assertTrue(result['error'].startswith('The saved Wi-Fi networks could not be turned back on'))
        self.assertEqual(backend.taken_back, 1)

    def test_dhclient_that_did_not_start_again_is_started_on_the_way_back(self):
        live = [self.dhclient_child()]
        ble.processes = lambda: iter([(p.pid, 'dhclient', DHCLIENT[2]) for p in live if p.poll() is None]
                                     + list(self.procs))
        started = ' '.join(['/usr/sbin/dhclient', '-nw'] + DHCLIENT[2][1:])
        tools = FakeTools(networkd=False)
        real_run, starts = tools.run, []

        def run(cmd, timeout=10, **kwargs):
            if ' '.join(cmd) == started:
                starts.append(cmd)
                if len(starts) == 1:
                    tools.calls.append(started)
                    return subprocess.CompletedProcess(cmd, 1, '', 'cannot start')
            return real_run(cmd, timeout, **kwargs)
        tools.run = run
        result = self.join(tools=tools)
        self.assertIn('Could not ask for an address', result['error'])
        self.assertEqual(live[0].wait(timeout=5), -15)
        self.assertEqual(len(starts), 2)
        self.assertNotIn('not back', result['error'])

    def test_join_needs_a_station_interface(self):
        result = self.join(tools=FakeTools(iw_dev='phy#0\n\tInterface wlan0\n\t\ttype AP\n'))
        self.assertEqual(result['error'], 'Wi-Fi is not set up on this board')
        self.assert_untouched()
        tools = FakeTools()
        real_run = tools.run
        tools.run = lambda cmd, timeout=10, **kw: (
            subprocess.CompletedProcess(cmd, 1, tools.iw_dev, 'command failed') if cmd == ['iw', 'dev']
            else real_run(cmd, timeout, **kw))
        self.assertEqual(self.join(tools=tools)['error'], 'Wi-Fi is not set up on this board')
        self.assert_untouched()
        self.missing = {'nmcli', 'iw'}
        self.assertEqual(self.join()['error'], 'Missing on this board: iw')
        self.assert_untouched()

    def test_the_old_address_never_counts(self):
        tools = FakeTools(lease=None)
        result = self.join(tools=tools)
        self.assertEqual(self.recoveries, [True])
        self.assertEqual(result['ip'], '')
        self.assertEqual(result['error'], 'Open Cafe gave the board no address in time; '
                                          'the board is not back on its saved Wi-Fi yet')
        self.assert_dropped(kept=True)
        calls = tools.calls
        flush = calls.index('ip -4 addr flush dev wlan0 dynamic')
        self.assertLess(flush, calls.index('networkctl reconfigure wlan0'))

    def test_fixed_address_next_to_the_lease_stays_and_is_never_a_lease(self):
        for client in (None, (303, 'dhcpcd', ['dhcpcd: wlan0 [ip4]']), DHCLIENT):
            self.procs = [NETPLAN_SUPPLICANT, client] if client else [NETPLAN_SUPPLICANT]
            for lease in (None, '198.51.100.7'):
                self.wpa = FakeWpa()
                ble._wpa_send = self.wpa.send
                tools = FakeTools(networkd=client is None, static='192.0.2.50', lease=lease)
                result = self.join(tools=tools)
                if lease:
                    self.assertEqual(result['ip'], lease)
                else:
                    self.assertIn('no address in time', result['error'])
                    self.assertEqual(self.backend.saved, [])
                    os.remove(ble.WIFI_ATTEMPT_MARKER)
                self.assertTrue(tools.static_on)
                self.assertIn('ip -4 addr flush dev wlan0 dynamic', tools.calls)
                self.assertNotIn('ip -4 addr flush dev wlan0', tools.calls)

    def test_static_networkd_config_is_refused(self):
        for setting in ('DHCP=no', 'DHCP=ipv6', '#DHCP=yes', ''):
            self.network_file.write_text(f'[Match]\nName=wlan0\n\n[Network]\nAddress=192.0.2.50/24\n{setting}\n')
            result = self.join()
            self.assertIn('does not get its address over DHCP', result['error'])
            self.assert_untouched()
        self.network_file.write_text('[Network]\nDHCP=ipv4\n[DHCPv4]\nDHCP=no\n')
        self.assertTrue(self.join()['connected'])

    def stall_late(self, wait, stall):
        """From 3 s before the end of a wait of wait seconds, the parts in stall take their whole timeout and
        get no answer. Returns the stalled requests as (name, timeout)."""
        tools = self.use(FakeTools())
        send, run, stalled = self.wpa.send, tools.run, []
        start = self.clock.now

        def late(name, timeout):
            if name in stall and self.clock.now - start > wait - 3:
                stalled.append((name, timeout))
                self.clock.sleep(timeout)
                return True
            return False

        ble._wpa_send = lambda iface, command, timeout=10: (
            None if late(command.decode().split(' ')[0], timeout) else send(iface, command, timeout))
        ble._run = lambda cmd, timeout=10, **kw: (
            subprocess.CompletedProcess(cmd, 127, '', 'timed out') if cmd[:5] == ['ip', '-4', '-o', 'addr', 'show']
            and late('ip', timeout) else run(cmd, timeout=timeout, **kw))
        return stalled, start

    def test_association_wait_ends_on_time_when_wpa_supplicant_stops_answering(self):
        stalled, start = self.stall_late(ble.WIFI_JOIN_WAIT_S, ('STATUS', 'LIST_NETWORKS'))
        self.assertEqual(ble.wait_for_association('wlan0', lambda st: False, '0'), 'timeout')
        self.assertLessEqual(self.clock.now - start, ble.WIFI_JOIN_WAIT_S + 1)
        self.assertEqual(stalled, [('STATUS', 2.0)])

    def test_address_wait_ends_on_time_when_replies_stop(self):
        for stall, first in ((('STATUS',), 'STATUS'), (('ip', 'STATUS'), 'ip')):
            stalled, start = self.stall_late(ble.WIFI_DHCP_GRACE_S, stall)
            # On the network when it is asked for, never after
            confirmed = iter([True])
            self.assertEqual(ble.fresh_ipv4('wlan0', lambda st: next(confirmed, False), ('networkd', None)), '')
            self.assertLessEqual(self.clock.now - start, ble.WIFI_DHCP_GRACE_S + 1)
            self.assertEqual(stalled, [(first, 2.0)])

    def test_flush_is_checked(self):
        result = self.join(tools=FakeTools(fail={'ip -4 addr flush dev wlan0 dynamic': 'Operation not permitted'}))
        self.assertIn('Could not clear the old address', result['error'])
        self.assert_dropped(kept=True)
        os.remove(ble.WIFI_ATTEMPT_MARKER)
        result = self.join(tools=FakeTools(flush_keeps=True))
        self.assertIn('Could not clear the old address', result['error'])

    def test_dhcp_that_cannot_be_asked_again_fails_the_join(self):
        result = self.join(tools=FakeTools(fail={'networkctl reconfigure wlan0': 'Interface not managed'}))
        self.assertIn('Could not ask for an address', result['error'])
        self.assert_dropped(kept=True)

    def test_status_with_our_id_but_another_name_is_not_ours(self):
        self.wpa.impostor = True
        result = self.join()
        self.assertEqual(result['error'], 'Could not join Open Cafe in time')
        self.assertEqual(self.backend.saved, [])

    def test_restart_during_the_save_is_joined_again_from_the_saved_config(self):
        wpa = self.wpa
        backend = Backend()

        def persist(ssid, password):
            backend.saved.append((ssid, password))
            wpa.saved.append(ssid)
            wpa.restart()
        backend.persist = persist
        result = self.join(backend=backend)
        self.assertEqual(result, {'connected': True, 'ip': '198.51.100.7', 'error': ''})
        after = wpa.calls[wpa.calls.index('ENABLE_NETWORK 0'):]
        self.assertIn('RECONFIGURE', after)
        self.assertIn('SELECT_NETWORK 2', after[after.index('RECONFIGURE'):])
        self.assertEqual(wpa.on, '2')
        self.assertEqual(wpa.nets['2']['ssid'], 'Open Cafe')
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_failed_rejoin_after_the_save_takes_the_save_back(self):
        for in_config, error in ((False, 'Open Cafe is not in the saved config'),
                                 (True, 'Could not join Open Cafe in time')):
            wpa = self.wpa = FakeWpa()
            ble._wpa_send = wpa.send
            backend = Backend()

            def persist(ssid, password):
                backend.saved.append((ssid, password))
                if in_config:
                    wpa.saved.append(ssid)
                wpa.restart()
                wpa.outcome = 'nothing'
            backend.persist = persist
            result = self.join(backend=backend)
            self.assertFalse(result['connected'])
            self.assertEqual(result['error'], error)
            self.assertEqual(backend.taken_back, 1)
            self.assertEqual(wpa.on, '0')
            self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_saved_networks_wpa_supplicant_did_not_take_back_are_checked(self):
        self.wpa.enable_ok = False
        result = self.join()
        self.assertFalse(result['connected'])
        self.assertIn('RECONFIGURE', self.wpa.calls)
        self.assertEqual(self.backend.taken_back, 1)

    def test_save_that_holds_keeps_the_file(self):
        self.assertTrue(self.join()['connected'])
        self.assertEqual(self.backend.taken_back, 0)
        self.assertNotIn('RECONFIGURE', self.wpa.calls)

    def test_wrong_password_drops_the_network_and_goes_back(self):
        self.wpa.outcome = 'refuse'
        result = self.join()
        self.assertEqual(result['error'], 'Could not join Open Cafe; check the password')
        self.assert_dropped()
        self.assertLess(self.wpa.calls.index('REMOVE_NETWORK 2'), self.wpa.calls.index('RECONFIGURE'))
        self.assertEqual(self.wpa.on, '0')
        self.assertLess(self.clock.now - 1000, 20)

    def test_network_that_never_shows_up_times_out(self):
        self.wpa.outcome = 'nothing'
        result = self.join()
        self.assertEqual(result['error'], 'Could not join Open Cafe in time')
        self.assert_dropped()
        self.assertGreaterEqual(self.clock.now - 1000, ble.WIFI_JOIN_WAIT_S)

    def test_not_back_on_saved_wifi_is_said_and_left_for_the_next_start(self):
        self.wpa.outcome = 'nothing'
        self.wpa.back = False
        result = self.join()
        self.assertTrue(result['error'].endswith('; the board is not back on its saved Wi-Fi yet'))
        self.assertTrue(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_board_that_was_offline_is_not_waited_for(self):
        self.wpa.outcome = 'nothing'
        self.wpa.on = None
        self.wpa.back = False
        result = self.join(tools=FakeTools(ip=None))
        self.assertEqual(result['error'], 'Could not join Open Cafe in time')
        self.assertEqual(self.tools.calls[-1], 'networkctl reconfigure wlan0')
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        self.wpa = FakeWpa(on=None, outcome='nothing', back=False)
        ble._wpa_send = self.wpa.send
        result = self.join(tools=FakeTools(ip=None, fail={'networkctl reconfigure wlan0': 'Interface not managed'}))
        self.assertTrue(result['error'].endswith('; the board is not back on its saved Wi-Fi yet'))
        self.assertTrue(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_failed_save_drops_the_network(self):
        result = self.join(backend=Backend(fail='netplan generate failed: bad'))
        self.assertIn('netplan generate failed', result['error'])
        self.assertFalse(result['connected'])
        self.assertEqual(self.backend.taken_back, 1)
        self.assertIn('REMOVE_NETWORK 2', self.wpa.calls)
        self.assertIn('RECONFIGURE', self.wpa.calls)
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_undo_that_raises_keeps_the_marker(self):
        self.wpa.outcome = 'nothing'
        send = self.wpa.send

        def broken(iface, command, timeout=10):
            if command == b'RECONFIGURE':
                raise RuntimeError('control socket gone wrong')
            return send(iface, command, timeout)
        ble._wpa_send = broken
        result = self.join()
        self.assertFalse(result['connected'])
        self.assertTrue(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        self.assertEqual(self.recoveries, [True])

    def test_every_join_has_recovery_look_at_what_it_left(self):
        self.join()
        self.assertEqual(self.recoveries, [True])
        ble.save_attempt({'iface': 'wlan0', 'ssid': 'Other', 'id': None, 'online': True,
                          'dhcp': ['networkd', None], 'saved': {}})
        self.assertEqual(self.join()['error'], ble.WIFI_RECOVERING)
        self.assertEqual(self.recoveries, [True, True])

    def test_online_on_a_fixed_address_only_is_refused_whatever_the_dhcp_client(self):
        refused = "Wi-Fi on this board does not get its address over DHCP; change it with the board's own setup tool"
        for client in (None, (303, 'dhcpcd', ['dhcpcd: wlan0 [ip4]']), DHCLIENT):
            self.procs = [NETPLAN_SUPPLICANT, client] if client else [NETPLAN_SUPPLICANT]
            tools = FakeTools(networkd=client is None, ip=None, static='192.0.2.50')
            tools.static_on = True
            self.assertEqual(self.join(tools=tools)['error'], refused)
            self.assert_untouched()
        self.procs = [NETPLAN_SUPPLICANT]
        tools = FakeTools(static='192.0.2.50')
        tools.static_on = True
        self.assertTrue(self.join(tools=tools)['connected'])

    def test_dhclient_with_options_that_cannot_be_repeated_is_refused(self):
        self.procs = [NETPLAN_SUPPLICANT, (200, 'dhclient', ['/sbin/dhclient', '-sf', '/tmp/x.sh', 'wlan0'])]
        self.assertEqual(self.join(tools=FakeTools(networkd=False))['error'],
                         "The board's DHCP client runs with options Bluetooth setup cannot repeat; change Wi-Fi "
                         "with the board's own setup tool")
        self.assert_untouched()

    def test_dhcpcd_config_with_a_fixed_address_is_refused(self):
        self.procs = [NETPLAN_SUPPLICANT, (303, 'dhcpcd', ['dhcpcd: wlan0 [ip4]'])]
        refused = "Wi-Fi on this board does not get its address over DHCP; change it with the board's own setup tool"
        for text, fixed in (('hostname\nstatic ip_address=192.0.2.50/24\n', True),
                            ('interface eth0\nstatic ip_address=192.0.2.9/24\ninterface wlan0\n'
                             'static ip_address=192.0.2.50/24  # fixed\n', True),
                            ('interface wlan*\nstatic ip_address=192.0.2.50/24\n', True),
                            ('profile fixed\nstatic ip_address=192.0.2.50/24\ninterface wlan0\nfallback fixed\n',
                             False),
                            ('interface wlan0\nssid Other\nstatic ip_address=192.0.2.50/24\n', False),
                            ('interface eth0\nstatic ip_address=192.0.2.9/24\n', False),
                            ('#static ip_address=192.0.2.50/24\n', False)):
            Path(ble.DHCPCD_CONF).write_text(text)
            self.wpa = FakeWpa()
            ble._wpa_send = self.wpa.send
            result = self.join(tools=FakeTools(networkd=False))
            self.assertEqual(result['error'], refused if fixed else '', text)
            if fixed:
                self.assert_untouched()

    def test_refused_setting_drops_the_network_without_disturbing_wifi(self):
        self.wpa.refuse_key = 'key_mgmt'
        result = self.join()
        self.assertIn('refused the network (key_mgmt)', result['error'])
        self.assertIn('REMOVE_NETWORK 2', self.wpa.calls)
        self.assertNotIn('SELECT_NETWORK 2', self.wpa.calls)
        self.assertNotIn('RECONFIGURE', self.wpa.calls)

    def test_wifi_off_is_refused_untouched(self):
        self.wpa.up = False
        result = self.join()
        self.assertEqual(result['error'], ble.WIFI_OFF)
        self.assert_untouched()
        self.wpa.up = True
        self.blocked = ['0']
        self.assertEqual(self.join()['error'], ble.WIFI_OFF)
        self.assert_untouched()

    def test_board_without_wifi_is_refused_untouched(self):
        self.assertEqual(self.join(tools=FakeTools(iw_dev=''))['error'], 'Wi-Fi is not set up on this board')
        self.assert_untouched()

    def test_wifi_not_from_a_config_file_is_refused(self):
        self.backend = None
        ble.wifi_backend = lambda iface: None
        self.use(FakeTools())
        result = ble.configure_wifi_without_nm('Open Cafe', 'passphrase')
        self.assertIn('Bluetooth setup cannot change', result['error'])

    def test_missing_tool_is_refused_before_any_change(self):
        backend = Backend()
        backend.tools = ('netplan',)
        self.missing = {'nmcli', 'netplan'}
        self.assertEqual(self.join(backend=backend)['error'], 'Missing on this board: netplan')
        self.assert_untouched()
        self.missing = {'nmcli', 'hostnamectl'}
        self.assertEqual(self.join(hostname='newname')['error'], 'Missing on this board: hostnamectl')
        self.assert_untouched()

    def test_address_not_from_dhcp_is_refused(self):
        self.procs = [NETPLAN_SUPPLICANT]
        result = self.join(tools=FakeTools(networkd=False))
        self.assertIn('DHCP', result['error'])
        self.assert_untouched()

    def test_refused_by_the_backend_changes_nothing(self):
        result = self.join(backend=Backend(refuse='All 5 DietPi Wi-Fi slots are in use; free one in dietpi-config first'))
        self.assertIn('All 5', result['error'])
        self.assert_untouched()

    def test_second_join_while_one_runs_is_refused(self):
        with ble._wifi_join_lock:
            result = self.join()
        self.assertEqual(result['error'], 'Another Wi-Fi change is in progress')
        self.assert_untouched()

    def test_bad_credentials_refused_before_any_change(self):
        result = self.join(password='short')
        self.assertIn('8-63', result['error'])
        for password in (False, 0, []):
            self.assertEqual(self.join(password=password)['error'], 'Network name and password must be text')
        for hostname in (False, 0):
            self.assertIn('Hostname', self.join(hostname=hostname)['error'])
        self.assertEqual(self.wpa.calls, [])
        self.assertTrue(self.join(password=None, ssid='Open Cafe')['connected'])
        self.assertIn('SET_NETWORK 2 key_mgmt NONE', self.wpa.calls)

    def test_hostname_set_only_after_the_join(self):
        ble.socket = types.SimpleNamespace(gethostname=lambda: 'oldname')
        self.join(hostname='newname')
        self.assertEqual([c for c in self.tools.calls if c.startswith('hostnamectl')],
                         ['hostnamectl set-hostname -- newname'])
        self.wpa = FakeWpa(outcome='refuse')
        ble._wpa_send = self.wpa.send
        self.join(hostname='newname')
        self.assertEqual([c for c in self.tools.calls if c.startswith('hostnamectl')], [])

    def test_failed_hostname_is_reported_with_the_join(self):
        ble.socket = types.SimpleNamespace(gethostname=lambda: 'oldname')
        result = self.join(tools=FakeTools(fail={'hostnamectl set-hostname -- newname': 'Access denied'}),
                           hostname='newname')
        self.assertTrue(result['connected'])
        self.assertEqual(result['error'], 'Joined, but the hostname could not be set (exit 1)')

    def test_hostname_rules(self):
        self.assertIn('Hostname', self.join(hostname='-rf')['error'])
        self.assertEqual(self.join(hostname='')['error'], '')
        self.assertEqual([c for c in self.tools.calls if c.startswith('hostnamectl')], [])

    def test_unexpected_error_is_reported(self):
        ble.WIFI_ATTEMPT_MARKER = str(self.dir / 'no-such-dir' / 'marker')
        result = self.join()
        self.assertFalse(result['connected'])
        self.assertIn('No such file', result['error'])
        self.assert_untouched()

    def test_dhclient_under_systemd_without_systemd_run_is_refused_untouched(self):
        self.procs = [NETPLAN_SUPPLICANT, DHCLIENT]
        ble.SYSTEMD_DIR = str(self.dir)
        self.missing = {'nmcli', 'systemd-run'}
        result = self.join(tools=FakeTools(networkd=False))
        self.assertEqual(result['error'], 'Missing on this board: systemd-run')
        self.assert_untouched()

    def test_away_mode_on_the_station_refuses_the_join_untouched(self):
        Path(ble.NETWORKD_AP_OWNER).write_text('wlan0 1\n')
        result = self.join()
        self.assertEqual(result['error'], ble.WIFI_AWAY)
        self.assert_untouched()
        Path(ble.NETWORKD_AP_OWNER).write_text('wlan1 1\n')
        self.assertTrue(self.join()['connected'])

    def test_a_hotspot_start_or_stop_under_way_holds_the_join_and_the_join_holds_the_hotspot(self):
        fd = os.open(ble.NETWORKD_AP_LOCK, os.O_WRONLY | os.O_CREAT, 0o600)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX)
        start = self.clock.now
        self.assertEqual(self.join()['error'], ble.WIFI_BUSY)
        self.assertGreaterEqual(self.clock.now - start, 30)
        self.assert_untouched()
        fcntl.flock(fd, fcntl.LOCK_UN)
        held, backend = [], Backend()
        persist = backend.persist

        def save(ssid, password):
            other = os.open(ble.NETWORKD_AP_LOCK, os.O_WRONLY)
            try:
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
                held.append(False)
            except BlockingIOError:
                held.append(True)
            finally:
                os.close(other)
            persist(ssid, password)
        backend.persist = save
        self.assertTrue(self.join(backend=backend)['connected'])
        self.assertEqual(held, [True])

    def test_a_join_holds_a_stop_of_the_daemon_until_it_ends(self):
        backend, during = Backend(), []
        persist = backend.persist
        backend.persist = lambda ssid, password: (during.append(ble.wifi_settled(0)), persist(ssid, password))
        self.assertTrue(self.join(backend=backend)['connected'])
        self.assertEqual(during, [False])
        self.assertTrue(ble.wifi_settled(0))

    def test_a_stop_between_a_join_and_its_recovery_still_puts_root_back(self):
        # The save could not make root read-only again, and the stop comes before the join asks for a recovery
        @contextlib.contextmanager
        def writable():
            yield
            Path(ble.ROOTFS_STATE).write_text('root=ro\nboot=\n')
        ble.writable_root = writable
        ble._recovery = None
        ble.recover_wifi_attempt = ble.stop_wifi
        self.assertTrue(self.join()['connected'])
        self.assertEqual(self.remounts, [('/', True)])
        self.assertFalse(os.path.exists(ble.ROOTFS_STATE))

    def stop_after(self, seconds):
        """A stop of the daemon begins once the join has run this long; when the join began."""
        start, sleep = self.clock.now, self.clock.sleep

        def later(s):
            sleep(s)
            if self.clock.now - start >= seconds:
                ble._wifi_stopping = True
        ble.time = types.SimpleNamespace(monotonic=self.clock.monotonic, sleep=later, time=self.clock.time)
        return start

    def test_a_stop_ends_the_wait_for_the_network_and_undoes_the_join(self):
        self.wpa.outcome = 'nothing'
        start = self.stop_after(5)
        result = self.join()
        self.assertLess(self.clock.now - start, 10)
        self.assertEqual(result['error'], 'Could not join Open Cafe in time; the board is not back on its saved Wi-Fi yet')
        # wpa_supplicant back on its saved networks and the DHCP client asked again; the next start sees it back
        self.assert_dropped(kept=True)
        self.assertEqual(self.tools.calls[-1], 'networkctl reconfigure wlan0')

    def test_a_stop_ends_the_wait_for_an_address_and_undoes_the_join(self):
        start = self.stop_after(5)
        result = self.join(tools=FakeTools(lease=None))
        self.assertLess(self.clock.now - start, 10)
        self.assertTrue(result['error'].startswith('Open Cafe gave the board no address in time'))
        self.assert_dropped(kept=True)
        self.assertEqual(self.tools.calls[-1], 'networkctl reconfigure wlan0')

    def test_a_join_whose_attempt_would_begin_after_a_stop_changes_nothing(self):
        backend = Backend()
        prepare = backend.prepare

        def stop_meanwhile(ssid):
            ble._wifi_stopping = True
            return prepare(ssid)
        backend.prepare = stop_meanwhile
        result = self.join(backend=backend)
        self.assertEqual(result['error'], ble.WIFI_STOPPING)
        self.assert_untouched()

    def test_a_stop_comes_before_or_after_the_start_of_an_attempt(self):
        save, order, stops = ble.save_attempt, [], []
        self.addCleanup(setattr, ble, 'save_attempt', save)

        def save_attempt(attempt):
            if not order:
                # A stop that begins while the marker is written
                def stop():
                    with ble._wifi_ops_done:
                        ble._wifi_stopping = True
                    order.append('stop')
                stops.append(threading.Thread(target=stop))
                stops[0].start()
                stops[0].join(0.2)
                order.append('marker')
            save(attempt)
        ble.save_attempt = save_attempt
        self.join()
        stops[0].join(5)
        self.assertEqual(order, ['marker', 'stop'])

    def test_a_stop_asks_for_no_address_and_none_again(self):
        tools = self.use(FakeTools(ip=None))
        send, statuses, at = self.wpa.send, [], [1]

        def spy(iface, command, timeout=10):
            if command == b'STATUS':
                statuses.append(command)
                if len(statuses) == at[0]:
                    # The stop begins while this request is out, and the board moves to another network meanwhile
                    ble._wifi_stopping = True
                    self.wpa.on = '1'
            return send(iface, command, timeout)
        ble._wpa_send = spy
        every, client = (lambda st: True), ('networkd', None)
        # During the first request: nothing cleared or asked for (the undo asks on the saved network)
        with self.assertRaises(RuntimeError):
            ble.fresh_ipv4('wlan0', every, client)
        self.assertEqual(tools.calls, [])
        # During the wait, on another network: not asked again
        ble._wifi_stopping, statuses[:], at[0], self.wpa.on = False, [], 2, '0'
        self.assertEqual(ble.fresh_ipv4('wlan0', every, client), '')
        self.assertEqual(tools.calls.count('networkctl reconfigure wlan0'), 1)

    def test_no_address_is_asked_for_on_a_network_the_status_does_not_confirm(self):
        tools = self.use(FakeTools())
        client = ('networkd', None)
        # No reply, or the board on another network than the one it is asked on: the lease there stays
        self.wpa.silent.add('STATUS')
        with self.assertRaises(RuntimeError):
            ble.fresh_ipv4('wlan0', lambda st: True, client)
        self.wpa.silent.clear()
        with self.assertRaises(RuntimeError):
            ble.fresh_ipv4('wlan0', lambda st: st.get('id') == '5', client)
        self.assertEqual(tools.calls, [])
        self.assertEqual(tools.ip, '192.0.2.20')

    def test_online_on_a_network_the_config_lacks_is_refused_before_any_change(self):
        # Added at runtime (wpa_cli without SAVE_CONFIG): a reload would lose it
        self.wpa.nets['2'] = {'ssid': 'Runtime Net', 'disabled': False, 'held': False}
        self.wpa.next_id, self.wpa.on = 3, '2'
        result = self.join()
        self.assertIn('not in its saved settings', result['error'])
        self.assert_untouched()
        self.assertNotIn('ip -4 addr flush dev wlan0 dynamic', self.tools.calls)
        # On a saved network the join goes ahead
        self.wpa = FakeWpa()
        ble._wpa_send = self.wpa.send
        self.assertTrue(self.join()['connected'])

    def test_a_cleanup_before_selection_leaves_networks_renumbered_meanwhile(self):
        # A reload by someone else right after ADD_NETWORK gives ExampleHome the attempt's id
        self.wpa.refuse_key = 'psk'
        send = self.wpa.send

        def spy(iface, command, timeout=10):
            reply = send(iface, command, timeout)
            if command == b'ADD_NETWORK':
                self.wpa.nets = {'2': {'ssid': 'ExampleHome', 'disabled': False, 'held': False},
                                 '3': {'ssid': 'Example Guest', 'disabled': False, 'held': False}}
                self.wpa.next_id, self.wpa.on = 4, '2'
            return reply
        ble._wpa_send = spy
        result = self.join(ssid='ExampleHome')
        self.assertFalse(result['connected'])
        self.assertNotIn('REMOVE_NETWORK 2', self.wpa.calls)
        # The full reload and its check instead
        self.assertIn('RECONFIGURE', self.wpa.calls)
        self.assertIn('ExampleHome', [n['ssid'] for n in self.wpa.nets.values()])

    def test_main_waits_for_wifi_after_its_loop(self):
        src = inspect.getsource(ble.main)
        self.assertLess(src.index('mainloop.run()'), src.index('stop_wifi()'))
        self.assertIn('wifi_settled(WIFI_STOP_WAIT_S)', inspect.getsource(ble.stop_wifi))
        # Startup recovery is guarded before it starts
        self.assertLess(src.index('guard_startup_recovery()'), src.index('recover_wifi_attempt()'))

    def test_only_startup_recovery_takes_a_stop_early(self):
        sig = ble.signal
        before = sig.getsignal(sig.SIGTERM), sig.getsignal(sig.SIGINT)
        self.addCleanup(lambda: (sig.signal(sig.SIGTERM, before[0]), sig.signal(sig.SIGINT, before[1])))
        # Nothing to recover: as before
        ble.guard_startup_recovery()
        self.assertEqual((sig.getsignal(sig.SIGTERM), sig.getsignal(sig.SIGINT)), before)
        # A NetworkManager board with a marker only (no join of its own leaves one): as before
        self.missing = set()
        Path(ble.WIFI_ATTEMPT_MARKER).write_text('x')
        ble.guard_startup_recovery()
        self.assertEqual((sig.getsignal(sig.SIGTERM), sig.getsignal(sig.SIGINT)), before)
        Path(ble.WIFI_ATTEMPT_MARKER).unlink()
        # A NetworkManager board with root left writable: its recovery puts root back, and a stop waits for that
        Path(ble.ROOTFS_STATE).write_text('root=ro\nboot=\n')
        ble.guard_startup_recovery()
        self.assertIs(sig.getsignal(sig.SIGTERM), ble.stop_while_starting)
        self.assertIs(sig.getsignal(sig.SIGINT), ble.stop_while_starting)
        Path(ble.ROOTFS_STATE).unlink()
        # Without NetworkManager, root left writable or a marker: the recovery's try ends before the daemon does
        self.missing = {'nmcli'}
        for left in (ble.ROOTFS_STATE, ble.WIFI_ATTEMPT_MARKER):
            sig.signal(sig.SIGTERM, before[0])
            sig.signal(sig.SIGINT, before[1])
            for path in (ble.ROOTFS_STATE, ble.WIFI_ATTEMPT_MARKER):
                Path(path).unlink(missing_ok=True)
            Path(left).write_text('x')
            ble.guard_startup_recovery()
            self.assertIs(sig.getsignal(sig.SIGTERM), ble.stop_while_starting)
            self.assertIs(sig.getsignal(sig.SIGINT), ble.stop_while_starting)
        calls = []
        self.addCleanup(setattr, ble, 'stop_wifi', ble.stop_wifi)
        ble.stop_wifi = lambda: calls.append('wifi')
        with self.assertRaises(SystemExit):
            ble.stop_while_starting(sig.SIGTERM, None)
        self.assertEqual(calls, ['wifi'])

    def test_an_unanswered_add_network_leaves_no_entry(self):
        self.wpa.lost = {'ADD_NETWORK'}
        result = self.join()
        self.assertIn('could not add the network', result['error'])
        self.assertEqual(sorted(self.wpa.nets), ['0', '1'])
        self.assertIn('REMOVE_NETWORK 2', self.wpa.calls)
        self.assertNotIn('RECONFIGURE', self.wpa.calls)
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        # When the list cannot be told after it, the saved config is loaded again, which drops it
        self.wpa = FakeWpa()
        self.wpa.lost = {'ADD_NETWORK'}
        send, adds = self.wpa.send, []

        def spy(iface, command, timeout=10):
            if command == b'ADD_NETWORK':
                adds.append(True)
            elif command.startswith(b'LIST_NETWORKS') and len(adds) == 1 and 'RECONFIGURE' not in self.wpa.calls:
                self.wpa.calls.append(command.decode())
                return None
            return send(iface, command, timeout)
        ble._wpa_send = spy
        result = self.join()
        self.assertIn('could not add the network', result['error'])
        self.assertIn('RECONFIGURE', self.wpa.calls)
        self.assertEqual(sorted(self.wpa.nets), ['0', '1'])
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_the_live_entry_gets_the_priority_it_is_saved_with(self):
        conf = self.dir / 'wpa_supplicant.conf'
        conf.write_text('network={\n\tssid="ExampleHome"\n\tpsk="old-passphrase"\n\tpriority=4\n}\n')
        result = self.join(backend=ble.WpaConfWifi(str(conf)))
        self.assertTrue(result['connected'], result)
        self.assertIn('SET_NETWORK 2 priority 5', self.wpa.calls)
        self.assertIn('\tpriority=5\n', conf.read_text())
        # A config that changed while the network was tried is not saved over
        conf.write_text('network={\n\tssid="ExampleHome"\n\tpsk="old-passphrase"\n\tpriority=4\n}\n')
        self.wpa = FakeWpa()
        send = self.wpa.send

        def spy(iface, command, timeout=10):
            if command.startswith(b'SELECT_NETWORK'):
                conf.write_text(conf.read_text() + 'network={\n\tssid="Lab"\n\tkey_mgmt=NONE\n\tpriority=9\n}\n')
            return send(iface, command, timeout)
        ble._wpa_send = spy
        result = self.join(backend=ble.WpaConfWifi(str(conf)))
        self.assertIn('changed while the network was tried', result['error'])
        self.assertNotIn('Open Cafe', conf.read_text())

    def test_a_network_change_near_the_end_of_the_wait_is_left_to_the_next_try(self):
        tools = self.use(FakeTools(ip=None, lease=None))
        start = self.clock.now
        real = ble.wpa_status

        def status(iface, timeout=10):
            late = self.clock.now - start > ble.WIFI_DHCP_GRACE_S - ble.WIFI_REASK_MIN_S + 2
            return {'wpa_state': 'COMPLETED', 'id': '1' if late else '0', 'ssid': 'x'}
        ble.wpa_status = status
        self.addCleanup(setattr, ble, 'wpa_status', real)
        self.assertEqual(ble.fresh_ipv4('wlan0', lambda st: True, ('networkd', None)), '')
        self.assertEqual(tools.calls.count('ip -4 addr flush dev wlan0 dynamic'), 1)
        self.assertLessEqual(self.clock.now - start, ble.WIFI_DHCP_GRACE_S + 1)


@unittest.skipIf(yaml is None, 'python3-yaml not installed')


class JoinEndToEndTest(Patched):
    def test_armbian_netplan_join(self):
        wifi = self.dir / 'etc-netplan' / '20-wifi.yaml'
        wifi.write_text(NETPLAN_WIFI)
        tools = self.use(FakeTools())
        result = ble.configure_wifi('Example Guest', 'guest-passphrase')
        self.assertEqual(result, {'connected': True, 'ip': '198.51.100.7', 'error': ''})
        self.assertIn('Example Guest', yaml.safe_load(wifi.read_text())['network']['wifis']['wlan0']['access-points'])
        self.assertIn('netplan generate', tools.calls)
        self.assertNotIn('netplan apply', tools.calls)

    def test_saved_bssid_band_and_channel_are_used_in_the_live_join(self):
        wifi = self.dir / 'etc-netplan' / '20-wifi.yaml'
        wifi.write_text(NETPLAN_WIFI.replace('          band: "5GHz"\n', '          band: "5GHz"\n          channel: 36\n'
                                             '          bssid: "02:00:00:00:00:01"\n'))
        self.use(FakeTools())
        self.assertTrue(ble.configure_wifi('ExampleHome', 'new-passphrase')['connected'])
        self.assertIn('SET_NETWORK 2 bssid 02:00:00:00:00:01', self.wpa.calls)
        self.assertIn('SET_NETWORK 2 freq_list 5180', self.wpa.calls)
        self.assertEqual(yaml.safe_load(wifi.read_text())['network']['wifis']['wlan0']['access-points']['ExampleHome'],
                         {'password': 'new-passphrase', 'band': '5GHz', 'channel': 36, 'bssid': '02:00:00:00:00:01'})

    def test_dietpi_join(self):
        os.remove(ble.ARMBIAN_RELEASE)
        Path(ble.DIETPI_VERSION).write_text('G_DIETPI_VERSION_CORE=10\n')
        Path(ble.DIETPI_WIFI_DB).write_text(DIETPI_DB)
        Path(ble.DIETPI_WPA_CONF).write_text(DIETPI_CONF)
        Path(ble.DIETPI_WIFIDB).write_text('#!/bin/bash\n')
        os.chmod(ble.DIETPI_WIFIDB, 0o755)
        self.procs = [ifupdown_supplicant(ble.DIETPI_WPA_CONF), DHCLIENT]
        old = self.dhclient_child()
        self.procs[1] = (old.pid, 'dhclient', DHCLIENT[2])
        tools = self.use(FakeTools(networkd=False, wifidb=lambda: dietpi_wifidb_apply(ble.DIETPI_WIFI_DB,
                                                                                   ble.DIETPI_WPA_CONF)))
        result = ble.configure_wifi('Open Cafe', 'passphrase')
        self.assertEqual(result, {'connected': True, 'ip': '198.51.100.7', 'error': ''})
        self.assertIn('SET_NETWORK 2 psk ' + ble.wpa_psk('Open Cafe', 'passphrase'), self.wpa.calls)
        self.assertNotIn('passphrase', ' '.join(self.wpa.calls))
        self.assertIn(f'{ble.DIETPI_WIFIDB} 1', tools.calls)
        self.assertIn("aWIFI_SSID[2]='Open Cafe'", Path(ble.DIETPI_WIFI_DB).read_text())



class RecoveryTest(Patched):
    def leave_marker(self, online=True, dhcp=('networkd', None), net_id=None):
        ble.save_attempt({'iface': 'wlan0', 'ssid': 'Open Cafe', 'id': net_id, 'online': online, 'dhcp': dhcp,
                          'saved': {'0': 'ExampleHome', '1': 'Example Guest'}})

    def attempt_on_the_air(self):
        """The network being tried is still in wpa_supplicant and in use, as a crash leaves it."""
        self.wpa.nets['2'] = {'ssid': 'Open Cafe', 'disabled': False, 'held': False}
        for n in ('0', '1'):
            self.wpa.nets[n]['disabled'] = True
        self.wpa.on = '2'

    def recover(self):
        ble._recover_wifi_attempt()

    def test_recovery_tries_again_until_the_board_is_back(self):
        self.leave_marker()
        self.wpa.back = False
        tools = self.use(FakeTools(ip=None))
        reloads = []
        send = self.wpa.send

        def spy(iface, command, timeout=10):
            if command == b'RECONFIGURE':
                reloads.append(self.clock.now)
                if len(reloads) == 3:
                    self.wpa.back = True
            return send(iface, command, timeout)
        ble._wpa_send = spy
        self.recover()
        self.assertEqual(len(reloads), 3)
        self.assertGreaterEqual(reloads[2] - reloads[1], ble.WIFI_RECOVERY_WAITS_S[2])
        self.assertEqual(tools.ip, '198.51.100.7')
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_netplan_is_generated_again_before_the_reload(self):
        self.leave_marker()
        (self.dir / 'etc-netplan' / '20-wifi.yaml').write_text(NETPLAN_WIFI)
        tools, reloads_seen = FakeTools(ip=None), []
        real_run = tools.run

        def run(cmd, timeout=10, **kwargs):
            if cmd == ['netplan', 'generate']:
                reloads_seen.append(len(self.wpa.sent('RECONFIGURE')))
            return real_run(cmd, timeout, **kwargs)
        tools.run = run
        self.use(tools)
        self.recover()
        self.assertEqual(reloads_seen, [0])
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        self.procs = [ifupdown_supplicant(str(self.dir / 'wpa_supplicant.conf'))]
        tools.calls.clear()
        ble.regenerate_netplan('wlan0')
        self.assertEqual(tools.calls, [])

    def test_netplan_config_and_its_supplicant_come_back_when_none_runs(self):
        self.leave_marker()
        (self.dir / 'etc-netplan' / '20-wifi.yaml').write_text(NETPLAN_WIFI)
        self.procs = []
        tools = FakeTools(ip=None)
        real_run = tools.run

        def run(cmd, timeout=10, **kwargs):
            if cmd == ['netplan', 'generate']:
                (self.dir / 'run-netplan' / 'wpa-wlan0.conf').write_text('network={\n}\n')
            return real_run(cmd, timeout, **kwargs)
        tools.run = run
        self.use(tools)
        self.recover()
        self.assertEqual([c for c in tools.calls if c != 'iw dev'][:2],
                         ['netplan generate', 'systemctl restart netplan-wpa-wlan0.service'])
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        # No Netplan files: nothing to generate or start
        os.remove(self.dir / 'etc-netplan' / '20-wifi.yaml')
        tools.calls.clear()
        ble.regenerate_netplan('wlan0')
        self.assertEqual(tools.calls, [])

    def test_lease_that_comes_after_a_try_is_taken_without_another_reload(self):
        self.leave_marker()
        tools, asked = FakeTools(ip=None), []
        real_run = tools.run

        def run(cmd, timeout=10, **kwargs):
            line = ' '.join(cmd)
            if line == 'networkctl reconfigure wlan0':
                asked.append(self.clock.now)
                tools.calls.append(line)
                return subprocess.CompletedProcess(cmd, 0, '', '')
            # A DHCP server that answers 35 s after it is asked
            if line == 'ip -4 -o addr show dev wlan0' and asked and self.clock.now >= asked[-1] + 35:
                tools.ip = tools.lease
            return real_run(cmd, timeout, **kwargs)
        tools.run = run
        self.use(tools)
        send = self.wpa.send

        def spy(iface, command, timeout=10):
            # (so that a recovery that reloads each time stops after the third)
            if command == b'RECONFIGURE' and len(self.wpa.sent('RECONFIGURE')) >= 2:
                with contextlib.suppress(FileNotFoundError):
                    os.remove(ble.WIFI_ATTEMPT_MARKER)
            return send(iface, command, timeout)
        ble._wpa_send = spy
        self.recover()
        self.assertEqual(len(self.wpa.sent('RECONFIGURE')), 1)
        self.assertEqual(tools.calls.count('ip -4 addr flush dev wlan0 dynamic'), 1)
        self.assertEqual(tools.ip, '198.51.100.7')
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_recovery_keeps_trying_at_the_last_wait(self):
        self.leave_marker()
        self.wpa.back = False
        self.use(FakeTools(ip=None))
        tries = []
        send = self.wpa.send

        def spy(iface, command, timeout=10):
            if command == b'RECONFIGURE':
                tries.append(self.clock.now)
                self.wpa.back = len(tries) == 8
            return send(iface, command, timeout)
        ble._wpa_send = spy
        self.recover()
        self.assertEqual(len(tries), 8)
        self.assertGreaterEqual(tries[7] - tries[6], ble.WIFI_RECOVERY_WAITS_S[-1])
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_attempt_entry_that_would_not_go_is_never_back(self):
        self.leave_marker(net_id='2')
        self.attempt_on_the_air()
        self.wpa.remove_ok = False
        self.wpa.reconfigure_ok = False
        self.wpa.saved = ['ExampleHome', 'Example Guest']
        self.use(FakeTools())
        self.assertFalse(ble.undo_join(ble.load_attempt_marker(), True))
        self.assertEqual(self.wpa.on, '2')

    def test_unselected_attempt_entry_that_would_not_go_is_not_confirmed(self):
        self.leave_marker(online=False, net_id='2')
        self.wpa.nets['2'] = {'ssid': '', 'disabled': True, 'held': False}
        self.wpa.remove_ok = False
        self.use(FakeTools())
        self.assertFalse(ble.undo_join(ble.load_attempt_marker(), False))
        self.wpa.remove_ok = True
        self.wpa.silent = {'LIST_NETWORKS'}
        self.assertFalse(ble.undo_join(ble.load_attempt_marker(), False))
        self.wpa.silent = set()
        self.assertTrue(ble.undo_join(ble.load_attempt_marker(), False))
        self.assertNotIn('2', self.wpa.nets)

    def test_unknown_network_list_is_not_a_removal(self):
        self.leave_marker(online=False, net_id='2')
        self.attempt_on_the_air()
        self.wpa.silent = {'LIST_NETWORKS'}
        self.wpa.reconfigure_ok = False
        self.use(FakeTools())
        self.assertFalse(ble.undo_join(ble.load_attempt_marker(), True))

    def test_saved_network_that_does_not_come_back_on_is_not_back(self):
        self.leave_marker(online=False, net_id='2')
        self.attempt_on_the_air()
        self.wpa.reconfigure_ok = False
        self.wpa.enable_ok = False
        self.use(FakeTools())
        self.assertFalse(ble.undo_join(ble.load_attempt_marker(), True))
        self.wpa.enable_ok = True
        self.assertTrue(ble.undo_join(ble.load_attempt_marker(), True))

    def test_a_try_that_fails_does_not_end_recovery(self):
        self.leave_marker()
        self.use(FakeTools(ip=None))
        send, tries = self.wpa.send, []

        def flaky(iface, command, timeout=10):
            if command == b'RECONFIGURE':
                tries.append(True)
                if len(tries) == 1:
                    raise RuntimeError('unexpected')
            return send(iface, command, timeout)
        ble._wpa_send = flaky
        self.recover()
        self.assertEqual(len(tries), 2)
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def remount_fails(self, times):
        """A read-only remount fails this many times, then works."""
        def remount(mount_point, read_only):
            self.remounts.append((mount_point, read_only))
            return len(self.remounts) > times
        ble._remount = remount

    def test_root_is_relocked_until_it_is_read_only(self):
        state = Path(ble.ROOTFS_STATE)
        state.write_text('root=ro\nboot=\n')
        self.remount_fails(2)
        self.give_up_after(1000)
        self.recover()
        # Only made read-only, never writable
        self.assertEqual(self.remounts, [('/', True)] * 3)
        self.assertFalse(state.exists())
        self.assertEqual(self.wpa.calls, [])

    def test_saved_id_now_naming_another_network_is_not_back(self):
        self.leave_marker()
        self.wpa.reconfigure_ok = False
        self.wpa.nets['0']['ssid'] = 'Open Cafe'
        self.use(FakeTools())
        self.assertFalse(ble.undo_join(ble.load_attempt_marker(), True))

    def test_recovery_stops_once_another_join_cleared_the_marker(self):
        self.leave_marker()
        self.wpa.back = False
        self.use(FakeTools(ip=None))
        send = self.wpa.send

        def spy(iface, command, timeout=10):
            if command == b'RECONFIGURE':
                os.remove(ble.WIFI_ATTEMPT_MARKER)
            return send(iface, command, timeout)
        ble._wpa_send = spy
        self.recover()
        self.assertEqual(self.wpa.sent('RECONFIGURE'), ['RECONFIGURE'])

    def test_cut_short_join_is_undone_in_the_background(self):
        self.leave_marker()
        tools = self.use(FakeTools(ip=None))
        threads = []
        send = self.wpa.send

        def spy(iface, command, timeout=10):
            threads.append(threading.current_thread().name)
            return send(iface, command, timeout)
        ble._wpa_send = spy
        self.saved['recover_wifi_attempt']()
        for t in [t for t in threading.enumerate() if t.name == 'wifi-recovery']:
            t.join(10)
        self.assertEqual(set(threads), {'wifi-recovery'})
        self.assertEqual(self.wpa.calls[0], 'RECONFIGURE')
        self.assertEqual(self.wpa.on, '0')
        self.assertIn('networkctl reconfigure wlan0', tools.calls)
        self.assertEqual(tools.ip, '198.51.100.7')
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_marker_stays_until_recovery_is_done(self):
        self.leave_marker()
        self.use(FakeTools(ip=None))
        seen = []
        send = self.wpa.send

        def spy(iface, command, timeout=10):
            seen.append(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
            return send(iface, command, timeout)
        ble._wpa_send = spy
        self.recover()
        self.assertTrue(seen and all(seen))
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_failed_reconfigure_turns_the_saved_networks_back_on(self):
        self.leave_marker(online=False)
        self.wpa.reconfigure_ok = False
        self.use(FakeTools())
        self.recover()
        self.assertEqual(self.wpa.calls[:3], ['RECONFIGURE', 'ENABLE_NETWORK 0', 'ENABLE_NETWORK 1'])

    def test_attempt_entry_is_dropped_and_never_counts_as_saved(self):
        self.leave_marker(net_id='2')
        self.attempt_on_the_air()
        self.wpa.reconfigure_ok = False
        tools = self.use(FakeTools(ip=None))
        self.recover()
        self.assertEqual(self.wpa.calls[2:6], ['REMOVE_NETWORK 2', 'RECONFIGURE', 'ENABLE_NETWORK 0',
                                               'ENABLE_NETWORK 1'])
        self.assertEqual(self.wpa.on, '0')
        self.assertEqual(tools.ip, '198.51.100.7')
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_attempt_entry_it_cannot_name_is_not_taken_for_saved_wifi(self):
        self.leave_marker()
        self.attempt_on_the_air()
        self.wpa.reconfigure_ok = False
        self.use(FakeTools())
        self.assertFalse(ble.undo_join(ble.load_attempt_marker(), True))
        self.assertNotIn('REMOVE_NETWORK 2', self.wpa.calls)
        self.assertEqual(self.wpa.on, '2')

    def test_entry_that_is_no_longer_the_attempts_is_left(self):
        self.leave_marker(online=False, net_id='1')
        self.use(FakeTools())
        self.recover()
        self.assertNotIn('REMOVE_NETWORK 1', self.wpa.calls)

    def test_dhclient_is_started_from_the_marker_when_none_runs(self):
        self.leave_marker(dhcp=('dhclient', DHCLIENT[2]))
        self.procs = []
        tools = self.use(FakeTools(networkd=False, ip=None))
        self.recover()
        self.assertIn(' '.join(['/usr/sbin/dhclient', '-nw'] + DHCLIENT[2][1:]), tools.calls)
        self.assertEqual(tools.ip, '198.51.100.7')

    def test_marker_that_cannot_be_read_is_undone_later_not_dropped(self):
        self.leave_marker()
        self.use(FakeTools(ip=None))
        failures = [OSError(errno.EMFILE, 'Too many open files')]

        def flaky_open(path, *a, **kw):
            if path == ble.WIFI_ATTEMPT_MARKER and failures:
                raise failures.pop()
            return open(path, *a, **kw)
        ble.open = flaky_open
        self.addCleanup(lambda: vars(ble).pop('open', None))
        self.recover()
        self.assertEqual(failures, [])
        self.assertIn('RECONFIGURE', self.wpa.calls)
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_finished_thread_is_replaced_by_the_next_call(self):
        self.use(FakeTools(ip=None))
        start = self.saved['recover_wifi_attempt']
        ble._recovery = None
        for _ in range(2):
            self.leave_marker()
            self.wpa = FakeWpa()
            ble._wpa_send = self.wpa.send
            start()
            first = ble._recovery
            self.assertIsNotNone(first)
            first.join(10)
            self.assertIsNone(ble._recovery)
            self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_marker_left_as_the_thread_ends_is_still_handled(self):
        self.use(FakeTools(ip=None))
        start, lock, seen = self.saved['recover_wifi_attempt'], ble._recovery_lock, []
        test = self

        class EndingLock:
            def __enter__(self):
                if threading.current_thread() is ble._recovery and not seen:
                    seen.append('late join')
                    test.leave_marker()
                    test.wpa = FakeWpa()
                    ble._wpa_send = test.wpa.send
                    start()
                    seen.append(ble._recovery)
                lock.acquire()

            def __exit__(self, *exc):
                lock.release()
        ble._recovery_lock = EndingLock()
        ble._recovery = None
        self.leave_marker()
        start()
        thread = ble._recovery
        thread.join(10)
        self.assertEqual(seen, ['late join', thread])
        self.assertIsNone(ble._recovery)
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_nothing_to_do_without_the_marker(self):
        self.saved['recover_wifi_attempt']()
        self.assertEqual([t for t in threading.enumerate() if t.name == 'wifi-recovery'], [])
        self.assertEqual(self.wpa.calls, [])

    def test_marker_that_is_not_a_record_is_undone_on_the_station_interface(self):
        good = {'iface': 'wlan0', 'ssid': 'Open Cafe', 'id': None, 'online': True, 'dhcp': ['networkd', None],
                'saved': {}}
        tools = self.use(FakeTools(ip=None))
        for text in ('wlan0', json.dumps(dict(good, iface='../../etc')), json.dumps(dict(good, dhcp=['rm', ['-rf']])),
                     json.dumps(dict(good, id='2; reboot')), json.dumps(dict(good, id=2)),
                     json.dumps(dict(good, saved={'all': 'x'})), json.dumps(dict(good, online='yes')),
                     json.dumps({k: v for k, v in good.items() if k != 'saved'}),
                     json.dumps(dict(good, dhcp=['dhclient', '/sbin/dhclient wlan0']))):
            Path(ble.WIFI_ATTEMPT_MARKER).write_text(text)
            self.wpa.calls.clear()
            tools.calls.clear()
            tools.ip = None
            self.recover()
            # Only the station interface iw lists is reloaded, nothing the marker names is used
            self.assertEqual([c for c in self.wpa.calls if c.split()[0] not in ('STATUS', 'LIST_NETWORKS')],
                             ['RECONFIGURE'])
            self.assertEqual([c for c in tools.calls if c.startswith(('ip -4 addr flush', 'networkctl reconfigure'))],
                             ['ip -4 addr flush dev wlan0 dynamic', 'networkctl reconfigure wlan0'])
            self.assertEqual(tools.ip, '198.51.100.7')
            self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_marker_that_is_not_a_record_stays_until_the_board_is_back(self):
        tools = self.use(FakeTools(ip=None))
        Path(ble.WIFI_ATTEMPT_MARKER).write_text('not json')
        self.wpa.back = False
        send = self.wpa.send

        def spy(iface, command, timeout=10):
            if command == b'RECONFIGURE' and len(self.wpa.sent('RECONFIGURE')) == 2:
                self.wpa.back = True
            return send(iface, command, timeout)
        ble._wpa_send = spy
        self.recover()
        self.assertEqual(len(self.wpa.sent('RECONFIGURE')), 3)
        self.assertEqual(tools.ip, '198.51.100.7')
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        # Kept while there is no DHCP client that can be asked again, or no station interface
        Path(ble.WIFI_ATTEMPT_MARKER).write_text('not json')
        tools.networkd, tools.iw_dev, tries = False, '', []
        self.procs = [NETPLAN_SUPPLICANT]
        real = ble.wifi_interface
        self.addCleanup(setattr, ble, 'wifi_interface', real)

        def station():
            tries.append(True)
            if len(tries) == 2:
                tools.iw_dev = '\tInterface wlan0\n\t\ttype managed\n'
                self.procs = [NETPLAN_SUPPLICANT, (205, 'dhclient', ['/sbin/dhclient', '-sf', '/tmp/x.sh', 'wlan0'])]
            if len(tries) == 4:
                tools.networkd = True
            return real()
        ble.wifi_interface = station
        self.wpa.calls.clear()
        tools.calls.clear()
        self.recover()
        self.assertEqual(len(tries), 4)
        self.assertEqual(self.wpa.sent('RECONFIGURE'), ['RECONFIGURE'])
        self.assertFalse([c for c in tools.calls if 'dhclient' in c])
        self.assertEqual(tools.calls.count('ip -4 addr flush dev wlan0 dynamic'), 1)
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_netplan_comes_back_before_a_marker_that_is_not_a_record_is_undone(self):
        Path(ble.WIFI_ATTEMPT_MARKER).write_text('not json')
        (self.dir / 'etc-netplan' / '20-wifi.yaml').write_text(NETPLAN_WIFI)
        self.procs = []
        tools, reloads_seen = FakeTools(ip=None), []
        real_run = tools.run

        def run(cmd, timeout=10, **kwargs):
            if cmd == ['netplan', 'generate']:
                reloads_seen.append(len(self.wpa.sent('RECONFIGURE')))
                (self.dir / 'run-netplan' / 'wpa-wlan0.conf').write_text('network={\n}\n')
            return real_run(cmd, timeout, **kwargs)
        tools.run = run
        self.use(tools)
        self.recover()
        self.assertEqual(reloads_seen, [0])
        self.assertIn('systemctl restart netplan-wpa-wlan0.service', tools.calls)
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_root_left_writable_is_locked_again_whatever_the_wifi_does(self):
        state = Path(ble.ROOTFS_STATE)
        state.write_text('root=ro\nboot=/boot\n')
        self.use(FakeTools(ip=None))
        self.saved['recover_wifi_attempt']()
        for t in [t for t in threading.enumerate() if t.name == 'wifi-recovery']:
            t.join(10)
        # Boot first (it may be under /), only read-only
        self.assertEqual((self.remounts, self.wpa.calls), ([('/boot', True), ('/', True)], []))
        self.assertFalse(state.exists())
        state.write_text('root=ro\nboot=\n')
        self.leave_marker()
        self.wpa.back = False
        relocked_first = []
        send = self.wpa.send

        def spy(iface, command, timeout=10):
            relocked_first.append(not state.exists())
            os.remove(ble.WIFI_ATTEMPT_MARKER)
            return send(iface, command, timeout)
        ble._wpa_send = spy
        self.recover()
        self.assertEqual(self.remounts[2:], [('/', True)])
        self.assertTrue(relocked_first[0])


    def give_up_after(self, seconds):
        """A recovery that never ends fails the test instead of running forever."""
        limit, sleep = self.clock.now + seconds, self.clock.sleep

        def bounded(s):
            if self.clock.now > limit:
                raise AssertionError('recovery did not end')
            sleep(s)
        ble.time = types.SimpleNamespace(monotonic=self.clock.monotonic, sleep=bounded, time=self.clock.time)

    def test_netplan_comes_back_before_the_client_of_a_marker_that_is_not_a_record_is_read(self):
        Path(ble.WIFI_ATTEMPT_MARKER).write_text('not json')
        (self.dir / 'etc-netplan' / '20-wifi.yaml').write_text(NETPLAN_WIFI)
        # Cut short inside netplan generate: its .network went with its wpa_supplicant config
        text = self.network_file.read_text()
        self.network_file.unlink()
        tools = FakeTools(ip=None)
        real_run = tools.run

        def run(cmd, timeout=10, **kwargs):
            if cmd == ['netplan', 'generate']:
                self.network_file.write_text(text)
            return real_run(cmd, timeout, **kwargs)
        tools.run = run
        self.use(tools)
        self.give_up_after(3000)
        self.recover()
        self.assertEqual(tools.ip, '198.51.100.7')
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_a_rebuilt_record_is_kept_before_dhclient_is_stopped(self):
        Path(ble.WIFI_ATTEMPT_MARKER).write_text('not json')
        child = self.dhclient_child()
        self.procs = [ifupdown_supplicant(str(self.dir / 'wpa_supplicant.conf')), (child.pid, 'dhclient', DHCLIENT[2])]
        self.use(FakeTools(ip=None, networkd=False))
        seen, kill = [], ble.os.kill

        def spy(pid, sig):
            seen.append(ble.load_attempt_marker())
            kill(pid, sig)
        ble.os = types.SimpleNamespace(**{**vars(ble.os), 'kill': spy})
        self.give_up_after(3000)
        self.recover()
        self.assertEqual(seen[0]['dhcp'], ['dhclient', DHCLIENT[2]])
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_recovery_waits_while_away_mode_has_the_station(self):
        self.leave_marker()
        Path(ble.NETWORKD_AP_OWNER).write_text('wlan0 1\n')
        self.use(FakeTools(ip=None))
        reloads, ended, send = [], [], self.wpa.send
        real_sleep = self.clock.sleep

        def sleep(seconds):
            real_sleep(seconds)
            if self.clock.now - 1000 > 100 and not ended:
                # Away Mode ends: nothing reloaded until then
                ended.append(len(reloads))
                os.remove(ble.NETWORKD_AP_OWNER)

        def spy(iface, command, timeout=10):
            if command == b'RECONFIGURE':
                reloads.append((self.clock.now, ble.wifi_settled(0)))
            return send(iface, command, timeout)
        ble.time = types.SimpleNamespace(monotonic=self.clock.monotonic, sleep=sleep, time=self.clock.time)
        ble._wpa_send = spy
        self.recover()
        self.assertEqual((ended, len(reloads)), ([0], 1))
        # A stop of the daemon waits for the undo
        self.assertFalse(reloads[0][1])
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_a_stop_gives_root_left_writable_one_last_try(self):
        # Root as it should be: nothing to do
        ble.stop_wifi()
        self.assertEqual(self.remounts, [])
        # Left writable with no recovery running yet (as right after a join, before it asks for one)
        state = Path(ble.ROOTFS_STATE)
        state.write_text('root=ro\nboot=\n')
        ble._recovery = None
        ble.stop_wifi()
        self.assertEqual(self.remounts, [('/', True)])
        self.assertFalse(state.exists())
        # On a board with NetworkManager too: its join writes in writable_root as well
        state.write_text('root=ro\nboot=\n')
        self.missing = set()
        ble.stop_wifi()
        self.assertEqual(self.remounts, [('/', True), ('/', True)])
        self.assertFalse(state.exists())

    def test_nothing_starts_once_a_stop_has_begun(self):
        tools = self.use(FakeTools())
        ble.stop_wifi()
        # Root left writable and a join left behind, as a recovery would find them
        Path(ble.ROOTFS_STATE).write_text('root=ro\nboot=\n')
        self.leave_marker()
        entered = []

        @contextlib.contextmanager
        def writable():
            entered.append(True)
            yield
            os.remove(ble.ROOTFS_STATE)
        ble.writable_root = writable
        recovery = threading.Thread(target=ble._recover_wifi_attempt, daemon=True)
        recovery.start()
        recovery.join(5)
        self.assertFalse(recovery.is_alive())
        self.assertEqual(ble.scan_wifi_networks_iw(), [])
        result = ble.configure_wifi_without_nm('Open Cafe', 'passphrase')
        self.assertIn('stopping', result['error'])
        self.assertFalse(result['connected'])
        self.assertEqual((entered, tools.calls, self.wpa.calls), ([], [], []))
        self.assertTrue(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_a_stop_that_gives_up_leaves_the_marker_and_the_rootfs_state(self):
        # What the stop cannot finish is left as a crash leaves it, for the next start
        self.leave_marker()
        Path(ble.ROOTFS_STATE).write_text('root=ro\nboot=\n')
        entered = []

        @contextlib.contextmanager
        def writable():
            entered.append(True)
            yield
        ble.writable_root = writable
        started, release = threading.Event(), threading.Event()

        def still_running():
            with ble.wifi_operation():
                started.set()
                release.wait(5)
        work = threading.Thread(target=still_running)
        work.start()
        self.addCleanup(lambda: (release.set(), work.join(5)))
        started.wait(5)
        wait = ble.WIFI_STOP_WAIT_S
        self.addCleanup(setattr, ble, 'WIFI_STOP_WAIT_S', wait)
        ble.WIFI_STOP_WAIT_S = 0.1
        ble.stop_wifi()
        self.assertTrue(work.is_alive())
        self.assertTrue(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        self.assertEqual(Path(ble.ROOTFS_STATE).read_text(), 'root=ro\nboot=\n')
        self.assertEqual(entered, [])

    def test_a_board_with_networkmanager_only_gets_its_root_put_back(self):
        tools = self.use(FakeTools())
        self.leave_marker()
        Path(ble.ROOTFS_STATE).write_text('root=ro\nboot=\n')
        self.missing = set()
        ble._recovery = None
        self.saved['recover_wifi_attempt']()
        ble._recovery.join(5)
        self.assertEqual((tools.calls, self.wpa.calls, self.remounts), ([], [], [('/', True)]))
        self.assertFalse(os.path.exists(ble.ROOTFS_STATE))
        self.assertTrue(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        self.assertIsNone(ble._recovery)
        # A marker alone (a board that had no NetworkManager before) starts nothing there
        ble._recovery = None
        self.saved['recover_wifi_attempt']()
        self.assertIsNone(ble._recovery)

    def test_root_is_only_put_back_and_never_while_a_writer_holds_it(self):
        state = Path(ble.ROOTFS_STATE)
        state.write_text('root=ro\nboot=/boot\n')
        # A startup migration's hold (it records and holds without unlocking)
        hold = open(ble.ROOTFS_HOLDERS, 'a+')
        fcntl.flock(hold, fcntl.LOCK_SH)
        self.assertFalse(ble.restore_read_only())
        self.assertEqual(self.remounts, [])
        self.assertTrue(state.exists())
        hold.close()
        self.assertTrue(ble.restore_read_only())
        self.assertEqual(self.remounts, [('/boot', True), ('/', True)])
        self.assertFalse(state.exists())
        # What was writable before stays as it is
        state.write_text('root=rw\nboot=\n')
        self.assertTrue(ble.restore_read_only())
        self.assertEqual(len(self.remounts), 2)
        self.assertFalse(state.exists())

    def test_recovery_stops_once_networkmanager_runs_the_wifi(self):
        tools = self.use(FakeTools())
        self.leave_marker()
        self.missing = set()
        self.recover()
        self.assertEqual((tools.calls, self.wpa.calls), ([], []))
        self.assertTrue(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_recovery_waits_while_the_marker_names_another_interface(self):
        tools = self.use(FakeTools())
        ble.save_attempt({'iface': 'wlan1', 'ssid': 'Open Cafe', 'id': None, 'online': True,
                          'dhcp': ('networkd', None), 'saved': {'0': 'ExampleHome'}})
        ble._recover_attempt(ble.load_attempt_marker(), {})
        self.assertEqual(self.wpa.calls, [])
        self.assertEqual(tools.calls, ['iw dev'])
        self.assertTrue(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_the_marker_stays_until_netplan_generate_works(self):
        self.leave_marker()
        (self.dir / 'etc-netplan' / '20-wifi.yaml').write_text(NETPLAN_WIFI)
        tools = self.use(FakeTools(fail={'netplan generate': 'cannot write /run/systemd/network'}))
        renewal = {}
        ble._recover_attempt(ble.load_attempt_marker(), renewal)
        # Back on a saved network with a lease, but Netplan's files are not made yet
        self.assertEqual(self.wpa.on, '0')
        self.assertTrue(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        tools.fail = {}
        ble._recover_attempt(ble.load_attempt_marker(), renewal)
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        self.assertEqual(self.wpa.calls.count('RECONFIGURE'), 1)

    def test_a_stop_ends_the_wait_of_an_undo_under_way(self):
        self.leave_marker()
        self.wpa.back = False
        tools = self.use(FakeTools(ip=None))
        send, asked = self.wpa.send, []

        def spy(iface, command, timeout=10):
            if command == b'RECONFIGURE':
                ble._wifi_stopping = True
                asked.append(self.clock.now)
            return send(iface, command, timeout)
        ble._wpa_send = spy
        real = tools.run

        def run(cmd, timeout=10, **kwargs):
            if cmd == ['networkctl', 'reconfigure', 'wlan0']:
                asked.append(self.clock.now)
            return real(cmd, timeout, **kwargs)
        ble._run = run
        self.recover()
        # Reloaded, the DHCP client asked again at once, and the marker kept for the next start
        self.assertEqual(len(asked), 2)
        self.assertLess(asked[1] - asked[0], 5)
        self.assertTrue(os.path.exists(ble.WIFI_ATTEMPT_MARKER))

    def test_a_lease_from_an_earlier_record_does_not_end_a_new_one(self):
        # The same record again (wpa_supplicant gives a new entry the lowest free id): the proof went with the marker
        tools = self.use(FakeTools(ip=None))
        renewal = {}
        for _ in range(2):
            self.wpa.calls.clear()
            self.leave_marker(net_id='2')
            self.attempt_on_the_air()
            self.wpa.on = '0'
            ble._recover_attempt(ble.load_attempt_marker(), renewal)
            self.assertIn('REMOVE_NETWORK 2', self.wpa.calls)
            self.assertIn('RECONFIGURE', self.wpa.calls)
            self.assertNotIn('2', self.wpa.nets)
            self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
            tools.ip = '198.51.100.7'

    def test_a_lease_asked_for_one_record_does_not_count_for_another(self):
        # The lease asked for did not come in time: the record stays with that proof
        tools = self.use(FakeTools(ip=None, lease=None))
        self.leave_marker()
        renewal = {}
        ble._recover_attempt(ble.load_attempt_marker(), renewal)
        self.assertTrue(os.path.exists(ble.WIFI_ATTEMPT_MARKER))
        self.assertIn('on', renewal)
        # The marker went another way and a new join left its own, the board on that network with a lease now
        os.remove(ble.WIFI_ATTEMPT_MARKER)
        self.leave_marker(net_id='2')
        self.attempt_on_the_air()
        self.wpa.on, tools.ip, tools.lease = '0', '198.51.100.7', '198.51.100.7'
        self.wpa.calls.clear()
        ble._recover_attempt(ble.load_attempt_marker(), renewal)
        self.assertIn('REMOVE_NETWORK 2', self.wpa.calls)
        self.assertNotIn('2', self.wpa.nets)
        self.assertFalse(os.path.exists(ble.WIFI_ATTEMPT_MARKER))



class FileSafetyTest(Patched):
    def test_secret_files_go_root_only_with_their_owner_and_come_back_as_they_were(self):
        path = self.dir / 'wpa_supplicant.conf'
        path.write_text(WPA_CONF)
        os.chmod(path, 0o644)
        state = ble.file_state(str(path))
        ble._rewrite(state, b'new')
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
        self.assertEqual((os.stat(path).st_uid, os.stat(path).st_gid), (state['uid'], state['gid']))
        ble.restore_file(state)
        self.assertEqual(path.read_text(), WPA_CONF)
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o644)
        self.assertEqual([n for n in os.listdir(self.dir) if n.startswith('.')], [])

    def test_a_link_keeps_pointing_at_its_file(self):
        real = self.dir / 'real.conf'
        real.write_text('old')
        link = self.dir / 'link.conf'
        link.symlink_to(real)
        ble._rewrite(ble.file_state(str(link)), b'new')
        self.assertTrue(link.is_symlink())
        self.assertEqual(real.read_text(), 'new')


def nmcli_escape(value):
    return str(value).replace('\\', '\\\\').replace(':', '\\:')


def keyfile_value(text):
    """A keyfile string as GLib reads it (g_key_file_get_string): blanks after '=' skipped, escapes undone."""
    text = text.lstrip(' \t')
    out, i = [], 0
    while i < len(text):
        if text[i] == '\\' and i + 1 < len(text):
            out.append({'s': ' ', 't': '\t', 'n': '\n', 'r': '\r', '\\': '\\'}.get(text[i + 1], '\\' + text[i + 1]))
            i += 2
        else:
            out.append(text[i])
            i += 1
    return ''.join(out)


def read_keyfile(path):
    """A profile as NetworkManager reads one of the daemon's keyfiles."""
    sections, current = {}, None
    for line in Path(path).read_text(encoding='utf-8').split('\n'):
        if line.startswith('[') and line.endswith(']'):
            current = sections.setdefault(line[1:-1], {})
        elif '=' in line and current is not None:
            key, _, value = line.partition('=')
            current[key.strip()] = value
    c, w, sec = sections.get('connection', {}), sections.get('wifi', {}), sections.get('wifi-security', {})
    raw = w.get('ssid', '')
    ssid = (bytes(int(b) for b in raw.split(';') if b).decode('utf-8') if re.fullmatch(r'([0-9]+;)+', raw)
            else keyfile_value(raw))
    return {'uuid': c['uuid'], 'id': keyfile_value(c.get('id', '')), 'ssid': ssid, 'hidden': w.get('hidden') == 'true',
            'mode': w.get('mode', 'infrastructure'), 'priority': int(c.get('autoconnect-priority', '0')),
            'autoconnect': c.get('autoconnect', 'true') != 'false', 'key_mgmt': sec.get('key-mgmt'),
            'psk': keyfile_value(sec['psk']) if 'psk' in sec else None, 'type': '802-11-wireless'}


class FakeNm:
    """NetworkManager as nmcli shows it, reading the daemon's keyfiles from the test's /etc and /run folders. Root is
    read-only to it: it never writes in /etc."""

    def __init__(self, etc, run, events, cells, passwords, lease='192.0.2.40'):
        self.etc, self.run_dir, self.events = etc, run, events
        self.cells = list(cells)          # (ssid, security, device, signal) a scan finds
        self.cached = list(cells)         # what it lists without a scan
        self.passwords = dict(passwords)  # ssid -> what its access point takes ('' when open)
        self.lease = lease
        self.storage = {}                 # file -> profile read from it (the /run one wins for a uuid)
        self.loaded = {}                  # every file loaded -> what it held then
        self.active = {}                  # device -> uuid
        self.calls = []
        self.take = lambda path: True     # False: a load "works" but the profile does not show up
        self.refuse_up = set()            # uuids whose up fails as if the network were gone
        self.comes_back = set()           # refused, but autoconnect brings it up anyway
        self.no_lease = set()             # networks that give the board no address
        self.refuse_times = {}            # uuid -> how many ups of it fail before one works
        self.after_failed_try = None      # (uuid, polls, 'activated' | 'gone'[, state]): after a failed try
        self.coming = {}                  # device -> [polls left in state, then 'activated' | 'gone', state]
        self.envs = []                    # the environment each nmcli call got
        self.on_run = lambda line: None   # called before each command is answered
        self.keeps = set()                # files whose profile stays after the file is gone
        self.clock, self.hang = None, False  # with hang, every nmcli call takes its whole timeout and fails
        self.failing = set()              # command lines answered with exit 1
        self.slow = 0                     # every command takes this long (a timeout shorter than it ends it)
        self.kwargs = []                  # what each nmcli call was run with
        self.hostnames = []

    def seed(self, path, uuid, ssid, psk=None, mode='infrastructure', priority=0, kind='802-11-wireless', hidden=False):
        """A profile the board already has; its file need not exist (netplan's is made at every start)."""
        self.storage[str(path)] = {'uuid': uuid, 'id': ssid, 'ssid': ssid, 'mode': mode, 'priority': priority,
                                   'hidden': hidden,
                                   'autoconnect': True, 'key_mgmt': 'wpa-psk' if psk else None, 'psk': psk,
                                   'type': kind}
        return uuid

    def profiles(self):
        out = {}
        for path, p in sorted(self.storage.items(), key=lambda kv: not kv[0].startswith(self.run_dir)):
            out.setdefault(p['uuid'], dict(p, file=path))
        return out

    def load(self, path):
        if not os.path.exists(path):
            if path not in self.keeps:
                self.storage.pop(path, None)
        elif self.take(path):
            self.storage[path] = self.loaded[path] = read_keyfile(path)
        live = self.profiles()
        self.active = {d: u for d, u in self.active.items() if u in live}

    def run(self, cmd, timeout=10, **kwargs):
        line = ' '.join(cmd)
        self.calls.append(line)
        self.events.append(('run', line))
        self.on_run(line)
        done = lambda out='', rc=0, err='': subprocess.CompletedProcess(cmd, rc, out, err)  # noqa: E731
        if self.slow:
            self.clock.now += min(self.slow, timeout)
            if self.slow > timeout:
                return done(rc=127, err='timed out')
        rows = lambda items: done(''.join(':'.join(map(nmcli_escape, i)) + '\n' for i in items))  # noqa: E731
        if cmd[0] == 'hostnamectl':
            self.hostnames.append(cmd[-1])
            return done()
        if cmd[:2] == ['ip', '-4']:
            device = cmd[-1]
            on = self.profiles().get(self.active.get(device), {}).get('ssid')
            return done(f'4: {device}    inet {self.lease}/24 brd 192.0.2.255 scope global dynamic {device}\\       '
                        'valid_lft 86400sec preferred_lft 86400sec\n' if on and on not in self.no_lease else '')
        assert cmd[0] == 'nmcli', line
        self.kwargs.append(kwargs)
        if self.hang:
            self.clock.now += timeout
            return done(rc=127, err='timed out')
        if line in self.failing:
            return done(rc=1, err='Error: NetworkManager is not running.')
        env = kwargs.get('env')
        self.envs.append(env)
        # A board in German, unless nmcli is asked for its own messages
        self.english = bool(env) and env.get('LC_ALL') == 'C.UTF-8' and 'LANGUAGE' not in env
        a = cmd[1:]
        if a[:2] == ['-t', '-f']:
            fields, rest = a[2], a[3:]
            if rest[:3] == ['device', 'wifi', 'list']:
                if rest[4] == 'yes':
                    self.cached = list(self.cells)
                return rows(self.cached)
            if rest == ['connection', 'show', '--active'] and fields == 'UUID,TYPE':
                live = self.profiles()
                return rows((u, live[u]['type']) for u, _, _ in self.active_rows() if u in live)
            if rest == ['connection', 'show', '--active']:
                return rows(self.active_rows())
            if rest == ['connection', 'show'] and fields == 'UUID,TYPE,FILENAME':
                return rows((p['uuid'], p['type'], p['file']) for p in self.profiles().values())
            if rest == ['connection', 'show'] and fields == 'UUID,FILENAME':
                return rows((p['uuid'], p['file']) for p in self.profiles().values())
            if rest == ['connection', 'show'] and fields == 'UUID':
                return rows((p['uuid'],) for p in self.profiles().values())
        if a[:3] == ['-e', 'no', '-g'] and a[4:6] == ['connection', 'show']:
            p = self.profiles().get(a[-1])
            if p is None:
                return done(rc=10, err='Error: unknown connection')
            values = {'802-11-wireless.ssid': p['ssid'], '802-11-wireless.mode': p['mode'],
                      'connection.autoconnect-priority': p['priority'],
                      '802-11-wireless.hidden': 'yes' if p.get('hidden') else 'no'}
            return done(''.join(f'{values[k]}\n' for k in a[3].split(',')))
        if a[:2] == ['connection', 'load']:
            for path in a[2:]:
                self.load(path)
            return done()
        if a[:3] == ['connection', 'delete', 'uuid']:
            gone = [f for f, p in self.storage.items() if p['uuid'] == a[3]]
            for f in gone:
                del self.storage[f]
                if f.startswith(self.run_dir):
                    with contextlib.suppress(FileNotFoundError):
                        os.remove(f)
            self.active = {d: u for d, u in self.active.items() if u != a[3]}
            return done() if gone else done(rc=10, err='Error: unknown connection')
        if a[0] == '--wait' and a[2:4] == ['connection', 'up'] and a[4] == 'uuid' and a[6] == 'ifname':
            return self.up(done, a[5], a[7])
        raise AssertionError(f'unexpected: {line}')

    def active_rows(self):
        rows = []
        for device, uuid in list(self.active.items()):
            coming = self.coming.get(device)
            if coming and coming[0] > 0:
                coming[0] -= 1
                rows.append((uuid, device, coming[2]))
                continue
            if coming:
                del self.coming[device]
                if coming[1] == 'gone':
                    del self.active[device]
                    continue
            rows.append((uuid, device, 'activated'))
        return rows

    def up(self, done, uuid, device):
        p = self.profiles().get(uuid)
        if p is None:
            return done(rc=10, err=f"Error: unknown connection '{uuid}'.")
        if self.refuse_times.get(uuid):
            self.refuse_times[uuid] -= 1
            self.active.pop(device, None)
            return done(rc=4, err='Error: Connection activation failed: The base network connection was interrupted\n')
        self.coming.pop(device, None)
        self.active.pop(device, None)
        if uuid in self.refuse_up or not any(c[0] == p['ssid'] and c[2] == device for c in self.cells):
            if uuid in self.comes_back:
                self.active[device] = uuid
            return done(rc=4, err='Error: Connection activation failed: The Wi-Fi network could not be found\n')
        if (p['psk'] or '') != self.passwords.get(p['ssid'], ''):
            if self.after_failed_try:
                back, polls, then, *state = self.after_failed_try
                self.after_failed_try = None
                self.active[device], self.coming[device] = back, [polls, then, (state or ['activating'])[0]]
            if not self.english:
                return done(rc=4, err='Fehler: Aktivierung der Verbindung ist gescheitert: Geheimdaten waren '
                                      'erforderlich, wurden aber nicht angegeben\n')
            return done(rc=4, err=f"Passwords or encryption keys are required to access the wireless network "
                                  f"'{p['ssid']}'.\nError: Connection activation failed: Secrets were required, but "
                                  "not provided\n")
        self.active[device] = uuid
        return done('Connection successfully activated (D-Bus active path: '
                    '/org/freedesktop/NetworkManager/ActiveConnection/9)\n')


HOME_ID = '0b1c2d3e-0000-4000-8000-00000000a001'


class NetworkManagerJoinTest(Patched):
    """A Raspberry Pi OS board: NetworkManager started on the read-only root and still sees it read-only, so the
    daemon writes the keyfiles itself (/etc only inside writable_root) and nmcli loads them."""
    NM_NAMES = ('NM_CONNECTIONS', 'NM_RUN_CONNECTIONS', '_replace_file')

    def setUp(self):
        super().setUp()
        saved = {n: getattr(ble, n) for n in self.NM_NAMES}
        self.addCleanup(lambda: [setattr(ble, n, v) for n, v in saved.items()])
        os.remove(ble.ARMBIAN_RELEASE)
        self.missing = set()
        self.etc, self.run = self.dir / 'etc-nm', self.dir / 'run-nm'
        self.etc.mkdir()
        ble.NM_CONNECTIONS, ble.NM_RUN_CONNECTIONS = str(self.etc), str(self.run)
        self.writable, self.events = False, []

        @contextlib.contextmanager
        def writable_root():
            self.writable = True
            self.events.append(('rw',))
            try:
                yield
            finally:
                self.writable = False
                self.events.append(('ro',))
        ble.writable_root = writable_root
        self.fail_write = lambda path: False
        self.fail_remove = lambda path: False

        def replace(path, data, mode, uid=None, gid=None):
            self.events.append(('write', os.path.dirname(path), self.writable))
            if self.fail_write(path):
                raise OSError(errno.EROFS, 'Read-only file system', path)
            return saved['_replace_file'](path, data, mode, uid, gid)
        ble._replace_file = replace
        remove = ble.os.remove

        def recorded_remove(path):
            self.events.append(('remove', os.path.dirname(path), self.writable))
            if self.fail_remove(path):
                raise OSError(errno.EROFS, 'Read-only file system', path)
            return remove(path)
        ble.os.remove = recorded_remove
        self.nm = FakeNm(str(self.etc), str(self.run), self.events,
                         [('ExampleHome', 'WPA2', 'wlan0', '80'), ('Phone Hotspot', 'WPA2 WPA3', 'wlan0', '61'),
                          ('Phone Hotspot', 'WPA2 WPA3', 'wlan0', '40')],
                         {'ExampleHome': 'home-passphrase', 'Phone Hotspot': 'hotspot-pass'})
        ble._run = self.nm.run
        self.nm.clock = self.clock
        # On its home network from netplan's profile, made in /run at every start
        self.nm.seed(self.run / 'netplan-wlan0-ExampleHome.nmconnection', HOME_ID, 'ExampleHome', 'home-passphrase')
        self.nm.active['wlan0'] = HOME_ID

    def ours(self, folder):
        return sorted(f for f in os.listdir(folder) if f.startswith('sentryusb-wifi-')) if os.path.isdir(folder) else []

    def saved_profile(self):
        files = self.ours(self.etc)
        self.assertEqual(len(files), 1, files)
        return self.etc / files[0], read_keyfile(self.etc / files[0])

    def test_a_network_is_tried_from_run_and_saved_to_etc_once_the_board_is_on_it(self):
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertEqual(result, {'connected': True, 'ip': '192.0.2.40', 'error': ''})
        path, p = self.saved_profile()
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
        self.assertEqual((p['ssid'], p['id'], p['key_mgmt'], p['psk'], p['autoconnect'], p['priority']),
                         ('Phone Hotspot', 'Phone Hotspot', 'wpa-psk', 'hotspot-pass', True, 0))
        self.assertEqual(path.name, f'sentryusb-wifi-{p["uuid"]}.nmconnection')
        self.assertEqual(self.ours(self.run), [])
        self.assertEqual(self.nm.profiles()[p['uuid']]['file'], str(path))
        self.assertEqual(self.nm.active, {'wlan0': p['uuid']})
        trial = str(self.run / path.name)
        self.assertFalse(self.nm.loaded[trial]['autoconnect'])
        self.assertEqual(self.nm.loaded[trial]['psk'], 'hotspot-pass')
        # Nothing went to /etc before the board was on the network, and only inside writable_root
        writes = [e for e in self.events if e[0] == 'write']
        self.assertEqual(writes, [('write', str(self.run), False), ('write', str(self.etc), True)])
        up = self.events.index(('run', f'nmcli --wait 30 connection up uuid {p["uuid"]} ifname wlan0'))
        self.assertLess(up, self.events.index(('write', str(self.etc), True)))
        self.assertIn(HOME_ID, self.nm.profiles())

    def test_a_wrong_password_is_taken_back_and_the_board_goes_back_on_its_network(self):
        result = ble.configure_wifi('Phone Hotspot', 'wrong-passphrase')
        self.assertEqual(result, {'connected': False, 'ip': '',
                                  'error': 'Could not join Phone Hotspot; check the password'})
        self.assertEqual((self.ours(self.etc), self.ours(self.run)), ([], []))
        self.assertEqual(set(self.nm.profiles()), {HOME_ID})
        self.assertEqual(self.nm.active, {'wlan0': HOME_ID})
        self.assertIn(f'nmcli --wait {ble.NM_BACK_WAIT_S} connection up uuid {HOME_ID} ifname wlan0', self.nm.calls)
        self.assertNotIn(('rw',), self.events)

    def test_a_board_that_does_not_come_back_says_so(self):
        self.nm.refuse_up.add(HOME_ID)
        start = self.clock.now
        result = ble.configure_wifi('Phone Hotspot', 'wrong-passphrase')
        self.assertEqual(result['error'], 'Could not join Phone Hotspot; check the password; the board is not back '
                                          'on its saved Wi-Fi yet')
        self.assertGreaterEqual(self.clock.now - start, ble.NM_BACK_WAIT_S)
        self.assertEqual(set(self.nm.profiles()), {HOME_ID})

    def test_its_network_coming_back_on_its_own_counts(self):
        self.nm.refuse_up.add(HOME_ID)
        self.nm.comes_back.add(HOME_ID)
        result = ble.configure_wifi('Phone Hotspot', 'wrong-passphrase')
        self.assertEqual(result['error'], 'Could not join Phone Hotspot; check the password')

    def test_the_boards_language_does_not_change_what_is_read(self):
        with unittest.mock.patch.dict(os.environ, {'LANGUAGE': 'de', 'LC_ALL': 'de_DE.UTF-8', 'LANG': 'de_DE.UTF-8'}):
            result = ble.configure_wifi('Phone Hotspot', 'wrong-passphrase')
        self.assertEqual(result['error'], 'Could not join Phone Hotspot; check the password')
        self.assertTrue(self.nm.envs)
        for env in self.nm.envs:
            self.assertEqual((env['LC_ALL'], 'LANGUAGE' in env, env['LANG']), ('C.UTF-8', False, 'de_DE.UTF-8'))

    def test_the_board_is_asked_back_while_its_access_point_holds_it_off(self):
        self.nm.refuse_times[HOME_ID] = 3
        result = ble.configure_wifi('Phone Hotspot', 'wrong-passphrase')
        self.assertEqual(result['error'], 'Could not join Phone Hotspot; check the password')
        self.assertEqual(sum(f'up uuid {HOME_ID} ' in c for c in self.nm.calls), 4)
        self.assertEqual(self.nm.active, {'wlan0': HOME_ID})

    def test_its_network_coming_up_on_its_own_is_waited_for(self):
        self.nm.after_failed_try = (HOME_ID, 3, 'activated')
        result = ble.configure_wifi('Phone Hotspot', 'wrong-passphrase')
        self.assertEqual(result['error'], 'Could not join Phone Hotspot; check the password')
        self.assertFalse([c for c in self.nm.calls if f'up uuid {HOME_ID} ' in c])
        self.assertEqual(self.nm.active, {'wlan0': HOME_ID})

    def test_its_network_failing_to_come_up_on_its_own_is_asked_for(self):
        self.nm.after_failed_try = (HOME_ID, 2, 'gone')
        result = ble.configure_wifi('Phone Hotspot', 'wrong-passphrase')
        self.assertEqual(result['error'], 'Could not join Phone Hotspot; check the password')
        self.assertEqual(sum(f'up uuid {HOME_ID} ' in c for c in self.nm.calls), 1)
        self.assertEqual(self.nm.active, {'wlan0': HOME_ID})

    def test_its_network_stuck_going_down_is_asked_for(self):
        self.nm.after_failed_try = (HOME_ID, 10 ** 6, 'gone', 'deactivating')
        result = ble.configure_wifi('Phone Hotspot', 'wrong-passphrase')
        self.assertEqual(result['error'], 'Could not join Phone Hotspot; check the password')
        self.assertEqual(sum(f'up uuid {HOME_ID} ' in c for c in self.nm.calls), 1)
        self.assertEqual(self.nm.active, {'wlan0': HOME_ID})

    def test_a_try_ended_before_the_radio_is_used_does_not_ask_for_the_network_before(self):
        hotspot = self.nm.seed(self.run / 'SENTRYUSB_AP.nmconnection', '0b1c2d3e-0000-4000-8000-00000000c003',
                               'SentryUSB-1234', 'hotspot-key', mode='ap')

        def hook(line):
            if line.startswith('nmcli connection load') and str(self.run) in line and 'ap0' not in self.nm.active:
                # Away Mode takes the radio: the station drops off its network
                self.nm.active = {'ap0': hotspot}
        self.nm.on_run = hook
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['error'], ble.WIFI_AWAY)
        self.assertFalse([c for c in self.nm.calls if ' up ' in c])

    def test_one_column_rows_have_no_empty_last_row(self):
        self.assertEqual(ble.nm_rows(['connection', 'show'], ('UUID',)), [[HOME_ID]])

    def test_a_missing_folder_for_saved_profiles_is_made(self):
        self.etc.rmdir()
        self.assertTrue(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['connected'])
        self.assertTrue(self.saved_profile()[0].exists())

    def stop_during(self, match, seconds=0.0):
        """A daemon stop begins when a command with match in it is run, which then takes seconds."""
        at = []

        def hook(line):
            if match in line and not at:
                ble._wifi_stopping = True
                at.append(self.clock.now)
                self.clock.now += seconds
        self.nm.on_run = hook
        return at

    def test_a_stop_during_the_try_takes_it_back_inside_the_stops_wait(self):
        for slow_back in (False, True):
            with self.subTest(slow_back=slow_back):
                ble._wifi_stopping, self.nm.active, self.nm.refuse_up = False, {'wlan0': HOME_ID}, set()
                at = self.stop_during('connection up uuid', ble.NM_JOIN_WAIT_S)
                if slow_back:
                    self.nm.refuse_up.add(HOME_ID)
                result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
                self.assertFalse(result['connected'])
                self.assertTrue(result['error'].startswith(ble.WIFI_STOPPING), result)
                self.assertLessEqual(self.clock.now - at[0], ble.WIFI_STOP_WAIT_S)
                self.assertEqual((self.ours(self.etc), self.ours(self.run)), ([], []))
                self.assertEqual(self.nm.active, {} if slow_back else {'wlan0': HOME_ID})
        self.assertLess(ble.NM_JOIN_WAIT_S + ble.NM_BACK_WAIT_S + 2 * ble.NM_HANG_S, ble.WIFI_STOP_WAIT_S)

    def test_a_stop_during_the_scan_changes_nothing(self):
        self.nm.cached = []
        self.stop_during('--rescan yes')
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['error'], ble.WIFI_STOPPING)
        self.assertEqual((self.ours(self.etc), self.ours(self.run)), ([], []))
        self.assertFalse([c for c in self.nm.calls if ' up ' in c])

    def test_the_hotspot_coming_up_during_the_scan_is_caught(self):
        self.nm.cached = []
        hotspot = self.nm.seed(self.run / 'SENTRYUSB_AP.nmconnection', '0b1c2d3e-0000-4000-8000-00000000c003',
                               'SentryUSB-1234', 'hotspot-key', mode='ap')

        def hook(line):
            if '--rescan yes' in line:
                self.nm.active['ap0'] = hotspot
        self.nm.on_run = hook
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['error'], ble.WIFI_AWAY)
        self.assertEqual((self.ours(self.etc), self.ours(self.run)), ([], []))
        self.assertFalse([c for c in self.nm.calls if ' up ' in c])

    def test_the_new_profile_keeps_the_rank_of_the_ones_it_replaces(self):
        for etc_rank, netplan_rank, want in ((7, 0, 7), (7, 9, 10), (-4, -9, -4), (998, 998, 999)):
            with self.subTest(etc_rank=etc_rank, netplan_rank=netplan_rank):
                for f in self.ours(self.etc):
                    os.remove(self.etc / f)
                    self.nm.load(str(self.etc / f))
                old = self.etc / 'ExampleHome.nmconnection'
                old.write_text(ble.nm_wifi_keyfile('0b1c2d3e-0000-4000-8000-00000000b002', 'ExampleHome', 'old-pass',
                                                   'wpa-psk', etc_rank, True))
                self.nm.load(str(old))
                self.nm.seed(self.run / 'netplan-wlan0-ExampleHome.nmconnection', HOME_ID, 'ExampleHome',
                             'home-passphrase', priority=netplan_rank)
                self.assertEqual(ble.configure_wifi('ExampleHome', 'home-passphrase')['error'], '')
                self.assertFalse(old.exists())
                self.assertEqual(self.saved_profile()[1]['priority'], want)

    def test_an_old_copy_that_stays_is_said_and_outranked_never(self):
        old = self.etc / 'Phone Hotspot.nmconnection'
        old.write_text(ble.nm_wifi_keyfile('0b1c2d3e-0000-4000-8000-00000000b002', 'Phone Hotspot', 'old-pass',
                                           'wpa-psk', 5, True))
        self.nm.load(str(old))
        self.fail_remove = lambda path: path == str(old)
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertEqual(result, {'connected': True, 'ip': '192.0.2.40',
                                  'error': 'Joined and saved; an older saved copy of Phone Hotspot could not be removed'})
        self.assertTrue(old.exists())
        self.assertGreaterEqual(self.saved_profile()[1]['priority'], 5)

    def test_a_stop_ends_the_wait_for_an_address_at_once(self):
        self.nm.no_lease.add('Phone Hotspot')
        at = self.stop_during('connection up uuid')
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertTrue(result['error'].startswith(ble.WIFI_STOPPING), result)
        self.assertLess(self.clock.now - at[0], ble.NM_ADDRESS_WAIT_S)
        self.assertEqual(self.nm.active, {'wlan0': HOME_ID})

    def test_an_old_copy_networkmanager_keeps_is_said(self):
        old = self.etc / 'Phone Hotspot.nmconnection'
        old.write_text(ble.nm_wifi_keyfile('0b1c2d3e-0000-4000-8000-00000000b002', 'Phone Hotspot', 'old-pass',
                                           'wpa-psk', 0, True))
        self.nm.load(str(old))
        self.nm.keeps.add(str(old))
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertEqual(result['error'], 'Joined and saved; an older saved copy of Phone Hotspot could not be removed')
        self.assertFalse(old.exists())

    def test_a_password_matters_only_to_a_network_that_takes_one(self):
        self.nm.cells.append(('Open Cafe', '--', 'wlan0', '50'))
        self.nm.passwords['Open Cafe'] = ''
        result = ble.configure_wifi('Open Cafe', 'abc')
        self.assertTrue(result['connected'], result)
        self.assertEqual(read_keyfile(self.etc / self.ours(self.etc)[0])['psk'], None)
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'abc')['error'], 'Wi-Fi password must be 8-63 characters')
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 7)['error'], 'Network name and password must be text')

    def test_nmcli_hanging_through_the_undo_still_ends_inside_the_stops_wait(self):
        at = []

        def hook(line):
            if 'connection up uuid' in line and not at:
                ble._wifi_stopping = True
                at.append(self.clock.now)
                self.nm.hang = True
        self.nm.on_run = hook
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertFalse(result['connected'])
        self.assertLessEqual(self.clock.now - at[0], ble.WIFI_STOP_WAIT_S)
        self.assertEqual((self.ours(self.etc), self.ours(self.run)), ([], []))

    def test_nmcli_output_is_read_as_utf8(self):
        self.assertTrue(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['connected'])
        self.assertTrue(self.nm.kwargs)
        self.assertEqual({k.get('encoding') for k in self.nm.kwargs}, {'utf-8'})

    def test_a_hotspot_profile_made_during_the_scan_is_caught(self):
        self.nm.cached = []

        def hook(line):
            if '--rescan yes' in line:
                self.nm.seed(self.run / 'SENTRYUSB_AP.nmconnection', '0b1c2d3e-0000-4000-8000-00000000c009',
                             'SentryUSB-1234', 'hotspot-key', mode='ap')
                self.nm.active['ap0'] = '0b1c2d3e-0000-4000-8000-00000000c009'
        self.nm.on_run = hook
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['error'], ble.WIFI_AWAY)
        self.assertFalse([c for c in self.nm.calls if ' up ' in c])

    def test_old_copies_whose_files_went_are_dropped_when_another_stays(self):
        old = []
        for i, name in enumerate(('Phone Hotspot.nmconnection', 'Phone Hotspot-1.nmconnection')):
            f = self.etc / name
            f.write_text(ble.nm_wifi_keyfile(f'0b1c2d3e-0000-4000-8000-00000000b00{i}', 'Phone Hotspot', 'old-pass',
                                             'wpa-psk', 0, True))
            self.nm.load(str(f))
            old.append(f)
        self.fail_remove = lambda path: path == str(old[1])
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertEqual(result['error'], 'Joined and saved; an older saved copy of Phone Hotspot could not be removed')
        self.assertFalse(old[0].exists())
        self.assertNotIn('0b1c2d3e-0000-4000-8000-00000000b000', self.nm.profiles())
        self.assertIn('0b1c2d3e-0000-4000-8000-00000000b001', self.nm.profiles())

    def test_the_hotspot_or_a_stop_right_before_the_try_ends_it_with_the_radio_untouched(self):
        hotspot = self.nm.seed(self.run / 'SENTRYUSB_AP.nmconnection', '0b1c2d3e-0000-4000-8000-00000000c003',
                               'SentryUSB-1234', 'hotspot-key', mode='ap')
        for what, error in (('hotspot', ble.WIFI_AWAY), ('stop', ble.WIFI_STOPPING)):
            with self.subTest(what=what):
                ble._wifi_stopping, self.nm.active = False, {'wlan0': HOME_ID}
                self.nm.calls.clear()

                def hook(line, what=what):
                    if line.startswith('nmcli connection load') and str(self.run) in line and 'ap0' not in self.nm.active:
                        if what == 'hotspot':
                            self.nm.active['ap0'] = hotspot
                        else:
                            ble._wifi_stopping = True
                self.nm.on_run = hook
                self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['error'], error)
                self.assertFalse([c for c in self.nm.calls if ' up ' in c])
                self.assertEqual((self.ours(self.etc), self.ours(self.run)), ([], []))
                self.assertEqual(self.nm.active.get('wlan0'), HOME_ID)

    def test_no_join_when_networkmanager_cannot_say_whether_the_hotspot_is_up(self):
        self.nm.failing.add('nmcli -t -f UUID,TYPE connection show --active')
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['error'],
                         'NetworkManager could not list its profiles')
        self.assertFalse([c for c in self.nm.calls if ' up ' in c or 'load' in c])

    def test_the_hotspot_check_asks_only_about_wifi_profiles(self):
        self.nm.seed(self.run / 'eth0.nmconnection', '0b1c2d3e-0000-4000-8000-00000000e001', '', kind='802-3-ethernet')
        self.nm.active['eth0'] = '0b1c2d3e-0000-4000-8000-00000000e001'
        self.assertTrue(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['connected'])
        self.assertFalse([c for c in self.nm.calls if '802-11-wireless.mode' in c and c.endswith('e001')])

    def test_a_hostname_that_fails_keeps_the_older_copy_note(self):
        old = self.etc / 'Phone Hotspot.nmconnection'
        old.write_text(ble.nm_wifi_keyfile('0b1c2d3e-0000-4000-8000-00000000b002', 'Phone Hotspot', 'old-pass',
                                           'wpa-psk', 0, True))
        self.nm.load(str(old))
        self.fail_remove = lambda path: path == str(old)
        run = self.nm.run
        self.nm.run = lambda cmd, timeout=10, **kw: (subprocess.CompletedProcess(cmd, 1, '', 'busy')
                                                     if cmd[0] == 'hostnamectl' else run(cmd, timeout, **kw))
        ble._run = self.nm.run
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass', 'sentryusb-car')
        self.assertEqual(result['error'], 'Joined and saved; an older saved copy of Phone Hotspot could not be removed; '
                                          'Joined, but the hostname could not be set (exit 1)')

    def test_old_copies_are_checked_with_one_listing(self):
        for i in range(3):
            f = self.etc / f'Phone Hotspot-{i}.nmconnection'
            f.write_text(ble.nm_wifi_keyfile(f'0b1c2d3e-0000-4000-8000-00000000b00{i}', 'Phone Hotspot', 'old-pass',
                                             'wpa-psk', 0, True))
            self.nm.load(str(f))
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['error'], '')
        self.assertEqual(sum(c == 'nmcli -t -f UUID connection show' for c in self.nm.calls), 1)

    def test_the_radio_is_used_only_with_time_for_the_try_and_its_undo(self):
        def hook(line):
            # Slow but answering: each call inside its timeout
            if line.startswith('nmcli connection load') and str(self.run) in line:
                self.nm.slow = 9
            if ' up ' in line:
                self.nm.slow = 0
        self.nm.on_run = hook
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertEqual(result['error'], 'NetworkManager is answering too slowly; try again')
        self.assertFalse([c for c in self.nm.calls if ' up ' in c])
        self.assertEqual((self.ours(self.etc), self.ours(self.run)), ([], []))
        self.assertEqual(self.nm.active, {'wlan0': HOME_ID})
        # Slow up to the try, but with time for it: it runs, takes its whole wait and fails, and the undo still has
        # its whole window before the deadline
        self.nm.slow, loads, ups = 0, [], []

        def slow_then_timed(line):
            if line.startswith('nmcli connection load') and str(self.run) in line:
                loads.append(self.clock.now)
                if len(loads) == 1:
                    self.nm.slow = 1
            if 'connection up uuid' in line:
                self.nm.slow = 0
                ups.append(line)
                if HOME_ID not in line:
                    self.clock.now += ble.NM_JOIN_WAIT_S
        self.nm.on_run = slow_then_timed
        result = ble.configure_wifi('Phone Hotspot', 'wrong-passphrase')
        self.assertEqual(result['error'], 'Could not join Phone Hotspot; check the password')
        deadline = loads[0] + ble.WIFI_STOP_WAIT_S - ble.NM_STOP_MARGIN_S
        self.assertGreaterEqual(deadline - loads[1], ble.NM_BACK_WAIT_S + ble.NM_UNDO_S)
        self.assertLessEqual(self.clock.now - loads[0], ble.WIFI_STOP_WAIT_S)
        self.assertEqual(sum(HOME_ID in line for line in ups), 1)

    def test_a_try_is_started_only_with_time_left_to_save_it(self):
        # Slow up to the try: a try started then and working only at the end of its wait would have no time left for
        # the address and the save, and a join that works would be taken back
        def hook(line):
            if line.startswith('nmcli connection load') and str(self.run) in line:
                self.nm.slow = 3.2
        self.nm.on_run = hook
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['error'],
                         'NetworkManager is answering too slowly; try again')
        self.assertFalse([c for c in self.nm.calls if ' up ' in c])
        # Started with that time left, a try that works only at the end of its wait is saved
        self.nm.slow, self.nm.calls[:] = 0, []

        def late(line):
            if 'connection up uuid' in line:
                self.clock.now += ble.NM_JOIN_WAIT_S
        self.nm.on_run = late
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertEqual(result, {'connected': True, 'ip': '192.0.2.40', 'error': ''})
        self.assertEqual(self.saved_profile()[1]['ssid'], 'Phone Hotspot')

    def test_a_stop_once_the_save_has_begun_lets_it_finish(self):
        real = ble._replace_file

        def replace(path, data, mode, uid=None, gid=None):
            if os.path.dirname(path) == str(self.etc):
                ble._wifi_stopping = True
            return real(path, data, mode, uid, gid)
        ble._replace_file = replace
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertEqual(result, {'connected': True, 'ip': '192.0.2.40', 'error': ''})
        self.assertEqual(self.saved_profile()[1]['ssid'], 'Phone Hotspot')

    def test_the_wait_for_an_address_keeps_to_its_window(self):
        # A look that turns slow near the end of the window ends with it
        self.nm.no_lease.add('Phone Hotspot')
        looks, ends = [], []

        def hook(line):
            if 'connection up uuid' in line and HOME_ID not in line:
                looks.append('up')
            elif looks and 'nmcli -t -f UUID,DEVICE,STATE connection show --active' in line and not ends:
                looks.append(self.clock.now)
                if len(looks) == 11:
                    self.nm.slow = 9
            elif 'connection load' in line and looks and not ends:
                self.nm.slow = 0
                ends.append(self.clock.now)
        self.nm.on_run = hook
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertEqual(result['error'], 'Phone Hotspot gave the board no address in time')
        self.assertGreaterEqual(len(looks), 11)
        self.assertLessEqual(ends[0] - looks[1], ble.NM_ADDRESS_WAIT_S + 0.5)

    def test_a_hidden_network_stays_hidden(self):
        old = self.etc / 'preconfigured.nmconnection'
        old.write_text(ble.nm_wifi_keyfile('0b1c2d3e-0000-4000-8000-00000000b002', 'Phone Hotspot', 'old-pass',
                                           'wpa-psk', 0, True, True))
        self.nm.load(str(old))
        self.assertTrue(self.nm.profiles()['0b1c2d3e-0000-4000-8000-00000000b002']['hidden'])
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['error'], '')
        path, p = self.saved_profile()
        self.assertTrue(p['hidden'])
        self.assertTrue(self.nm.loaded[str(self.run / path.name)]['hidden'])
        # netplan's hidden copy, which stays, makes the new one hidden too; a network saved without it does not
        self.nm.seed(self.run / 'netplan-wlan0-ExampleHome.nmconnection', HOME_ID, 'ExampleHome', 'home-passphrase',
                     hidden=True)
        self.assertTrue(ble.configure_wifi('ExampleHome', 'home-passphrase')['connected'])
        self.assertTrue(next(read_keyfile(self.etc / f) for f in self.ours(self.etc)
                             if read_keyfile(self.etc / f)['ssid'] == 'ExampleHome')['hidden'])
        self.nm.cells.append(('Open Cafe', '--', 'wlan0', '50'))
        self.nm.passwords['Open Cafe'] = ''
        self.assertTrue(ble.configure_wifi('Open Cafe', '')['connected'])
        self.assertFalse(next(read_keyfile(self.etc / f) for f in self.ours(self.etc)
                              if read_keyfile(self.etc / f)['ssid'] == 'Open Cafe')['hidden'])

    def test_a_relock_that_failed_is_tried_again_after_a_join_and_at_a_stop(self):
        calls = []
        ble.recover_wifi_attempt = lambda: calls.append('recovery')
        self.assertTrue(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['connected'])
        self.assertEqual(calls, ['recovery'])
        Path(ble.ROOTFS_STATE).write_text('root=ro\nboot=\n')
        restored = []
        real = ble.restore_read_only
        self.addCleanup(setattr, ble, 'restore_read_only', real)
        ble.restore_read_only = lambda: restored.append(True)
        ble.stop_wifi()
        self.assertEqual(restored, [True])

    def test_names_with_unicode_line_breaks_and_only_spaces(self):
        for name in ('Line\u2028Break', 'Next\x85Line', '   '):
            with self.subTest(name=name):
                self.nm.cells.append((name, 'WPA2', 'wlan0', '50'))
                self.nm.passwords[name] = 'other-pass'
                self.assertTrue(ble.configure_wifi(name, 'other-pass')['connected'])

    def test_a_network_that_gives_no_address_is_taken_back(self):
        self.nm.no_lease.add('Phone Hotspot')
        self.nm.lease = '192.0.2.41'
        start = self.clock.now
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertEqual(result, {'connected': False, 'ip': '', 'error': 'Phone Hotspot gave the board no address in '
                                                                         'time'})
        self.assertGreaterEqual(self.clock.now - start, ble.NM_ADDRESS_WAIT_S)
        self.assertEqual((self.ours(self.etc), self.ours(self.run)), ([], []))
        self.assertEqual(self.nm.active, {'wlan0': HOME_ID})
        self.nm.no_lease.clear()
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['ip'], '192.0.2.41')

    def test_an_old_profile_for_the_network_goes_only_once_the_new_one_works(self):
        old = self.etc / 'Phone Hotspot.nmconnection'
        old.write_text(ble.nm_wifi_keyfile('0b1c2d3e-0000-4000-8000-00000000b002', 'Phone Hotspot', 'old-pass',
                                           'wpa-psk', 0, True))
        os.chmod(old, 0o600)
        self.nm.load(str(old))
        self.assertFalse(ble.configure_wifi('Phone Hotspot', 'wrong-passphrase')['connected'])
        self.assertTrue(old.exists())
        self.assertIn('0b1c2d3e-0000-4000-8000-00000000b002', self.nm.profiles())
        self.events.clear()
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertTrue(result['connected'], result)
        self.assertFalse(old.exists())
        self.assertNotIn('0b1c2d3e-0000-4000-8000-00000000b002', self.nm.profiles())
        self.assertIn(('remove', str(self.etc), True), self.events)
        path, p = self.saved_profile()
        self.assertEqual(p['priority'], 0)

    def test_netplans_profile_for_the_network_stays_and_the_new_one_outranks_it(self):
        result = ble.configure_wifi('ExampleHome', 'home-passphrase')
        self.assertTrue(result['connected'], result)
        path, p = self.saved_profile()
        self.assertEqual(p['priority'], 1)
        self.assertIn(HOME_ID, self.nm.profiles())
        self.assertEqual(self.nm.active, {'wlan0': p['uuid']})

    def test_the_new_one_outranks_netplans_highest_up_to_the_limit(self):
        for priority, want in ((5, 6), (-3, -2), (-1, 0), (998, 999), (999, 999)):
            with self.subTest(priority=priority):
                for f in self.ours(self.etc):
                    os.remove(self.etc / f)
                    self.nm.load(str(self.etc / f))
                self.nm.seed(self.run / 'netplan-wlan0-ExampleHome.nmconnection', HOME_ID, 'ExampleHome',
                             'home-passphrase', priority=priority)
                self.assertTrue(ble.configure_wifi('ExampleHome', 'home-passphrase')['connected'])
                self.assertEqual(self.saved_profile()[1]['priority'], want)

    def test_a_network_out_of_range_changes_nothing(self):
        result = ble.configure_wifi('Elsewhere', 'passphrase')
        self.assertEqual(result['error'], "No network with SSID 'Elsewhere' found.")
        self.assertIn('nmcli -t -f SSID,SECURITY,DEVICE,SIGNAL device wifi list --rescan no', self.nm.calls)
        self.assertIn('nmcli -t -f SSID,SECURITY,DEVICE,SIGNAL device wifi list --rescan yes', self.nm.calls)
        self.assertEqual((self.ours(self.etc), self.ours(self.run)), ([], []))
        self.assertEqual(self.nm.active, {'wlan0': HOME_ID})

    def test_a_board_that_lists_only_its_own_network_scans_again(self):
        self.nm.cached = [('ExampleHome', 'WPA2', 'wlan0', '80')]
        self.assertTrue(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['connected'])
        self.assertIn('nmcli -t -f SSID,SECURITY,DEVICE,SIGNAL device wifi list --rescan yes', self.nm.calls)

    def test_how_each_kind_of_network_is_joined(self):
        self.nm.cells += [('Open Cafe', '', 'wlan0', '50'), ('Cafe Two', '--', 'wlan0', '50'),
                          ('New Router', 'WPA3', 'wlan0', '50'), ('Enhanced Open', 'OWE', 'wlan0', '50'),
                          ('Old Router', 'WPA1', 'wlan0', '50')]
        self.nm.passwords.update({'Open Cafe': '', 'Cafe Two': '', 'New Router': 'router-pass',
                                  'Enhanced Open': '', 'Old Router': 'router-pass'})
        for ssid, password, key_mgmt, psk in (('Open Cafe', '', None, None), ('Cafe Two', 'typed-anyway', None, None),
                                              ('New Router', 'router-pass', 'sae', 'router-pass'),
                                              ('Enhanced Open', '', 'owe', None),
                                              ('Old Router', 'router-pass', 'wpa-psk', 'router-pass'),
                                              ('Phone Hotspot', 'hotspot-pass', 'wpa-psk', 'hotspot-pass')):
            with self.subTest(ssid=ssid):
                result = ble.configure_wifi(ssid, password)
                self.assertTrue(result['connected'], result)
                p = next(read_keyfile(self.etc / f) for f in self.ours(self.etc)
                         if read_keyfile(self.etc / f)['ssid'] == ssid)
                self.assertEqual((p['key_mgmt'], p['psk']), (key_mgmt, psk))

    def test_networks_bluetooth_setup_cannot_join_are_refused_before_anything_changes(self):
        self.nm.cells += [('Office', 'WPA2 802.1X', 'wlan0', '50'), ('Old Office', 'WEP', 'wlan0', '50')]
        for ssid, password, error in (
                ('Office', 'passphrase', 'Bluetooth setup cannot join Office: it needs WEP or a sign-in with a user '
                                         'name'),
                ('Old Office', 'passphrase', 'Bluetooth setup cannot join Old Office: it needs WEP or a sign-in with '
                                             'a user name'),
                ('Phone Hotspot', '', 'Phone Hotspot needs a password')):
            with self.subTest(ssid=ssid):
                self.assertEqual(ble.configure_wifi(ssid, password)['error'], error)
        self.assertEqual((self.ours(self.etc), self.ours(self.run)), ([], []))
        self.assertFalse([c for c in self.nm.calls if ' up ' in c])

    def test_away_mode_keeps_the_radio(self):
        # Before any scan, a rescan included
        self.nm.cached = []
        self.nm.seed(self.run / 'SENTRYUSB_AP.nmconnection', '0b1c2d3e-0000-4000-8000-00000000c003', 'SentryUSB-1234',
                     'hotspot-key', mode='ap')
        self.nm.active['ap0'] = '0b1c2d3e-0000-4000-8000-00000000c003'
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['error'], ble.WIFI_AWAY)
        self.assertEqual((self.ours(self.etc), self.ours(self.run)), ([], []))
        self.assertFalse([c for c in self.nm.calls if 'device wifi' in c])

    def test_one_join_at_a_time_and_none_once_a_stop_began(self):
        with ble._wifi_join_lock:
            self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['error'],
                             'Another Wi-Fi change is in progress')
        ble._wifi_stopping = True
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass')['error'], ble.WIFI_STOPPING)
        self.assertEqual(self.nm.calls, [])

    def test_a_save_that_fails_is_taken_back(self):
        self.fail_write = lambda path: os.path.dirname(path) == str(self.etc)
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertEqual(result['error'], 'Phone Hotspot could not be saved on this board: Read-only file system')
        self.assertEqual((self.ours(self.etc), self.ours(self.run)), ([], []))
        self.assertEqual(set(self.nm.profiles()), {HOME_ID})
        self.assertEqual(self.nm.active, {'wlan0': HOME_ID})

    def test_a_profile_networkmanager_does_not_take_is_removed(self):
        self.nm.take = lambda path: not path.startswith(str(self.run))
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertEqual(result['error'], 'NetworkManager did not take the network')
        self.assertFalse([c for c in self.nm.calls if ' up ' in c])
        self.assertEqual(self.ours(self.run), [])

    def test_a_saved_copy_networkmanager_does_not_take_is_taken_back(self):
        self.nm.take = lambda path: not path.startswith(str(self.etc))
        result = ble.configure_wifi('Phone Hotspot', 'hotspot-pass')
        self.assertEqual(result['error'], 'NetworkManager did not take the saved network')
        self.assertEqual((self.ours(self.etc), self.ours(self.run)), ([], []))
        self.assertIn(('remove', str(self.etc), True), self.events)
        self.assertEqual(set(self.nm.profiles()), {HOME_ID})
        self.assertEqual(self.nm.active, {'wlan0': HOME_ID})

    def test_the_hostname_is_set_only_after_a_join(self):
        self.assertFalse(ble.configure_wifi('Phone Hotspot', 'wrong-passphrase', 'sentryusb-car')['connected'])
        self.assertEqual(self.nm.hostnames, [])
        self.events.clear()
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass', 'sentryusb-car')['error'], '')
        self.assertEqual(self.nm.hostnames, ['sentryusb-car'])
        at = self.events.index(('run', 'hostnamectl set-hostname -- sentryusb-car'))
        self.assertEqual(self.events[at - 1], ('rw',))
        self.assertGreater(at, self.events.index(('write', str(self.etc), True)))
        self.missing = {'hostnamectl'}
        self.assertEqual(ble.configure_wifi('Phone Hotspot', 'hotspot-pass', 'other')['error'],
                         'Missing on this board: hostnamectl')

    def test_any_name_and_password_read_back_as_they_were(self):
        for ssid in (' Café; x:y\\z #1 ', '\tTab', 'a\\b', '123', '1;2;', 'trailing  ', '#hash', '[Section]',
                     'é' * 16, '  '):
            for password in ('pass word\\ x ', ' leading', '\\\\\\', 'semi;colon#'):
                with self.subTest(ssid=ssid, password=password):
                    path = self.dir / 'probe.nmconnection'
                    path.write_text(ble.nm_wifi_keyfile('0b1c2d3e-0000-4000-8000-00000000d004', ssid, password,
                                                        'wpa-psk', 0, True), encoding='utf-8')
                    p = read_keyfile(path)
                    self.assertEqual((p['ssid'], p['id'], p['psk']), (ssid, ssid, password))
        for text, written in ((' a', '\\sa'), ('a b', 'a b'), ('  x ', '\\s\\sx '), ('\tx', '\\tx'),
                              ('a\\b', 'a\\\\b'), ('\\ x', '\\\\ x'), (' \t', '\\s\\t')):
            self.assertEqual(ble.keyfile_string(text), written)

    def test_nmcli_fields(self):
        self.assertEqual(ble.nmcli_fields('a\\:b:c\\\\:d'), ['a:b', 'c\\', 'd'])
        self.assertEqual(ble.nmcli_fields(''), [''])
        self.assertEqual(ble.nmcli_fields('::'), ['', '', ''])

    def test_the_scan_keeps_names_as_they_are(self):
        envs, encodings = [], []

        class Scan:
            DEVNULL = subprocess.DEVNULL

            def run(self, cmd, **kwargs):
                envs.append((cmd[0], kwargs.get('env')))
                return subprocess.CompletedProcess(cmd, 0, '', '')

            def check_output(self, cmd, **kwargs):
                envs.append((cmd[0], kwargs.get('env')))
                encodings.append(kwargs.get('encoding'))
                return ' Caf\\\\é\\: 2G :70:WPA2\nPlain:50:--\n:40:WPA2\nPlain:20:--\nLine\u2028Break:30:WPA2\n   :10:--\n'
        ble.subprocess = Scan()
        self.assertEqual(ble.scan_wifi_networks(), [{'ssid': ' Caf\\é: 2G ', 'signal': 70, 'encrypted': True},
                                                    {'ssid': 'Plain', 'signal': 50, 'encrypted': False},
                                                    {'ssid': 'Line\u2028Break', 'signal': 30, 'encrypted': True},
                                                    {'ssid': '   ', 'signal': 10, 'encrypted': False}])
        # The same environment as the join's, so a name reads the same in both
        self.assertEqual([e['LC_ALL'] for tool, e in envs if tool == 'nmcli'], ['C.UTF-8', 'C.UTF-8'])
        self.assertEqual(encodings, ['utf-8'])



if __name__ == '__main__':
    unittest.main()
