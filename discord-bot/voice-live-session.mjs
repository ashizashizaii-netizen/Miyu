// Connect with a bounded deadline. Reject handshake errors immediately and
// close a session that resolves after cancellation. Old callbacks cannot
// affect a replacement session.
export async function openLiveAttempt({ open, signal, timeoutMs = 8000, current, onMessage, onFailure }) {
  let timer, settled = false, session, rejectHandshake;
  const failure = new Promise((_, reject) => { rejectHandshake = reject; });
  const close = value => { try { value?.close(); } catch {} };
  const fail = error => {
    if (settled || !current()) return;
    if (!session) rejectHandshake(error);
    else onFailure(error);
  };
  const aborted = () => rejectHandshake(signal.reason);
  const connecting = Promise.resolve().then(() => {
    signal?.throwIfAborted();
    if (!current()) throw new Error("Live connection replaced");
    return open({
      onmessage: message => { if (session && !settled && current()) onMessage(message); },
      onerror: fail, onclose: fail,
    });
  });
  try {
    signal?.addEventListener("abort", aborted, { once: true });
    timer = setTimeout(() => rejectHandshake(new Error("Gemini Live connection timed out")), timeoutMs);
    session = await Promise.race([connecting, failure]);
    if (signal?.aborted || !current()) throw new Error("Live connection cancelled");
    return session;
  } catch (error) {
    settled = true;
    void connecting.then(close, () => {});
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", aborted);
  }
}

export function isIdleLiveClose(error) {
  return Number(error?.code) === 1008 && /inactiv|idle/i.test(String(error?.reason ?? error?.message ?? ""));
}
