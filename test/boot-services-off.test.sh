#!/usr/bin/env bash
# The runtime patch that turns off stock boot services, run against fake
# folders with stubbed tools; never touches the real system.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

python3 - "$root/setup/pi/apply-runtime-patches.sh" "$scratch/patch.sh" <<'PY'
import re, sys
source = open(sys.argv[1]).read()
match = re.search(r'^apply_boot_services_off\(\) \{.*?^\}', source, re.M | re.S)
assert match, 'apply_boot_services_off is missing'
assert 'run_patch apply_boot_services_off' in source, 'the patch is not in the run list'
open(sys.argv[2], 'w').write(match[0] + '\n')
PY

# Stub tools: record every call and pretend root is read-only.
bin=$scratch/bin; mkdir -p "$bin"; calls=$scratch/calls; : > "$calls"
cat > "$bin/findmnt" <<'STUB'
#!/bin/sh
echo "ro,noatime"
STUB
cat > "$bin/mount" <<STUB
#!/bin/sh
echo "mount \$*" >> "$calls"
STUB
cat > "$bin/sync" <<'STUB'
#!/bin/sh
exit 0
STUB
chmod +x "$bin"/*
export PATH="$bin:$PATH"

log() { echo "[patches] $1"; }
err() { echo "[patches] ERROR $1" >&2; }
source "$scratch/patch.sh"

export SENTRYUSB_SYSTEMD_DIR=$scratch/etc-systemd
export SENTRYUSB_UNIT_DIRS="$scratch/units-a $scratch/units-b"
export SENTRYUSB_CLOUD_CONF_DIR=$scratch/cloud
export SENTRYUSB_CLOUD_STATE_DIR=$scratch/cloud-state
mkdir -p "$SENTRYUSB_SYSTEMD_DIR" "$scratch/units-b"

# 1. A board with none of the services is left alone, root untouched.
apply_boot_services_off | grep -q 'nothing to turn off'
[ -z "$(ls -A "$SENTRYUSB_SYSTEMD_DIR")" ]
! grep -q '^mount' "$calls"

# 2. An installed service is masked, with root unlocked for the write and
#    locked again. cloud-init stays on until its first boot has finished.
: > "$scratch/units-b/systemd-binfmt.service"
mkdir -p "$SENTRYUSB_CLOUD_CONF_DIR"
apply_boot_services_off | grep -q 'next restart: systemd-binfmt.service$'
[ "$(readlink "$SENTRYUSB_SYSTEMD_DIR/systemd-binfmt.service")" = /dev/null ]
[ ! -e "$SENTRYUSB_SYSTEMD_DIR/rpi-eeprom-update.service" ]
[ ! -e "$SENTRYUSB_CLOUD_CONF_DIR/cloud-init.disabled" ]
[ "$(head -1 "$calls")" = 'mount -o remount,rw /' ]
[ "$(tail -1 "$calls")" = 'mount -o remount,ro /' ]

# 3. After the first boot cloud-init is turned off; someone's own unit stays.
mkdir -p "$SENTRYUSB_CLOUD_STATE_DIR/instance"
: > "$SENTRYUSB_CLOUD_STATE_DIR/instance/boot-finished"
: > "$scratch/units-b/rpi-eeprom-update.service"
printf '[Unit]\n' > "$SENTRYUSB_SYSTEMD_DIR/rpi-eeprom-update.service"
apply_boot_services_off | grep -q 'next restart: cloud-init$'
[ -s "$SENTRYUSB_CLOUD_CONF_DIR/cloud-init.disabled" ]
[ "$(cat "$SENTRYUSB_SYSTEMD_DIR/rpi-eeprom-update.service")" = '[Unit]' ]

# 4. Running again changes nothing and leaves root alone.
: > "$calls"
apply_boot_services_off | grep -q 'nothing to turn off'
! grep -q '^mount' "$calls"

echo "boot services off: ok"
