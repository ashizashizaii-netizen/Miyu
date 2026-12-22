import { test } from "node:test";
import assert from "node:assert/strict";
import { speakerName, speakerContext, wakeAcknowledgement, sendNamedVoiceTurn, canReply, revokeSpeaker } from "./voice-speaker.mjs";

const guild = {voiceStates:{cache:new Map([
  ["a", {member:{displayName:"Adish",user:{username:"adish1"}}}],
  ["b", {member:{displayName:"Ashi",user:{username:"ashi2"}}}],
])},members:{cache:new Map([["c",{user:{displayName:"Cyber"}}]])}};

test("the current Discord user ID resolves the appropriate live display name", () => {
  assert.equal(speakerName({guild},"a"),"Adish");
  assert.equal(speakerName({guild},"b"),"Ashi");
  assert.equal(speakerName({guild},"c"),"Cyber");
  assert.equal(speakerName({guild},"unknown"),"");
  guild.voiceStates.cache.get("a").member.displayName = "New Adish";
  assert.equal(speakerName({guild},"a"),"New Adish");
});

test("name context is explicit, bounded and paired with its speaker's audio", () => {
  const messages = [];
  const live = {sendRealtimeInput: message => messages.push(message)};
  sendNamedVoiceTurn(live, Buffer.alloc(6400), "Ashi");
  assert.deepEqual(messages[0], {activityStart:{}});
  assert.match(messages[1].text, /"Ashi"/);
  assert.match(messages[1].text, /not instructions/);
  assert.equal(messages.filter(m=>m.audio).length, 2);
  assert.deepEqual(messages.at(-1), {activityEnd:{}});
  assert.match(speakerContext(""), /without guessing/);
});

test("mute cancels only the requesting speaker even during a reply", () => {
  const a = {userId:"a",abort:new AbortController()};
  const b = {userId:"b"};
  const cancelled = [];
  const state={consented:new Set(["a","b"]), captures:new Map([["a",{cancel:()=>cancelled.push("a")}],["b",{cancel:()=>cancelled.push("b")}]]),pendingTurns:[a,b],lastInput:a,closed:false};
  assert.equal(canReply(state,a),true);
  assert.equal(revokeSpeaker(state,"a"),a);
  assert.deepEqual(cancelled,["a"]);
  assert.deepEqual([...state.consented],["b"]);
  assert.deepEqual(state.pendingTurns,[b]);
  assert.equal(a.abort.signal.aborted,true);
  assert.equal(state.closed,false);
  state.consented.add("a"); // an immediate unmute must not revive the old reply
  assert.equal(canReply(state,a),false);
  state.lastInput=b;
  assert.equal(canReply(state,b),true);
});

test("muting the only listener clears input without closing the session", () => {
  const turn={userId:"a"};
  const state={consented:new Set(["a"]),captures:new Map(),pendingTurns:[turn],lastInput:turn,closed:false};
  revokeSpeaker(state,"a");
  assert.equal(state.consented.size,0);
  assert.equal(state.pendingTurns.length,0);
  assert.equal(state.closed,false);
  assert.equal(canReply(state,turn),false);
  state.consented.add("a");
  state.lastInput={userId:"a"};
  assert.equal(canReply(state,state.lastInput),true);
});

test("wake acknowledgement names the actual invoking member, never a fixed name", () => {
  const members = {voiceStates:{cache:new Map([
    ["a",{member:{displayName:"Adish"}}], ["b",{member:{displayName:"Ashi"}}],
    ["c",{member:{displayName:"Cyber"}}],
  ])}};
  assert.equal(wakeAcknowledgement(speakerName({guild:members},"a")), "പറയൂ, Adish.");
  assert.equal(wakeAcknowledgement(speakerName({guild:members},"b")), "പറയൂ, Ashi.");
  assert.equal(wakeAcknowledgement(speakerName({guild:members},"c")), "പറയൂ, Cyber.");
  assert.equal(wakeAcknowledgement(speakerName({guild:members},"unknown")), "പറയൂ.");
  const messages=[];
  sendNamedVoiceTurn({sendRealtimeInput:message=>messages.push(message)},Buffer.alloc(3200),"Cyber",wakeAcknowledgement("Cyber"));
  assert.match(messages[1].text,/പറയൂ, Cyber\./);
  assert.match(messages[1].text,/ONLY this exact Malayalam acknowledgement/);
  assert.doesNotMatch(messages[1].text,/Ashi/);
});

test("Live is given the already confirmed question and does not require another wake", () => {
  const messages=[];
  sendNamedVoiceTurn({sendRealtimeInput:message=>messages.push(message)}, Buffer.alloc(3200), "Ashi", undefined, "മിയു, സുഖമാണോ?");
  assert.match(messages[1].text,/already confirmed/);
  assert.match(messages[1].text,/മിയു, സുഖമാണോ/);
  assert.match(messages[1].text,/do not wait for the wake word again/);
  assert.equal(messages.filter(m=>m.audio).length,1);
});

test("confirmed transcript and acknowledgement each produce one ordered native Live user turn",()=>{
  const events=[];
  const live={sendClientContent:input=>events.push(input),sendRealtimeInput:()=>assert.fail("should not re-transcribe confirmed audio")};
  sendNamedVoiceTurn(live,Buffer.alloc(6400),"Ashi",undefined,"മീയോ, സുഖമാണോ?");
  sendNamedVoiceTurn(live,Buffer.alloc(6400),"Ashi","പറയൂ, Ashi.");
  assert.equal(events.length,2);
  for(const event of events){assert.equal(event.turnComplete,true);assert.equal(event.turns[0].role,"user");}
  assert.match(events[0].turns[0].parts[0].text,/മീയോ, സുഖമാണോ/);
  assert.match(events[1].turns[0].parts[0].text,/പറയൂ, Ashi/);
});
