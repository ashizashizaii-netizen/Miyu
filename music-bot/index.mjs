import "dotenv/config";
import { Client, Events, GatewayIntentBits, SlashCommandBuilder } from "discord.js";
import { Shoukaku, Connectors } from "shoukaku";
import { MusicManager } from "./music-manager.mjs";
import { startPauseApi } from "./pause-api.mjs";

const env = process.env;
if (env.MUSIC_ENABLED !== "true") {
  console.log("Sara Music Bot disabled by MUSIC_ENABLED.");
  process.exit(0);
}
const required = ["DISCORD_TOKEN_MUSIC", "MUSIC_CLIENT_ID", "LAVALINK_HOST", "LAVALINK_PASSWORD", "PAUSE_API_TOKEN"];
const missing = required.filter(key => !env[key]?.trim());
if (missing.length) throw new Error("Missing required environment variables: " + missing.join(", "));
if (env.LAVALINK_SECURE !== "true") throw new Error("Refusing insecure Lavalink transport. Set LAVALINK_SECURE=true.");
const port = Number(env.LAVALINK_PORT || 443);
if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-zA-Z0-9.-]+$/.test(env.LAVALINK_HOST)) {
  throw new Error("Invalid Lavalink host or port.");
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  allowedMentions: { parse: [], repliedUser: false }
});
const shoukaku = new Shoukaku(new Connectors.DiscordJS(client), [{
  name: "Sara-Lavalink", url: env.LAVALINK_HOST + ":" + port, auth: env.LAVALINK_PASSWORD, secure: true
}], {
  resume: true, resumeTimeout: 60, reconnectTries: 10, reconnectInterval: 5,
  restTimeout: 15, voiceConnectionTimeout: 20
});
shoukaku.on("error", (_name, error) => console.warn("Lavalink client error:", error?.message ?? "unknown"));
shoukaku.on("ready", (name, node) => console.log("Lavalink node ready:", name, node?.version?.semver ?? ""));
shoukaku.on("close", (name, code) => console.warn("Lavalink node closed:", name, code));
const manager = new MusicManager({ shoukaku });

const commands = [
  new SlashCommandBuilder().setName("play").setDescription("Play a SoundCloud search or supported link")
    .addStringOption(o => o.setName("query").setDescription("Song title or supported HTTPS link").setRequired(true).setMaxLength(300)),
  new SlashCommandBuilder().setName("pause").setDescription("Pause music"),
  new SlashCommandBuilder().setName("resume").setDescription("Resume music"),
  new SlashCommandBuilder().setName("skip").setDescription("Skip the current track"),
  new SlashCommandBuilder().setName("stop").setDescription("Stop music and clear the queue"),
  new SlashCommandBuilder().setName("queue").setDescription("Show the music queue"),
  new SlashCommandBuilder().setName("volume").setDescription("Set music volume from 0 to 100")
    .addIntegerOption(o => o.setName("value").setDescription("Volume percentage").setRequired(true).setMinValue(0).setMaxValue(100)),
  new SlashCommandBuilder().setName("nowplaying").setDescription("Show the current track")
].map(command => command.toJSON());

client.once(Events.ClientReady, async bot => {
  if (bot.application.id !== env.MUSIC_CLIENT_ID) {
    console.error("MUSIC_CLIENT_ID does not match the logged-in Music Bot application. Commands were not registered.");
    process.exit(1);
  }
  console.log("Sara Music Bot online as", bot.user.tag);
  for (const guild of bot.guilds.cache.values()) {
    try { await guild.commands.set(commands); console.log("Music commands registered in guild", guild.id); }
    catch (error) { console.warn("Command registration failed for guild", guild.id, error.message); }
  }
});

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "LIVE";
  const total = Math.floor(ms / 1000);
  return String(Math.floor(total / 3600)).padStart(2, "0") + ":" +
    String(Math.floor((total % 3600) / 60)).padStart(2, "0") + ":" + String(total % 60).padStart(2, "0");
}

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isChatInputCommand() || !commands.some(command => command.name === interaction.commandName)) return;
  if (!interaction.inGuild()) {
    await interaction.reply({ content: "Use this command inside a server.", ephemeral: true });
    return;
  }
  await interaction.deferReply({ ephemeral: true }).catch(() => {});
  try {
    const guild = interaction.guild;
    const name = interaction.commandName;
    const member = await guild.members.fetch(interaction.user.id);
    const snapshot = manager.snapshot(guild.id);
    if (name === "play") {
      const channel = member.voice.channel;
      if (!channel || !channel.isVoiceBased() || channel.isStage()) throw new Error("Join a normal voice channel first.");
      if (snapshot?.channelId && snapshot.channelId !== channel.id) throw new Error("Sara Music Bot is already active in another voice channel.");
      const result = await manager.play(guild, channel, interaction.options.getString("query", true), interaction.user.id);
      await interaction.editReply(result.queued
        ? "Added " + result.queued + " track(s) to the queue. Queue length: " + result.queueLength + "."
        : "Now playing: **" + (result.current?.info?.title ?? "Unknown track") + "**");
      return;
    }
    if (snapshot?.channelId && member.voice.channelId !== snapshot.channelId) {
      throw new Error("Join the same voice channel as Sara Music Bot to control playback.");
    }
    if (name === "pause") {
      const result = await manager.pause(guild.id);
      await interaction.editReply(result.paused ? "Music paused." : "Nothing is playing or music is already paused.");
      return;
    }
    if (name === "resume") {
      await interaction.editReply(await manager.resume(guild.id) ? "Music resumed." : "There is no paused track.");
      return;
    }
    if (name === "skip") {
      await interaction.editReply(await manager.skip(guild.id) ? "Skipped the current track." : "Nothing is playing.");
      return;
    }
    if (name === "stop") {
      await interaction.editReply(await manager.stop(guild.id) ? "Music stopped and queue cleared." : "No music player is active.");
      return;
    }
    if (name === "queue") {
      if (!snapshot) { await interaction.editReply("The queue is empty."); return; }
      const lines = snapshot.queue.slice(0, 15).map((track, i) => (i + 1) + ". " + (track.title ?? "Unknown track"));
      await interaction.editReply("**Queue**\n" + (snapshot.current ? "Now: " + snapshot.current.title + "\n" : "") +
        (lines.length ? lines.join("\n") : "No upcoming tracks.") +
        (snapshot.queue.length > 15 ? "\n…and " + (snapshot.queue.length - 15) + " more." : ""));
      return;
    }
    if (name === "volume") {
      const value = interaction.options.getInteger("value", true);
      await manager.setVolume(guild.id, value);
      await interaction.editReply("Volume set to " + value + "%.");
      return;
    }
    if (name === "nowplaying") {
      if (!snapshot?.current) { await interaction.editReply("Nothing is playing."); return; }
      await interaction.editReply("**" + snapshot.current.title + "**\n" +
        formatDuration(snapshot.position) + " / " + formatDuration(snapshot.current.length) +
        "\nVolume: " + snapshot.volume + "%" + (snapshot.paused ? " (paused)" : ""));
    }
  } catch (error) {
    console.warn("Music command failed:", interaction.commandName, error?.message ?? "unknown");
    await interaction.editReply("Music command failed: " + String(error?.message ?? "Please try again.").slice(0, 250)).catch(() => {});
  }
});

const pauseServer = startPauseApi({ manager, token: env.PAUSE_API_TOKEN, port: Number(env.PORT || 25202) });
pauseServer.on("error", error => console.error("Pause API server error:", error.message));
client.on(Events.Error, error => console.warn("Discord client error:", error.message));
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
async function shutdown() {
  try { pauseServer.close(); } catch {}
  for (const guildId of [...manager.sessions.keys()]) await manager.stop(guildId).catch(() => {});
  shoukaku.removeAllListeners();
  client.destroy();
  process.exit(0);
}
await client.login(env.DISCORD_TOKEN_MUSIC);
