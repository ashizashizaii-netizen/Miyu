// Optional Lavalink connectivity probe. Does not take ownership of Discord voice.
export async function probeLavalink(env = process.env) {
  if (env.MUSIC_ENABLED !== "true") return { enabled: false };
  const host = env.LAVALINK_HOST;
  const port = Number(env.LAVALINK_PORT || 2333);
  const password = env.LAVALINK_PASSWORD;
  const invalid = [];
  if (!host || !/^[a-zA-Z0-9.-]+$/.test(host)) invalid.push("LAVALINK_HOST");
  if (!env.LAVALINK_PORT || !Number.isInteger(port) || port < 1 || port > 65535) invalid.push("LAVALINK_PORT");
  if (!password || !password.trim()) invalid.push("LAVALINK_PASSWORD");
  if (!["true", "false"].includes(env.LAVALINK_SECURE)) invalid.push("LAVALINK_SECURE");
  if (invalid.length) {
    console.warn("Sara Lavalink missing or invalid variables:", invalid.join(", "));
    throw new Error("Invalid Lavalink configuration");
  }
  const scheme = env.LAVALINK_SECURE === "true" ? "https" : "http";
  const response = await fetch(scheme + "://" + host + ":" + port + "/v4/info", {
    headers: { Authorization: password },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("Lavalink HTTP " + response.status);
  const info = await response.json();
  return { enabled: true, version: info.version?.semver || "unknown" };
}
