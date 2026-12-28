#!/usr/bin/env bash
# Run the real cycle and gadget locking with file-backed stand-ins for the car.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export SAVED_SETTINGS_FILES="$work/sentryusb.conf" ARCHIVE_CONTROL_DIR="$work"
source "$root/run/system-temperature.sh"
source "$root/run/archive-control.sh"
python3 - "$root/run/archiveloop" "$work" <<'PY'
from pathlib import Path
import re, sys
script = Path(sys.argv[1]).read_text()
work = Path(sys.argv[2])
for trigger in ('startup', 'arrival'):
    assert script.count('  archive_with_keep_awake ' + trigger + '\n') == 1
names = ('with_gadget_lock', 'pause_archive_usb', 'resume_archive_usb', 'archive_with_keep_awake',
         'check_archive_usb_departure', 'run_archive_cycle', 'archive_clips', 'archive_cancel_cleanup', 'ensure_usb_drives_connected',
         'ensure_usb_drives_connected_locked')
source = '\n'.join(re.search(r'^function ' + name + r' \(\) \{.*?^}', script, re.M | re.S)[0] for name in names)
trap = re.search(r"^trap .* EXIT$", script, re.M)[0]
source += '\ninstall_exit_trap() {\n' + trap + '\n}\n'
source = source.replace('/root/bin/', 'mock_').replace('/tmp/', str(work)+'/').replace('/mutable/', str(work)+'/')
(work/'helpers').write_text(source)
PY
source "$work/helpers"
GADGET_CYCLE_LOCK="$work/gadget.lock"
CAM_CLEANUP_DEFERRED="$work/deferred"
MUSIC_MOUNT="$work/no-music"
LOG_FILE="$work/log"
log() { echo "$*" >> "$LOG_FILE"; }
event() { echo "$*" >> "$work/events"; }
status_led_archive() { :; }
clear_archive_status() { :; }
archive_wait_for_processor() { :; }
archive_transport_recover() { :; }
mock_disconnect-archive.sh() { :; }
mock_send-live-activity() { :; }
cam_user_media_may_need_sync() { return 1; }
has_cam_disk() { [[ $scenario != no-camera ]]; }
travel_mode_active() { [[ $scenario == travel || -f $work/travel ]]; }
away_mode_active() { [[ $scenario == away ]]; }
archive_is_reachable() { [[ ! -f $work/gone ]]; }
usb_gadget_is_active() { [[ -f $work/active ]]; }
mock_awake_start() { event start; }
mock_awake_stop() { event stop; }
mock_make_snapshot.sh() { event snapshot; }
mock_disable_gadget.sh() {
  event detach
  [[ $scenario != disable-failed ]] || return 1
  rm -f "$work/active"
  [[ $scenario != partial-disable ]]
}
connect_usb_drives_to_host_locked() {
  event attach
  touch "$work/active"
}
connect_usb_at_startup() { echo "unexpected startup retry" >&2; exit 1; }
auto_update_after_archive() { event update; }
cloud_upload_step() { event cloud; }
cancel() { touch "$work/archive-cycle-cancel-$ARCHIVE_CYCLE_ID"; }
eval "$(declare -f archive_run_command | sed '1s/archive_run_command/real_archive_run_command/')"
archive_run_command() {
  case "$1" in
    sleep) event delay; if [[ $scenario == cancel-delay ]]; then cancel; return 125; fi ;;
    mock_connect-archive.sh) event mount; [[ $scenario != mount-failed ]] ;;
    mock_post-archive-process.sh) event process ;;
    *) echo "unexpected command $*" >&2; exit 1 ;;
  esac
}
archive_teslacam_clips() {
  if usb_gadget_is_active; then
    event recording
  else
    event paused
    # External gadget cycles must be excluded, but our own maintenance
    # must be able to use the existing lock without deadlocking.
    if flock -n "$GADGET_CYCLE_LOCK" true; then event unlocked; fi
    with_gadget_lock true
  fi
  case "$scenario" in
    failed) return 1 ;;
    cancelled) cancel; return 125 ;;
    departure) touch "$work/gone" ;;
    stalled)
      # A real external command stays alive until the loop notices departure.
      touch "$work/gone"
      real_archive_run_command "$work/archive-clips.sh" "$work/active"
      usb_gadget_is_active && event resumed-before-exit
      ;;
    travel-midway) touch "$work/travel" ;;
    crash) exit 42 ;;
  esac
  return 0
}

run_case() {
  scenario=$1
  local expected=$2 trigger=${3:-startup}
  ARCHIVE_SYSTEM=cifs
  if [[ $scenario == no-destination ]]; then ARCHIVE_SYSTEM=none; fi
  rm -f "$work/gone" "$work/travel" "$work"/archive-cycle-cancel-* "$work/deferred"
  touch "$work/active"
  : > "$work/events"
  echo 'export DISCONNECT_USB_DURING_ARCHIVE=true' > "$SAVED_SETTINGS_FILES"
  if [[ $scenario == default ]]; then : > "$SAVED_SETTINGS_FILES"; fi
  if [[ $scenario == crash ]]; then
    local rc=0
    (install_exit_trap; archive_with_keep_awake "$trigger") || rc=$?
    [[ $rc == 42 ]]
  else
    archive_with_keep_awake "$trigger"
  fi
  local actual
  actual=$(paste -sd ' ' "$work/events")
  if [[ $actual != "$expected" ]]; then
    printf '%s: expected "%s", got "%s"\n' "$scenario" "$expected" "$actual" >&2
    cat "$LOG_FILE" >&2
    exit 1
  fi
  usb_gadget_is_active
  [[ -z ${ARCHIVE_USB_FD:-} ]]
  flock -n "$GADGET_CYCLE_LOCK" true
  echo "PASS $scenario"
}
run_case startup 'detach start mount paused process cloud update stop attach'
run_case arrival 'delay detach start snapshot mount paused process cloud update stop attach' arrival
run_case default 'start delay snapshot mount recording process cloud update stop' arrival
run_case travel 'mount recording process cloud update stop'
run_case away 'start mount recording process cloud update stop'
run_case no-camera 'start mount process cloud update stop'
run_case no-destination 'start mount recording process cloud update stop'
run_case disable-failed 'detach start mount recording process cloud update stop'
run_case partial-disable 'detach attach start mount recording process cloud update stop'
run_case mount-failed 'detach start mount attach update stop'
run_case failed 'detach start mount paused attach process cloud update stop'
run_case departure 'detach start mount paused attach update stop'
run_case cancelled 'detach start mount paused attach update stop'
[[ -e $CAM_CLEANUP_DEFERRED ]]
run_case cancel-delay 'delay update stop' arrival
run_case travel-midway 'detach start mount paused attach process cloud update stop'
run_case crash 'detach start mount paused stop attach'

cat > "$work/archive-clips.sh" <<'SH'
#!/bin/bash
for i in {1..50}; do
  if [[ -e $1 ]]; then exit 0; fi
  sleep 0.1
done
exit 1
SH
chmod +x "$work/archive-clips.sh"
# Only accelerate the parent's poll interval. The child still has a real
# five-second deadline and the USB lock is a real cross-process flock.
sleep() { SECONDS=$((SECONDS + 10)); command sleep 0.05; }
run_case stalled 'detach start mount paused attach resumed-before-exit update stop'
