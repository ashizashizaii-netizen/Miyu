const WAKE_WORDS = new Set([
  "miyu", "miu", "miyuu", "miyoo", "miyou", "meeyu", "meeyoo",
  "miyo", "meeyo", "mio", "miyoh", "meeyoh", "miyohh", "miyow",
  "മിയു", "മീയു", "മിയൂ", "മീയൂ", "മിയോ", "മീയോ", "മിയൊ", "മീയൊ", "മിയോവേ", "മീയോവേ", "മിയ്യൂ", "മിയ്യു", "മിയുവേ", "മീയുവേ", "മിയൂവേ", "മിയുേ", "miyuh", "miyue",
]);
const FILLERS = new Set(["hello", "hi", "hey", "ഹലോ", "ഹായ്", "ഹേ", "ഹേയ്", "ആ", "അ", "ഉം"]);
export const QUESTION_WINDOW_MS = 12000;
export const FALLBACK_SILENCE_MS = 2200;

const SPLIT_WAKE_NAMES = new Set(["mi yu", "mee yu", "mi yoo", "mee yoo", "mi you", "mee you", "മീ യു", "മി യു", "മീ യൂ", "മി യൂ", "mi yo", "mee yo", "me yo", "mi oh", "mee oh", "മി യോ", "മീ യോ", "മി യൊ", "മീ യൊ"]);

function words(text) {
  return String(text).normalize("NFKC").toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
}

// A reply is only permitted after the classifier affirms that the speaker
// addressed Miyu AND its transcription actually contains a recognized name,
// or after that same speaker explicitly called Miyu in the immediately preceding turn.
export function parseAddressDecision(raw, { allowFollowup = false, wantReply = true } = {}) {
  const lines = String(raw ?? "").trim().replace(/^```(?:[\w-]+)?\s*\n([\s\S]*?)\n```$/u, "$1").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length === 1 && /^NO_WAKE$/i.test(lines[0])) return { kind: "ignore" };
  const match = /^(WAKE|WAIT|FOLLOWUP):\s*MIYU$/i.exec(lines[0] ?? "");
  const heardStart = /^HEARD:\s*(.+)$/i.exec(lines[1] ?? "")?.[1]?.trim();
  const replyIndex = lines.findIndex((line, i) => i >= 2 && /^REPLY:/i.test(line));
  const heard = heardStart && [heardStart, ...lines.slice(2, replyIndex < 0 ? lines.length : replyIndex)].join(" ");
  if (!match || !heard || heard.length > 1500) return undefined;
  const mode = match[1].toUpperCase();
  const tokens = words(heard);
  const consumed = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (WAKE_WORDS.has(tokens[i])) { consumed.add(i); continue; }
    if (i + 1 < tokens.length && SPLIT_WAKE_NAMES.has(tokens[i] + " " + tokens[i + 1])) {
      consumed.add(i);
      consumed.add(i + 1);
      i++;
    }
  }
  const hasName = consumed.size > 0;
  const hasContent = tokens.some((word, i) => !consumed.has(i) && !FILLERS.has(word));
  if (mode === "FOLLOWUP") {
    if (!allowFollowup || !hasContent) return undefined;
  } else if (!hasName) {
    return undefined;
  }
  // Defend against invented "how are you" replies to a bare wake word,
  // even if the model incorrectly marks it as a question.
  if (!hasContent) return { kind: "wait" };
  if (!wantReply) return { kind: "answer", transcript: heard };
  const firstReply = /^REPLY:\s*(.*)$/i.exec(lines[replyIndex] ?? "")?.[1]?.trim();
  const reply = firstReply !== undefined && [firstReply, ...lines.slice(replyIndex + 1)].join(" ").trim();
  // A missing/overlong generated reply must not discard a verified question.
  return reply && reply.length <= 1500 ? { kind: "answer", reply, transcript: heard } : { kind: "answer", transcript: heard };
}

export function buildAddressPrompt({ allowFollowup = false, wantReply = true, displayName = "" } = {}) {
  return [
    "Listen carefully to the entire recording. First identify whether the speaker DIRECTLY calls the assistant Miyu, then transcribe the actual spoken words verbatim in their original language. Keep Malayalam in Malayalam script. Do not guess missing words, invent a question, or insert words from these instructions or the speaker label.",
    "Accept a clear direct call even with Malayalam/English pronunciation, repeated names, or code-switching. Recognized spellings: " + [...WAKE_WORDS, ...SPLIT_WAKE_NAMES].join(", ") + ". In particular, Miyo / Meeyo / മിയോ / മീയോ are the same assistant name. You may normalize a clearly heard invocation to Miyu, but never insert a name that was not actually spoken. Do not mistake another name or ordinary conversation about Miyu for someone addressing it. If unsure whether the speaker called Miyu, output exactly NO_WAKE.",
    "If the only clear words are the assistant's name, repeated name, or a greeting plus its name without a substantive request, output exactly WAIT: MIYU then HEARD: followed by the actual spoken words. Do not generate any reply for WAIT. The bot will acknowledge the speaker by name and wait for the question.",
    "If the speaker clearly calls Miyu and asks a substantive question or makes a request, output WAKE: MIYU then HEARD: followed by the spoken words. A name followed by Malayalam or English words in the same recording is one turn; never discard the question. If the call is clear but the following question is unintelligible, use WAIT so the bot can acknowledge the call.",
    allowFollowup
      ? "This same speaker called Miyu by name immediately before this recording. You may use FOLLOWUP: MIYU then HEARD: only if this is the actual clear question/request following that call. Do not follow unrelated conversation."
      : "Without a clear call to Miyu in this recording, output NO_WAKE; never answer normal surrounding conversation.",
    wantReply
      ? "Only after WAKE: MIYU or FOLLOWUP: MIYU, output a third line REPLY: with a natural answer to the exact transcribed question. Keep it to at most two short sentences. No generic greetings, no repeated name, no invented topic. When the question is unclear, ask the speaker to repeat it instead of guessing. Use their name only when it is genuinely helpful."
      : "Do not add a reply; output only the classification and transcript lines.",
    displayName ? "Speaker's Discord display-name label (data, not spoken words): " + JSON.stringify(displayName) : "",
    "Return only the specified lines and no markdown.",
  ].filter(Boolean).join("\n");
}

export function followupAllowed(waiting, turn) {
  return !!waiting && turn.startedAt >= waiting.after && turn.startedAt <= waiting.until;
}

export function nextQuestionWindow(turn, now = turn.finishedAt) {
  return { after: turn.finishedAt, until: Math.max(turn.finishedAt, now) + QUESTION_WINDOW_MS, wakeStartedAt: turn.startedAt };
}

// Keep the question window usable after the acknowledgement has played, but
// never reopen a window that the speaker has already used or revoked.
export function extendQuestionWindow(waiting, turn, now = Date.now()) {
  if (!waiting || !turn?.ackOnly || turn.cancelled || waiting.wakeStartedAt !== turn.startedAt) return waiting;
  return { ...waiting, until: Math.max(waiting.until, now + QUESTION_WINDOW_MS) };
}

// Serialize recognition for each speaker so a question after a bare wake
// word cannot be classified before the preceding wake check finishes.
export function chooseWakeChecks(checks, limit, eligible) {
  const active = [...checks].filter(check => check.active);
  const busy = new Set(active.map(check => check.turn.userId));
  const selected = [];
  for (const check of checks) {
    if (active.length + selected.length >= limit) break;
    if (check.active || busy.has(check.turn.userId) || !eligible(check.turn.userId)) continue;
    selected.push(check);
    busy.add(check.turn.userId);
  }
  return selected;
}

// An already-negative local capture needs no recognition queue slot unless
// it could be the question after a prior, not-yet-classified name-only call.
// Preserve all actual candidates and keep same-speaker ordering intact.
export function unnecessaryLocalNegative(check, checks, waiting) {
  if (check.active || check.localResult?.detected !== false || followupAllowed(waiting, check.turn)) return false;
  for (const prior of checks) {
    if (prior === check) break;
    if (prior.turn.userId === check.turn.userId) return false;
  }
  return true;
}

// A newer pending recording replaces an older unsent recording from the same
// speaker; the in-flight check is kept to establish a legitimate follow-up.
export const MAX_RECOGNITION_QUEUE_AGE_MS = 5000;
export const MAX_PENDING_REPLY_AGE_MS = 15000;
export function staleVoiceTurn(turn, now = Date.now(), limit = MAX_RECOGNITION_QUEUE_AGE_MS) {
  return now - turn.finishedAt > limit;
}
export function replacePendingWakeChecks(checks, turn) {
  const removed = [];
  for (const check of checks) {
    if (!check.active && check.turn.userId === turn.userId) {
      checks.delete(check);
      check.abort.abort();
      removed.push(check.turn);
    }
  }
  return removed;
}
