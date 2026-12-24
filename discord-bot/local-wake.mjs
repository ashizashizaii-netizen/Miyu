import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureWakeModel } from "./local-wake-model.mjs";
import { MAX_PCM_BYTES, MODEL_NAME } from "./local-wake-engine.mjs";

export function wakeEngine(value = process.env.MIYU_WAKE_ENGINE) {
  if (!value || value.trim().toLowerCase() === "local") return "local";
  if (value.trim().toLowerCase() === "gemini") return "gemini";
  throw new Error("MIYU_WAKE_ENGINE must be local or gemini");
}

// A failed model never silently uploads normal conversation. Roll back by
// explicitly choosing Gemini mode, which has its own consent disclosure.
export async function shouldSendWakeAudio({ engine, allowFollowup, detect }) {
  if (engine === "gemini" || allowFollowup) return true;
  if (engine !== "local" || typeof detect !== "function") return false;
  return (await detect()) === true;
}

export function createLocalWake({ directory, log = console.log } = {}) {
  const controller = new AbortController();
  const pending = new Map();
  const streams = new Set();
  let child, startPromise, ready = false, sequence = 0, closed = false;
  const failPending = () => {
    for (const entry of pending.values()) entry.finish(new Error("Local wake worker unavailable"));
  };
  function stop() {
    if (closed) return;
    closed = true;
    controller.abort();
    ready = false;
    failPending();
    for (const stream of streams) stream.cancel();
    if (child) child.kill("SIGKILL");
  }
  function start() {
    if (startPromise) return startPromise;
    startPromise = (async () => {
      const path = await ensureWakeModel({ directory, signal: controller.signal, log });
      controller.signal.throwIfAborted();
      await new Promise((resolve, reject) => {
        // Do not transmit the bot/API secret environment to the inference process.
        const env = {};
        for (const name of ["PATH", "HOME", "PWD", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "SYSTEMROOT", "SystemRoot", "TEMP", "TMPDIR"]) {
          if (process.env[name] !== undefined) env[name] = process.env[name];
        }
        child = fork(fileURLToPath(new URL("./local-wake-worker.mjs", import.meta.url)), [path], {
          serialization: "advanced", execArgv: ["--max-old-space-size=48", "--expose-gc"], env, stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
        let settled = false;
        const done = error => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          controller.signal.removeEventListener("abort", cancelled);
          if (error) reject(error); else resolve();
        };
        const cancelled = () => done(new Error("Local wake stopped"));
        const timer = setTimeout(() => { done(new Error("Local wake initialization timed out")); stop(); }, 30_000);
        controller.signal.addEventListener("abort", cancelled, { once: true });
        child.on("error", () => { done(new Error("Local wake process failed")); stop(); });
        child.on("exit", () => { ready = false; done(new Error("Local wake process exited")); failPending(); for (const stream of streams) stream.cancel(); });
        child.on("message", message => {
          if (message?.type === "ready" && !closed) {
            ready = true;
            log("Sara local wake ready (80ms lead-in): " + MODEL_NAME + " loadMs=" + message.loadMs + " workerRssMB=" + message.rssMB +
              " botRssMB=" + Math.round(process.memoryUsage.rss()/1048576) + " threads=1");
            done();
          } else if (message?.type === "failed") {
            done(new Error("Local wake native model failed")); stop();
          } else if (message?.type === "result") {
            pending.get(message.id)?.finish(message.error ? new Error("Local wake inference failed") : null, message);
          }
        });
      });
    })();
    return startPromise;
  }
  async function request(message, signal) {
    signal?.throwIfAborted();
    await start();
    signal?.throwIfAborted();
    if (!ready || closed || !child?.connected) throw new Error("Local wake worker unavailable");
    if (pending.size >= 8) throw new Error("Local wake queue full");
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        if (!pending.has(id)) return;
        pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve({ detected: result.detected === true, inferenceMs: result.inferenceMs, cpuMs: result.cpuMs, rssMB: result.rssMB });
      };
      // If revoked while running, reject the caller immediately, but retain
      // the slot until the native job completes (or times out).
      const abort = () => reject(signal.reason);
      const timer = setTimeout(() => { finish(new Error("Local wake inference timed out")); stop(); }, 45_000);
      pending.set(id, { finish });
      signal?.addEventListener("abort", abort, { once: true });
      try { child.send({ ...message, id }, error => { if (error) finish(error); }); } catch (error) { finish(error); }
    });
  }
  async function detect(pcm, signal) {
    if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length > MAX_PCM_BYTES || pcm.length % 2) throw new Error("Invalid wake PCM");
    return request({ type: "detect", pcm }, signal);
  }
  function openStream() {
    if (!ready || closed || streams.size >= 6) throw new Error("Local wake stream unavailable");
    const streamId = ++sequence;
    const abort = new AbortController();
    const stream = createWakeStream({
      request: (type, pcm) => request({ type, streamId, pcm }, abort.signal),
      release: () => {
        abort.abort();
        streams.delete(stream);
        if (child?.connected) { try { child.send({ type: "cancel-stream", streamId }, () => {}); } catch {} }
      },
    });
    streams.add(stream);
    return stream;
  }
  return { start, detect, openStream, stop };
}

// Batch 200 ms of PCM and allow at most one outstanding IPC request per
// capture. Retain any remainder until the current worker reply arrives.
export function createWakeStream({ request, release, now = () => performance.now() }) {
  const start = now();
  let queue = [], queuedBytes = 0, totalBytes = 0, busy = false, ended = false, done = false;
  let inferenceMs = 0, cpuMs = 0, rssMB = 0, resolve, reject;
  const result = new Promise((yes, no) => { resolve = yes; reject = no; });
  // A capture may be muted or dropped before anyone awaits its result.
  void result.catch(() => {});
  function complete(error, detected = false) {
    if (done) return;
    done = true;
    queue = []; queuedBytes = 0;
    release();
    if (error) reject(error);
    else resolve({ detected, inferenceMs: Math.round(inferenceMs), cpuMs: Math.round(cpuMs), rssMB,
      elapsedMs: Math.round(now() - start), audioMs: Math.round(totalBytes / 32) });
  }
  async function pump() {
    if (busy || done || (!ended && queuedBytes < 6400)) return;
    busy = true;
    // Limit each individual request to 400 ms even if the host is overloaded.
    // Split accumulated chunks without copying a whole long recording.
    const bytes = Math.min(12800, queuedBytes);
    const pcm = Buffer.allocUnsafe(bytes);
    let offset = 0;
    while (offset < bytes) {
      const part = queue[0], n = Math.min(part.length, bytes - offset);
      part.copy(pcm, offset, 0, n);
      if (n === part.length) queue.shift(); else queue[0] = part.subarray(n);
      offset += n;
    }
    queuedBytes -= bytes;
    const final = ended && !queuedBytes;
    try {
      const response = await request(final ? "stream-finish" : "stream-chunk", pcm);
      if (done) return;
      inferenceMs += response.inferenceMs || 0; cpuMs += response.cpuMs || 0; rssMB = response.rssMB;
      if (response.detected || final) complete(null, response.detected === true);
    } catch (error) { complete(error); }
    finally { busy = false; void pump(); }
  }
  return {
    result,
    write(pcm) {
      if (done || ended) return;
      if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 || totalBytes + pcm.length > MAX_PCM_BYTES) {
        complete(new Error("Invalid wake PCM")); return;
      }
      totalBytes += pcm.length; queuedBytes += pcm.length; queue.push(pcm);
      void pump();
    },
    finish() { ended = true; void pump(); return result; },
    cancel() { complete(new Error("Wake capture cancelled")); },
  };
}
