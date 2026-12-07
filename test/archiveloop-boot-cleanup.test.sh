#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
python3 - "$root" "$scratch" <<'PY'
from pathlib import Path
import re, sys
root, scratch = map(Path, sys.argv[1:])
archive = (root/'run/archiveloop').read_text()
helper = re.search(r'^function clean_cam_mount_at_boot \(\) \{.*?^\}', archive, re.M|re.S)[0]
(scratch/'helper.sh').write_text(helper.replace('/root/bin', str(scratch/'root/bin')))
boot = archive[archive.index('# Cleanup/connect below check images only after successful USB teardown.'):]
assert boot.index('    clean_cam_mount_at_boot\n') < boot.index('  connect_usb_at_startup\n'), 'boot presents the drive before its cleanup'
PY
source "$scratch/helper.sh"
mkdir -p "$scratch/root/bin"
CAM_CLEANUP_PENDING=$scratch/cam_cleanup_pending
CAM_CLEANUP_DEFERRED=$scratch/cam_cleanup_deferred
calls=""
log() { calls+="log:$*"$'\n'; }
clean_cam_mount() { calls+="clean:$1"$'\n'; echo "clean:$1" >> "$scratch/order"; }
autofs_active=true
systemctl() { [[ $autofs_active == true ]]; }
mkdir() { [[ $* == '-p /backingfiles/snapshots' ]] || command mkdir "$@"; }
lock_free=true
flock() {
  [[ $1 == -w && $2 -le 60 && $3 == -E && $5 == /backingfiles/snapshots ]] || { echo "unbounded or wrong lock: $*"; exit 1; }
  local code=$4
  shift 5
  [[ $lock_free == true ]] || return "$code"
  "$@"
}
sleeps=0
sleep() { sleeps=$((sleeps + 1)); }
snapshot_exit=0
cat > "$scratch/root/bin/make_snapshot.sh" <<SH
#!/usr/bin/env bash
[ "\${FLOCKED:-}" = "\$0" ] || { echo "snapshot would take its own unbounded lock" >> "$scratch/order"; exit 1; }
echo snapshot >> "$scratch/order"
exit \$(cat "$scratch/snapshot_exit")
SH
chmod +x "$scratch/root/bin/make_snapshot.sh"
run() {
  calls=""
  sleeps=0
  rm -f "$scratch/order"
  printf '%s\n' "$snapshot_exit" > "$scratch/snapshot_exit"
  clean_cam_mount_at_boot
}

# Nothing owed: only the boot cleanup, and no extra snapshot.
run
[[ $(cat "$scratch/order") == clean:boot ]] || { echo "no pending: $(cat "$scratch/order")"; exit 1; }

# Space owed: the snapshot comes first, then the free-space cleanup.
: > "$CAM_CLEANUP_PENDING"
run
[[ $(cat "$scratch/order") == $'snapshot\nclean:freespace' ]] || { echo "pending: $(cat "$scratch/order")"; exit 1; }

# A failed snapshot leaves the free-space cleanup for a later archive.
snapshot_exit=3
run
[[ $(cat "$scratch/order") == $'snapshot\nclean:boot' ]] || { echo "failed snapshot: $(cat "$scratch/order")"; exit 1; }
[[ $calls == *'(exit 3)'* ]] || { echo "failed snapshot not logged: $calls"; exit 1; }
[[ -e $CAM_CLEANUP_PENDING ]] || { echo 'failed snapshot dropped the pending marker'; exit 1; }
snapshot_exit=0

# A snapshot lock held elsewhere costs at most a minute too.
lock_free=false
run
[[ $(cat "$scratch/order") == clean:boot && $calls == *'(exit 99)'* ]] || { echo "busy lock: $(cat "$scratch/order") $calls"; exit 1; }
lock_free=true

# autofs that never starts costs at most a minute before the drive is presented.
autofs_active=false
run
[[ $(cat "$scratch/order") == clean:boot && $sleeps == 60 ]] || { echo "no autofs: $(cat "$scratch/order") after $sleeps"; exit 1; }
[[ $calls == *'autofs is not active'* ]] || { echo "no autofs not logged: $calls"; exit 1; }
autofs_active=true

# A cleanup the user deferred is not snapshotted for at boot.
: > "$CAM_CLEANUP_DEFERRED"
run
[[ $(cat "$scratch/order") == clean:boot ]] || { echo "deferred: $(cat "$scratch/order")"; exit 1; }
echo 'archiveloop boot cleanup: ok'
