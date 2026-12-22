import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareVoiceInput } from "./voice-audio.mjs";
import { createOpusPacketReader } from "./voice-packets.mjs";

const bad = Symbol("invalid");
const valid = Buffer.alloc(3840, 5);
const decoder = {
  decode(packet) {
    if (packet === bad) throw new Error("Decode error: Invalid packet");
    if (packet === null) throw new Error("Decode error: Invalid state");
    return valid;
  },
};

test("one bad packet preserves previous and subsequent valid audio", () => {
  let warnings = 0;
  const reader = createOpusPacketReader(decoder, () => warnings++);
  assert.equal(reader.decode(valid), valid);
  assert.deepEqual(reader.decode(bad), Buffer.alloc(3840));
  assert.equal(reader.decode(valid), valid);
  assert.equal(warnings, 1);
  assert.equal(reader.usable, true);
});

test("discard a severely damaged turn rather than guessing a transcript", () => {
  const reader = createOpusPacketReader(decoder);
  for (let i = 0; i < 5; i++) { reader.decode(valid); reader.decode(bad); }
  assert.equal(reader.usable, false);
  const gap = createOpusPacketReader(decoder);
  for (let i = 0; i < 50; i++) gap.decode(valid);
  for (let i = 0; i < 16; i++) gap.decode(bad);
  gap.decode(valid);
  assert.equal(gap.usable, false);
});

test("empty and entirely invalid turns are unusable; other decoder errors are fatal", () => {
  const reader = createOpusPacketReader(decoder);
  assert.equal(reader.usable, false);
  reader.decode(bad);
  assert.equal(reader.usable, false);
  assert.throws(() => reader.decode(null), /Invalid state/);
});

test("a recoverable Opus gap does not discard a usable question and exposes diagnostics", () => {
  const reader = createOpusPacketReader(decoder);
  for (let i=0;i<30;i++) reader.decode(valid);
  for (let i=0;i<5;i++) reader.decode(bad);
  for (let i=0;i<20;i++) reader.decode(valid);
  assert.equal(reader.usable,true);
  assert.deepEqual(reader.stats,{total:55,invalid:5,longestGap:5});
});
test("quiet speech is amplified without clipping, preserving padding and rejecting silence", () => {
  const pcm=Buffer.alloc(32000);
  for(let i=9600;i<19200;i+=2) pcm.writeInt16LE(i%4===0?100:-100,i);
  const result=prepareVoiceInput(pcm);
  assert.ok(result.pcm);
  assert.equal(result.voicedMs,300);
  assert.equal(result.gain,4);
  assert.ok(result.pcm.includes(Buffer.from([0x90,0x01])));
  assert.equal(prepareVoiceInput(Buffer.alloc(32000)).pcm,undefined);
  assert.equal(prepareVoiceInput(Buffer.alloc(640,0x01)).pcm,undefined);
});
test("loud audio is not boosted or clipped",()=>{
  const pcm=Buffer.alloc(6400);
  for(let i=0;i<pcm.length;i+=2) pcm.writeInt16LE(30000,i);
  const result=prepareVoiceInput(pcm);
  assert.ok(result.pcm);
  assert.equal(result.gain,1);
  assert.deepEqual(result.pcm,pcm);
});
