#!/usr/bin/env bash
# Settings the archive loop and the temperature monitor read where they are
# used: a saved change must reach a long-running process without a restart.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# shellcheck disable=SC1091
source "$root/run/system-temperature.sh"
export SAVED_SETTINGS_FILES="$work/missing.conf $work/sentryusb.conf"

# No config yet: what the process started with stays.
export ARCHIVE_SAVEDCLIPS=true SNAPSHOT_INTERVAL=3480
refresh_saved_settings ARCHIVE_SAVEDCLIPS SNAPSHOT_INTERVAL
[[ $ARCHIVE_SAVEDCLIPS == true && $SNAPSHOT_INTERVAL == 3480 ]]

# A saved change replaces the value the process started with.
cat > "$work/sentryusb.conf" <<'CONF'
export ARCHIVE_SAVEDCLIPS=false
export SNAPSHOT_INTERVAL='1200'
export NOTIFICATION_TITLE="It's a \"test\" \$HOME"
export UNRELATED=leaks
CONF
refresh_saved_settings ARCHIVE_SAVEDCLIPS SNAPSHOT_INTERVAL NOTIFICATION_TITLE
[[ $ARCHIVE_SAVEDCLIPS == false && $SNAPSHOT_INTERVAL == 1200 ]]
[[ $NOTIFICATION_TITLE == "It's a \"test\" \$HOME" ]]
# Only the settings asked for reach this shell.
[[ -z ${UNRELATED+x} ]]

# A setting taken out of the config becomes empty, so the default applies.
cat > "$work/sentryusb.conf" <<'CONF'
# export ARCHIVE_SAVEDCLIPS=false
export archivedelay=45
CONF
refresh_saved_settings ARCHIVE_SAVEDCLIPS ARCHIVE_DELAY TEMPERATURE_WARNING
[[ ${ARCHIVE_SAVEDCLIPS:-true} == true && -z $TEMPERATURE_WARNING ]]
# The old name for the archive delay still counts.
[[ $ARCHIVE_DELAY == 45 ]]

# Numbers that are not whole numbers fall back instead of breaking a sleep.
SNAPSHOT_INTERVAL=abc;  [[ $(saved_whole_number SNAPSHOT_INTERVAL 3480) == 3480 ]]
SNAPSHOT_INTERVAL="";   [[ $(saved_whole_number SNAPSHOT_INTERVAL 3480) == 3480 ]]
SNAPSHOT_INTERVAL=-5;   [[ $(saved_whole_number SNAPSHOT_INTERVAL 3480) == 3480 ]]
SNAPSHOT_INTERVAL=600;  [[ $(saved_whole_number SNAPSHOT_INTERVAL 3480) == 600 ]]
unset NEVER_SET;        [[ -z $(saved_whole_number NEVER_SET "") ]]

# The archive loop reads each of these where it uses it.
for setting in ARCHIVE_SAVEDCLIPS ARCHIVE_SENTRYCLIPS ARCHIVE_TRACKMODECLIPS ARCHIVE_RECENTCLIPS \
  ARCHIVE_RECENTCLIPS_DRIVING_ONLY SNAPSHOT_INTERVAL DRIVE_MAP_WHILE_AWAY ARCHIVE_DELAY DISCONNECT_USB_DURING_ARCHIVE
do
  grep -Eq "refresh_saved_settings( [A-Z_\\\\]+)* $setting( |\$)|^    $setting( |\$)|^ +(ARCHIVE_[A-Z_]+ )*$setting( |\$)" "$root/run/archiveloop" ||
    { echo "archiveloop does not refresh $setting" >&2; exit 1; }
done
# The temperature monitor no longer gives up when nothing is enabled at start.
! grep -q 'Not enabled' "$root/run/temperature_monitor"
grep -q 'refresh_saved_settings TEMPERATURE_WARNING TEMPERATURE_CAUTION TEMPERATURE_INTERVAL TEMPERATURE_POSTARCHIVE' "$root/run/temperature_monitor"

# The monitor itself: started with nothing enabled, it picks up a warning
# threshold saved afterwards and sends the notification.
mkdir "$work/bin" "$work/thermal"
printf '70000\n' > "$work/thermal/temp"
: > "$work/sentryusb.conf"
cat > "$work/bin/send-push-message" <<PUSH
#!/bin/sh
printf '%s\n' "\$2" >> "$work/pushes"
PUSH
chmod +x "$work/bin/send-push-message"
sed -e "s@/sys/class/thermal/thermal_zone0/temp@$work/thermal/temp@g" \
    -e "s@/root/bin/send-push-message@$work/bin/send-push-message@g" \
    -e 's@^  sleep 60$@  sleep 0.2@' \
    "$root/run/temperature_monitor" > "$work/temperature_monitor"
cp "$root/run/system-temperature.sh" "$work/system-temperature.sh"
log() { :; }
export -f log
export NOTIFICATION_TITLE=Test
unset TEMPERATURE_WARNING TEMPERATURE_CAUTION TEMPERATURE_INTERVAL TEMPERATURE_POSTARCHIVE
bash -eu "$work/temperature_monitor" &
monitor=$!
trap 'kill "$monitor" 2>/dev/null || true; rm -rf "$work"' EXIT
sleep 0.6
kill -0 "$monitor"
[[ ! -e $work/pushes ]]
printf 'export TEMPERATURE_WARNING=68000\n' > "$work/sentryusb.conf"
for _ in $(seq 1 50); do [[ -e $work/pushes ]] && break; sleep 0.1; done
grep -q 'WARNING threshold exceeded' "$work/pushes"
kill "$monitor"

echo "saved settings: ok"
