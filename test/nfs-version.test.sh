#!/bin/bash
# Run the legacy NFS setup with only the OS/network boundaries mocked in a
# temp tree, once per NFS_VERSION value.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
python3 - "$root/run/nfs_archive/verify-and-configure-archive.sh" "$work" <<'PY'
from pathlib import Path
import sys
source = Path(sys.argv[1]).read_text()
for directory in ['/tmp/', '/mnt/', '/etc/', '/backingfiles/']:
    source = source.replace(directory, sys.argv[2] + directory)
Path(sys.argv[2], 'setup').write_text(source)
PY
mkdir -p "$work/"{tmp,mnt,etc,backingfiles}
touch "$work/backingfiles/cam_disk.bin"
mount() { printf '%s\n' "$*" >> "$work/mounts"; }
umount() { :; }
apt-get() { :; }
hping3() { :; }
nc() { :; }
route() { echo 'default 192.0.2.1 wlan0'; }
# macOS and Linux sed differ for -i; emulate only the script's fstab deletion.
sed() {
  if [[ ${1:-} == -i ]]; then
    [[ $2 == -E && $3 == '/^.* nfs4? .*$/ d' ]] || { echo "unexpected sed: $*" >&2; return 1; }
    python3 - "$4" <<'PY'
from pathlib import Path
import re, sys
p = Path(sys.argv[1])
p.write_text(''.join(l for l in p.read_text().splitlines(True) if not re.search(r'^.* nfs4? .*$', l)))
PY
  else
    command sed "$@"
  fi
}
export ARCHIVE_SERVER=nas.local SHARE_NAME=/USB MUSIC_SHARE_NAME=/Music MUSIC_SIZE=1G
original='# original config
/dev/root / ext4 ro 0 1
//nas.local/TeslaCam /mnt/other cifs rw,noauto 0 0'
stale="old.local:/var/nfs/shared/USB $work/mnt/archive nfs rw,noauto,nolock,proto=tcp,vers=3 0 0
old.local:/USB $work/mnt/musicarchive nfs4 ro,noauto 0 0"

expect() { # $1 = NFS_VERSION value or "unset", $2 = expected mount options
  if [[ $1 == unset ]]; then unset NFS_VERSION; else export NFS_VERSION=$1; fi
  printf '%s\n%s\n' "$original" "$stale" > "$work/etc/fstab"
  for run in first rerun; do
    : > "$work/mounts"
    (source "$work/setup") > "$work/output"
    [[ $(cat "$work/etc/fstab") == "$original
nas.local:/USB $work/mnt/archive nfs rw,noauto,$2 0 0
nas.local:/Music $work/mnt/musicarchive nfs ro,noauto,$2 0 0" ]] || {
      echo "NFS_VERSION=$1 ($run) wrote an unexpected fstab:" >&2; cat "$work/etc/fstab" >&2; exit 1; }
    [[ $(cat "$work/mounts") == "-t nfs nas.local:/USB $work/tmp/archivetestmount -o rw,noauto,$2
-t nfs nas.local:/Music $work/tmp/archivetestmount -o rw,noauto,$2" ]] || {
      echo "NFS_VERSION=$1 ($run) tried unexpected mounts:" >&2; cat "$work/mounts" >&2; exit 1; }
  done
}

# Unset, empty and 3 keep the options every existing install already has.
expect unset 'nolock,proto=tcp,vers=3'
expect '' 'nolock,proto=tcp,vers=3'
expect 3 'nolock,proto=tcp,vers=3'
# 4.1 has no version 3 lock option and keeps the nfs type column.
expect 4.1 'proto=tcp,vers=4.1'
if grep -q nolock "$work/etc/fstab" || grep -q nolock "$work/mounts"; then
  echo 'version 4.1 kept the version 3 lock option' >&2; exit 1
fi

# Any other value stops setup before a mount or an fstab change.
for bad in 4 4.0 4.2 v3 '3,sec=krb5'; do
  export NFS_VERSION=$bad
  printf '%s\n%s\n' "$original" "$stale" > "$work/etc/fstab"
  : > "$work/mounts"
  if (source "$work/setup") > "$work/output" 2>&1; then
    echo "NFS_VERSION=$bad was accepted" >&2; exit 1
  fi
  grep -q 'STOP: NFS_VERSION must be 3 or 4.1' "$work/output"
  [[ ! -s "$work/mounts" ]]
  [[ $(cat "$work/etc/fstab") == "$original
$stale" ]]
done
echo 'PASS: NFS_VERSION defaults to 3, 4.1 changes the test mount and both fstab lines, reruns are stable, and other values stop setup'
