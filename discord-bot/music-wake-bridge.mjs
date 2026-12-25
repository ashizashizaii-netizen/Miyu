// Wake-word bridge controls the separate Music Bot only; it never touches Sara's AI audio player.
let activeSessionId = null;
let warnedInsecure = false;
let warnedMissingSession = false;
const SNOWFLAKE = /^\d{17,20}$/;
const SAFE_HOST = /^[a-zA-Z0-9.-]+$/;

export function setMusicLavalinkSessionId(sessionId) {
  if (sessionId == null || sessionId === "") { activeSessionId = null; return; }
  if (typeof sessionId !== "string" || sessionId.length > 200 || !/^[a-zA-Z0-9._-]+$/.test(sessionId)) {
    throw new TypeError("Invalid Lavalink session identifier.");
  }
  activeSessionId = sessionId;
}

async function request(fetchImpl, url, init) {
  return fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(1500) });
}

async function pauseViaMusicBot(guildId, env, fetchImpl) {
  let endpoint;
  try {
    endpoint = new URL(env.MUSIC_BOT_PAUSE_URL);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash) {
      return { paused: false, reason: "invalid_pause_endpoint" };
    }
  } catch { return { paused: false, reason: "invalid_pause_endpoint" }; }
  if (!env.PAUSE_API_TOKEN || env.PAUSE_API_TOKEN.length < 32) {
    return { paused: false, reason: "missing_pause_api_token" };
  }
  if (typeof fetchImpl !== "function") return { paused: false, reason: "fetch_unavailable" };
  try {
    const response = await request(fetchImpl, endpoint.toString(), {
      method: "POST",
      headers: { Authorization: "Bearer " + env.PAUSE_API_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ guildId })
    });
    if (!response.ok) return { paused: false, reason: "music_bot_http_" + response.status };
    const result = await response.json().catch(() => ({}));
    return { paused: result.paused === true, reason: typeof result.reason === "string" ? result.reason : "music_bot_response" };
  } catch {
    return { paused: false, reason: "music_bot_unavailable" };
  }
}

function readConfig(env) {
  const host = env.LAVALINK_HOST;
  const port = Number(env.LAVALINK_PORT);
  const password = env.LAVALINK_PASSWORD;
  const secure = env.LAVALINK_SECURE === "true";
  const sessionId = activeSessionId || env.LAVALINK_SESSION_ID;
  if (env.MUSIC_ENABLED !== "true") return { disabled: true };
  if (!host || !SAFE_HOST.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 || !password ||
      !sessionId || !/^[a-zA-Z0-9._-]{1,200}$/.test(sessionId)) {
    return { invalid: true, reason: sessionId ? "invalid_config" : "no_session" };
  }
  if (!secure) return { invalid: true, reason: "insecure_transport" };
  return { baseUrl: "https://" + host + ":" + port, password, sessionId };
}

export async function pauseMusicForWake(guildId, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (typeof guildId !== "string" || !SNOWFLAKE.test(guildId)) throw new TypeError("A valid Discord guild ID is required.");
  if (env.MUSIC_ENABLED !== "true") return { paused: false, reason: "disabled" };
  // Preferred cross-deployment route: Sara authenticates to the Music Bot, never directly to Lavalink.
  if (env.MUSIC_BOT_PAUSE_URL) return pauseViaMusicBot(guildId, env, fetchImpl);

  const config = readConfig(env);
  if (config.invalid) {
    if (config.reason === "no_session" && !warnedMissingSession) {
      warnedMissingSession = true;
      console.warn("Sara music pause unavailable: Lavalink music-bot session is not ready.");
    }
    if (config.reason === "insecure_transport" && !warnedInsecure) {
      warnedInsecure = true;
      console.warn("Sara music pause blocked: enable Lavalink TLS before sending its password.");
    }
    return { paused: false, reason: config.reason };
  }
  if (config.disabled) return { paused: false, reason: "disabled" };
  if (typeof fetchImpl !== "function") return { paused: false, reason: "fetch_unavailable" };
  const playerUrl = config.baseUrl + "/v4/sessions/" + encodeURIComponent(config.sessionId) + "/players/" + guildId;
  const headers = { Authorization: config.password };
  try {
    const current = await request(fetchImpl, playerUrl, { method: "GET", headers });
    if (current.status === 404) return { paused: false, reason: "no_player" };
    if (!current.ok) return { paused: false, reason: "player_lookup_http_" + current.status };
    const player = await current.json().catch(() => null);
    if (!player?.track) return { paused: false, reason: "no_player" };
    if (player.paused === true) return { paused: false, reason: "already_paused" };
    const paused = await request(fetchImpl, playerUrl, {
      method: "PATCH", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ paused: true })
    });
    if (!paused.ok) return { paused: false, reason: "pause_http_" + paused.status };
    return { paused: true, reason: "paused" };
  } catch { return { paused: false, reason: "lavalink_unavailable" }; }
}
