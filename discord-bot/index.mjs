import { isDiscordStatusQuestion, discordStatusReply } from "./discord-status.mjs";
import { isMinecraftStatusQuestion, minecraftStatusReply } from "./minecraft-status.mjs";
import { config } from "dotenv";
import { fileURLToPath } from "node:url";
import { readFile, writeFile, rename } from "node:fs/promises";
import { MIYU_TEXT_INSTRUCTION } from "./knowledge.mjs";
import { createLogger } from "./logger.mjs";

config({ path: fileURLToPath(new URL("./.env", import.meta.url)) });
import { ApplicationCommandOptionType, Client, Events, GatewayIntentBits, PermissionFlagsBits } from "discord.js";

const { DISCORD_TOKEN, DISCORD_CHANNEL_ID, DISCORD_LOG_CHANNEL_ID } = process.env;
const { GEMINI_API_KEY, OPENAI_API_KEY } = process.env;
if (!DISCORD_TOKEN || !/^\d{17,20}$/.test(DISCORD_CHANNEL_ID ?? "")) {
  throw new Error("Set DISCORD_TOKEN and DISCORD_CHANNEL_ID.");
}
if (!GEMINI_API_KEY && !OPENAI_API_KEY) throw new Error("Set GEMINI_API_KEY or OPENAI_API_KEY in hosting environment variables.");
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4.1-mini";
const PROVIDER_FILE = process.env.AI_PROVIDER_SETTINGS_FILE || "./ai-provider-settings.json";
const providerByGuild = new Map();
try { const saved = JSON.parse(await readFile(PROVIDER_FILE, "utf8")); for (const [id, p] of Object.entries(saved)) if (["gemini-primary","gemini-secondary","openai"].includes(p)) providerByGuild.set(id,p); } catch (e) { if (e.code !== "ENOENT") console.warn("AI settings load failed."); }
async function saveProviders(){const t=PROVIDER_FILE+".tmp";await writeFile(t,JSON.stringify(Object.fromEntries(providerByGuild)),{mode:0o600});await rename(t,PROVIDER_FILE);}
function availableProviders(){return [...(GEMINI_API_KEY?[{id:"gemini-primary",label:"Gemini Primary"}]:[]),...(process.env.GEMINI_API_KEY_2?[{id:"gemini-secondary",label:"Gemini Secondary"}]:[]),...(OPENAI_API_KEY?[{id:"openai",label:"OpenAI"}]:[])];}
function selectedProviderForGuild(g){const a=availableProviders(),saved=providerByGuild.get(g);return a.some(p=>p.id===saved)?saved:(a[0]?.id||"gemini-primary");}
function providerPanel(g){const a=availableProviders(),s=selectedProviderForGuild(g);return {content:"**Sara AI Provider Settings**\nChoose the provider for this server.\nCurrent: **"+(a.find(x=>x.id===s)?.label||"Gemini Primary")+"**",components:a.map(x=>({type:1,components:[{type:2,style:x.id===s?3:2,label:x.label,custom_id:"ai-provider:"+x.id}]})),allowedMentions:{parse:[]}};}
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
    getProvider: selectedProviderForGuild,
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

// Moderation runs independently of the optional voice module.
let clearGuildId;
const clearingChannels = new Set();
const clearPermissions = [PermissionFlagsBits.ManageMessages, PermissionFlagsBits.ReadMessageHistory];

async function registerClearCommand() {
  try {
    const channel = await client.channels.fetch(DISCORD_CHANNEL_ID);
    if (!channel?.guildId) throw new Error("Configured text channel is not in a guild");
    clearGuildId = channel.guildId;
    await client.application.commands.create({ name: "setkey", description: "Choose the AI provider for this server", defaultMemberPermissions: PermissionFlagsBits.ManageGuild }, clearGuildId);
    await client.application.commands.create({
      name: "clear",
      description: "Delete the most recent messages in this channel",
      defaultMemberPermissions: PermissionFlagsBits.ManageMessages,
      options: [{
        name: "amount",
        description: "Number of messages to delete (1-100)",
        type: ApplicationCommandOptionType.Integer,
        required: true,
        minValue: 1,
        maxValue: 100,
      }],
    }, clearGuildId);
    console.log("Miyu /clear command registered");
  } catch (error) {
    console.warn("Miyu /clear registration failed:", error.message);
  }
}
client.once(Events.ClientReady, registerClearCommand);

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isButton() && interaction.customId.startsWith("ai-provider:")) { if (!interaction.inGuild() || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) { await interaction.reply({content:"Manage Server permission required.",ephemeral:true}); return; } const id=interaction.customId.slice("ai-provider:".length); if(!availableProviders().some(p=>p.id===id)){await interaction.reply({content:"Provider not configured.",ephemeral:true});return;} providerByGuild.set(interaction.guildId,id); try{await saveProviders();}catch{await interaction.reply({content:"Could not save provider setting.",ephemeral:true});return;} await interaction.update(providerPanel(interaction.guildId)); return; }
  if (interaction.isChatInputCommand() && interaction.commandName === "setkey") { if(!interaction.inGuild() || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)){await interaction.reply({content:"Manage Server permission required.",ephemeral:true});return;} await interaction.reply({...providerPanel(interaction.guildId),ephemeral:true}); return; }
  if (!interaction.isChatInputCommand() || interaction.commandName !== "clear") return;
  let locked = false;
  let deleted = 0;
  try {
    if (!interaction.inGuild() || interaction.guildId !== clearGuildId ||
        !interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
      await interaction.reply({ content: "You need Manage Messages permission to use /clear.", flags: 64 });
      return;
    }
    const amount = interaction.options.getInteger("amount", true);
    const channel = interaction.channel;
    if (!Number.isInteger(amount) || amount < 1 || amount > 100) {
      await interaction.reply({ content: "Choose a number from 1 to 100.", flags: 64 });
      return;
    }
    if (!channel?.messages?.fetch || typeof channel.bulkDelete !== "function") {
      await interaction.reply({ content: "This channel does not support /clear.", flags: 64 });
      return;
    }
    if (!interaction.appPermissions?.has(clearPermissions)) {
      await interaction.reply({ content: "Miyu needs Manage Messages and Read Message History permissions in this channel.", flags: 64 });
      return;
    }
    if (clearingChannels.has(channel.id)) {
      await interaction.reply({ content: "A clear command is already running in this channel.", flags: 64 });
      return;
    }
    clearingChannels.add(channel.id);
    locked = true;
    await interaction.deferReply({ flags: 64 });
    // Fetch only the requested messages from before the command, never newer ones.
    const messages = await channel.messages.fetch({ limit: amount, before: interaction.id, cache: false });
    // Discord only supports bulk deletion for messages younger than 14 days.
    const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
    const recent = messages.filter(message => message.createdTimestamp > cutoff + 60000);
    const removed = recent.size ? await channel.bulkDelete(recent, true) : new Map();
    deleted += removed.size;
    // Older messages (and any filtered out by bulkDelete) can be deleted individually.
    for (const message of messages.values()) {
      if (removed.has(message.id)) continue;
      try {
        await message.delete();
        deleted++;
      } catch (error) {
        if (Number(error.code) === 10008) continue; // Already removed elsewhere.
        throw error;
      }
    }
    await interaction.editReply(`Deleted ${deleted} of ${amount} requested messages in this channel.`);
  } catch (error) {
    console.warn("Miyu /clear failed:", error.message);
    const content = `Clear stopped. ${deleted} message(s) deleted. Check Miyu's channel permissions and try again if needed.`;
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(content).catch(() => {});
    } else {
      await interaction.reply({ content, flags: 64 }).catch(() => {});
    }
  } finally {
    if (locked) clearingChannels.delete(interaction.channelId);
  }
});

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
    const selectedProvider=message.guildId?selectedProviderForGuild(message.guildId):(GEMINI_API_KEY?"gemini-primary":"openai"); let reply;
    if(selectedProvider==="openai"){if(!OPENAI_API_KEY)throw new Error("OPENAI_API_KEY missing.");const response=await fetch("https://api.openai.com/v1/responses",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+OPENAI_API_KEY},body:JSON.stringify({model:OPENAI_MODEL,instructions:MIYU_TEXT_INSTRUCTION,input:contents.map(x=>({role:x.role==="model"?"assistant":"user",content:x.parts.map(p=>p.text).join("")})),max_output_tokens:1024}),signal:AbortSignal.timeout(45000)});if(!response.ok)throw new Error("OpenAI API status "+response.status+": "+(await response.text()).slice(0,300));const data=await response.json();reply=(data.output||[]).flatMap(x=>x.content||[]).filter(x=>x.type==="output_text").map(x=>x.text||"").join("");}else{const key=selectedProvider==="gemini-secondary"?process.env.GEMINI_API_KEY_2:GEMINI_API_KEY;if(!key)throw new Error("Selected Gemini key missing.");const response=await fetch(geminiUrl,{method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":key},body:JSON.stringify({contents,systemInstruction:{parts:[{text:MIYU_TEXT_INSTRUCTION}]},generationConfig:{maxOutputTokens:1024,temperature:0.7}}),signal:AbortSignal.timeout(45000)});if(!response.ok)throw new Error("Gemini API status "+response.status+": "+(await response.text()).slice(0,300));const data=await response.json();reply=(data.candidates?.[0]?.content?.parts??[]).map(p=>p.text??"").join("");}
    if (!reply.trim()) throw new Error("Empty AI reply.");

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

// Optional music service health check; never blocks login or AI voice.
if (process.env.MUSIC_ENABLED === "true") {
  void import("./lavalink.mjs")
    .then(({ probeLavalink }) => probeLavalink())
    .then(status => console.log("Sara Lavalink connection ready:", status.version))
    .catch(error => {
      const message = String(error?.message || "");
      const code = String(error?.cause?.code || error?.code || "");
      const safeCodes = ["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_TLS_CERT_ALTNAME_INVALID"];
      const reason = /^Lavalink HTTP [0-9]{3}$/.test(message) ? message
        : message === "Invalid Lavalink configuration" ? message
        : error?.name === "TimeoutError" ? "Connection timeout"
        : safeCodes.includes(code) ? code
        : "Connection or response error";
      console.warn("Sara Lavalink unavailable; AI remains enabled. Reason:", reason);
    });
}

await client.login(DISCORD_TOKEN);
