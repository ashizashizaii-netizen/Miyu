import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { wakeEngine, shouldSendWakeAudio, createLocalWake } from "./local-wake.mjs";
import { detectKeyword, localSpotterConfig } from "./local-wake-engine.mjs";

test("local is the default and the old cloud gate is an explicit opt-in", () => {
  assert.equal(wakeEngine(""), "local");
  assert.equal(wakeEngine("local"), "local");
  assert.equal(wakeEngine(" Gemini "), "gemini");
  assert.throws(() => wakeEngine("typo"), /MIYU_WAKE_ENGINE/);
});

test("ordinary speech and unavailable local detection never reach cloud recognition", async () => {
  let cloud = 0;
  const send = async detect => {
    if (await shouldSendWakeAudio({ engine: "local", allowFollowup: false, detect })) cloud++;
  };
  await send(async () => false);
  await assert.rejects(send(async () => { throw new Error("model unavailable"); }), /unavailable/);
  assert.equal(cloud, 0);
  await send(async () => true);
  assert.equal(cloud, 1);
});

test("same speaker follow-up and explicitly selected legacy mode bypass the keyword gate", async () => {
  const unexpected = () => assert.fail("local inference should not run");
  assert.equal(await shouldSendWakeAudio({ engine: "local", allowFollowup: true, detect: unexpected }), true);
  assert.equal(await shouldSendWakeAudio({ engine: "gemini", allowFollowup: false, detect: unexpected }), true);
});

test("keyword stream converts signed PCM, drains chunks and returns early", () => {
  let ready = false, count = 0, samples, ended = false;
  const stream = { acceptWaveform(input) { samples ??= [...input.samples]; ready = true; }, inputFinished() { ended = true; } };
  const mock = {
    createStream: () => stream, isReady: () => ready,
    decode() { ready = false; count++; },
    getResult: () => ({ keyword: count === 2 ? "MIYU" : "" }),
  };
  const input = Buffer.alloc(22000);
  input.writeInt16LE(-32768, 0); input.writeInt16LE(16384, 2);
  assert.equal(detectKeyword(mock, input), true);
  assert.deepEqual(samples.slice(0, 2), [-1, .5]);
  assert.equal(count, 2);
  assert.equal(ended, false);
  assert.throws(() => detectKeyword(mock, Buffer.alloc(3)), /Invalid/);
});

test("keyword stream flushes end-of-speech padding", () => {
  let ready = false, chunks = 0, finished = false;
  const stream = { acceptWaveform() { chunks++; ready = true; }, inputFinished() { finished = true; } };
  const mock = {
    createStream: () => stream, isReady: () => ready,
    decode() { ready = false; }, getResult: () => ({ keyword: "" }),
  };
  assert.equal(detectKeyword(mock, Buffer.alloc(640)), false);
  assert.equal(chunks, 2);
  assert.equal(finished, true);
});

// Optional smoke test with the real pinned model and its bundled recordings.
// MIYU_WAKE_MODEL_DIR must refer to the extracted official archive.
test("native worker starts with the real model, detects silence as negative", { skip: !process.env.MIYU_WAKE_MODEL_DIR }, async () => {
  const local = createLocalWake({ log() {} });
  try {
    await local.start();
    const result = await local.detect(Buffer.alloc(32000));
    assert.equal(result.detected, false);
    assert.ok(result.rssMB > 0);
    assert.ok(result.inferenceMs >= 0);
  } finally { local.stop(); }
});

test("official native model decodes a known keyword from a real sample", { skip: !process.env.MIYU_KWS_TEST_SAMPLES }, async () => {
  const dir = process.env.MIYU_KWS_TEST_SAMPLES;
  const { default: sherpa } = await import("sherpa-onnx-node");
  const sample = sherpa.readWave(join(dir, "test_wavs", "0.wav"));
  const pcm = Buffer.alloc(sample.samples.length * 2);
  assert.equal(sample.sampleRate, 16000);
  for (let i = 0; i < sample.samples.length; i++) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample.samples[i]*32768))), i*2);
  const spotter = new sherpa.KeywordSpotter(localSpotterConfig(dir, join(dir, "test_wavs", "test_keywords.txt")));
  assert.equal(detectKeyword(spotter, pcm), true);
  const tokens = new Set(readFileSync(join(dir, "tokens.txt"), "utf8").trim().split(/\r?\n/).map(line => line.split(" ")[0]));
  for (const token of readFileSync(new URL("./local-wake-keywords.txt", import.meta.url), "utf8").trim().split(/\s+/)) assert.ok(tokens.has(token), "invalid keyword token: " + token);
});
