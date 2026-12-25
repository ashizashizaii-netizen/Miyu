import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { startPauseApi } from "./pause-api.mjs";

test("pause API requires HTTPS and bearer authentication", async t => {
  let calls = 0;
  const manager = { pauseForWake: async guildId => { calls++; return { paused: true, reason: "wake_paused", guildId }; } };
  const server = startPauseApi({ manager, token: "s".repeat(40), port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  const url = "http://127.0.0.1:" + address.port + "/internal/pause";
  const payload = JSON.stringify({ guildId: "12345678901234567" });
  const insecure = await fetch(url, { method: "POST", headers: { Authorization: "Bearer " + "s".repeat(40), "Content-Type": "application/json" }, body: payload });
  assert.equal(insecure.status, 403);
  const unauthorized = await fetch(url, { method: "POST", headers: { "X-Forwarded-Proto": "https", Authorization: "Bearer wrong", "Content-Type": "application/json" }, body: payload });
  assert.equal(unauthorized.status, 401);
  const ok = await fetch(url, { method: "POST", headers: { "X-Forwarded-Proto": "https", Authorization: "Bearer " + "s".repeat(40), "Content-Type": "application/json" }, body: payload });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).paused, true);
  assert.equal(calls, 1);
});
