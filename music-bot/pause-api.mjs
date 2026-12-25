import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";

function sameSecret(a, b) {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

export function startPauseApi({ manager, token, port = 0, host = "0.0.0.0" }) {
  if (!token || token.length < 32) throw new Error("PAUSE_API_TOKEN must contain at least 32 characters.");
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200).end(JSON.stringify({ ok: true, service: "sara-music-pause" }));
      return;
    }
    if (req.method !== "POST" || req.url !== "/internal/pause") {
      res.writeHead(404).end(JSON.stringify({ error: "not_found" }));
      return;
    }
    if (req.headers["x-forwarded-proto"] !== "https") {
      res.writeHead(403).end(JSON.stringify({ error: "https_required" }));
      return;
    }
    const auth = req.headers.authorization ?? "";
    if (!sameSecret(auth.startsWith("Bearer ") ? auth.slice(7) : "", token)) {
      res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 2048) { res.writeHead(413).end(JSON.stringify({ error: "payload_too_large" })); return; }
    }
    let payload;
    try { payload = JSON.parse(body || "{}"); } catch {
      res.writeHead(400).end(JSON.stringify({ error: "invalid_json" })); return;
    }
    if (typeof payload.guildId !== "string" || !/^\d{17,20}$/.test(payload.guildId)) {
      res.writeHead(400).end(JSON.stringify({ error: "invalid_guild_id" })); return;
    }
    try {
      const result = await manager.pauseForWake(payload.guildId);
      res.writeHead(200).end(JSON.stringify(result));
    } catch {
      res.writeHead(503).end(JSON.stringify({ error: "music_unavailable" }));
    }
  });
  server.listen(port, host);
  return server;
}
