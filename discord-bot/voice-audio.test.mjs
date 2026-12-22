import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import prism from "prism-media";
import OpusScript from "opusscript";
import { createOpusPacketReader } from "./voice-packets.mjs";
import { createAudioResource, StreamType } from "@discordjs/voice";
import { discordToGemini, geminiToDiscord } from "./voice-audio.mjs";
import { installVoice } from "./voice.mjs";

test("48 kHz stereo to 16 kHz mono: duration and signed sample values", () => {
  const input = Buffer.alloc(3840);
  for (let i = 0; i < input.length; i += 4) {
    input.writeInt16LE(-10000, i);
    input.writeInt16LE(5000, i + 2);
  }
  const output = discordToGemini(input);
  assert.equal(output.length, 640);
  assert.equal(output.readInt16LE(0), -2500);
  assert.equal(output.readInt16LE(638), -2500);
});

test("24 kHz mono to 48 kHz stereo: duration and signed sample values", () => {
  const input = Buffer.alloc(960);
  input.writeInt16LE(-20000, 0);
  input.writeInt16LE(20000, 2);
  const output = geminiToDiscord(input);
  assert.equal(output.length, 3840);
  assert.equal(output.readInt16LE(0), -20000);
  assert.equal(output.readInt16LE(2), -20000);
  assert.equal(output.readInt16LE(4), 0);
  assert.equal(output.readInt16LE(8), 20000);
});

test("Opus voice receive and raw voice playback pipelines work locally", async () => {
  const pcm = Buffer.alloc(3840);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(Math.sin(i / 22) * 6000), i);
  const encoder = new prism.opus.Encoder({ rate: 48000, channels: 2, frameSize: 960 });
  const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
  encoder.pipe(decoder);
  const decoded = new Promise((resolve, reject) => {
    decoder.once("data", resolve);
    encoder.on("error", reject);
    decoder.on("error", reject);
  });
  encoder.end(pcm);
  assert.equal((await decoded).length, 3840);
  const resource = createAudioResource(Readable.from([pcm]), { inputType: StreamType.Raw });
  const encoded = await new Promise((resolve, reject) => {
    resource.playStream.once("data", resolve);
    resource.playStream.once("error", reject);
  });
  assert.ok(encoded.length);
  resource.playStream.destroy();
});

test("actual Opus decoder recovers after a malformed packet", () => {
  const encoder = new OpusScript(48000, 2, OpusScript.Application.VOIP);
  const decoder = new OpusScript(48000, 2, OpusScript.Application.VOIP);
  try {
    const reader = createOpusPacketReader(decoder);
    const pcm = Buffer.alloc(3840);
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(Math.sin(i / 22) * 6000), i);
    assert.equal(reader.decode(encoder.encode(pcm, 960)).length, 3840);
    // Opus frame-count code 3 needs a second byte; this packet is truncated.
    assert.deepEqual(reader.decode(Buffer.from([0x03])), Buffer.alloc(3840));
    assert.equal(reader.decode(encoder.encode(pcm, 960)).length, 3840);
    assert.equal(reader.usable, true);
  } finally {
    encoder.delete();
    decoder.delete();
  }
});

test("ordinary text messages remain unhandled by the voice command handler", async () => {
  const mockClient = { on() {}, once() {}, isReady: () => false };
  const voice = installVoice(mockClient, { apiKey: "test-placeholder", textChannelId: "123" });
  assert.equal(await voice.onMessage({ content: "Hello Miyu" }), false);
  let reply;
  assert.equal(await voice.onMessage({ content: "!join", channelId: "123", member: { voice: {} }, reply: async x => { reply = x; } }), true);
  assert.match(reply, /Voice Channel/);
});
