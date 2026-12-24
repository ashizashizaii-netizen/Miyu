// A short, fixed acknowledgement generated with the same Live model/voice as
// the real answer. No microphone audio, speaker names or conversation are sent
// to this separate, one-time synthesis session.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLiveAttempt } from "./voice-live-session.mjs";

export const CUE_DELAY_MS = 1500;
const PHRASE = "മ്മ്… ഒരു നിമിഷം.";
const VERSION = "miyu-wait-v1";
const PCM_RATE = 24000;
const MAX_RECEIVED = PCM_RATE * 2 * 5;
const MAX_CUE = PCM_RATE * 2 * 2;
const MIN_CUE = PCM_RATE * 2 * 0.12;
const FRAME_BYTES = 960;
const DEFAULT_DIR = fileURLToPath(new URL("./.miyu-voice-cues/", import.meta.url));

export function cleanCuePcm(pcm) {
  if (!Buffer.isBuffer(pcm) || pcm.length % 2 || pcm.length > MAX_RECEIVED) throw new Error("Invalid cue PCM");
  let first = -1, last = -1;
  for (let offset = 0; offset < pcm.length; offset += FRAME_BYTES) {
    const end = Math.min(offset + FRAME_BYTES, pcm.length);
    let energy = 0;
    for (let i = offset; i < end; i += 2) energy += pcm.readInt16LE(i) ** 2;
    if (Math.sqrt(energy / ((end - offset) / 2)) >= 100) {
      if (first < 0) first = offset;
      last = end;
    }
  }
  if (first < 0) throw new Error("Silent cue");
  const trimmed = pcm.subarray(Math.max(0, first - 2 * FRAME_BYTES), Math.min(pcm.length, last + 2 * FRAME_BYTES));
  if (trimmed.length < MIN_CUE || trimmed.length > MAX_CUE) throw new Error("Unexpected cue duration");
  return trimmed;
}

export function shouldPlayCue(state, turn) {
  return !state.closed && !!state.cueAudio && state.lastInput === turn && !turn?.cancelled &&
    !turn?.cueUsed && !turn?.ackOnly && !state.replyBytes && state.phase === "waiting" &&
    !state.captures.size && state.consented.has(turn?.userId);
}

export function createCueCache({ directory = process.env.MIYU_VOICE_CUE_DIR || DEFAULT_DIR, generate, phrase = PHRASE, log = () => {} } = {}) {
  const attempted = new Map();
  return async function get({ model, voice, signal, allowGenerate = true }) {
    const key = createHash("sha256").update(JSON.stringify([VERSION, model, voice, phrase])).digest("hex");
    const path = join(directory, key + ".pcm");
    const existing = async () => {
      try {
        const info = await stat(path);
        if (info.size > MAX_CUE) return;
        const pcm = await readFile(path);
        return cleanCuePcm(pcm);
      } catch { return undefined; }
    };
    if (attempted.has(key)) return attempted.get(key);
    const cached = await existing();
    if (cached) { log("cached"); return cached; }
    if (!allowGenerate || signal?.aborted) return undefined;
    // Avoid duplicate requests/retries on every turn or repeated /join.
    if (attempted.has(key)) return attempted.get(key);
    const job = (async () => {
      let pcm;
      try { pcm = cleanCuePcm(await generate({ model, voice, signal, phrase })); }
      catch { log("unavailable"); return undefined; }
      if (signal?.aborted) return undefined;
      const temp = path + "." + randomUUID() + ".tmp";
      try {
        await mkdir(directory, { recursive: true });
        await writeFile(temp, pcm, { flag: "wx", mode: 0o600 });
        await rename(temp, path);
        log("generated and cached");
      } catch {
        log("generated; disk cache unavailable");
      } finally { await rm(temp, { force: true }).catch(() => {}); }
      return pcm;
    })();
    attempted.set(key, job);
    return job;
  };
}

export async function generateLiveCue({ apiKey, model, voice, signal, open, phrase = PHRASE, timeoutMs = 10_000 }) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  combined.throwIfAborted();
  let session, resolve, reject, bytes = 0, settled = false;
  const chunks = [];
  const result = new Promise((yes, no) => { resolve = yes; reject = no; });
  void result.catch(() => {});
  const fail = error => {
    if (settled) return;
    settled = true;
    reject(error instanceof Error ? error : new Error("Live cue unavailable"));
  };
  const abort = () => fail(combined.reason);
  combined.addEventListener("abort", abort, { once: true });
  try {
    if (!open) {
      const { GoogleGenAI, Modality } = await import("@google/genai");
      const ai = new GoogleGenAI({ apiKey, vertexai: false, httpOptions: { apiVersion: "v1beta" } });
      open = callbacks => ai.live.connect({
        model: model.replace(/^models\//, ""),
        config: {
          responseModalities: [Modality.AUDIO],
          systemInstruction: "You record short Malayalam voice interface acknowledgements. Speak exactly the requested phrase, naturally and briefly, with no extra words or background noise.",
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
        },
        callbacks,
      });
    }
    session = await openLiveAttempt({
      open, signal: combined, timeoutMs, current: () => !settled && !combined.aborted,
      onFailure: fail,
      onMessage(message) {
        if (message.error || message.goAway || message.serverContent?.interrupted) return fail(new Error("Live cue interrupted"));
        const content = message.serverContent;
        if (!content) return;
        for (const part of content.modelTurn?.parts ?? []) {
          const audio = part.inlineData;
          if (part.thought || !audio?.data) continue;
          if (!/^audio\/pcm(?:;|$)/i.test(audio.mimeType || "") || Number(audio.mimeType.match(/rate=(\d+)/)?.[1] || PCM_RATE) !== PCM_RATE) {
            return fail(new Error("Unexpected cue format"));
          }
          if (audio.data.length > MAX_RECEIVED * 2) return fail(new Error("Cue too large"));
          const pcm = Buffer.from(audio.data, "base64");
          bytes += pcm.length;
          if (pcm.length % 2 || bytes > MAX_RECEIVED) return fail(new Error("Cue too large or invalid"));
          chunks.push(pcm);
        }
        if (content.turnComplete && !settled) {
          settled = true;
          resolve(Buffer.concat(chunks, bytes));
        }
      },
    });
    combined.throwIfAborted();
    session.sendClientContent({ turns: [{ role: "user", parts: [{ text: "Say exactly this phrase, quietly and naturally, in under two seconds: " + phrase }] }], turnComplete: true });
    return cleanCuePcm(await result);
  } finally {
    settled = true;
    combined.removeEventListener("abort", abort);
    try { session?.close(); } catch {}
  }
}
