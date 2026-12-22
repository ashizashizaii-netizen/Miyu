import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable, PassThrough } from "node:stream";
import { createEdgeTts, fetchEdgeWebm, escapeEdgeText, decodeEdgeWebm, DEFAULT_EDGE_VOICE } from "./edge-tts.mjs";

// Small locally generated 0.1-second 440Hz Opus/WebM sample; no network or FFmpeg required to run these tests.
const WEBM = Buffer.from("GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZwEAAAAAAAOHEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggFATbuMU6uEHFO7a1OsggNx7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjEuNy4xMDNXQYxMYXZmNjEuNy4xMDNEiYhAWwAAAAAAABZUrmvlrgEAAAAAAABc14EBc8WI/C5TgwSTPxOcgQAitZyDdW5kiIEAhoZBX09QVVNWqoNjLqBWu4QExLQAg4EC4ZGfgQG1iEDXcAAAAAAAYmSBEGOik09wdXNIZWFkAQE4AcBdAAAAAAASVMNn/HNzn2PAgGfImUWjh0VOQ09ERVJEh4xMYXZmNjEuNy4xMDNzc9djwItjxYj8LlODBJM/E2fIokWjh0VOQ09ERVJEh5VMYXZjNjEuMTkuMTAxIGxpYm9wdXNnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAwLjEwODAwMDAwMAAfQ7Z1QarngQCj2YEAAIBogdRdbJ6ZrAAABg9ty0hsebEYSxhZL4YKoVW/8Ge86/u1yJAYjeeOcHNVKhdMKPKegCvNBmWUhE5Az+zhylbrC0bYGAeYBtaDIFbl1bdlskm96XJAo76BABWAaKCvN6yVAO+iF1fWeFfTWBI7dwq79Ni75+SFwn07Gz4/ay1wWdiWYR0HJ5zs7UvUcQidWXLKUE8ct6O9gQApgGiaOp91nPxLVSH+eRU2MoM9avXtIcOK1/RrmTSsgGtVoPHFaYBNG4F818JeffiS5mAqhGZvlaQ41qPEgQA9gGiaOp91nPxF7dd+jId/ajWuUmYeI0z8EEkQY4actyfWmFfFdqoWkL/ytVY7CpNlUFkII5N25L53ugshXoPDZc6jx4EAUYBomjqfcy3SMQ7GoU2dFic33eViGaJUXO5mXRSgG7zOVd/sqBzmW3wB12PcW6P3DV4zD+qpEz4B2rrIthND/M10I0gXoLyhs4EAZQBoBaQV8BHnjR500H55GOpSFfBP5nH8Tb523WMLdN6nP2gMhdSlusPPOeHRyEtOQHWihADN/mAcU7trkbuPs4EAt4r3gQHxggHB8IED","base64");
const outputFormat = "webm-24khz-16bit-mono-opus";
function fakeClient({spies={}, audio=()=>Readable.from([WEBM]), fail}={}) {
  return async () => ({
    OUTPUT_FORMAT: { WEBM_24KHZ_16BIT_MONO_OPUS: outputFormat },
    MsEdgeTTS: class {
      constructor() { spies.created = (spies.created ?? 0) + 1; }
      async setMetadata(voice, format) { spies.voice = voice; spies.format = format; if(fail) throw fail; }
      toStream(text) { spies.text = text; return { audioStream: audio(), metadataStream: Readable.from([]) }; }
      close() { spies.closed = (spies.closed ?? 0) + 1; }
    },
  });
}
test("Edge uses the Malayalam Sobhana voice, only sends escaped text, and closes its socket", async () => {
  const spies = {};
  const webm = await fetchEdgeWebm("ഹലോ & <speak>!", {loadClient:fakeClient({spies})});
  assert.deepEqual(webm, WEBM);
  assert.equal(spies.voice, DEFAULT_EDGE_VOICE);
  assert.equal(spies.format, outputFormat);
  assert.equal(spies.text, "ഹലോ &amp; &lt;speak&gt;!");
  assert.ok(spies.closed);
  assert.equal(escapeEdgeText("x\u0000y"),"x y");
});
test("invalid and over-limit audio are rejected", async () => {
  await assert.rejects(fetchEdgeWebm("hello",{loadClient:fakeClient({audio:()=>Readable.from([Buffer.from("error page")])})}),/Invalid Edge/);
  await assert.rejects(fetchEdgeWebm("hello",{loadClient:fakeClient(),maxBytes:8}),/buffer limit/);
});
test("Edge request obeys speaker cancellation", async () => {
  const spies={};
  const controller=new AbortController();
  const pending=fetchEdgeWebm("hello",{signal:controller.signal,loadClient:fakeClient({spies,audio:()=>new PassThrough()})});
  setTimeout(()=>controller.abort(),20);
  await assert.rejects(pending,e=>e.name==="AbortError");
  assert.ok(spies.closed);
});
test("unavailable Edge backs off instead of retrying on every turn",async()=>{
  const spies={}; let time=1000;
  const edge=createEdgeTts({loadClient:fakeClient({spies,fail:new Error("service unavailable")}),now:()=>time});
  await assert.rejects(edge.synthesize("hello"),/service unavailable/);
  await assert.rejects(edge.synthesize("hello"),e=>e.code==="EDGE_COOLDOWN");
  assert.equal(spies.created,1);
  time+=61000;
  await assert.rejects(edge.synthesize("hello"),/service unavailable/);
  assert.equal(spies.created,2);
});
test("actual Opus/WebM decoding produces 24 kHz signed mono PCM", async () => {
  const pcm = await decodeEdgeWebm(WEBM);
  assert.ok(pcm.length >= 4000 && pcm.length <= 6000);
  assert.equal(pcm.length % 2,0);
  assert.ok(pcm.some(value=>value!==0));
  const edge = createEdgeTts({loadClient:fakeClient()});
  assert.deepEqual(await edge.synthesize("test"),pcm);
});
