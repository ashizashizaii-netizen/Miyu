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
    keywordsFile, maxActivePaths: 16, numTrailingBlanks: 0, keywordsScore: 2, keywordsThreshold: 0.10,
  };
}

// Feed short chunks and drain each one, so an early keyword is not lost by
// decoding a long question. The padding flushes a name at the end of speech.
export function detectKeyword(spotter, pcm) {
  if (!Buffer.isBuffer(pcm) || pcm.length < 2 || pcm.length % 2 || pcm.length > MAX_PCM_BYTES) throw new Error("Invalid wake PCM");
  const stream = spotter.createStream();
  const feed = samples => {
    stream.acceptWaveform({ samples, sampleRate: 16000 });
    while (spotter.isReady(stream)) {
      spotter.decode(stream);
      if (spotter.getResult(stream).keyword) return true;
    }
    return false;
  };
  for (let offset = 0; offset < pcm.length; offset += 6400) {
    const n = Math.min(6400, pcm.length - offset) / 2;
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i++) samples[i] = pcm.readInt16LE(offset + i * 2) / 32768;
    if (feed(samples)) return true;
  }
  if (feed(new Float32Array(12800))) return true;
  stream.inputFinished();
  while (spotter.isReady(stream)) {
    spotter.decode(stream);
    if (spotter.getResult(stream).keyword) return true;
  }
  return false;
}

export function measuredDetection(spotter, pcm) {
  const start = performance.now(), cpu = process.cpuUsage();
  const detected = detectKeyword(spotter, pcm);
  const used = process.cpuUsage(cpu);
  return { detected, inferenceMs: Math.round(performance.now() - start),
    cpuMs: Math.round((used.user + used.system) / 1000),
    rssMB: Math.round(process.memoryUsage.rss() / 1048576) };
}
