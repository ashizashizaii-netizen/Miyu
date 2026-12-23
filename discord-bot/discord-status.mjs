import { PermissionFlagsBits } from "discord.js";
const GUILD_ID = "1435296033801240719";
const norm = s => String(s ?? "").normalize("NFKC").toLowerCase();
export function isDiscordStatusQuestion(text) {
  const t = norm(text);
  return /(?:\b(?:vc|voice channel|members?|roles?|discord)\b|വോയിസ്|വോയ്സ്|മെമ്പ|അംഗങ്ങൾ|റോൾ|ഡിസ്കോർഡ്)/iu.test(t) && /(?:\?|ആര|എത്ര|ഏത|എന്ത|പേര്|പേര|ഉണ്ട|പറ|\b(?:who|how many|what|which|list|show|role|roles)\b)/iu.test(t);
}
export async function discordStatusReply(text, guild, requesterId) {
  if (!guild || guild.id !== GUILD_ID) return "ഈ സെർവറിലെ വിവരങ്ങൾ ലഭ്യമല്ല.";
  try {
    const requester = await guild.members.fetch(requesterId);
    const visible = ch => ch && ch.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) && ch.permissionsFor(requester)?.has(PermissionFlagsBits.ViewChannel);
    const t = norm(text);
    if (/(?:\b(?:vc|voice channel)\b|വോയിസ്|വോയ്സ്)/iu.test(t)) {
      const channels = guild.channels.cache.filter(ch => ch.isVoiceBased() && visible(ch));
      const lines = [...channels.values()].filter(ch => ch.members.size).map(ch => ch.name + ": " + [...ch.members.values()].map(m => m.displayName).join(", "));
      return lines.length ? lines.join("\n").slice(0, 1400) : "പൊതുവായി കാണാവുന്ന VC-കളിൽ ഇപ്പോൾ ആരുമില്ല.";
    }
    if (/(?:\broles?\b|റോൾ)/iu.test(t)) {
      const members = await guild.members.fetch({ time: 10000 });
      const matches = [...members.values()].filter(m => [m.displayName, m.user.username].some(n => n && norm(n).length >= 2 && t.includes(norm(n))));
      if (matches.length !== 1) return "ആരുടെ Discord Role ആണ് അറിയേണ്ടത്? കൃത്യമായ പേര് പറയൂ.";
      const m = matches[0];
      const roles = m.roles.cache.filter(r => r.id !== guild.id && !r.managed).map(r => r.name);
      return m.displayName + ": " + (roles.join(", ") || "പ്രത്യേക Role ഇല്ല.");
    }
    if (/(?:എത്ര|how many|count)/iu.test(t)) return "സെർവറിൽ ആകെ " + guild.memberCount + " അംഗങ്ങളുണ്ട്.";
    const members = await guild.members.fetch({ time: 10000 });
    const names = [...members.values()].map(m => m.displayName);
    return "അംഗങ്ങൾ: " + names.slice(0, 40).join(", ").slice(0, 1400) + (names.length > 40 ? " (ആദ്യ 40 പേർ മാത്രം)" : "");
  } catch { return "Discord വിവരങ്ങൾ ഇപ്പോൾ പരിശോധിക്കാൻ കഴിഞ്ഞില്ല."; }
}
