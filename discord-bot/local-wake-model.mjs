import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MODEL_NAME, MODEL_FILES } from "./local-wake-engine.mjs";

const exec = promisify(execFile);
const URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/" + MODEL_NAME + ".tar.bz2";
const ARCHIVE_SHA256 = "f170013b4716e41b62b9bfd809687c207cef798ef9bc6534d524e17af9b6561a";
const CACHE_PATH = fileURLToPath(new globalThis.URL("./.miyu-wake-model/", import.meta.url));
const MAX_DOWNLOAD = 24 * 1024 * 1024;
async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function valid(directory) {
  try {
    for (const [name, expected] of Object.entries(MODEL_FILES)) {
      if (await digest(join(directory, name)) !== expected) return false;
    }
    return true;
  } catch { return false; }
}

export async function ensureWakeModel({ directory = process.env.MIYU_WAKE_MODEL_DIR || CACHE_PATH, signal, log = console.log } = {}) {
  const path = resolve(directory);
  signal?.throwIfAborted();
  if (await valid(path)) return path;
  signal?.throwIfAborted();
  await mkdir(path, { recursive: true });
  const stage = await mkdtemp(join(path, ".download-"));
  const archive = join(stage, "model.tar.bz2");
  try {
    log("Miyu local wake model downloading (one-time, official int8 model)");
    const timeout = AbortSignal.timeout(90_000);
    const downloadSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(URL, { signal: downloadSignal });
    if (!response.ok || !response.body) throw new Error("Model download failed");
    const length = Number(response.headers.get("content-length"));
    if (length > MAX_DOWNLOAD) throw new Error("Model download too large");
    let size = 0;
    const limiter = new Transform({ transform(chunk, _, callback) {
      size += chunk.length;
      callback(size > MAX_DOWNLOAD ? new Error("Model download too large") : null, chunk);
    } });
    await pipeline(Readable.fromWeb(response.body), limiter, createWriteStream(archive, { flags: "wx" }), { signal: downloadSignal });
    if (await digest(archive) !== ARCHIVE_SHA256) throw new Error("Model archive checksum mismatch");
    const names = Object.keys(MODEL_FILES);
    // Extract only the pinned, required files; not the full FP32 model or sample audio.
    await exec("tar", ["-xjf", archive, "-C", stage, "--strip-components=1", ...names.map(name => MODEL_NAME + "/" + name)], { signal: downloadSignal, timeout: 30_000 });
    if (!await valid(stage)) throw new Error("Model file checksum mismatch");
    signal?.throwIfAborted();
    for (const name of names) await rename(join(stage, name), join(path, name));
    log("Miyu local wake model cached (int8 files only)");
    return path;
  } finally { await rm(stage, { recursive: true, force: true }); }
}
