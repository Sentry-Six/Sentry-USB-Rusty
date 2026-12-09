#!/usr/bin/env bash
# The runtime patch that makes the archive service stop at shutdown, run
# against a fake unit file with stubbed tools; never touches the real system.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

python3 - "$root/setup/pi/apply-runtime-patches.sh" "$scratch/patch.sh" <<'PY'
import re, sys
source = open(sys.argv[1]).read()
match = re.search(r'^apply_archive_service_shutdown\(\) \{.*?^\}', source, re.M | re.S)
assert match, 'apply_archive_service_shutdown is missing'
assert 'run_patch apply_archive_service_shutdown' in source, 'the patch is not in the run list'
open(sys.argv[2], 'w').write(match[0] + '\n')
PY

bin=$scratch/bin; mkdir -p "$bin"; calls=$scratch/calls; : > "$calls"
cat > "$bin/findmnt" <<'STUB'
#!/bin/sh
echo "ro,noatime"
STUB
for tool in mount systemctl; do
  cat > "$bin/$tool" <<STUB
#!/bin/sh
echo "$tool \$*" >> "$calls"
STUB
done
cat > "$bin/sync" <<'STUB'
#!/bin/sh
exit 0
STUB
chmod +x "$bin"/*
export PATH="$bin:$PATH"

log() { echo "[patches] $1"; }
err() { echo "[patches] ERROR $1" >&2; }
source "$scratch/patch.sh"
export SENTRYUSB_ARCHIVE_UNIT=$scratch/sentryusb-archive.service

# 1. No archive service yet (a Pi that has not finished setup): nothing happens.
apply_archive_service_shutdown | grep -q 'no archive service'
[ ! -e "$SENTRYUSB_ARCHIVE_UNIT" ]

# 2. The unit earlier releases wrote is replaced, systemd is told, root is
#    unlocked for the write and locked again.
cat > "$SENTRYUSB_ARCHIVE_UNIT" <<'UNIT'
[Unit]
Description=SentryUSB archiveloop service
DefaultDependencies=no
After=mutable.mount backingfiles.mount

[Service]
Type=simple
ExecStart=/bin/bash /root/bin/archiveloop
Restart=always

[Install]
WantedBy=backingfiles.mount
UNIT
apply_archive_service_shutdown | grep -q 'now stops at shutdown'
grep -qx 'Conflicts=shutdown.target' "$SENTRYUSB_ARCHIVE_UNIT"
grep -qx 'Before=shutdown.target' "$SENTRYUSB_ARCHIVE_UNIT"
grep -qx 'After=mutable.mount backingfiles.mount mnt-archive.mount mnt-musicarchive.mount' "$SENTRYUSB_ARCHIVE_UNIT"
grep -qx 'TimeoutStopSec=25' "$SENTRYUSB_ARCHIVE_UNIT"
# The drives come back from the car after the loop stops.
grep -qx 'ExecStopPost=-/bin/bash /root/bin/disable_gadget.sh' "$SENTRYUSB_ARCHIVE_UNIT"
# Still starts early and with the same program.
grep -qx 'DefaultDependencies=no' "$SENTRYUSB_ARCHIVE_UNIT"
grep -qx 'ExecStart=/bin/bash /root/bin/archiveloop' "$SENTRYUSB_ARCHIVE_UNIT"
grep -qx 'WantedBy=backingfiles.mount' "$SENTRYUSB_ARCHIVE_UNIT"
grep -qx 'mount -o remount,rw /' "$calls"
grep -qx 'mount -o remount,ro /' "$calls"
grep -qx 'systemctl daemon-reload' "$calls"
[ ! -e "$SENTRYUSB_ARCHIVE_UNIT.sentryusb-new" ]

# 3. Running again changes nothing and leaves root and systemd alone.
: > "$calls"
before=$(cat "$SENTRYUSB_ARCHIVE_UNIT")
apply_archive_service_shutdown | grep -q 'already current'
[ "$(cat "$SENTRYUSB_ARCHIVE_UNIT")" = "$before" ]
[ ! -s "$calls" ]

# 4. A unit someone changed to run something else is left alone.
printf '[Service]\nExecStart=/usr/local/bin/my-own-loop\n' > "$SENTRYUSB_ARCHIVE_UNIT"
apply_archive_service_shutdown | grep -q 'leaving it alone'
grep -qx 'ExecStart=/usr/local/bin/my-own-loop' "$SENTRYUSB_ARCHIVE_UNIT"
[ ! -s "$calls" ]

echo "archive service shutdown: ok"
