import { test } from "node:test";
import assert from "node:assert/strict";
import { createLogger } from "./logger.mjs";

const chatId = "100000000000000001";
const logsId = "100000000000000002";
function setup({visible = false, guildId = "server", sendable = true, logId = logsId, fail = false} = {}) {
  const sent = [];
  const everyone = {};
  const me = {};
  const channel = {
    type: 0, guildId, guild: {roles:{everyone}, members:{me}},
    permissionsFor: role => ({has: () => role === everyone ? visible : sendable}),
    send: async data => { if (fail) throw Error("unavailable"); sent.push(data); }
  };
  const client = {channels: {fetch: async id => id === chatId ? {guildId: "server"} : channel}};
  return { logger: createLogger(client, {textChannelId: chatId, logChannelId: logId}), sent };
}
test("operational logs go to the private channel in order with mentions disabled", async () => {
  const {logger,sent} = setup();
  await Promise.all([logger.info("Miyu online"),logger.error("Voice failed","See hosting console.")]);
  assert.equal(sent.length, 2);
  assert.match(sent[0].content, /Miyu online/);
  assert.match(sent[1].content, /Voice failed/);
  assert.deepEqual(sent[0].allowedMentions,{parse:[]});
});
test("public, different-server, same-as-chat, missing and inaccessible destinations fail closed", async () => {
  for (const options of [{visible:true},{guildId:"other"},{logId:chatId},{logId:""},{sendable:false}]) {
    const {logger,sent} = setup(options);
    await logger.info("Miyu online");
    assert.equal(sent.length,0);
  }
});
test("delivery error never breaks the bot", async () => {
  const {logger,sent} = setup({fail:true});
  await logger.error("Voice failed");
  assert.equal(sent.length,0);
});
