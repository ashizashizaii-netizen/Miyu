import {test} from "node:test";
import assert from "node:assert/strict";
import {parseAddressDecision, buildAddressPrompt, followupAllowed, nextQuestionWindow, extendQuestionWindow, chooseWakeChecks, FALLBACK_SILENCE_MS, QUESTION_WINDOW_MS} from "./voice-recognition.mjs";

test("ordinary conversation and invented wake decisions do not trigger a reply",()=>{
  assert.deepEqual(parseAddressDecision("NO_WAKE"), {kind:"ignore"});
  assert.equal(parseAddressDecision("WAKE: MIYU\nHEARD: ആശി എന്തൊക്കെയുണ്ട് വിശേഷം?\nREPLY: ഹലോ"),undefined);
  assert.equal(parseAddressDecision("WAKE: MIYU\nREPLY: ഹലോ"),undefined);
  assert.equal(parseAddressDecision("FOLLOWUP: MIYU\nHEARD: സമയം എത്രയായി?\nREPLY: അറിയില്ല"),undefined);
});
test("a bare name or greeting never produces a repetitive reply",()=>{
  assert.deepEqual(parseAddressDecision("WAIT: MIYU\nHEARD: മിയു"),{kind:"wait"});
  assert.deepEqual(parseAddressDecision("WAKE: MIYU\nHEARD: ഹലോ മിയു!\nREPLY: ആശി എന്തൊക്കെയുണ്ട് വിശേഷം?"),{kind:"wait"});
  assert.deepEqual(parseAddressDecision("WAKE: MIYU\nHEARD: മീയൂ, മിയു\nREPLY: പറഞ്ഞോളൂ"),{kind:"wait"});
});
test("explicit Malayalam and English wake-word questions and grounded replies pass",()=>{
  assert.deepEqual(parseAddressDecision("WAKE: MIYU\nHEARD: മിയു, കേരളത്തിന്റെ തലസ്ഥാനം ഏതാണ്?\nREPLY: തിരുവനന്തപുരം."),{kind:"answer",reply:"തിരുവനന്തപുരം.",transcript:"മിയു, കേരളത്തിന്റെ തലസ്ഥാനം ഏതാണ്?"});
  assert.deepEqual(parseAddressDecision("WAKE: MIYU\nHEARD: Hey Miyu, what is 2 plus 2?\nREPLY: 4."),{kind:"answer",reply:"4.",transcript:"Hey Miyu, what is 2 plus 2?"});
  assert.deepEqual(parseAddressDecision("WAKE: MIYU\nHEARD: മിയു, എങ്ങനെയുണ്ട്?",{wantReply:false}),{kind:"answer",transcript:"മിയു, എങ്ങനെയുണ്ട്?"});
});
test("the next question window is bounded and cannot open without a recognized name",()=>{
  const window = nextQuestionWindow({finishedAt:1000});
  assert.equal(followupAllowed(window,{startedAt:1200}),true);
  assert.equal(followupAllowed(window,{startedAt:1000+QUESTION_WINDOW_MS+1}),false);
  assert.equal(followupAllowed(window,{startedAt:999}),false);
  assert.equal(followupAllowed(undefined,{startedAt:1200}),false);
  const raw="FOLLOWUP: MIYU\nHEARD: കേരളത്തിന്റെ തലസ്ഥാനം ഏതാണ്?\nREPLY: തിരുവനന്തപുരം.";
  assert.deepEqual(parseAddressDecision(raw,{allowFollowup:true}),{kind:"answer",reply:"തിരുവനന്തപുരം.",transcript:"കേരളത്തിന്റെ തലസ്ഥാനം ഏതാണ്?"});
  assert.equal(parseAddressDecision(raw,{allowFollowup:false}),undefined);
});
test("recognition runs in order for one speaker while other speakers can still be processed",()=>{
  const a={active:true,turn:{userId:"a"}};
  const b={active:false,turn:{userId:"a"}};
  const c={active:false,turn:{userId:"b"}};
  assert.deepEqual(chooseWakeChecks(new Set([a,b,c]),2,()=>true),[c]);
  assert.deepEqual(chooseWakeChecks(new Set([b,c]),2,()=>true),[b,c]);
});
test("prompt explicitly requires the actual heard question and an invocation",()=>{
  const prompt=buildAddressPrompt({displayName:"Ashi",wantReply:true});
  assert.match(prompt,/Without a clear call to Miyu/);
  assert.match(prompt,/Do not guess missing words/);
  assert.match(prompt,/No generic greetings/);
  assert.ok(FALLBACK_SILENCE_MS>700);
});

test("the same speaker has the configured time after the acknowledgement ends, without reopening a consumed window", () => {
  const turn = {startedAt:1000, finishedAt:1500, ackOnly:true};
  const waiting = nextQuestionWindow(turn, 2000);
  assert.equal(waiting.until,2000+QUESTION_WINDOW_MS);
  const extended = extendQuestionWindow(waiting,turn,10000);
  assert.equal(extended.until,10000+QUESTION_WINDOW_MS);
  assert.equal(extendQuestionWindow(undefined,turn,10000),undefined);
  assert.deepEqual(extendQuestionWindow(waiting,{...turn,cancelled:true},10000),waiting);
  assert.deepEqual(extendQuestionWindow(waiting,{...turn,startedAt:999},10000),waiting);
});

test("Live recognizes spaced wake variants and vocatives and preserves the question", () => {
  assert.deepEqual(parseAddressDecision("WAIT: MIYU\nHEARD: മീ യു"),{kind:"wait"});
  assert.deepEqual(parseAddressDecision("WAKE: MIYU\nHEARD: മിയുവേ, എവിടെയാണ്? ",{wantReply:false}),{kind:"answer",transcript:"മിയുവേ, എവിടെയാണ്?"});
  assert.deepEqual(parseAddressDecision("WAIT: MIYU\nHEARD: Miyu, what time is it?",{wantReply:false}),{kind:"answer",transcript:"Miyu, what time is it?"});
  assert.deepEqual(parseAddressDecision("```text\nWAKE: MIYU\nHEARD: Mi Yu,\nwhat is your name?\n```",{wantReply:false}),{kind:"answer",transcript:"Mi Yu, what is your name?"});
  assert.equal(parseAddressDecision("WAKE: MIYU\nHEARD: What time is it?",{wantReply:false}),undefined);
  assert.equal(parseAddressDecision("FOLLOWUP: MIYU\nHEARD: What time is it?",{wantReply:false}),undefined);
});

test("Miyo / Meeyo and Malayalam variants wake Miyu but surrounding conversation does not", () => {
  for (const alias of ["Miyo","Meeyo","Mio","Mee Yo","Mi Yo","മീയോ","മിയോ","മീയൊ","മിയൊ","മീ യോ","മി യോ","മിയോവേ"]) {
    assert.deepEqual(parseAddressDecision("WAIT: MIYU\nHEARD: " + alias), {kind:"wait"});
    const question = alias + ", സുഖമാണോ?";
    assert.deepEqual(parseAddressDecision("WAKE: MIYU\nHEARD: " + question,{wantReply:false}),{kind:"answer",transcript:question});
  }
  assert.deepEqual(parseAddressDecision("NO_WAKE"),{kind:"ignore"});
  assert.equal(parseAddressDecision("WAKE: MIYU\nHEARD: ഞാൻ ഇപ്പോൾ കളിക്കുകയാണ്"),undefined);
  assert.match(buildAddressPrompt(),/മീയോ/);
});
test("missing fallback answer does not discard a positively verified request", () => {
  assert.deepEqual(parseAddressDecision("WAKE: MIYU\nHEARD: മീയോ, സുഖമാണോ?"),{kind:"answer",transcript:"മീയോ, സുഖമാണോ?"});
  assert.equal(parseAddressDecision("FOLLOWUP: MIYU\nHEARD: സുഖമാണോ?"),undefined);
});

test("only unsent older captures from the same speaker are superseded", async()=>{
  const {replacePendingWakeChecks,staleVoiceTurn}=await import("./voice-recognition.mjs");
  const check=(userId,active=false)=>({turn:{userId,finishedAt:100},active,abort:new AbortController()});
  const inFlight=check("a",true), older=check("a"), other=check("b");
  const checks=new Set([inFlight,older,other]);
  assert.deepEqual(replacePendingWakeChecks(checks,{userId:"a"}),[older.turn]);
  assert.deepEqual([...checks],[inFlight,other]);
  assert.ok(older.abort.signal.aborted);
  assert.equal(staleVoiceTurn(older.turn,5101),true);
  assert.equal(staleVoiceTurn(older.turn,5100),false);
});

test("negative local audio releases queue capacity but preserves possible follow-ups and positive calls", async () => {
  const { unnecessaryLocalNegative } = await import("./voice-recognition.mjs");
  const negative = { turn: { userId: "a", startedAt: 2000 }, localResult: { detected: false } };
  const earlier = { active: true, turn: { userId: "a", startedAt: 1000 } };
  const unrelated = { active: true, turn: { userId: "b", startedAt: 1000 } };
  assert.equal(unnecessaryLocalNegative(negative, new Set([unrelated, negative]), undefined), true);
  assert.equal(unnecessaryLocalNegative(negative, new Set([earlier, negative]), undefined), false);
  assert.equal(unnecessaryLocalNegative(negative, new Set([negative]), { after: 1500, until: 5000 }), false);
  assert.equal(unnecessaryLocalNegative({ ...negative, active: true }, new Set(), undefined), false);
  assert.equal(unnecessaryLocalNegative({ ...negative, localResult: { detected: true } }, new Set(), undefined), false);
});
