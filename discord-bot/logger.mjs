// Only operational events enter the Discord log channel. Never pass message
// content, audio, raw errors, secrets, API replies, or user identifiers here.
export function createLogger(client, { textChannelId, logChannelId }) {
  let queue = Promise.resolve();
  let queued = 0;
  let warned = false;
  const warnOnce = () => {
    if (warned) return;
    warned = true;
    console.warn("Miyu Discord logs disabled/unavailable. Set a separate private DISCORD_LOG_CHANNEL_ID with bot access.");
  };
  async function destination() {
    if (!/^\d{17,20}$/.test(logChannelId ?? "") || logChannelId === textChannelId) {
      warnOnce();
      return;
    }
    const chat = await client.channels.fetch(textChannelId);
    const logs = await client.channels.fetch(logChannelId);
    // Discord guild text channel (type 0), in the same server, hidden from @everyone.
    if (!chat?.guildId || logs?.guildId !== chat.guildId || logs.type !== 0 ||
        typeof logs.send !== "function" ||
        logs.permissionsFor(logs.guild.roles.everyone)?.has("ViewChannel") !== false ||
        !logs.guild.members.me ||
        !logs.permissionsFor(logs.guild.members.me)?.has(["ViewChannel", "SendMessages"])) {
      warnOnce();
      return;
    }
    return logs;
  }
  function emit(level, event, detail = "") {
    // Prevent a busy or unavailable log channel from growing memory indefinitely.
    if (queued >= 50) return Promise.resolve();
    queued++;
    queue = queue.then(async () => {
      try {
        const channel = await destination();
        if (!channel) return;
        const icons = { INFO: "🟢", WARN: "🟡", ERROR: "🔴" };
        await channel.send({
          content: `${icons[level] ?? "•"} **${level} · ${event}**\n<t:${Math.floor(Date.now() / 1000)}:F>${detail ? "\n" + detail : ""}`.slice(0, 1900),
          allowedMentions: { parse: [] },
        });
        warned = false;
      } catch {
        warnOnce();
      } finally {
        queued--;
      }
    });
    return queue;
  }
  return {
    info: (event, detail) => emit("INFO", event, detail),
    warn: (event, detail) => emit("WARN", event, detail),
    error: (event, detail) => emit("ERROR", event, detail),
  };
}
