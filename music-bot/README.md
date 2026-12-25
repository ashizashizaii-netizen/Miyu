# Sara Music Bot

Separate Discord bot identity for music playback. Uses Shoukaku 4.3.0, a Lavalink v4 client listed by the official Lavalink project as DAVE-capable, and Node.js 24.

## Environment

Set these in the sara-music-bot deployment and mark secrets as secret values:
- DISCORD_TOKEN_MUSIC — token for a separate Discord application/bot.
- MUSIC_CLIENT_ID — that application's client ID.
- MUSIC_ENABLED=true
- LAVALINK_HOST=q2wslzdoi9.apps.bot-hosting.cloud
- LAVALINK_PORT=443
- LAVALINK_SECURE=true
- LAVALINK_PASSWORD — existing Lavalink password.
- PAUSE_API_TOKEN — random secret of at least 32 characters; also set the same value in the Sara AI deployment.
- PORT — assigned deployment port (currently expected to be 25202).

## Start

From this directory: npm install --no-audit --no-fund && npm start

## Commands

/play, /pause, /resume, /skip, /stop, /queue, /volume, /nowplaying.

Searches use SoundCloud because the configured Lavalink node has SoundCloud and Bandcamp enabled. YouTube, Spotify and Twitch are not enabled. Search terms are not treated as URLs. Direct links are limited to HTTPS SoundCloud/Bandcamp hosts.

## Wake pause API

POST /internal/pause with Authorization: Bearer <PAUSE_API_TOKEN> and JSON { "guildId": "<Discord guild snowflake>" }. Requests must arrive through an HTTPS-terminating proxy that sets X-Forwarded-Proto: https. GET /health is a non-secret health check. Do not expose this API without HTTPS and the bearer token.

Set MUSIC_BOT_PAUSE_URL on the Sara AI deployment to this deployment's HTTPS URL ending in /internal/pause, and set the same PAUSE_API_TOKEN there. Enable the music bot's public HTTPS domain before the wake bridge can call it.

The music bot never uses the main Sara bot token and never creates a local @discordjs/voice connection. Shoukaku uses the separate bot's Discord gateway connection and Lavalink handles DAVE voice encryption.
