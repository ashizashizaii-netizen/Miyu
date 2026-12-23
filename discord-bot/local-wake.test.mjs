import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { wakeEngine, shouldSendWakeAudio, createLocalWake, createWakeStream } from "./local-wake.mjs";
import { detectKeyword, localSpotterConfig, createKeywordStream } from "./local-wake-engine.mjs";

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
    const a = local.openStream(), b = local.openStream();
    for (let i = 0; i < 10; i++) { a.write(Buffer.alloc(640)); b.write(Buffer.alloc(640)); }
    assert.equal((await a.finish()).detected, false);
    assert.equal((await b.finish()).detected, false);
    const c = local.openStream();
    c.write(Buffer.alloc(6400)); c.cancel();
    await assert.rejects(c.result, /cancelled/);
    const d = local.openStream();
    d.write(Buffer.alloc(6400));
    assert.equal((await d.finish()).detected, false);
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

test("native stream latches a keyword across chunks before the utterance ends", () => {
  let ready = false, decoded = 0, finished = false, firstSample;
  const stream = { acceptWaveform(input) { firstSample ??= input.samples[0]; ready = true; }, inputFinished() { finished = true; } };
  const spotter = { createStream: () => stream, isReady: () => ready, decode() { ready = false; decoded++; },
    getResult: () => ({ keyword: decoded === 2 ? "MIYU" : "" }) };
  const kws = createKeywordStream(spotter, { amplify: true });
  const pcm = Buffer.alloc(6400); for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(300, i);
  assert.equal(kws.write(pcm), false);
  assert.ok(firstSample > 300 / 32768); // quiet speech is amplified locally
  assert.equal(kws.write(pcm), true);
  assert.equal(kws.write(pcm), true);
  assert.equal(kws.finish(), true);
  assert.equal(decoded, 2);
  assert.equal(finished, false);
});

const tick = () => new Promise(resolve => setImmediate(resolve));
const metrics = (detected = false) => ({ detected, inferenceMs: 2, cpuMs: 1, rssMB: 100 });
test("streaming batches live PCM, with one in-flight job and bounded chunks, then flushes", async () => {
  const calls = [], pending = [];
  let released = 0;
  const stream = createWakeStream({ request(type, pcm) {
    calls.push({ type, pcm }); return new Promise(resolve => pending.push(resolve));
  }, release() { released++; } });
  for (let i = 0; i < 9; i++) stream.write(Buffer.alloc(640, i));
  assert.equal(calls.length, 0);
  stream.write(Buffer.alloc(640, 9));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pcm.length, 6400);
  for (let i = 0; i < 29; i++) stream.write(Buffer.alloc(640, 10+i));
  assert.equal(calls.length, 1);
  const result = stream.finish();
  pending.shift()(metrics()); await tick();
  assert.equal(calls.length, 2); assert.equal(calls[1].pcm.length, 12800);
  pending.shift()(metrics()); await tick();
  assert.equal(calls.length, 3); assert.equal(calls[2].type, "stream-finish");
  assert.equal(calls[2].pcm.length, 5760);
  assert.deepEqual(Buffer.concat(calls.map(c => c.pcm)), Buffer.concat(Array.from({length:39}, (_,i) => Buffer.alloc(640,i))));
  pending.shift()(metrics()); assert.equal((await result).detected, false);
  assert.equal(released, 1);
});

test("early match stops native work but remains positive until capture ends", async () => {
  let calls = 0, released = 0;
  const stream = createWakeStream({ request: async () => { calls++; return metrics(true); }, release: () => released++ });
  stream.write(Buffer.alloc(6400));
  assert.equal((await stream.result).detected, true);
  stream.write(Buffer.alloc(32000));
  assert.equal((await stream.finish()).detected, true);
  assert.equal(calls, 1); assert.equal(released, 1);
});

test("muting an in-flight stream drops pending audio and ignores late positive results", async () => {
  let calls = 0, released = 0, reply;
  const stream = createWakeStream({ request: () => { calls++; return new Promise(resolve => reply = resolve); }, release: () => released++ });
  stream.write(Buffer.alloc(6400)); stream.write(Buffer.alloc(6400));
  stream.cancel(); reply(metrics(true)); await tick();
  await assert.rejects(stream.result, /cancelled/);
  assert.equal(calls, 1); assert.equal(released, 1);
});

test("worker failure rejects rather than treating normal audio as a wake", async () => {
  const stream = createWakeStream({ request: async () => { throw new Error("worker failed"); }, release() {} });
  stream.write(Buffer.alloc(6400));
  await assert.rejects(stream.finish(), /worker failed/);
});

test("separate speaker streams never share PCM or keyword state", async () => {
  const streams = [1, 2].map(value => createWakeStream({ request: async (_, pcm) => {
    assert.ok(pcm.every(byte => byte === value)); return metrics(value === 1);
  }, release() {} }));
  streams[0].write(Buffer.alloc(3200, 1)); streams[1].write(Buffer.alloc(3200, 2));
  assert.equal((await streams[0].finish()).detected, true);
  assert.equal((await streams[1].finish()).detected, false);
});
