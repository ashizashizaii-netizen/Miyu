import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

export const MODEL_NAME = "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01";
export const MODEL_FILES = {
  "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx": "1e721676515bcd42a186979733981213c66c80db680e1cc582dfedf3be76e678",
  "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx": "e40ff43297abe815e8898494c17e71bba2152d9d40fa3eb803f75d0f7533329a",
  "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx": "eae9da0c7e1e6c6a3f4cc42d167899c388f6c6701b94cb96320e4f55df79624c",
  "tokens.txt": "fd2ded4050a55d2b1578870ba8697d02371980217806b7558bd0a5cc60f3ba53",
};
const KEYWORDS_FILE = fileURLToPath(new URL("./local-wake-keywords.txt", import.meta.url));
export const MAX_PCM_BYTES = 35 * 16000 * 2;

export function localSpotterConfig(directory, keywordsFile = KEYWORDS_FILE) {
  const model = name => join(directory, name + "-epoch-12-avg-2-chunk-16-left-64.int8.onnx");
  return {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: { transducer: { encoder: model("encoder"), decoder: model("decoder"), joiner: model("joiner") },
      tokens: join(directory, "tokens.txt"), numThreads: 1, provider: "cpu", debug: false },
    keywordsFile, maxActivePaths: 24, numTrailingBlanks: 0, keywordsScore: keywordsFile === KEYWORDS_FILE ? 2 : 2.5,
    keywordsThreshold: keywordsFile === KEYWORDS_FILE ? 0.02 : 0.07,
  };
}

// One native stream per capture. A positive result is latched immediately,
// including when more audio follows the keyword.
export function createKeywordStream(spotter, { amplify = false, leadIn = false } = {}) {
  const stream = spotter.createStream();
  let detected = false, ended = false, bytes = 0;
  const drain = () => {
    while (!detected && spotter.isReady(stream)) {
      spotter.decode(stream);
      detected = !!spotter.getResult(stream).keyword;
    }
    return detected;
  };
  const feed = samples => {
    stream.acceptWaveform({ samples, sampleRate: 16000 });
    return drain();
  };
  // Give streamed calls a quiet lead-in even when Discord starts at the first syllable.
  if (leadIn) feed(new Float32Array(1280));
  function write(pcm) {
    if (ended || detected) return detected;
    if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 || bytes + pcm.length > MAX_PCM_BYTES) throw new Error("Invalid wake PCM");
    bytes += pcm.length;
    for (let offset = 0; offset < pcm.length; offset += 6400) {
      const n = Math.min(6400, pcm.length - offset) / 2;
      const samples = new Float32Array(n);
      let energy = 0, peak = 0;
      for (let i = 0; i < n; i++) {
        const v = pcm.readInt16LE(offset + i * 2);
        samples[i] = v / 32768;
        energy += v * v; peak = Math.max(peak, Math.abs(v));
      }
      // Modest, bounded gain for quiet microphones. Never boost silence.
      const rms = Math.sqrt(energy / n);
      const gain = amplify && rms >= 80 ? Math.max(1, Math.min(3, 900 / rms, 30000 / peak)) : 1;
      if (gain > 1.05) for (let i = 0; i < n; i++) samples[i] *= gain;
      if (feed(samples)) return true;
    }
    return false;
  }
  function finish() {
    if (ended || detected) return detected;
    ended = true;
    if (feed(new Float32Array(12800))) return true;
    stream.inputFinished();
    return drain();
  }
  return { write, finish };
}

export function detectKeyword(spotter, pcm) {
  const stream = createKeywordStream(spotter);
  return stream.write(pcm) || stream.finish();
}

export function measuredDetection(spotter, pcm) {
  const start = performance.now(), cpu = process.cpuUsage();
  const detected = detectKeyword(spotter, pcm);
  const used = process.cpuUsage(cpu);
  return { detected, inferenceMs: Math.round(performance.now() - start),
    cpuMs: Math.round((used.user + used.system) / 1000),
    rssMB: Math.round(process.memoryUsage.rss() / 1048576) };
}
