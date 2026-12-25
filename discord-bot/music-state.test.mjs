import test from "node:test";
import assert from "node:assert/strict";
import { MusicStateManager, MUSIC_DEFAULT_VOLUME, MUSIC_QUEUE_LIMIT } from "./music-state.mjs";

const guild = "12345678901234567";
const user = "22345678901234567";
const track = (title = "Test") => ({ encoded: "encoded-track", info: { title, length: 120000 } });

test("new sessions use a conservative default volume and IDLE state", () => {
  const manager = new MusicStateManager();
  const state = manager.get(guild);
  assert.equal(state.status, "IDLE");
  assert.equal(state.volume, MUSIC_DEFAULT_VOLUME);
  assert.equal(state.volume, 60);
});

test("queue enforces the configured limit", () => {
  const manager = new MusicStateManager();
  for (let i = 0; i < MUSIC_QUEUE_LIMIT; i++) {
    assert.equal(manager.enqueue(guild, track(String(i)), user).accepted, true);
  }
  assert.equal(manager.enqueue(guild, track("overflow"), user).reason, "QUEUE_FULL");
});

test("AI pause resumes only the exact pause it created", () => {
  const manager = new MusicStateManager();
  manager.setCurrent(guild, track(), user);
  const token = manager.pauseForAI(guild);
  assert.ok(token);
  assert.equal(manager.get(guild).status, "MUSIC_PAUSED");
  assert.equal(manager.resumeAfterAI(guild, "stale-token"), false);
  assert.equal(manager.resumeAfterAI(guild, token), true);
  assert.equal(manager.get(guild).status, "MUSIC_PLAYING");
});

test("AI never resumes a user-paused track", () => {
  const manager = new MusicStateManager();
  manager.setCurrent(guild, track(), user);
  assert.equal(manager.pauseByUser(guild), true);
  assert.equal(manager.pauseForAI(guild), null);
  assert.equal(manager.resumeAfterAI(guild, "anything"), false);
  assert.equal(manager.get(guild).status, "MUSIC_PAUSED");
});

test("manual pause cancels an outstanding AI resume token", () => {
  const manager = new MusicStateManager();
  manager.setCurrent(guild, track(), user);
  const token = manager.pauseForAI(guild);
  assert.equal(manager.resumeByUser(guild), false);
  assert.equal(manager.pauseByUser(guild), false);
  assert.equal(manager.resumeAfterAI(guild, token), false);
});

test("stop clears queue and invalidates pending AI resume", () => {
  const manager = new MusicStateManager();
  manager.setCurrent(guild, track(), user);
  manager.enqueue(guild, track("Next"), user);
  const token = manager.pauseForAI(guild);
  manager.stop(guild);
  assert.equal(manager.get(guild).current, null);
  assert.equal(manager.get(guild).queue.length, 0);
  assert.equal(manager.resumeAfterAI(guild, token), false);
});

test("volume rejects values outside the safe command range", () => {
  const manager = new MusicStateManager();
  assert.equal(manager.setVolume(guild, 75), 75);
  assert.throws(() => manager.setVolume(guild, 101), RangeError);
});
