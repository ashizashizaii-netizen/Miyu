import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { connectOpenAILive, generateOpenAIText, recognizeOpenAIVoice, speakOpenAI } from "./openai-voice.mjs";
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

test("GPT-Live opens a server session and streams converted PCM16 audio", async () => {
  class FakeWebSocket extends EventEmitter {
    static OPEN = 1;
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      this.readyState = 0;
      this.sent = [];
      FakeWebSocket.last = this;
      queueMicrotask(() => { this.readyState = 1; this.emit("open"); });
    }
    send(raw) {
      const event = JSON.parse(raw);
      this.sent.push(event);
      if (event.type === "session.start") {
        queueMicrotask(() => this.emit("message", Buffer.from(JSON.stringify({ type: "session.started", session: { id: "test-session" } }))));
      }
      if (event.type === "session.close") {
        queueMicrotask(() => this.emit("message", Buffer.from(JSON.stringify({ type: "session.closed" }))));
      }
    }
    close() {
      this.readyState = 3;
      this.emit("close", 1000, Buffer.from("closed"));
    }
    terminate() { this.close(); }
  }
  const session = await connectOpenAILive({
    apiKey: "test-key", WebSocketImpl: FakeWebSocket,
  });
  const socket = FakeWebSocket.last;
  // Capture the constructed socket through the static test reference.
  session.sendOpenAIAudio(Buffer.alloc(3200));
  const start = socket.sent.find(event => event.type === "session.start");
  const audio = socket.sent.find(event => event.type === "session.input_audio.append");
  assert.equal(start.session.model, "gpt-live-1.2");
  assert.equal(start.session.audio.format.rate, 24000);
  assert.equal(Buffer.from(audio.audio, "base64").length, 4800);
  session.close();
});
