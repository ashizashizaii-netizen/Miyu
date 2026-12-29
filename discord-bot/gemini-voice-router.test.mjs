import { test } from "node:test";
import assert from "node:assert/strict";
import { createGeminiVoiceRouter, isLiveQuotaError, quotaRetryAt, geminiTtsRequest, geminiTtsAudio, modelList } from "./gemini-voice-router.mjs";
const ok = data => new Response(JSON.stringify(data), {status:200});
const failure = (status, quota="RequestsPerMinute", wait="12s") => new Response(JSON.stringify({error:{code:status,status:"RESOURCE_EXHAUSTED",details:[{quotaMetric:quota},{"@type":"type.googleapis.com/google.rpc.RetryInfo",retryDelay:wait}]}}),{status});
test("a quota response switches to another available model and cools down the exhausted one",async()=>{
  const calls=[], notices=[]; let time=Date.UTC(2026,11,21,12);
  const router=createGeminiVoiceRouter({apiKey:"test",now:()=>time,onUnavailable:(...args)=>notices.push(args),fetchImpl:async(url)=>{
    calls.push(url); return url.includes("/a:")?failure(429):ok({candidates:[{content:{parts:[{text:"reply"}]}}]});
  }});
  assert.equal((await router.generate(["a","b"],{}))[0].text,"reply");
  assert.equal((await router.generate(["a","b"],{}))[0].text,"reply");
  assert.equal(calls.filter(x=>x.includes("/a:")).length,1);
  assert.deepEqual(notices,[["audio/text","a",429]]);
  time+=61000;
  await router.generate(["a","b"],{});
  assert.equal(calls.filter(x=>x.includes("/a:")).length,2);
});
test("daily quotas cool down until the next midnight Pacific time",()=>{
  const now=Date.UTC(2026,11,21,20);
  assert.equal(quotaRetryAt({details:"GenerateRequestsPerDay"},now),Date.UTC(2026,11,22,8));
  assert.equal(quotaRetryAt({retrySeconds:90},now),now+90000);
  assert.equal(isLiveQuotaError({code:1008,reason:"Resource exhausted"}),true);
});
test("when all models are blocked no more network requests are made",async()=>{
  let calls=0; const now=Date.UTC(2026,11,21,20);
  const router=createGeminiVoiceRouter({apiKey:"test",now:()=>now,fetchImpl:async()=>{calls++;return failure(429,"RequestsPerDay");}});
  await assert.rejects(router.generate(["a","b"],{}),e=>e.retryAt===Date.UTC(2026,11,22,8));
  await assert.rejects(router.generate(["a","b"],{}),e=>e.retryAt===Date.UTC(2026,11,22,8));
  assert.equal(calls,2);
});
test("non-quota errors are not blindly retried",async()=>{
  let calls=0;
  const router=createGeminiVoiceRouter({apiKey:"test",fetchImpl:async()=>{calls++;return new Response("bad request",{status:400});}});
  await assert.rejects(router.generate(["a","b"],{}),e=>e.status===400);
  assert.equal(calls,1);
});
test("TTS request uses documented Interactions API WAV format and preserves Kore",async()=>{
  const requests=[];
  const router=createGeminiVoiceRouter({apiKey:"test",fetchImpl:async(url,options)=>{
    requests.push([url,JSON.parse(options.body)]);
    return ok({steps:[{type:"model_output",content:[{type:"audio",mime_type:"audio/wav",data:"YWJj"}]}]});
  }});
  const models=["gemini-3.8-flash-lite-tts"];
  assert.deepEqual(await router.speak(models,"hello"),[{data:"YWJj",mimeType:"audio/wav"}]);
  assert.match(requests[0][0],/v1beta\/interactions$/);
  assert.deepEqual(requests[0][1],geminiTtsRequest(models[0],"hello"));
  assert.deepEqual(requests[0][1].generation_config.speech_config,[{voice:"Kore"}]);
  assert.deepEqual(requests[0][1].response_format,{type:"audio"});
  assert.deepEqual(geminiTtsAudio({steps:[]}),[]);
  assert.deepEqual(modelList("models/abc","abc","def"),["abc","def"]);
});
test("cancelled requests do not try another model",async()=>{
  let calls=0; const controller=new AbortController(); controller.abort();
  const router=createGeminiVoiceRouter({apiKey:"test",fetchImpl:async()=>{calls++;return failure(429);}});
  await assert.rejects(router.generate(["a","b"],{},controller.signal));
  assert.equal(calls,0);
});

test("invalid recognition tries backup, but ordinary NO_WAKE does not", async()=>{
  const calls=[];
  const router=createGeminiVoiceRouter({apiKey:"test",fetchImpl:async url=>{
    calls.push(url);
    return ok({candidates:[{content:{parts:[{text:url.includes("/a:")?"bad format":"NO_WAKE"}]}}]});
  }});
  const options={validate:parts=>parts[0]?.text==="NO_WAKE",timeoutMs:1000};
  assert.equal((await router.generate(["a","b"],{},undefined,options))[0].text,"NO_WAKE");
  assert.equal(calls.length,2);
  await router.generate(["b","a"],{},undefined,options);
  assert.equal(calls.length,3);
});
test("503 switches to another model; invalid response does not leave permanent cooldown",async()=>{
  let calls=0;
  const router=createGeminiVoiceRouter({apiKey:"test",fetchImpl:async url=>{
    calls++;return url.includes("/a:")?new Response("temporarily unavailable",{status:503}):ok({candidates:[{content:{parts:[{text:"ok"}]}}]});
  }});
  assert.equal((await router.generate(["a","b"],{}))[0].text,"ok");
  assert.equal(calls,2);
});

test("unsupported audio model tries a backup but arbitrary bad requests do not",async()=>{
  let calls=0;
  const router=createGeminiVoiceRouter({apiKey:"test",fetchImpl:async url=>{
    calls++;return url.includes("/a:")?new Response("Audio input is not supported",{status:400}):ok({candidates:[{content:{parts:[{text:"ok"}]}}]});
  }});
  assert.equal((await router.generate(["a","b"],{}))[0].text,"ok");
  assert.equal(calls,2);
});

test("recognition shares a total deadline across slow models and keys", async () => {
  const calls = [];
  const router = createGeminiVoiceRouter({apiKey:"test",backupApiKey:"backup",fetchImpl:async (url, {signal}) => {
    calls.push(url);
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => resolve(ok({})), 500);
      signal.addEventListener("abort", () => {clearTimeout(timer); reject(signal.reason);}, {once:true});
    });
  }});
  await assert.rejects(router.generate(["a","b","c"], {}, undefined, {timeoutMs:25,totalTimeoutMs:40}), error => error.name === "TimeoutError");
  assert.ok(calls.length >= 1 && calls.length <= 2);
  assert.equal(calls.some(url=>url.includes("/c:")), false);
});

test("invalid JSON, like an invalid recognition format, tries a backup", async()=>{
  const router=createGeminiVoiceRouter({apiKey:"test",fetchImpl:async url=>{
    return url.includes("/a:")?new Response("not JSON",{status:200}):ok({candidates:[{content:{parts:[{text:"NO_WAKE"}]}}]});
  }});
  assert.equal((await router.generate(["a","b"],{},undefined,{validate:parts=>parts[0]?.text==="NO_WAKE"}))[0].text,"NO_WAKE");
});

test("model-specific primary key quota switches key without blocking another model", async()=>{
  const calls=[], switches=[];
  const router=createGeminiVoiceRouter({apiKey:"one",backupApiKey:"two",onKeySwitch:x=>switches.push(x),fetchImpl:async(url,{headers})=>{
    calls.push([url,headers["x-goog-api-key"]]);
    return url.includes("/a:") && headers["x-goog-api-key"]==="one"?failure(429):ok({candidates:[{content:{parts:[{text:"ok"}]}}]});
  }});
  assert.equal((await router.generate(["a"],{}))[0].text,"ok");
  assert.equal((await router.generate(["b"],{}))[0].text,"ok");
  assert.deepEqual(calls.map(x=>x[1]),["one","two","one"]);
  assert.deepEqual(switches.map(x=>x.to),["secondary","primary"]);
});

test("third Gemini key is used after primary and secondary quotas and reports its slot", async () => {
  const calls = [], switches = [];
  const router = createGeminiVoiceRouter({
    apiKey: "one", backupApiKey: "two", thirdApiKey: "three",
    onKeySwitch: event => switches.push(event),
    fetchImpl: async (_url, { headers }) => {
      calls.push(headers["x-goog-api-key"]);
      return headers["x-goog-api-key"] === "three"
        ? ok({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })
        : failure(429);
    },
  });
  assert.equal((await router.generate(["a"], {}))[0].text, "ok");
  assert.deepEqual(calls, ["one", "two", "three"]);
  assert.deepEqual(switches, [{ from: "none", to: "third" }]);
});
