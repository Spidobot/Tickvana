#!/bin/sh
# Starts as root, makes /data belong to PUID:PGID (Unraid: 99:100 =
# nobody:users) and runs the app as that user. Started as another user
# already (--user): just runs.
set -e
umask "${UMASK:-0002}"
if [ "$(id -u)" = "0" ]; then
  PUID="${PUID:-99}"
  PGID="${PGID:-100}"
  mkdir -p /data
  chown "$PUID:$PGID" /data
  # Attachments and the generated secret key; small enough to fix on every start.
  chown -R "$PUID:$PGID" /data 2>/dev/null || true
  exec su-exec "$PUID:$PGID" "$@"
fi
exec "$@"
