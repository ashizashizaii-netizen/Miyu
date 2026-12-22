import { mkdirSync, readdirSync, statSync, lstatSync, appendFileSync, unlinkSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DAY = 86400000;
const MAX_BYTES = 1024 * 1024;
const FILE = /^voice-\d{4}-\d{2}-\d{2}\.jsonl$/;

// No participant identifiers, audio, generated answers, or ignored ambient speech.
// Even redacted speech can contain private information: restrict access to operators.
export function createVoiceAudit({ directory = fileURLToPath(new URL("./.miyu-audit/", import.meta.url)), onError = () => {}, now = Date.now } = {}) {
  let lastError = -Infinity;
  function report() {
    if (now() - lastError < 60000) return;
    lastError = now();
    onError(); // Never expose transcript or file contents in logs.
  }
  function prepare() {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe audit directory");
    chmodSync(directory, 0o700);
  }
  function prune() {
    try {
      prepare();
      const cutoff = new Date(now() - 6 * DAY).toISOString().slice(0, 10);
      for (const name of readdirSync(directory)) {
        if (FILE.test(name) && name.slice(6, 16) < cutoff) unlinkSync(join(directory, name));
      }
    } catch { report(); }
  }
  function write({ kind, transcript, recognitionMs, queueMs, mode, speakerLabel }) {
    if (!["wait", "answer"].includes(kind) || typeof transcript !== "string") return false;
    let text = transcript.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").normalize("NFKC").trim().slice(0, 1500);
    const label = String(speakerLabel || "").trim().normalize("NFKC");
    text = text.replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b\d{7,}\b|(?:\+?\d[\d -]{8,}\d)|\b(?:AIza|sk-)[\w-]{12,}/giu, "[redacted]");
    if (label.length >= 2) text = text.replace(new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu"), "[redacted]");
    if (!text) return false;
    try {
      prepare();
      const date = new Date(now()).toISOString().slice(0, 10);
      const path = join(directory, "voice-" + date + ".jsonl");
      const line = JSON.stringify({ kind, transcript: text, recognitionMs: Math.max(0, Math.round(recognitionMs || 0)), queueMs: Math.max(0, Math.round(queueMs || 0)), mode: mode === "fallback" ? "fallback" : "live" }) + "\n";
      let size = 0;
      try {
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Unsafe audit file");
        size = statSync(path).size;
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      if (size + Buffer.byteLength(line) > MAX_BYTES) return false;
      appendFileSync(path, line, { encoding: "utf8", mode: 0o600 });
      chmodSync(path, 0o600);
      return true;
    } catch { report(); return false; }
  }
  prune();
  const timer = setInterval(prune, 60 * 60 * 1000);
  timer.unref?.();
  return { write, prune, close: () => clearInterval(timer) };
}
