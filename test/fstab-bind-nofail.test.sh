#!/usr/bin/env bash
# The runtime patch that makes the /mutable bind mounts optional, run
# against a scratch fstab with stubbed mount tools; never touches the real
# system.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

python3 - "$root/setup/pi/apply-runtime-patches.sh" "$scratch/patch.sh" <<'PY'
import re, sys
source = open(sys.argv[1]).read()
match = re.search(r'^apply_fstab_bind_nofail\(\) \{.*?^\}', source, re.M | re.S)
assert match, 'apply_fstab_bind_nofail is missing'
assert 'run_patch apply_fstab_bind_nofail' in source, 'the patch is not in the run list'
open(sys.argv[2], 'w').write(match[0] + '\n')
PY

# Stub tools. Root's mount state lives in $state: findmnt reports it and
# mount changes it. FAIL_RW / FAIL_RO make a remount fail, FAIL_DIRSYNC
# makes a directory sync fail (bare sync still succeeds, as sync(2) never
# reports errors), CORRUPT_MV makes the
# rename succeed but leave different bytes behind.
bin=$scratch/bin; mkdir -p "$bin"
calls=$scratch/calls; state=$scratch/root-state
cat > "$bin/findmnt" <<EOF
#!/bin/sh
echo "\$(cat "$state"),noatime"
EOF
cat > "$bin/mount" <<EOF
#!/bin/sh
echo "mount \$*" >> "$calls"
case "\$*" in
  "-o remount,rw /") [ -n "\${FAIL_RW:-}" ] && exit 1; echo rw > "$state" ;;
  "-o remount,ro /") [ -n "\${FAIL_RO:-}" ] && exit 1; echo ro > "$state" ;;
esac
EOF
cat > "$bin/sync" <<'EOF'
#!/bin/sh
if [ -n "${FAIL_DIRSYNC:-}" ] && [ $# -gt 0 ] && [ -d "$1" ]; then exit 1; fi
exit 0
EOF
cat > "$bin/mv" <<'EOF'
#!/bin/sh
[ -n "${FAIL_MV:-}" ] && exit 1
/bin/mv "$@" || exit 1
if [ -n "${CORRUPT_MV:-}" ]; then for last; do :; done; echo junk >> "$last"; fi
EOF
chmod +x "$bin"/*
export PATH="$bin:$PATH"

log() { echo "[patches] $1"; }
err() { echo "[patches] ERROR $1" >&2; }
source "$scratch/patch.sh"

etc=$scratch/etc; mkdir -p "$etc"
export SENTRYUSB_FSTAB=$etc/fstab
reset() { : > "$calls"; echo "${1:-ro}" > "$state"; cp "$scratch/fixture" "$SENTRYUSB_FSTAB"; chmod 640 "$SENTRYUSB_FSTAB"; }
no_temp_left() { [ -z "$(find "$etc" -name '.fstab.sentryusb.*')" ]; }

# The fstab from the 2026-11-28 incident, plus a tab-separated .sentryusb
# bind with an option lookalike, a comment, an unrelated bind, a tabbed
# unrelated line, and extra blank lines at the end.
printf '%s\n' \
  'proc            /proc           proc    defaults          0       0' \
  'PARTUUID=a46cf208-02 / ext4 defaults,noatime,ro 0 1' \
  'LABEL=mutable /mutable ext4 auto,rw,nofail 0 2' \
  '/mutable/TeslaCam /var/www/html/TeslaCam none bind,x-systemd.requires=/mutable 0 0' \
  $'tmpfs\t/var/log\ttmpfs\tnodev,nosuid\t0\t0' \
  '  # /mutable/.bluetooth /var/lib/bluetooth none bind 0 0' \
  '/mutable/.bluetooth /var/lib/bluetooth none bind,x-systemd.requires-mounts-for=/mutable,x-systemd.before=bluetooth.service 0 0' \
  $'/mutable/.sentryusb\t/root/.sentryusb\tnone\tbind,nofailx\t0\t0' \
  '/backingfiles/cam_disk.bin /mnt/cam sentryusb noauto 0 0' \
  '' '' > "$scratch/fixture"
# Expected result: the two target rows gain nofail (awk rebuilds a changed
# row with single spaces), every other row is byte-identical, and trailing
# blank lines collapse to one final newline.
printf '%s\n' \
  'proc            /proc           proc    defaults          0       0' \
  'PARTUUID=a46cf208-02 / ext4 defaults,noatime,ro 0 1' \
  'LABEL=mutable /mutable ext4 auto,rw,nofail 0 2' \
  '/mutable/TeslaCam /var/www/html/TeslaCam none bind,x-systemd.requires=/mutable 0 0' \
  $'tmpfs\t/var/log\ttmpfs\tnodev,nosuid\t0\t0' \
  '  # /mutable/.bluetooth /var/lib/bluetooth none bind 0 0' \
  '/mutable/.bluetooth /var/lib/bluetooth none bind,x-systemd.requires-mounts-for=/mutable,x-systemd.before=bluetooth.service,nofail 0 0' \
  '/mutable/.sentryusb /root/.sentryusb none bind,nofailx,nofail 0 0' \
  '/backingfiles/cam_disk.bin /mnt/cam sentryusb noauto 0 0' > "$scratch/expected"

# 1. Both binds gain nofail and nothing else changes; mode is kept; root is
#    unlocked, then locked again; no temporary file is left.
reset
apply_fstab_bind_nofail | grep -q 'no longer block boot'
cmp "$SENTRYUSB_FSTAB" "$scratch/expected"
[ "$(stat -c %a "$SENTRYUSB_FSTAB")" = 640 ]
no_temp_left
[ "$(cat "$calls")" = "$(printf 'mount -o remount,rw /\nmount -o remount,ro /')" ]
[ "$(cat "$state")" = ro ]

# 2. A second run changes no bytes and leaves root alone.
: > "$calls"
cp "$SENTRYUSB_FSTAB" "$scratch/before"
apply_fstab_bind_nofail | grep -q 'already optional'
cmp "$SENTRYUSB_FSTAB" "$scratch/before"
[ ! -s "$calls" ]

# 3. The line fixed by hand on the incident Pi (nofail already present,
#    trailing padding) is left exactly as it is.
printf '%s\n' '/mutable/.bluetooth /var/lib/bluetooth none bind,nofail,x-systemd.requires=/mutable,x-systemd.before=bluetooth.service 0 0    ' > "$SENTRYUSB_FSTAB"
cp "$SENTRYUSB_FSTAB" "$scratch/before"
apply_fstab_bind_nofail | grep -q 'already optional'
cmp "$SENTRYUSB_FSTAB" "$scratch/before"

# 4. When the caller already opened root, the patch writes without
#    remounting and leaves locking to the caller.
reset rw
apply_fstab_bind_nofail >/dev/null
cmp "$SENTRYUSB_FSTAB" "$scratch/expected"
[ ! -s "$calls" ]
[ "$(cat "$state")" = rw ]

# 5. Root can't be unlocked: nothing is written, failure is reported.
reset
if FAIL_RW=1 apply_fstab_bind_nofail 2>"$scratch/err"; then echo 'expected failure (rw)'; exit 1; fi
grep -q 'could not make / writable' "$scratch/err"
cmp "$SENTRYUSB_FSTAB" "$scratch/fixture"
no_temp_left

# 6. A failed rename keeps the original, removes the temporary file, still
#    locks root again, and reports failure.
reset
if FAIL_MV=1 apply_fstab_bind_nofail 2>"$scratch/err"; then echo 'expected failure (mv)'; exit 1; fi
grep -q 'left unchanged' "$scratch/err"
cmp "$SENTRYUSB_FSTAB" "$scratch/fixture"
no_temp_left
[ "$(cat "$state")" = ro ]

# 7. The rename worked but the directory flush failed: reported as a
#    replaced-but-unverified fstab, never as "unchanged", and root is locked.
reset
if FAIL_DIRSYNC=1 apply_fstab_bind_nofail 2>"$scratch/err"; then echo 'expected failure (dir sync)'; exit 1; fi
grep -q 'was replaced, but flushing or reading it back failed' "$scratch/err"
! grep -q 'left unchanged' "$scratch/err"
[ "$(cat "$state")" = ro ]

# 8. The rename worked but the file reads back wrong: same report.
reset
if CORRUPT_MV=1 apply_fstab_bind_nofail 2>"$scratch/err"; then echo 'expected failure (readback)'; exit 1; fi
grep -q 'was replaced, but flushing or reading it back failed' "$scratch/err"
no_temp_left

# 9. Root won't lock again after a good write: the patch must not report
#    success while root is left writable.
reset
if FAIL_RO=1 apply_fstab_bind_nofail 2>"$scratch/err"; then echo 'expected failure (relock)'; exit 1; fi
grep -q 'could not be made read-only again' "$scratch/err"
cmp "$SENTRYUSB_FSTAB" "$scratch/expected"
[ "$(cat "$state")" = rw ]

# 10. No fstab means nothing to do.
SENTRYUSB_FSTAB=$scratch/absent/fstab apply_fstab_bind_nofail | grep -q 'not applicable'

echo 'fstab bind nofail patch checks passed'
