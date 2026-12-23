import { test } from "node:test";
import assert from "node:assert/strict";
import { openLiveAttempt, isIdleLiveClose } from "./voice-live-session.mjs";

test("idle closure is distinguished from quota and normal closures",()=>{
  assert.equal(isIdleLiveClose({code:1008,reason:"Session closed due to client inactivity."}),true);
  assert.equal(isIdleLiveClose({code:1008,reason:"Quota exceeded"}),false);
  assert.equal(isIdleLiveClose({code:1000,reason:"idle"}),false);
});

test("connection deadline closes the late session and ignores its callbacks",async()=>{
  let callbacks, closed=0, messages=0, failures=0;
  let resolve;
  const connecting=openLiveAttempt({open:hooks=>{callbacks=hooks;return new Promise(r=>{resolve=r;});},timeoutMs:10,current:()=>true,onMessage:()=>messages++,onFailure:()=>failures++});
  await assert.rejects(connecting,/timed out/);
  resolve({close:()=>closed++});
  await new Promise(r=>setImmediate(r));
  callbacks.onmessage({});
  callbacks.onclose({code:1008});
  assert.equal(closed,1);
  assert.equal(messages,0);
  assert.equal(failures,0);
});

test("pre-connection close rejects immediately rather than waiting for timeout",async()=>{
  let resolve, callbacks, closed=0;
  const connection=openLiveAttempt({open:hooks=>{callbacks=hooks;return new Promise(r=>{resolve=r;});},current:()=>true,onMessage:()=>{},onFailure:()=>{}});
  await new Promise(r=>setImmediate(r));
  const error={code:1011,reason:"quota"};
  callbacks.onclose(error);
  await assert.rejects(connection,value=>value===error);
  resolve({close:()=>closed++});
  await new Promise(r=>setImmediate(r));
  assert.equal(closed,1);
});

test("a replaced connection cannot forward events to the new session",async()=>{
  let current=true, messages=0, failures=0, callbacks;
  const session={close(){}};
  const live=await openLiveAttempt({open:async hooks=>{callbacks=hooks;return session;},current:()=>current,onMessage:()=>messages++,onFailure:()=>failures++});
  assert.equal(live,session);
  callbacks.onmessage({});
  callbacks.onclose({code:1008});
  current=false;
  callbacks.onclose({code:1008});callbacks.onmessage({});
  assert.equal(messages,1);assert.equal(failures,1);
});
