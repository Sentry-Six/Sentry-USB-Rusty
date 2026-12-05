#!/bin/bash
# The rsync reachability probe must return when ssh connects and then stalls.
set -euo pipefail

script=${1:-run/rsync_archive/archive-is-reachable.sh}
script=$(realpath "$script")
workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT

mkdir "$workdir/bin"
cat > "$workdir/bin/ping" <<'STUB'
#!/bin/bash
exit 1
STUB
cat > "$workdir/bin/ssh" <<'STUB'
#!/bin/bash
printf '%s\n' "$@" > "$SSH_ARGS_FILE"
[ "${SSH_MODE:-hang}" = ok ] && exit 0
sleep 600
STUB
chmod +x "$workdir/bin/ping" "$workdir/bin/ssh"

run_probe() {
  # The watchdog makes a regression fail in 30 s instead of the stub's 600.
  timeout 30 env PATH="$workdir/bin:$PATH" SSH_ARGS_FILE="$workdir/args" RSYNC_USER=user "$@" \
    bash "$script" archive.example
}

start=$SECONDS
status=0
SSH_MODE=hang run_probe || status=$?
if [ "$status" -eq 0 ]; then
  echo "FAIL: a stalled ssh must read as unreachable" >&2
  exit 1
fi
elapsed=$((SECONDS - start))
if [ "$elapsed" -gt 12 ]; then
  echo "FAIL: probe took ${elapsed}s with a stalled ssh" >&2
  exit 1
fi
for opt in BatchMode=yes ServerAliveCountMax=2 ServerAliveInterval=1 ConnectTimeout=1; do
  grep -qx "$opt" "$workdir/args" || { echo "FAIL: ssh missing -o $opt" >&2; exit 1; }
done

SSH_MODE=ok run_probe ARCHIVE_SSH_TIMEOUT=8 RSYNC_SSH_PORT=2222 \
  || { echo "FAIL: a working ssh must read as reachable" >&2; exit 1; }
grep -qx ServerAliveInterval=4 "$workdir/args" || { echo "FAIL: Travel Mode timeout not passed on" >&2; exit 1; }
grep -qx 2222 "$workdir/args" || { echo "FAIL: custom port not passed on" >&2; exit 1; }

echo "rsync-archive-reachable: ok"
