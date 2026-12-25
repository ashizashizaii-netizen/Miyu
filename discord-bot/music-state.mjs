// Isolated music state for the separate Lavalink bot.
// This module owns queue and pause intent only; it never creates Discord voice connections.
import { randomUUID } from "node:crypto";

const MAX_QUEUE_SIZE = 50;
const DEFAULT_VOLUME = 60;

function validTrack(track) {
  return track && typeof track === "object" &&
    typeof track.encoded === "string" && track.encoded.length > 0 &&
    track.info && typeof track.info.title === "string";
}

export class MusicStateManager {
  #sessions = new Map();

  get(guildId) {
    if (typeof guildId !== "string" || !/^\d{17,20}$/.test(guildId)) {
      throw new TypeError("A valid Discord guild ID is required.");
    }
    let state = this.#sessions.get(guildId);
    if (!state) {
      state = {
        guildId, status: "IDLE", current: null, queue: [],
        volume: DEFAULT_VOLUME, manuallyPaused: false,
        aiPauseToken: null, generation: 0,
      };
      this.#sessions.set(guildId, state);
    }
    return state;
  }

  enqueue(guildId, track, requestedBy) {
    if (!validTrack(track)) throw new TypeError("Invalid Lavalink track.");
    if (typeof requestedBy !== "string" || !/^\d{17,20}$/.test(requestedBy)) {
      throw new TypeError("A valid requester ID is required.");
    }
    const state = this.get(guildId);
    if (state.queue.length >= MAX_QUEUE_SIZE) {
      return { accepted: false, reason: "QUEUE_FULL", position: null };
    }
    const entry = { encoded: track.encoded, info: { ...track.info }, requestedBy };
    state.queue.push(entry);
    return { accepted: true, reason: null, position: state.queue.length };
  }

  takeNext(guildId) {
    const state = this.get(guildId);
    const next = state.queue.shift() ?? null;
    state.generation += 1;
    state.current = next;
    state.status = next ? "MUSIC_PLAYING" : "IDLE";
    state.manuallyPaused = false;
    state.aiPauseToken = null;
    return next;
  }

  setCurrent(guildId, track, requestedBy) {
    if (!validTrack(track)) throw new TypeError("Invalid Lavalink track.");
    if (typeof requestedBy !== "string" || !/^\d{17,20}$/.test(requestedBy)) {
      throw new TypeError("A valid requester ID is required.");
    }
    const state = this.get(guildId);
    state.generation += 1;
    state.current = { encoded: track.encoded, info: { ...track.info }, requestedBy };
    state.status = "MUSIC_PLAYING";
    state.manuallyPaused = false;
    state.aiPauseToken = null;
    return state.current;
  }

  pauseByUser(guildId) {
    const state = this.get(guildId);
    if (!state.current || state.status !== "MUSIC_PLAYING") return false;
    state.manuallyPaused = true;
    state.aiPauseToken = null;
    state.status = "MUSIC_PAUSED";
    return true;
  }

  resumeByUser(guildId) {
    const state = this.get(guildId);
    if (!state.current || !state.manuallyPaused) return false;
    state.manuallyPaused = false;
    state.aiPauseToken = null;
    state.status = "MUSIC_PLAYING";
    return true;
  }

  pauseForAI(guildId) {
    const state = this.get(guildId);
    if (!state.current || state.status !== "MUSIC_PLAYING" || state.manuallyPaused) return null;
    const token = randomUUID();
    state.aiPauseToken = token;
    state.status = "MUSIC_PAUSED";
    return token;
  }

  resumeAfterAI(guildId, token) {
    const state = this.get(guildId);
    if (!token || state.aiPauseToken !== token || !state.current || state.manuallyPaused) return false;
    state.aiPauseToken = null;
    state.status = "MUSIC_PLAYING";
    return true;
  }

  setVolume(guildId, volume) {
    if (!Number.isInteger(volume) || volume < 0 || volume > 100) {
      throw new RangeError("Volume must be an integer from 0 to 100.");
    }
    const state = this.get(guildId);
    state.volume = volume;
    return volume;
  }

  stop(guildId) {
    const state = this.get(guildId);
    state.generation += 1;
    state.current = null;
    state.queue.length = 0;
    state.status = "IDLE";
    state.manuallyPaused = false;
    state.aiPauseToken = null;
  }

  remove(guildId) {
    this.stop(guildId);
    this.#sessions.delete(guildId);
  }
}

export const MUSIC_QUEUE_LIMIT = MAX_QUEUE_SIZE;
export const MUSIC_DEFAULT_VOLUME = DEFAULT_VOLUME;
