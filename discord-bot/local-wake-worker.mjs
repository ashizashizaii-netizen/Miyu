// Native inference lives in a single isolated child process. No network calls,
// recording files, transcript, speaker IDs or API credentials are needed here.
import { localSpotterConfig, measuredDetection } from "./local-wake-engine.mjs";
import { performance } from "node:perf_hooks";

try {
  const start = performance.now();
  const { default: sherpa } = await import("sherpa-onnx-node");
  const spotter = new sherpa.KeywordSpotter(localSpotterConfig(process.argv[2]));
  // Force a first decode so readiness actually checks the model/runtime.
  measuredDetection(spotter, Buffer.alloc(32000));
  process.send({ type: "ready", loadMs: Math.round(performance.now() - start), rssMB: Math.round(process.memoryUsage.rss() / 1048576) });
  let turns = 0;
  process.on("message", message => {
    if (message?.type !== "detect") return;
    try {
      const result = measuredDetection(spotter, message.pcm);
      // Sherpa streams own native buffers; release unreachable wrappers regularly.
      if (++turns % 8 === 0) global.gc?.();
      process.send({ type: "result", id: message.id, ...result, rssMB: Math.round(process.memoryUsage.rss()/1048576) });
    } catch {
      process.send({ type: "result", id: message.id, error: true });
    }
  });
} catch {
  process.send?.({ type: "failed" }, () => process.exit(1));
}
process.on("disconnect", () => process.exit(0));
