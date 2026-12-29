#!/bin/sh
set -e

APP_USER="backupper"
APP_GROUP="nodejs"
VOLUME_DIRS="/app/backend/data /app/backend/backups /app/logs"

# I bind mount di Portainer/Git nascono spesso come root:root.
# Il processo Node gira come UID 1001 e senza questo passaggio non può scrivere
# settings.json, i backup né i log.
if [ "$(id -u)" = "0" ]; then
  for dir in $VOLUME_DIRS; do
    mkdir -p "$dir"
    chown -R "${APP_USER}:${APP_GROUP}" "$dir"
  done
  exec su-exec "${APP_USER}:${APP_GROUP}" "$@"
fi

exec "$@"
