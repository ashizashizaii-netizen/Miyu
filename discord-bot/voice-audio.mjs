// Discord sends signed 16-bit stereo PCM at 48 kHz after Opus decoding.
// Average each set of three stereo frames to produce 16 kHz mono.
export function discordToGemini(pcm) {
  const frames = Math.floor(pcm.length / 12);
  const output = Buffer.allocUnsafe(frames * 2);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let j = 0; j < 6; j++) sum += pcm.readInt16LE(i * 12 + j * 2);
    output.writeInt16LE(Math.round(sum / 6), i * 2);
  }
  return output;
}

// Gemini returns 24 kHz mono PCM. Interpolate to 48 kHz, duplicate for stereo.
export function geminiToDiscord(pcm) {
  const samples = Math.floor(pcm.length / 2);
  const output = Buffer.allocUnsafe(samples * 8);
  for (let i = 0; i < samples; i++) {
    const sample = pcm.readInt16LE(i * 2);
    const next = i + 1 < samples ? pcm.readInt16LE((i + 1) * 2) : sample;
    const mid = Math.round((sample + next) / 2);
    output.writeInt16LE(sample, i * 8);
    output.writeInt16LE(sample, i * 8 + 2);
    output.writeInt16LE(mid, i * 8 + 4);
    output.writeInt16LE(mid, i * 8 + 6);
  }
  return output;
}

// Preserve soft speech without boosting loud recordings or clipping them. Keep
// padding around voice so the first and last syllables survive recognition.
export function prepareVoiceInput(pcm) {
  const frameBytes = 640, minRms = 80;
  let first = -1, last = -1, voicedMs = 0, peak = 0, sum = 0, n = 0;
  for (let start = 0; start + 1 < pcm.length; start += frameBytes) {
    let energy = 0, count = 0;
    for (let i = start; i + 1 < Math.min(start + frameBytes, pcm.length); i += 2) {
      const value = pcm.readInt16LE(i);
      energy += value * value; count++; peak = Math.max(peak, Math.abs(value));
    }
    if (Math.sqrt(energy / count) >= minRms) {
      if (first < 0) first = start;
      last = Math.min(start + frameBytes, pcm.length);
      voicedMs += count / 16; sum += energy; n += count;
    }
  }
  if (first < 0 || voicedMs < 40) return { pcm: undefined, voicedMs, peak, gain: 1 };
  const audio = pcm.subarray(Math.max(0, first - 6400), Math.min(pcm.length, last + 9600));
  const gain = Math.max(1, Math.min(4, 700 / Math.sqrt(sum / n), 30000 / Math.max(1, peak)));
  if (gain <= 1.05) return { pcm: audio, voicedMs, peak, gain: 1 };
  const boosted = Buffer.alloc(audio.length);
  for (let i = 0; i + 1 < audio.length; i += 2) boosted.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(audio.readInt16LE(i) * gain))), i);
  return { pcm: boosted, voicedMs, peak, gain };
}
