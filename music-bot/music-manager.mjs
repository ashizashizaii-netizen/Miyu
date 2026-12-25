const QUEUE_LIMIT = 50;
const SEARCH_PREFIX = "scsearch:";
const ALLOWED_URL_HOSTS = new Set(["soundcloud.com", "www.soundcloud.com", "bandcamp.com", "www.bandcamp.com"]);

export function isAllowedMusicInput(input) {
  if (typeof input !== "string" || !input.trim() || input.length > 300) return false;
  const value = input.trim();
  if (!/^https?:\/\//i.test(value)) return true;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && ALLOWED_URL_HOSTS.has(url.hostname.toLowerCase());
  } catch { return false; }
}

export class MusicManager {
  constructor({ shoukaku }) {
    this.shoukaku = shoukaku;
    this.sessions = new Map();
  }

  get(guildId) {
    let state = this.sessions.get(guildId);
    if (!state) {
      state = { guildId, channelId: null, player: null, connecting: null, current: null, queue: [],
        manualPaused: false, aiPaused: false, volume: 60, advancing: false };
      this.sessions.set(guildId, state);
    }
    return state;
  }

  async connect(guild, channel) {
    const state = this.get(guild.id);
    if (state.connecting) await state.connecting;
    if (state.player && state.channelId === channel.id) return state;
    if (state.player && state.channelId !== channel.id) {
      throw new Error("Sara Music Bot is already active in another voice channel.");
    }
    state.connecting = (async () => {
      const player = await this.shoukaku.joinVoiceChannel({
        guildId: guild.id, channelId: channel.id, shardId: guild.shardId ?? 0, deaf: true, mute: false
      });
      state.player = player;
      state.channelId = channel.id;
      player.on("end", event => {
        if (event?.reason === "finished" || event?.reason === "loadFailed") {
          void this.advance(guild.id, event?.track?.encoded);
        }
      });
      player.on("exception", event => { void this.advance(guild.id, event?.track?.encoded); });
      player.on("stuck", event => { void this.advance(guild.id, event?.track?.encoded); });
    })();
    try { await state.connecting; }
    finally { state.connecting = null; }
    return state;
  }

  async resolve(query) {
    if (!isAllowedMusicInput(query)) throw new Error("Only search terms or supported SoundCloud/Bandcamp HTTPS links are allowed.");
    const node = this.shoukaku.getIdealNode();
    if (!node) throw new Error("Lavalink node is not connected.");
    const identifier = /^https:\/\//i.test(query.trim()) ? query.trim() : SEARCH_PREFIX + query.trim();
    const result = await node.rest.resolve(identifier);
    const tracks = result?.tracks ?? [];
    if (!tracks.length) throw new Error("No playable tracks found. The configured Lavalink server currently enables SoundCloud and Bandcamp.");
    return tracks;
  }

  async play(guild, channel, query, requestedBy) {
    const state = await this.connect(guild, channel);
    const tracks = await this.resolve(query);
    const available = Math.max(0, QUEUE_LIMIT - state.queue.length);
    const accepted = tracks.slice(0, Math.min(available + (state.current ? 0 : 1), 10));
    if (!accepted.length) throw new Error("The music queue is full (maximum 50 tracks).");
    if (!state.current) {
      const first = accepted.shift();
      await state.player.playTrack({ track: { encoded: first.encoded } });
      state.current = first;
      state.manualPaused = false;
      state.aiPaused = false;
    }
    for (const track of accepted) state.queue.push({ ...track, requestedBy });
    return { current: state.current, queued: accepted.length, queueLength: state.queue.length };
  }

  async advance(guildId, endedEncoded) {
    const state = this.sessions.get(guildId);
    if (!state || state.advancing) return;
    if (endedEncoded && state.current?.encoded !== endedEncoded) return;
    state.advancing = true;
    try {
      const next = state.queue.shift() ?? null;
      if (next && state.player) {
        await state.player.playTrack({ track: { encoded: next.encoded } });
        state.current = next;
        state.manualPaused = false;
        state.aiPaused = false;
      } else {
        state.current = null;
        if (state.player) await this.shoukaku.leaveVoiceChannel(guildId).catch(() => {});
        this.sessions.delete(guildId);
      }
    } catch (error) {
      state.current = null;
      console.warn("Music queue advance failed:", error.message);
    } finally { state.advancing = false; }
  }

  async pause(guildId, byWake = false) {
    const state = this.sessions.get(guildId);
    if (!state?.player || !state.current) return { paused: false, reason: "no_player" };
    if (byWake && state.manualPaused) return { paused: false, reason: "manual_pause" };
    if (state.player.paused) return { paused: false, reason: "already_paused" };
    await state.player.setPaused(true);
    if (byWake) state.aiPaused = true;
    else state.manualPaused = true;
    return { paused: true, reason: byWake ? "wake_paused" : "manual_paused" };
  }

  async resume(guildId) {
    const state = this.sessions.get(guildId);
    if (!state?.player || !state.current) return false;
    await state.player.setPaused(false);
    state.manualPaused = false;
    state.aiPaused = false;
    return true;
  }

  async skip(guildId) {
    const state = this.sessions.get(guildId);
    if (!state?.player || !state.current) return false;
    const next = state.queue.shift() ?? null;
    if (next) {
      await state.player.playTrack({ track: { encoded: next.encoded } });
      state.current = next;
      state.manualPaused = false;
      state.aiPaused = false;
    } else {
      state.current = null;
      await this.shoukaku.leaveVoiceChannel(guildId).catch(() => {});
      this.sessions.delete(guildId);
    }
    return true;
  }

  async stop(guildId) {
    const state = this.sessions.get(guildId);
    if (!state) return false;
    state.queue.length = 0;
    state.current = null;
    state.manualPaused = false;
    state.aiPaused = false;
    if (state.player) await this.shoukaku.leaveVoiceChannel(guildId).catch(() => {});
    this.sessions.delete(guildId);
    return true;
  }

  async setVolume(guildId, value) {
    const state = this.sessions.get(guildId);
    if (!state?.player) throw new Error("No active music player.");
    if (!Number.isInteger(value) || value < 0 || value > 100) throw new RangeError("Volume must be 0-100.");
    await state.player.setGlobalVolume(value * 10);
    state.volume = value;
    return value;
  }

  async pauseForWake(guildId) { return this.pause(guildId, true); }

  snapshot(guildId) {
    const state = this.sessions.get(guildId);
    if (!state) return null;
    return { current: state.current?.info ?? null, queue: state.queue.map(track => track.info),
      paused: !!state.player?.paused, manualPaused: state.manualPaused, volume: state.volume,
      position: state.player?.position ?? 0, channelId: state.channelId };
  }
}
export const MUSIC_QUEUE_LIMIT = QUEUE_LIMIT;
