#!/bin/bash
# Run the backup stage and its real failure logger with a stubbed API.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sed -n '/^function log() {/,/^}/p; /^# Backup config after successful archive/,/^fi$/p' \
  "$root/run/post-archive-process.sh" > "$work/stage"
export API_URL=fixture ARCHIVE_REACHABLE=true
export LOG_FILE="$work/log" ARCHIVE_STAGE_FAILURE_FILE="$work/failed"
curl() { printf '%s' "$response"; return "$status"; }

check() {
  local response=$1 status=$2 expected=$3
  POST_ARCHIVE_FAILED=0
  rm -f "$ARCHIVE_STAGE_FAILURE_FILE"
  # shellcheck source=/dev/null
  source "$work/stage"
  if [[ "$POST_ARCHIVE_FAILED" != "$expected" ]]; then
    echo "unexpected archive failure flag $POST_ARCHIVE_FAILED for $response"
    exit 1
  fi
  if (( expected )); then [[ -f "$ARCHIVE_STAGE_FAILURE_FILE" ]]
  else [[ ! -e "$ARCHIVE_STAGE_FAILURE_FILE" ]]; fi
}
check '{"success":true,"skipped":true,"drive_data_status":"reused"}' 0 0
check '{"success":false,"skipped":true,"drive_data_status":"failed"}' 0 1
check 'invalid response' 0 1
check '' 22 1
