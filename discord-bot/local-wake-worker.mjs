// Native inference lives in a single isolated child process. No network calls,
// recording files, transcript, speaker IDs or API credentials are needed here.
import { localSpotterConfig, measuredDetection, createKeywordStream } from "./local-wake-engine.mjs";
import { performance } from "node:perf_hooks";

try {
  const start = performance.now();
  const { default: sherpa } = await import("sherpa-onnx-node");
  const spotter = new sherpa.KeywordSpotter(localSpotterConfig(process.argv[2]));
  measuredDetection(spotter, Buffer.alloc(32000));
  process.send({ type: "ready", loadMs: Math.round(performance.now() - start), rssMB: Math.round(process.memoryUsage.rss() / 1048576) });
  const streams = new Map();
  let turns = 0;
  const release = id => {
    if (streams.delete(id) && ++turns % 8 === 0) global.gc?.();
  };
  process.on("message", message => {
    const { type, id, streamId, pcm } = message ?? {};
    if (type === "cancel-stream") { release(streamId); return; }
    if (!["detect", "stream-chunk", "stream-finish"].includes(type)) return;
    try {
      let result;
      if (type === "detect") {
        result = measuredDetection(spotter, pcm);
        if (++turns % 8 === 0) global.gc?.();
      } else {
        const start = performance.now(), cpu = process.cpuUsage();
        let stream = streams.get(streamId);
        if (!stream) {
          if (streams.size >= 6) throw new Error("Wake stream limit");
          stream = createKeywordStream(spotter, { amplify: true, leadIn: true });
          streams.set(streamId, stream);
        }
        const detected = (pcm?.length && stream.write(pcm)) || (type === "stream-finish" && stream.finish());
        if (detected || type === "stream-finish") release(streamId);
        const used = process.cpuUsage(cpu);
        result = { detected: !!detected, inferenceMs: performance.now() - start, cpuMs: (used.user + used.system) / 1000 };
      }
      process.send({ type: "result", id, ...result, rssMB: Math.round(process.memoryUsage.rss()/1048576) });
    } catch {
      release(streamId);
      process.send({ type: "result", id, error: true });
    }
  });
} catch {
  process.send?.({ type: "failed" }, () => process.exit(1));
}
process.on("disconnect", () => process.exit(0));
