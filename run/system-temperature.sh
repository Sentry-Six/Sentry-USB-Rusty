#!/bin/bash

# Resolve the saved system-temperature preference without sourcing the config.
# Long-lived archive/monitor processes must observe UI changes and removal of an
# override, rather than retaining the environment they inherited at startup.
function system_temperature_unit () {
  local fallback="${SYSTEM_TEMPERATURE_UNIT:-${TEMPERATURE_UNIT:-C}}" unit
  if [ "$#" -eq 0 ]; then
    set -- /root/sentryusb.conf /boot/firmware/sentryusb.conf /boot/sentryusb.conf
  fi
  unit=$(python3 - "$fallback" "$@" <<'PY'
import re
import shlex
import sys

value = sys.argv[1]
for filename in sys.argv[2:]:
    try:
        with open(filename) as config:
            lines = config.readlines()
    except FileNotFoundError:
        continue
    except (OSError, UnicodeError):
        break
    units = {}
    for line in lines:
        match = re.match(r'^\s*(?:export\s+)?(SYSTEM_TEMPERATURE_UNIT|TEMPERATURE_UNIT)\s*=\s*(.*)$', line)
        if not match:
            continue
        try:
            tokens = shlex.split(match[2], comments=True)
        except ValueError:
            continue
        units[match[1]] = tokens[0] if len(tokens) == 1 else ''
    value = units.get('SYSTEM_TEMPERATURE_UNIT') or units.get('TEMPERATURE_UNIT') or 'C'
    break
print('F' if value.upper() == 'F' else 'C')
PY
  ) || unit="$fallback"
  case "$unit" in F|f) printf F ;; *) printf C ;; esac
}

# Bring settings from the saved config into this shell, as the file holds
# them now. A setting the file no longer has becomes empty, so the caller's
# own default applies. With no readable config, nothing changes.
# Long-lived archive and monitor processes call this where a setting is
# used, so a saved change takes effect without a restart.
# SAVED_SETTINGS_FILES (space separated) replaces the config paths in tests.
function refresh_saved_settings () {
  local conf found="" line
  for conf in ${SAVED_SETTINGS_FILES:-/root/sentryusb.conf /boot/firmware/sentryusb.conf /boot/sentryusb.conf}
  do
    if [ -f "$conf" ]; then found="$conf"; break; fi
  done
  [ -n "$found" ] || return 0
  # Sourced in a subshell so bash parses the values (export, quotes), as
  # envsetup.sh does, and nothing else in the file reaches this shell.
  while IFS= read -r line
  do
    eval "export $line"
  done < <(
    set +eu
    for line in "$@"; do unset "$line"; done
    # shellcheck disable=SC1090
    . "$found" >/dev/null 2>&1
    # The one old name among the settings read this way (see envsetup.sh).
    if [ -z "${ARCHIVE_DELAY+x}" ] && [ -n "${archivedelay+x}" ]; then ARCHIVE_DELAY="$archivedelay"; fi
    for line in "$@"; do printf '%s=%q\n' "$line" "${!line-}"; done
  )
}

# A saved setting that must be a whole number, or the fallback.
function saved_whole_number () {
  local value="${!1-}"
  case "$value" in
    ''|*[!0-9]*) printf '%s' "$2" ;;
    *) printf '%s' "$value" ;;
  esac
}
