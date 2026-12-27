import { isDiscordStatusQuestion, discordStatusReply } from "./discord-status.mjs";
import { isMinecraftStatusQuestion, minecraftStatusReply } from "./minecraft-status.mjs";
import { PassThrough, Readable } from "node:stream";
import { performance } from "node:perf_hooks";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { MIYU_VOICE_INSTRUCTION, MIYU_FALLBACK_INSTRUCTION } from "./knowledge.mjs";
import { ChannelType, Events, PermissionsBitField } from "discord.js";
import {
  AudioPlayerStatus, EndBehaviorType, NoSubscriberBehavior, StreamType,
  VoiceConnectionStatus, createAudioPlayer, createAudioResource, entersState,
  joinVoiceChannel,
} from "@discordjs/voice";
import OpusScript from "opusscript";
import { createOpusPacketReader } from "./voice-packets.mjs";
import { discordToGemini, geminiToDiscord, prepareVoiceInput } from "./voice-audio.mjs";
import { speakerName, wakeAcknowledgement, sendNamedVoiceTurn, canReply, revokeSpeaker } from "./voice-speaker.mjs";
import { createGeminiVoiceRouter, isLiveQuotaError, quotaRetryAt, modelList } from "./gemini-voice-router.mjs";
import { createEdgeTts, DEFAULT_EDGE_VOICE } from "./edge-tts.mjs";
import { createVoiceAudit } from "./voice-audit.mjs";
import { createLocalWake, shouldSendWakeAudio, wakeEngine } from "./local-wake.mjs";
import { parseAddressDecision, buildAddressPrompt, followupAllowed, nextQuestionWindow, extendQuestionWindow, chooseWakeChecks, FALLBACK_SILENCE_MS, staleVoiceTurn, replacePendingWakeChecks, unnecessaryLocalNegative, MAX_PENDING_REPLY_AGE_MS } from "./voice-recognition.mjs";
import { openLiveAttempt, isIdleLiveClose } from "./voice-live-session.mjs";
import { createCueCache, generateLiveCue, shouldPlayCue, CUE_DELAY_MS } from "./voice-cue.mjs";
export { isLiveQuotaError } from "./gemini-voice-router.mjs";

const VOICES = ["Kore", "Aoede", "Leda", "Zephyr", "Despina", "Callirrhoe", "Laomedeia"];
const VOICE_PREFIX = "miyu:setvoice:";
const VOICE_FILE = process.env.MIYU_VOICE_SETTINGS_FILE || "miyu-voice-settings.json";
const commands = {
  setvoice: "Choose Sara’s Live voice.",
  join: "Join your voice channel and start Sara voice.",
  listen: "Allow Sara to process your voice input.",
  mute: "Stop Sara from processing your voice input.",
  unmute: "Allow Sara to process your voice input again.",
  leave: "Disconnect Sara and end the voice session.",
};
const IDLE_MS = 90_000;
const SESSION_MS = 8 * 60_000;
const MAX_INPUT_BYTES = 35 * 16000 * 2;
const MAX_BUFFERED_TURNS = 6;
const PANEL_PREFIX = "miyu:voice:";
const MAX_OUTPUT_BYTES = 40 * 24000 * 2;
const FALLBACK_NOTICE = "Sara Live-ന്റെ ഉപയോഗപരിധി താൽക്കാലികമായി കഴിഞ്ഞു. ഇനി സാധാരണ Voice Mode-ൽ സംസാരിക്കാം.";
const LIVE_UNAVAILABLE_NOTICE = "Sara Live ഇപ്പോൾ ലഭ്യമല്ല. സാധാരണ Voice Mode-ൽ സംസാരിക്കാം.";
const LIVE_RETRY_MS = 60_000;
const LIVE_FIRST_REPLY_MS = 15_000;
const LIVE_AUDIO_REPLY_MS = 45_000;
const LIVE_QUOTA_RETRY_MS = 5 * 60_000;
const CONTINUATION_MS = 2400;
const VOICE_CONFIRM_MS = 160;
const MAX_WAKE_CHECKS = 2;
const WAKE_ALIASES = new Set(["sara", "saara", "sarah", "sera", "സാറ", "സാര", "സാറാ", "സാരാ", "സെറ", "സാറേ", "സാരേ"]);

// Require an exact recognized alias on the first line, not a substring or
// arbitrary generated prose. Uncertain or malformed decisions fail closed.
export function parseWakeDecision(raw) {
  const lines = String(raw ?? "").trim().split(/\r?\n/);
  const match = /^WAKE:\s*(.+)$/i.exec(lines[0] ?? "");
  if (!match) return undefined;
  const word = match[1].normalize("NFKC").toLowerCase().trim().replace(/^[\s"'“‘]+|[\s"'”’.,!?।]+$/gu, "");
  if (!WAKE_ALIASES.has(word)) return undefined;
  const reply = lines.slice(1).join("\n").trim();
  return { word, reply: reply.startsWith("REPLY:") ? reply.slice(6).trim() : "" };
}

// Parse explicit voice-member move requests; names are resolved against the live guild, never hard-coded.
function normalizeVoiceTarget(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase()
    .replace(/[“”"'’‘]/g, "").replace(/[-_]+/g, " ")
    .replace(/(?:-?യിൽ\s*നിന്ന്|യിൽ\s*നിന്ന്|il\s*ninnu|from)$/iu, "")
    .replace(/(?:-?യിലേക്ക്|ilekku|to)$/iu, "")
    .replace(/(?:-?നെ|-?യെ|-?നേ)$/iu, "")
    .replace(/\b(?:vc|voice channel)\b/giu, " vc ")
    .replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();
}

export function parseVoiceMoveRequest(input) {
  const text = String(input ?? "").normalize("NFKC").trim()
    .replace(/^sara[,:\\s-]*/i, "").replace(/[.!?]+$/g, "").trim();
  const to = "(?:to|ilekku|ലേക്ക്|യിലേക്ക്)";
  const action = "(?:move|shift|bring|maatt(?:u|oo)?|മാറ്റൂ?|മാറ്റി\\s*തരൂ|മാറ്റിക്കൊടുക്കൂ|കൊണ്ടുപോ)";
  const selfMatch =
    text.match(new RegExp("^(?:എന്നെ|എന്നെ തന്നെ|me|myself)\\s+" + to + "\\s+(.+?)\\s+" + action + "$", "iu")) ||
    text.match(new RegExp("^" + action + "\\s+(?:എന്നെ|me|myself)\\s+" + to + "\\s+(.+?)$", "iu")) ||
    text.match(new RegExp("^(?:എന്നെ|me|myself)\\s+" + to + "\\s+(.+?)$", "iu"));
  if (selfMatch) {
    const destination = String(selfMatch[1]).replace(/(?:-?യിലേക്ക്|-?ലേക്ക്|ilekku|to)$/iu, "").trim();
    return destination && destination.length <= 100 ? { self: true, destination } : undefined;
  }
  const from = "(?:from|il\\s*ninnu|ൽ\\s*നിന്ന്|യിൽ\\s*നിന്ന്)";
  let match = text.match(new RegExp("^" + action + "\\s+(.+?)\\s+" + from + "\\s+(.+?)\\s+" + to + "\\s+(.+?)$", "iu"));
  if (!match) match = text.match(new RegExp("^(.+?)\\s+" + from + "\\s+(.+?)\\s+" + to + "\\s+(.+?)\\s+" + action + "$", "iu"));
  if (!match) return undefined;
  const [, member, source, destination] = match;
  const clean = value => String(value).replace(/(?:-?യിൽ\\s*നിന്ന്|-?യിലേക്ക്|il\\s*ninnu|ilekku)$/iu, "").trim();
  const result = { member: String(member).replace(/(?:-?ne|-?നെ|-?യെ)$/iu, "").trim(), source: clean(source), destination: clean(destination) };
  return Object.values(result).every(value => value.length > 0 && value.length <= 100) ? result : undefined;
}

function isVoiceMoveRequest(input) {
  const text = String(input ?? "");
  return /\b(?:move|shift|bring)\b|maatt(?:u|oo)?|മാറ്റൂ?|മാറ്റി\s*തരൂ|മാറ്റിക്കൊടുക്കൂ|കൊണ്ടുപോ/iu.test(text) &&
    (/\b(?:from|to|vc|voice channel)\b|ൽ\s*നിന്ന്|യിൽ\s*നിന്ന്|ലേക്ക്|യിലേക്ക്|ilekku|il\s*ninnu/iu.test(text) ||
     /(?:എന്നെ|\bme\b|\bmyself\b)/iu.test(text));
}

async function executeVoiceMove(guild, actorId, request, client) {
  const parsed = parseVoiceMoveRequest(request);
  if (!parsed) return "ആരെയാണ് ഏത് Voice Channel-ൽ നിന്ന് ഏത് Channel-ലേക്ക് മാറ്റേണ്ടതെന്ന് വ്യക്തമായില്ല. ഇങ്ങനെ പറയൂ: Sara, move Rahul from General VC to Gaming VC.";
  const actor = await guild.members.fetch(actorId);
  const movePermission = PermissionsBitField.Flags.MoveMembers;
  if (parsed.self) {
    if (!actor.permissions.has(movePermission)) return "നിങ്ങൾക്ക് Voice Channel മാറ്റാനുള്ള Move Members permission ഇല്ല.";
    const source = actor.voice.channel;
    if (!source) return "നിങ്ങൾ ഇപ്പോൾ ഒരു Voice Channel-ലും ഇല്ല.";
    const channels = await guild.channels.fetch();
    const key = value => normalizeVoiceTarget(value).replace(/\\s/g, "");
    const matches = [...channels.values()].filter(channel =>
      channel && [ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(channel.type) &&
      key(channel.name) === key(parsed.destination));
    if (matches.length !== 1) return matches.length
      ? "ആ പേരിൽ ഒന്നിലധികം Voice Channel-കൾ ഉണ്ട്. കൃത്യമായ പേര് പറയൂ."
      : "ആ Voice Channel കണ്ടെത്തിയില്ല: " + parsed.destination + ".";
    const destination = matches[0];
    if (source.id === destination.id) return "നിങ്ങൾ ഇതിനകം " + destination.name + "-ലാണ്.";
    for (const channel of [source, destination]) {
      if (!channel.permissionsFor(client.user)?.has(movePermission)) return "Miyu-യ്ക്ക് " + channel.name + " channel-ൽ Move Members permission ഇല്ല.";
    }
    await actor.voice.setChannel(destination, "Self voice move requested through Sara");
    return "നിങ്ങളെ " + source.name + "-ൽ നിന്ന് " + destination.name + "-ലേക്ക് മാറ്റി.";
  }
  if (!actor.permissions.has(movePermission)) return "ഈ അംഗത്തെ Voice Channel-ൽ നിന്ന് മാറ്റാൻ നിങ്ങൾക്ക് Move Members permission ഇല്ല.";
  const members = await guild.members.fetch();
  const key = value => normalizeVoiceTarget(value).replace(/\\s/g, "");
  const memberMatches = [...members.values()].filter(member =>
    [member.displayName, member.user.username, member.user.globalName].filter(Boolean)
      .some(name => key(name) === key(parsed.member)));
  if (!memberMatches.length) return parsed.member + " എന്ന പേരിലുള്ള അംഗത്തെ ഈ server-ൽ കണ്ടെത്തിയില്ല.";
  if (memberMatches.length > 1) return parsed.member + " എന്ന പേരിൽ ഒന്നിലധികം അംഗങ്ങളുണ്ട്. Discord username ഉപയോഗിച്ച് വീണ്ടും വ്യക്തമാക്കൂ.";
  const target = memberMatches[0];
  if (!target.voice.channelId) return target.displayName + " ഇപ്പോൾ ഒരു Voice Channel-ലും ഇല്ല.";
  const channels = await guild.channels.fetch();
  const voiceChannels = [...channels.values()].filter(channel =>
    channel && [ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(channel.type));
  const channelMatches = name => voiceChannels.filter(channel => key(channel.name) === key(name));
  const sourceMatches = channelMatches(parsed.source);
  const destinationMatches = channelMatches(parsed.destination);
  if (sourceMatches.length !== 1) return sourceMatches.length
    ? "Source Voice Channel-ന്റെ പേര് വ്യക്തമായില്ല. Channel name കൃത്യമായി പറയൂ."
    : "Source Voice Channel കണ്ടെത്തിയില്ല: " + parsed.source + ".";
  if (destinationMatches.length !== 1) return destinationMatches.length
    ? "Destination Voice Channel-ന്റെ പേര് വ്യക്തമായില്ല. Channel name കൃത്യമായി പറയൂ."
    : "Destination Voice Channel കണ്ടെത്തിയില്ല: " + parsed.destination + ".";
  const source = sourceMatches[0], destination = destinationMatches[0];
  if (target.voice.channelId !== source.id) return target.displayName + " ഇപ്പോൾ " +
    (target.voice.channel?.name || "മറ്റൊരു Voice Channel") + "-ലാണ്; " + source.name + "-ൽ അല്ല.";
  if (source.id === destination.id) return "അംഗം ഇതിനകം ആ Voice Channel-ലാണ്.";
  for (const channel of [source, destination]) {
    if (!channel.permissionsFor(client.user)?.has(movePermission)) {
      return "Miyu-യ്ക്ക് " + channel.name + " channel-ൽ Move Members permission ഇല്ല.";
    }
  }
  await target.voice.setChannel(destination, "Voice move requested by " + actor.user.username + " through Sara");
  return target.displayName + "-നെ " + source.name + "-ൽ നിന്ന് " + destination.name + "-ലേക്ക് മാറ്റി.";
}

// Require decoded voice energy before interrupting a current reply.
export function hasVoiceEnergy(pcm) {
  const n = Math.floor(pcm.length / 2);
  if (!n) return false;
  let sum = 0;
  for (let i = 0; i < n; i++) { const s = pcm.readInt16LE(i * 2); sum += s * s; }
  return Math.sqrt(sum / n) >= 220;
}

export function mergeVoiceTurns(previous, next) {
  if (!previous || previous.userId !== next.userId ||
      !Number.isFinite(previous.finishedAt) || !Number.isFinite(next.startedAt) ||
      next.startedAt - previous.finishedAt > CONTINUATION_MS ||
      previous.pcm.length + next.pcm.length + 3200 > MAX_INPUT_BYTES) return undefined;
  return { ...next, startedAt: previous.startedAt,
    pcm: Buffer.concat([previous.pcm, Buffer.alloc(3200), next.pcm]) };
}

export function enqueueVoiceTurn(queue, turn) {
  const merged = mergeVoiceTurns(queue.at(-1), turn);
  if (merged) queue[queue.length - 1] = merged;
  else queue.push(turn);
}

export function canInterruptOwnTurn(state, userId) {
  return ["waiting", "playing"].includes(state.phase) &&
    state.lastInput?.userId === userId && canReply(state, state.lastInput);
}

export function pcmToWav(pcm) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function ttsToPcm(audio) {
  const bytes = Buffer.from(audio.data, "base64");
  const mime = audio.mimeType || "";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WAVE") {
    let formatOk = false;
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const size = bytes.readUInt32LE(offset + 4);
      const start = offset + 8;
      if (start + size > bytes.length) break;
      const type = bytes.toString("ascii", offset, offset+4);
      if (type === "fmt " && size >= 16) {
        formatOk = bytes.readUInt16LE(start) === 1 && bytes.readUInt16LE(start+2) === 1 &&
          bytes.readUInt32LE(start+4) === 24000 && bytes.readUInt16LE(start+14) === 16;
      }
      if (type === "data" && formatOk) return bytes.subarray(start, start + size);
      offset = start + size + (size % 2);
    }
    throw new Error("Unexpected TTS WAV format.");
  }
  const rate = Number(mime.match(/rate=(\\d+)/)?.[1] || 24000);
  if (rate !== 24000 || !/audio\\/(pcm|l16|raw)/i.test(mime)) throw new Error("Unexpected TTS audio format: " + mime);
  return bytes;
}

export function installVoice(client, { apiKey, textChannelId, liveModel = "gemini-live-1", logger = { info() {}, warn() {}, error() {} } }) {
  // One call across the bot keeps CPU, RAM, and API usage bounded on small hosts.
  let active;
  let selectedVoice = "Kore";
  try { const saved = JSON.parse(readFileSync(VOICE_FILE, "utf8")); if (VOICES.includes(saved.voice)) selectedVoice = saved.voice; } catch {}
  function voiceChoices() {
    return { content: "Selected Sara Live voice: **" + selectedVoice + "**", components: [VOICES.slice(0, 4), VOICES.slice(4)].map(row => ({ type: 1, components: row.map(voice => ({ type: 2, custom_id: VOICE_PREFIX + voice, label: voice, style: voice === selectedVoice ? 3 : 2 })) })), allowedMentions: { parse: [] } };
  }
  let configuredGuildId;
  let liveRetryAt = 0;
  let traceId = 0;
  const tracing = process.env.MIYU_VOICE_TRACE !== "0";
  // Strictly metadata only: never log raw audio, transcript, name, user ID or key.
  const trace = (event, id, details = "") => { if (tracing) console.log("Sara voice trace", id ? "#" + id : "-", event, details); };
  // Monotonic, console-only timings. No Discord logging or changes to voice decisions.
  // lastVoiceAt is the last received energy-positive frame, not the listener's actual audio clock.
  const timingMs = (from, to) => Number.isFinite(from) && Number.isFinite(to)
    ? Math.max(0, Math.round(to - from)) : "na";
  function traceFirstAudio(state) {
    const turn = state.lastInput;
    const t = turn?.timing;
    if (!t || t.firstAudioAt !== undefined) return;
    t.firstAudioAt = performance.now();
    trace("audio-timing", turn.id, "mode=" + state.mode +
      " recognitionQueueMs=" + timingMs(t.captureReadyAt, t.recognitionStartAt) +
      " recognitionMs=" + timingMs(t.recognitionStartAt, t.recognitionEndAt) +
      " afterRecognitionMs=" + timingMs(t.recognitionEndAt, t.replyStartAt) +
      " replyToFirstAudioMs=" + timingMs(t.replyStartAt, t.firstAudioAt) +
      " captureToFirstAudioMs=" + timingMs(t.captureReadyAt, t.firstAudioAt) +
      " speechEstimateToFirstAudioMs=" + timingMs(t.lastVoiceAt, t.firstAudioAt));
  }
  function tracePlaybackStart(state) {
    const turn = state.lastInput;
    const t = turn?.timing;
    if (state.closed || state.cuePlaying || state.phase !== "playing" || turn?.cancelled ||
        !t || t.firstAudioAt === undefined || t.playbackAt !== undefined) return;
    t.playbackAt = performance.now();
    trace("playback-timing", turn.id, "mode=" + state.mode +
      " firstAudioToPlayerMs=" + timingMs(t.firstAudioAt, t.playbackAt) +
      " replyToPlayerMs=" + timingMs(t.replyStartAt, t.playbackAt) +
      " captureToPlayerMs=" + timingMs(t.captureReadyAt, t.playbackAt) +
      " speechEstimateToPlayerMs=" + timingMs(t.lastVoiceAt, t.playbackAt));
  }
  const recognitionTimeoutMs = 4000;
  const recognitionTotalMs = 8500;
  const wakeMode = wakeEngine();
  const wakeDisclosure = wakeMode === "local"
    ? "After this public notice, microphone audio from everyone in this voice channel is checked locally on the bot host for Sara’s name. Audio and display names are sent to Google Gemini only after a local match (including possible false matches), or during the same speaker’s short follow-up window; Gemini verifies direct calls. Use /mute to opt out."
    : "Only users who explicitly use /listen or /unmute have microphone audio and display names sent to Google Gemini for wake checks, even when not addressing Sara.";
  console.log("Sara wake engine:", wakeMode, wakeMode === "local" ? "(offline keyword spotting; no silent cloud fallback)" : "(legacy cloud recognition)");
  const audit = createVoiceAudit({ onError: () => console.warn("Sara private voice audit storage unavailable") });
  const liveKey = process.env.GEMINI_LIVE_API_KEY || apiKey;
  const backupKey = process.env.GEMINI_API_KEY_2;
  const cueEnabled = process.env.MIYU_VOICE_CUE !== "0";
  const getCue = createCueCache({
    generate: options => generateLiveCue({ apiKey: liveKey, model: liveModel, ...options }),
  });
  const getRepeat = createCueCache({
    generate: options => generateLiveCue({ apiKey: liveKey, model: liveModel, ...options }),
  });
  const router = createGeminiVoiceRouter({
    primaryKey: liveKey, backupKey, liveModel, logger,
  });
  // ...
