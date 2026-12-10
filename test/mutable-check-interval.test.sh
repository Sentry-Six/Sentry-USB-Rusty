#!/usr/bin/env bash
# The runtime patch that stops the data partition being fully checked at
# every start, run with a stubbed tune2fs; never touches a real partition.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

python3 - "$root/setup/pi/apply-runtime-patches.sh" "$scratch/patch.sh" <<'PY'
import re, sys
source = open(sys.argv[1]).read()
match = re.search(r'^apply_mutable_check_interval\(\) \{.*?^\}', source, re.M | re.S)
assert match, 'apply_mutable_check_interval is missing'
assert 'run_patch apply_mutable_check_interval' in source, 'the patch is not in the run list'
open(sys.argv[2], 'w').write(match[0] + '\n')
PY

bin=$scratch/bin; mkdir -p "$bin"; calls=$scratch/calls; : > "$calls"
cat > "$bin/tune2fs" <<STUB
#!/bin/sh
if [ "\$1" = "-l" ]; then
  echo "Mount count:              3"
  echo "Maximum mount count:      \$(cat "$scratch/count")"
  exit 0
fi
echo "tune2fs \$*" >> "$calls"
STUB
chmod +x "$bin"/*
export PATH="$bin:$PATH"
log() { echo "[patches] $1"; }
err() { echo "[patches] ERROR $1" >&2; }
source "$scratch/patch.sh"
dev=$scratch/mutable; : > "$dev"
export SENTRYUSB_MUTABLE_DEV=$dev

# 1. The old every-start setting becomes every tenth start.
echo 1 > "$scratch/count"
apply_mutable_check_interval | grep -q 'full check every 10 starts'
grep -qx "tune2fs -c 10 $dev" "$calls"

# 2. Already changed, or a count someone chose: nothing is written.
for count in 10 30 -1; do
  : > "$calls"; echo "$count" > "$scratch/count"
  apply_mutable_check_interval | grep -q 'left alone'
  [ ! -s "$calls" ]
done

# 3. No data partition: nothing happens.
: > "$calls"; export SENTRYUSB_MUTABLE_DEV=$scratch/absent
apply_mutable_check_interval | grep -q 'no data partition'
[ ! -s "$calls" ]

echo "mutable check interval: ok"
