import test from "node:test";
import assert from "node:assert/strict";
import { pauseMusicForWake, setMusicLavalinkSessionId } from "./music-wake-bridge.mjs";

const guildId = "12345678901234567";
const baseEnv = { MUSIC_ENABLED: "true", LAVALINK_HOST: "music.example.test", LAVALINK_PORT: "26652", LAVALINK_SECURE: "true", LAVALINK_PASSWORD: "test-password" };

test("does nothing when music is disabled", async () => {
  let called = false;
  const result = await pauseMusicForWake(guildId, { env: { ...baseEnv, MUSIC_ENABLED: "false" }, fetchImpl: async () => { called = true; } });
  assert.equal(result.reason, "disabled"); assert.equal(called, false);
});
test("rejects invalid guild IDs before network access", async () => {
  await assert.rejects(() => pauseMusicForWake("not-a-guild", { env: baseEnv }), TypeError);
});
test("refuses to send the Lavalink password over HTTP", async () => {
  const result = await pauseMusicForWake(guildId, { env: { ...baseEnv, LAVALINK_SECURE: "false", LAVALINK_SESSION_ID: "session-1" }, fetchImpl: async () => { throw new Error("must not call network"); } });
  assert.equal(result.reason, "insecure_transport");
});
test("returns no_player when the Lavalink player does not exist", async () => {
  setMusicLavalinkSessionId("session-1");
  const result = await pauseMusicForWake(guildId, { env: baseEnv, fetchImpl: async () => ({ status: 404, ok: false }) });
  assert.equal(result.reason, "no_player"); setMusicLavalinkSessionId(null);
});
test("does not pause an empty or already paused player", async () => {
  setMusicLavalinkSessionId("session-2"); let calls = 0;
  const empty = await pauseMusicForWake(guildId, { env: baseEnv, fetchImpl: async () => { calls++; return { status: 200, ok: true, json: async () => ({ track: null }) }; } });
  assert.equal(empty.reason, "no_player"); assert.equal(calls, 1);
  const already = await pauseMusicForWake(guildId, { env: baseEnv, fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ track: { encoded: "x" }, paused: true }) }) });
  assert.equal(already.reason, "already_paused"); setMusicLavalinkSessionId(null);
});
test("pauses only an existing Lavalink track over TLS", async () => {
  setMusicLavalinkSessionId("session-3"); const calls = [];
  const result = await pauseMusicForWake(guildId, { env: baseEnv, fetchImpl: async (url, init) => {
    calls.push({ url, init });
    return init.method === "GET" ? { status: 200, ok: true, json: async () => ({ track: { encoded: "track" }, paused: false }) } : { status: 204, ok: true };
  } });
  assert.equal(result.paused, true); assert.equal(calls.length, 2); assert.equal(calls[1].init.method, "PATCH");
  assert.deepEqual(JSON.parse(calls[1].init.body), { paused: true });
  assert.equal(calls[0].init.headers.Authorization, "test-password"); setMusicLavalinkSessionId(null);
});
test("uses the authenticated Music Bot pause API over HTTPS", async () => {
  const env = { MUSIC_ENABLED: "true", MUSIC_BOT_PAUSE_URL: "https://music.example.test/internal/pause", PAUSE_API_TOKEN: "x".repeat(40) };
  let sent;
  const result = await pauseMusicForWake(guildId, { env, fetchImpl: async (url, init) => {
    sent = { url, init };
    return { ok: true, status: 200, json: async () => ({ paused: true, reason: "wake_paused" }) };
  } });
  assert.equal(result.paused, true);
  assert.equal(sent.url, env.MUSIC_BOT_PAUSE_URL);
  assert.equal(sent.init.method, "POST");
  assert.equal(sent.init.headers.Authorization, "Bearer " + env.PAUSE_API_TOKEN);
  assert.deepEqual(JSON.parse(sent.init.body), { guildId });
});
test("refuses an insecure or credential-less Music Bot pause endpoint", async () => {
  const insecure = await pauseMusicForWake(guildId, { env: { MUSIC_ENABLED: "true", MUSIC_BOT_PAUSE_URL: "http://music.example.test/internal/pause", PAUSE_API_TOKEN: "x".repeat(40) }, fetchImpl: async () => { throw new Error("must not call"); } });
  assert.equal(insecure.reason, "invalid_pause_endpoint");
  const missing = await pauseMusicForWake(guildId, { env: { MUSIC_ENABLED: "true", MUSIC_BOT_PAUSE_URL: "https://music.example.test/internal/pause" }, fetchImpl: async () => { throw new Error("must not call"); } });
  assert.equal(missing.reason, "missing_pause_api_token");
});
