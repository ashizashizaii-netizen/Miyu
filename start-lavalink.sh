#!/bin/sh
set -eu
: "${LAVALINK_PASSWORD:?Set LAVALINK_PASSWORD in hosting environment}"
if [ ! -s Lavalink.jar ]; then
  curl -fL --retry 3 https://github.com/lavalink-devs/Lavalink/releases/latest/download/Lavalink.jar -o Lavalink.jar.tmp
  mv Lavalink.jar.tmp Lavalink.jar
fi
exec java -Xms128m -Xmx512m -jar Lavalink.jar
