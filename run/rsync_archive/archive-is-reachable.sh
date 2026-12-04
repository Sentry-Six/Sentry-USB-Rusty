#!/bin/bash -eu

ARCHIVE_HOST_NAME="$1"

# Optional non-standard SSH port (RSYNC_SSH_PORT in sentryusb.conf). Without
# it the ssh fallback probes port 22, so a reachable server on another port
# reads as dead whenever ICMP is filtered and archiveloop waits forever.
SSH_PORT_ARGS=()
if [ -n "${RSYNC_SSH_PORT:-}" ]; then
  SSH_PORT_ARGS=(-p "${RSYNC_SSH_PORT}")
fi

# Probe timeouts default to 1s (snappy, normal mode). Travel Mode raises them
# via env (exported by the watchdog in archive-clips.sh) so a slow/relayed VPN
# link isn't misread as "unreachable".
#
# ConnectTimeout only covers the connect. If the link drops after that (the
# car driving off mid-probe), ssh waits forever and archiveloop never sees the
# server go away, so the next arrival is never archived. Keepalives end a
# silent session, BatchMode keeps it from waiting on a prompt, and timeout is
# the hard stop.
SSH_TIMEOUT="${ARCHIVE_SSH_TIMEOUT:-1}"
ping -q -w "${ARCHIVE_PING_TIMEOUT:-1}" -c 1 "$ARCHIVE_HOST_NAME" &> /dev/null \
  || timeout -k 2 "$((SSH_TIMEOUT + 5))" \
       ssh -q ${SSH_PORT_ARGS[@]+"${SSH_PORT_ARGS[@]}"} \
       -o BatchMode=yes -o ConnectTimeout="$SSH_TIMEOUT" \
       -o ServerAliveInterval="$(( (SSH_TIMEOUT + 1) / 2 ))" -o ServerAliveCountMax=2 \
       "$RSYNC_USER"@"$ARCHIVE_HOST_NAME" exit < /dev/null
