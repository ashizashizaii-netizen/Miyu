import test from "node:test";
import assert from "node:assert/strict";
import { generateOpenAIText, recognizeOpenAIVoice, speakOpenAI } from "./openai-voice.mjs";
import { parseWakeDecision } from "./voice.mjs";

test("OpenAI text response extracts output_text", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    output: [{ content: [{ type: "output_text", text: "മറുപടി" }] }],
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  try {
    assert.equal(await generateOpenAIText({
      apiKey: "test-key", prompt: "ചോദ്യം", instructions: "മലയാളത്തിൽ മറുപടി",
    }), "മറുപടി");
  } finally { globalThis.fetch = original; }
});

test("OpenAI transcription and classifier produce Sara wake protocol", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) return new Response(JSON.stringify({ text: "Sara, സമയം എത്രയായി?" }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
    return new Response(JSON.stringify({
      output: [{ content: [{ type: "output_text", text: "WAKE: SARA\nHEARD: Sara, സമയം എത്രയായി?" }] }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const raw = await recognizeOpenAIVoice({
      apiKey: "test-key", pcm: Buffer.alloc(3200),
      prompt: "Use the transcript provided below as the complete speech content.",
    });
    assert.equal(parseWakeDecision(raw)?.word, "sara");
    assert.equal(calls, 2);
  } finally { globalThis.fetch = original; }
});

test("OpenAI speech returns raw PCM16", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(Buffer.from([0, 0, 1, 0]), { status: 200 });
  try {
    const pcm = await speakOpenAI({ apiKey: "test-key", text: "ഹലോ" });
    assert.equal(pcm.length, 4);
    assert.equal(pcm.readInt16LE(2), 1);
  } finally { globalThis.fetch = original; }
});
