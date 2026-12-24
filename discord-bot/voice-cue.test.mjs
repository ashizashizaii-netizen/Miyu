import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CUE_DELAY_MS, cleanCuePcm, createCueCache, generateLiveCue, shouldPlayCue } from "./voice-cue.mjs";

function sound(ms = 300) {
  const pcm = Buffer.alloc(ms * 48);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(2500 * Math.sin(i / 19)), i);
  return pcm;
}

test("cue permits only a verified, delayed pending reply and cannot repeat", () => {
  const turn = { userId: "a" };
  const state = { lastInput: turn, phase: "waiting", cueAudio: sound(), consented: new Set(["a"]), captures: new Map() };
  assert.equal(CUE_DELAY_MS, 1500);
  assert.equal(shouldPlayCue(state, turn), true);
  for (const change of [{ closed: true }, { phase: "playing" }, { replyBytes: 2 }, { consented: new Set() }, { captures: new Map([["a", {}]]) }, { cueAudio: undefined }, { lastInput: {} }]) {
    assert.equal(shouldPlayCue({ ...state, ...change }, turn), false);
  }
  turn.ackOnly = true; assert.equal(shouldPlayCue(state, turn), false);
  turn.ackOnly = false; turn.cueUsed = true; assert.equal(shouldPlayCue(state, turn), false);
  turn.cueUsed = false; turn.cancelled = true; assert.equal(shouldPlayCue(state, turn), false);
});

test("trim only silence and reject malformed, silent, long or tiny feedback", () => {
  const padded = Buffer.concat([Buffer.alloc(9600), sound(), Buffer.alloc(9600)]);
  assert.ok(cleanCuePcm(padded).length < padded.length);
  assert.throws(() => cleanCuePcm(Buffer.alloc(9600)), /Silent/);
  assert.throws(() => cleanCuePcm(sound(2100)), /duration/);
  assert.throws(() => cleanCuePcm(Buffer.alloc(3)), /Invalid/);
  assert.throws(() => cleanCuePcm(sound(40)), /duration/);
});

test("cache is voice/model-specific, persisted and generated only once across joins", async () => {
  const directory = await mkdtemp(join(tmpdir(), "miyu-cue-test-"));
  try {
    const calls = [];
    const get = createCueCache({ directory, generate: async options => { calls.push(options); return sound(); } });
    const args = { model: "gemini-live-1", voice: "Kore" };
    assert.equal(await get({ ...args, allowGenerate: false }), undefined);
    const [a,b] = await Promise.all([get(args),get(args)]);
    assert.deepEqual(a,b);
    assert.equal(calls.length, 1);
    assert.deepEqual(await get(args), a);
    const reloaded = createCueCache({ directory, generate: async () => assert.fail("cache must prevent API requests") });
    assert.deepEqual(await reloaded(args), a);
    assert.equal((await readdir(directory)).length, 1);
    await get({ ...args, voice: "Aoede" });
    await get({ ...args, model: "another-live" });
    assert.equal(calls.length, 3);
    assert.equal((await readdir(directory)).length, 3);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("missing or failed synthesis never plays an alternative voice or retries per join", async () => {
  const directory = await mkdtemp(join(tmpdir(), "miyu-cue-failed-"));
  try {
    let count = 0;
    const get = createCueCache({ directory, generate: async () => { count++; throw Error("quota"); } });
    const args = { model: "live", voice: "Kore" };
    assert.equal(await get(args), undefined);
    assert.equal(await get(args), undefined);
    assert.equal(count, 1);
    assert.deepEqual(await readdir(directory), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("isolated Live synthesis collects only voice PCM and closes its socket", async () => {
  let closed = 0, sent;
  const pcm = sound();
  const audio = await generateLiveCue({
    model: "live", voice: "Kore",
    open: async callbacks => ({
      close() { closed++; },
      sendClientContent(value) {
        sent = value;
        callbacks.onmessage({serverContent:{modelTurn:{parts:[
          {thought:true,inlineData:{mimeType:"audio/pcm;rate=24000",data:pcm.toString("base64")}},
          {inlineData:{mimeType:"audio/pcm;rate=24000",data:pcm.toString("base64")}}
        ]}}});
        callbacks.onmessage({serverContent:{turnComplete:true}});
      }
    })
  });
  assert.deepEqual(audio, pcm);
  assert.equal(sent.turnComplete, true);
  assert.match(sent.turns[0].parts[0].text, /ഒരു നിമിഷം/);
  assert.equal(closed, 1);
});

test("invalid Gemini cue format rejects, closes, and doesn't produce playback", async () => {
  let closed = 0;
  await assert.rejects(generateLiveCue({ model:"live", voice:"Kore",
    open: async callbacks => ({ close() { closed++; }, sendClientContent() {
      callbacks.onmessage({serverContent:{modelTurn:{parts:[{inlineData:{mimeType:"audio/pcm;rate=16000",data:sound().toString("base64")}}]},turnComplete:true}});
    } })
  }), /format/);
  assert.equal(closed, 1);
});

test("a cancelled synthesis session closes without returning any cue", async () => {
  const abort = new AbortController();
  let closed = 0;
  await assert.rejects(generateLiveCue({ model:"live",voice:"Kore", signal:abort.signal,
    open: async () => ({ close() { closed++; }, sendClientContent() { abort.abort(); } })
  }), /abort/i);
  assert.equal(closed, 1);
});

test("repeat prompt has its own cache entry for the same voice", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sara-repeat-"));
  try {
    const phrases = [];
    const generate = async ({phrase}) => { phrases.push(phrase); return sound(); };
    const options = {model: "test", voice: "test"};
    await createCueCache({directory, generate})(options);
    const phrase = "മനസ്സിലായില്ല, ഒന്നൂടെ പറയുമോ?";
    await createCueCache({directory, generate, phrase})(options);
    await createCueCache({directory, generate, phrase})(options);
    assert.equal(phrases.length, 2);
    assert.notEqual(phrases[0], phrase);
    assert.equal(phrases[1], phrase);
  } finally { await rm(directory, {recursive: true, force: true}); }
});
