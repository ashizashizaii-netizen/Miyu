#!/bin/sh
set -eu
cd "$(dirname "$0")"
for file in .env discord-bot/.env; do
  [ -f "$file" ] || continue
  if [ -z "${LAVALINK_PASSWORD:-}" ]; then
    LAVALINK_PASSWORD=$(sed -n 's/^LAVALINK_PASSWORD=//p' "$file" | head -n 1 | tr -d '\r')
    export LAVALINK_PASSWORD
  fi
  if [ -z "${SERVER_PORT:-}" ]; then
    SERVER_PORT=$(sed -n 's/^SERVER_PORT=//p' "$file" | head -n 1 | tr -d '\r')
    export SERVER_PORT
  fi
done
: "${LAVALINK_PASSWORD:?Set LAVALINK_PASSWORD in hosting environment or .env}"
export SERVER_PORT="${SERVER_PORT:-2333}"
if [ ! -s Lavalink.jar ]; then
  curl -fL --retry 3 https://github.com/lavalink-devs/Lavalink/releases/latest/download/Lavalink.jar -o Lavalink.jar.tmp
  mv Lavalink.jar.tmp Lavalink.jar
fi
exec java -Xms128m -Xmx512m -jar Lavalink.jar
