#!/usr/bin/env bash
# The runtime patch that stops Raspberry Pi OS setting up swap, run against a
# fake /etc/rpi with stubbed tools; never touches the real system.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

python3 - "$root/setup/pi/apply-runtime-patches.sh" "$scratch/patch.sh" <<'PY'
import re, sys
source = open(sys.argv[1]).read()
match = re.search(r'^apply_swap_off\(\) \{.*?^\}', source, re.M | re.S)
assert match, 'apply_swap_off is missing'
assert 'run_patch apply_swap_off' in source, 'the patch is not in the run list'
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

export SENTRYUSB_RPI_SWAP_DIR=$scratch/rpi
export SENTRYUSB_GENERATOR_DIRS="$scratch/gen-a $scratch/gen-b"
dropin=$SENTRYUSB_RPI_SWAP_DIR/swap.conf.d/90-sentryusb-no-swap.conf

# 1. A board without rpi-swap is left alone: nothing written, root untouched.
apply_swap_off | grep -q 'not installed'
[ ! -e "$SENTRYUSB_RPI_SWAP_DIR" ]
! grep -q '^mount' "$calls"

# 2. With rpi-swap's generator present, the drop-in is written and root is
#    unlocked for the write and locked again.
mkdir -p "$scratch/gen-b"; : > "$scratch/gen-b/rpi-swap-generator"
apply_swap_off | grep -q 'from the next restart'
grep -qx '\[Main\]' "$dropin"
grep -qx 'Mechanism=none' "$dropin"
[ "$(grep -c '^\[' "$dropin")" = 1 ]
[ "$(sed -n '1,/^mount -o remount,ro/p' "$calls" | head -1)" = 'mount -o remount,rw /' ]
grep -qx 'mount -o remount,ro /' "$calls"

# 3. Running again changes nothing on disk and leaves root alone.
: > "$calls"
before=$(cat "$dropin")
apply_swap_off | grep -q 'already current'
[ "$(cat "$dropin")" = "$before" ]
! grep -q '^mount' "$calls"

# 4. A hand-edited file is replaced, and the vendor config alone is enough to
#    show that rpi-swap is installed.
rm -rf "$scratch/gen-b"
: > "$SENTRYUSB_RPI_SWAP_DIR/swap.conf"
printf '[Main]\nMechanism=zram+file\n' > "$dropin"
apply_swap_off >/dev/null
grep -qx 'Mechanism=none' "$dropin"
! grep -q 'zram' "$dropin"

echo "swap off: ok"
