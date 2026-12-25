import test from "node:test";
import assert from "node:assert/strict";
import { isAllowedMusicInput, MusicManager, MUSIC_QUEUE_LIMIT } from "./music-manager.mjs";

test("music inputs allow search terms and only approved HTTPS source links", () => {
  assert.equal(isAllowedMusicInput("trending song"), true);
  assert.equal(isAllowedMusicInput("https://soundcloud.com/artist/track"), true);
  assert.equal(isAllowedMusicInput("https://bandcamp.com/track/example"), true);
  assert.equal(isAllowedMusicInput("http://soundcloud.com/artist/track"), false);
  assert.equal(isAllowedMusicInput("https://evil.example/track"), false);
  assert.equal(isAllowedMusicInput(""), false);
});

test("wake pause does not override manual pause", async () => {
  const calls = [];
  const player = { paused: false, setPaused: async value => { calls.push(value); player.paused = value; } };
  const manager = new MusicManager({ shoukaku: {} });
  manager.sessions.set("12345678901234567", { guildId: "12345678901234567", player, current: { encoded: "x" }, queue: [],
    manualPaused: true, aiPaused: false, volume: 60, advancing: false });
  assert.deepEqual(await manager.pauseForWake("12345678901234567"), { paused: false, reason: "manual_pause" });
  assert.deepEqual(calls, []);
});

test("wake pause only pauses an active unpaused player", async () => {
  const player = { paused: false, setPaused: async value => { player.paused = value; } };
  const manager = new MusicManager({ shoukaku: {} });
  manager.sessions.set("12345678901234567", { guildId: "12345678901234567", player, current: { encoded: "x" }, queue: [],
    manualPaused: false, aiPaused: false, volume: 60, advancing: false });
  assert.deepEqual(await manager.pauseForWake("12345678901234567"), { paused: true, reason: "wake_paused" });
  assert.equal(player.paused, true);
  assert.equal(manager.snapshot("12345678901234567").paused, true);
});

test("queue limit is bounded", () => { assert.equal(MUSIC_QUEUE_LIMIT, 50); });
