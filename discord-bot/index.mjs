import { isDiscordStatusQuestion, discordStatusReply } from "./discord-status.mjs";
import { isMinecraftStatusQuestion, minecraftStatusReply } from "./minecraft-status.mjs";
import { config } from "dotenv";
import { fileURLToPath } from "node:url";
import { MIYU_TEXT_INSTRUCTION } from "./knowledge.mjs";
import { createLogger } from "./logger.mjs";

config({ path: fileURLToPath(new URL("./.env", import.meta.url)) });
import { Client, Events, GatewayIntentBits } from "discord.js";

const { DISCORD_TOKEN, DISCORD_CHANNEL_ID, DISCORD_LOG_CHANNEL_ID } = process.env;
const { GEMINI_API_KEY } = process.env;
if (!DISCORD_TOKEN || !/^\d{17,20}$/.test(DISCORD_CHANNEL_ID ?? "")) {
  throw new Error("Set DISCORD_TOKEN and DISCORD_CHANNEL_ID.");
}
if (!GEMINI_API_KEY) throw new Error("Set GEMINI_API_KEY in .env or hosting environment variables.");
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`;

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMembers],
  allowedMentions: { parse: [], repliedUser: false },
});
const logger = createLogger(client, {
  textChannelId: DISCORD_CHANNEL_ID,
  logChannelId: DISCORD_LOG_CHANNEL_ID,
});
let voice;
let voiceUnavailable = false;
try {
  const { installVoice } = await import("./voice.mjs");
  voice = installVoice(client, {
    apiKey: GEMINI_API_KEY,
    textChannelId: DISCORD_CHANNEL_ID,
    logger,
    liveModel: process.env.GEMINI_LIVE_MODEL || "gemini-live-1",
  });
} catch (error) {
  voiceUnavailable = true;
  console.warn("Miyu voice unavailable; text chat remains enabled:", error.message);
}
const conversations = new Map();
const pending = new Set();

function chunks(text) {
  const parts = [];
  while (text.length > 1900) {
    let end = text.lastIndexOf("\n", 1900);
    if (end < 950) end = 1900;
    if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    parts.push(text.slice(0, end));
    text = text.slice(end);
  }
  if (text.trim()) parts.push(text);
  return parts;
}

client.once(Events.ClientReady, (bot) => {
  console.log(`Miyu is online as ${bot.user.tag}`);
  void logger.info("Miyu online", "Text chat is enabled.");
  if (voiceUnavailable) void logger.warn("Voice module unavailable", "Text chat remains enabled.");
});
client.on(Events.Error, () => { void logger.error("Discord client error"); });
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || message.webhookId) return;
  if (voice && await voice.onMessage(message)) return;
  if (message.channelId !== DISCORD_CHANNEL_ID) return;
  const text = message.content.trim();
  if (!text) return;

  const userId = message.author.id;
  if (text.length > 1500 || pending.has(userId) || pending.size >= 10) {
    const notice = text.length > 1500
      ? "മെസേജ് 1500 അക്ഷരത്തിനുള്ളിൽ അയയ്ക്കൂ."
      : "ഒരു നിമിഷം കഴിഞ്ഞ് വീണ്ടും അയയ്ക്കൂ.";
    await message.reply(notice).catch(console.error);
    return;
  }

  pending.add(userId);
  try {
    const history = conversations.get(userId) ?? [];
    await message.channel.sendTyping().catch(() => {});
    if (isDiscordStatusQuestion(text) && !isMinecraftStatusQuestion(text)) {
      await message.reply(await discordStatusReply(text, message.guild, message.author.id));
      return;
    }
    if (isMinecraftStatusQuestion(text)) {
      await message.reply(await minecraftStatusReply());
      return;
    }
    const contents = [...history.map((item) => ({
      role: item.role === "model" ? "model" : "user",
      parts: [{ text: item.text }],
    })), { role: "user", parts: [{ text }] }];
    const response = await fetch(geminiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
      body: JSON.stringify({
        contents,
        systemInstruction: { parts: [{ text: MIYU_TEXT_INSTRUCTION }] },
        generationConfig: { maxOutputTokens: 1024, temperature: 0.7 },
      }),
      signal: AbortSignal.timeout(45000),
    });
    if (!response.ok) {
      const details = await response.text();
      throw new Error(`Gemini API status ${response.status}: ${details.slice(0, 300)}`);
    }
    const data = await response.json();
    const reply = (data.candidates?.[0]?.content?.parts ?? []).map((part) => part.text ?? "").join("");
    if (!reply.trim()) throw new Error("Empty Gemini reply.");

    const [first, ...rest] = chunks(reply.trim());
    await message.reply(first);
    for (const part of rest) await message.channel.send(part);

    conversations.delete(userId);
    conversations.set(userId, [...history, { role: "user", text }, {
      role: "model", text: reply.slice(0, 1500),
    }].slice(-6));
    if (conversations.size > 100) conversations.delete(conversations.keys().next().value);
  } catch (error) {
    console.error("Miyu request failed:", error.message);
    const status = String(error.message).match(/Gemini API status (\d{3}):/)?.[1];
    void logger.error("Text reply failed", status ? "Gemini HTTP " + status : "See hosting console for details.");
    await message.reply("ഇപ്പോൾ Miyu-വിൽ നിന്ന് മറുപടി കിട്ടിയില്ല. കുറച്ച് കഴിഞ്ഞ് വീണ്ടും ശ്രമിക്കൂ.")
      .catch(console.error);
  } finally {
    pending.delete(userId);
  }
});

await client.login(DISCORD_TOKEN);
