import { MIYU_TTS_STYLE } from "./knowledge.mjs";

export function isLiveQuotaError(error) {
  const message = [error?.status, error?.code, error?.message, error?.reason,
    error?.error?.code, error?.error?.status, error?.error?.message, error?.error?.reason, String(error?.details ?? ""), String(error ?? "")].join(" ");
  return /\b429\b|resource[_ ]exhausted|quota|rate[_ -]?limit|too many requests/i.test(message);
}

function nextPacificMidnight(now = Date.now()) {
  const day = new Intl.DateTimeFormat("en-CA", {timeZone:"America/Los_Angeles", year:"numeric", month:"2-digit", day:"2-digit"});
  const today = day.format(now);
  // Midnight is 7 or 8 UTC; find the transition without assuming daylight saving.
  let t = Math.ceil((now + 1) / 60_000) * 60_000;
  while (day.format(t) === today) t += 60_000;
  return t;
}


// Honor Google's retry hints, and don't repeatedly hit an exhausted model.
export function quotaRetryAt(error, now = Date.now()) {
  const details = String(error?.details ?? error?.message ?? error?.reason ?? error ?? "");
  if (/per[_ -]?day|perday|daily|\bRPD\b/i.test(details)) return nextPacificMidnight(now);
  const delay = Number(error?.retrySeconds);
  return now + Math.max(60_000, Number.isFinite(delay) ? delay * 1000 : 0);
}

export function modelList(...models) {
  return [...new Set(models.filter(Boolean).map(model => model.trim().replace(/^models\//, "")).filter(Boolean))];
}

export function geminiTtsRequest(model, speech) {
  return {
    model,
    input: [{ type: "user_input", content: [{ type: "text", text: speech,
      annotations: [{ type: "speech_metadata", style: MIYU_TTS_STYLE }] }] }],
    response_format: { type: "audio" },
    generation_config: { speech_config: [{ voice: "Kore" }] },
  };
}

export function geminiTtsAudio(data) {
  return (data.steps ?? []).filter(step => step.type === "model_output")
    .flatMap(step => step.content ?? [])
    .filter(part => part.type === "audio" && part.data)
    .map(part => ({ data: part.data, mimeType: part.mime_type || "audio/wav" }));
}

export function createGeminiVoiceRouter({ apiKey, backupApiKey = process.env.GEMINI_API_KEY_2, thirdApiKey = process.env.GEMINI_API_KEY_3, fetchImpl = fetch, now = Date.now, onUnavailable = () => {}, onKeySwitch = () => {} }) {
  const keys = [...new Map([[apiKey, "primary"], [backupApiKey, "secondary"], [thirdApiKey, "third"]].filter(([key]) => key).map(([key, name]) => [key, { key, name }])).values()];
  const keyCooldowns = new Map();
  const cooldowns = new Map();
  let lastSuccessfulKey = -1;
  async function requestWithKey(key, model, path, body, signal, timeoutMs = 45_000) {
    const response = await fetchImpl("https://generativelanguage.googleapis.com/v1beta/" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const raw = await response.text();
      let detail;
      try { detail = JSON.parse(raw)?.error; } catch {}
      const retry = detail?.details?.find(entry => String(entry["@type"]).endsWith("RetryInfo"))?.retryDelay;
      const hint = response.headers?.get("retry-after");
      const error = new Error("Gemini REST " + response.status + " (" + model + ")");
      error.status = response.status;
      error.details = raw;
      error.retrySeconds = Math.max(Number.parseFloat(retry) || 0, Number(hint) || 0);
      throw error;
    }
    try { return await response.json(); }
    catch (error) {
      if (error?.name !== "SyntaxError") throw error;
      const invalid = new Error("Invalid Gemini JSON response");
      invalid.code = "INVALID_RESPONSE";
      throw invalid;
    }
  }
  async function request(model, path, body, signal, timeoutMs = 45_000) {
    let lastQuotaError, earliestRetry = Infinity;
    for (const [index, keyEntry] of keys.entries()) {
      const { key, name: activeKeyName } = keyEntry;
      signal?.throwIfAborted();
      const cooldownKey = JSON.stringify([index, model]);
      const blockedUntil = keyCooldowns.get(cooldownKey) || 0;
      if (blockedUntil > now()) { earliestRetry = Math.min(earliestRetry, blockedUntil); continue; }
      try {
        const result = await requestWithKey(key, model, path, body, signal, timeoutMs);
        keyCooldowns.delete(cooldownKey);
        if (index !== lastSuccessfulKey) {
          const previous = lastSuccessfulKey;
          lastSuccessfulKey = index;
          try { onKeySwitch({ from: previous < 0 ? "none" : keys[previous]?.name || "primary", to: activeKeyName }); } catch {}
        }
        return result;
      } catch (error) {
        if (!isLiveQuotaError(error)) throw error;
        const retryAt = quotaRetryAt(error, now());
        keyCooldowns.set(cooldownKey, retryAt);
        earliestRetry = Math.min(earliestRetry, retryAt);
        lastQuotaError = error;
      }
    }
    if (lastQuotaError) { lastQuotaError.retryAt = earliestRetry; throw lastQuotaError; }
    const error = new Error("All Gemini API keys are cooling down");
    error.status = 429;
    error.retryAt = Number.isFinite(earliestRetry) ? earliestRetry : now() + 60_000;
    throw error;
  }
  async function route(models, stage, task, signal) {
    let lastError, retryAt = Infinity;
    for (const model of models) {
      signal?.throwIfAborted();
      const blocked = cooldowns.get(model);
      if (blocked && blocked > now()) { retryAt = Math.min(retryAt, blocked); continue; }
      try {
        const result = await task(model);
        cooldowns.delete(model);
        return result;
      } catch (error) {
        if (signal?.aborted) throw error;
        const invalid = error.code === "INVALID_RESPONSE";
        const transient = [500, 502, 503, 504].includes(error.status) || error.name === "TimeoutError" || error instanceof TypeError;
        const unsupported = error.status === 400 && /(?:audio.{0,50}(?:not supported|unsupported)|(?:unsupported|not supported).{0,50}audio|model.{0,60}not supported)/i.test(String(error.details ?? ""));
        if (!invalid && !transient && !unsupported && !isLiveQuotaError(error) && error.status !== 404) throw error;
        const until = invalid ? now() + 1000 : transient ? now() + 10_000 : (error.status === 404 || unsupported) ? now() + 5 * 60_000 : (error.retryAt || quotaRetryAt(error, now()));
        // Malformed output can be specific to this clip; do not disable a model for later speech.
        if (!invalid) cooldowns.set(model, until);
        retryAt = Math.min(retryAt, until);
        lastError = error;
        onUnavailable(stage, model, error.status || (invalid ? "INVALID_RESPONSE" : transient ? "TEMPORARY_FAILURE" : 429));
      }
    }
    const error = new Error("Gemini " + stage + " models temporarily unavailable" + (lastError ? ": " + lastError.message : ""));
    error.retryAt = Number.isFinite(retryAt) ? retryAt : now() + 60_000;
    error.status = lastError?.status ?? (lastError ? undefined : 429);
    error.code = lastError?.name === "TimeoutError" ? "TIMEOUT" : lastError?.code;
    throw error;
  }
  return {
    generate(models, body, signal, { validate, timeoutMs, totalTimeoutMs } = {}) {
      // A shared deadline bounds all model and key attempts, not just each HTTP request.
      if (totalTimeoutMs) {
        const deadline = AbortSignal.timeout(totalTimeoutMs);
        signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      }
      return route(models, "audio/text", async model => {
        const data = await request(model, "models/" + encodeURIComponent(model) + ":generateContent", body, signal, timeoutMs);
        signal?.throwIfAborted();
        const parts = data.candidates?.[0]?.content?.parts?.filter(part => !part.thought) ?? [];
        if (validate && !validate(parts)) {
          const error = new Error("Invalid or empty model response");
          error.code = "INVALID_RESPONSE";
          throw error;
        }
        return parts;
      }, signal);
    },
    speak(models, speech, signal) {
      return route(models, "TTS", async model => {
        if (/^gemini-3\.8-/.test(model)) {
          const data = await request(model, "interactions", geminiTtsRequest(model, speech), signal);
          const audio = geminiTtsAudio(data);
          if (!audio.length) { const error = new Error("Empty Gemini TTS response."); error.code = "INVALID_RESPONSE"; throw error; }
          return audio;
        }
        // Keep explicitly configured older TTS models compatible.
        const data = await request(model, "models/" + encodeURIComponent(model) + ":generateContent", {
          contents: [{ role: "user", parts: [{ text: MIYU_TTS_STYLE + "\n\n" + speech }] }],
          generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } } },
        }, signal);
        const audio = (data.candidates?.[0]?.content?.parts ?? []).map(part => part.inlineData).filter(part => part?.data && part.mimeType?.startsWith("audio/"));
        if (!audio.length) { const error = new Error("Empty Gemini TTS response."); error.code = "INVALID_RESPONSE"; throw error; }
        return audio;
      }, signal);
    },
  };
}


