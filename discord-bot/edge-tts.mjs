import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const DEFAULT_EDGE_VOICE = "ml-IN-SobhanaNeural";
const MAX_WEBM_BYTES = 2 * 1024 * 1024;
const MAX_PCM_BYTES = 40 * 24000 * 2;

export function escapeEdgeText(text) {
  return Array.from(String(text ?? "").toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, " ").trim())
    .slice(0, 1500).join("")
    .replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]);
}

// The Edge Read Aloud transport is unofficial. Fail closed on transport
// errors, and never send a microphone recording or Discord credentials.
export async function fetchEdgeWebm(text, {
  voice = DEFAULT_EDGE_VOICE, signal, loadClient = () => import("msedge-tts"),
  timeoutMs = 35_000, maxBytes = MAX_WEBM_BYTES,
} = {}) {
  const speech = escapeEdgeText(text);
  if (!speech) throw new Error("No Edge TTS text.");
  if (!/^ml-IN-[A-Za-z0-9]+Neural$/.test(voice)) throw new Error("Invalid Malayalam Edge voice.");
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  combined.throwIfAborted();
  let client, audioStream, metadataStream, rejectAbort;
  const aborted = new Promise((_, reject) => { rejectAbort = reject; });
  const cancel = () => {
    rejectAbort(combined.reason);
    audioStream?.destroy();
    metadataStream?.destroy();
    try { client?.close(); } catch {}
  };
  combined.addEventListener("abort", cancel, { once: true });
  const race = task => Promise.race([task, aborted]);
  try {
    const { MsEdgeTTS, OUTPUT_FORMAT } = await race(loadClient());
    combined.throwIfAborted();
    client = new MsEdgeTTS({ connectionTimeoutMs: 10_000, synthesisTimeoutMs: 20_000 });
    await race(client.setMetadata(voice, OUTPUT_FORMAT.WEBM_24KHZ_16BIT_MONO_OPUS));
    combined.throwIfAborted();
    ({ audioStream, metadataStream } = await race(Promise.resolve(client.toStream(speech))));
    if (!audioStream) throw new Error("Edge TTS returned no audio.");
    metadataStream?.on("error", () => {});
    metadataStream?.resume();
    const chunks = [];
    let bytes = 0;
    await race((async () => {
      for await (const chunk of audioStream) {
        const buffer = Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > maxBytes) throw new Error("Edge audio exceeded its buffer limit.");
        chunks.push(buffer);
      }
    })());
    combined.throwIfAborted();
    const webm = Buffer.concat(chunks, bytes);
    // EBML header: reject an empty response or a non-WebM error page.
    if (webm.length < 16 || webm.readUInt32BE(0) !== 0x1a45dfa3) throw new Error("Invalid Edge WebM audio.");
    return webm;
  } finally {
    combined.removeEventListener("abort", cancel);
    audioStream?.destroy();
    metadataStream?.destroy();
    try { client?.close(); } catch {}
  }
}

// The existing bot already has prism-media and an Opus decoder. Decode
// bounded WebM/Opus audio to the same 24 kHz mono PCM as Gemini TTS;
// the existing Discord playback pipeline handles resampling and cancellation.
export async function decodeEdgeWebm(webm, signal) {
  signal?.throwIfAborted();
  const { default: prism } = await import("prism-media");
  const chunks = [];
  let bytes = 0;
  await pipeline(
    Readable.from([webm]),
    new prism.opus.WebmDemuxer(),
    new prism.opus.Decoder({ rate: 24000, channels: 1, frameSize: 480 }),
    new Writable({
      write(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > MAX_PCM_BYTES) return callback(new Error("Edge speech exceeds 40 seconds."));
        chunks.push(Buffer.from(chunk));
        callback();
      },
    }),
    { signal },
  );
  if (!bytes || bytes % 2) throw new Error("No valid decoded Edge audio.");
  return Buffer.concat(chunks, bytes);
}

export function createEdgeTts({
  voice = DEFAULT_EDGE_VOICE, loadClient, decode = decodeEdgeWebm,
  now = Date.now, cooldownMs = 60_000, timeoutMs,
} = {}) {
  let retryAt = 0;
  return {
    async synthesize(text, signal) {
      signal?.throwIfAborted();
      if (retryAt > now()) {
        const error = new Error("Edge TTS is cooling down.");
        error.code = "EDGE_COOLDOWN";
        throw error;
      }
      try {
        const webm = await fetchEdgeWebm(text, { voice, signal, loadClient, timeoutMs });
        const pcm = await decode(webm, signal);
        signal?.throwIfAborted();
        retryAt = 0;
        return pcm;
      } catch (error) {
        if (!signal?.aborted) retryAt = now() + cooldownMs;
        throw error;
      }
    },
  };
}
