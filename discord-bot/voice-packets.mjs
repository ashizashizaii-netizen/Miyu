// Decode each Discord Opus packet independently. A malformed packet should
// not terminate the entire receive stream or discard an otherwise clear turn.
// Discord normally sends 20 ms frames (48 kHz stereo signed 16-bit PCM).
const SILENCE_BYTES = 3840;

export function createOpusPacketReader(decoder, onInvalidPacket = () => {}) {
  let total = 0, invalid = 0, consecutive = 0, longestGap = 0;
  return {
    decode(packet) {
      total++;
      try {
        const pcm = decoder.decode(packet);
        consecutive = 0;
        return pcm;
      } catch (error) {
        if (!/invalid packet/i.test(String(error?.message ?? error))) throw error;
        invalid++;
        longestGap = Math.max(longestGap, ++consecutive);
        onInvalidPacket();
        // Preserve a short approximate gap; never fabricate spoken words.
        return Buffer.alloc(SILENCE_BYTES);
      }
    },
    get stats() { return { total, invalid, longestGap }; },
    get usable() {
      // Avoid guessing from extensively damaged audio. Occasional isolated
      // corrupt packets are fine; long gaps or substantial loss are not.
      return total - invalid >= 2 && longestGap <= 15 && (invalid <= 3 || invalid * 4 <= total);
    },
  };
}
