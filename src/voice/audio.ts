/** Wraps signed 16-bit little-endian PCM in a WAV header. */
export function pcmToWav(pcm: Buffer, rate: number, channels: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * 2, 28);
  h.writeUInt16LE(channels * 2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Discord sends 48 kHz stereo; speech models need far less. Averages channels and keeps every third sample. */
export function downmixTo16kMono(pcm48kStereo: Buffer): Buffer {
  const frames = Math.floor(pcm48kStereo.length / 4);
  const out = Buffer.alloc(Math.floor(frames / 3) * 2);
  for (let i = 0, o = 0; o < out.length; i += 3, o += 2) {
    out.writeInt16LE((pcm48kStereo.readInt16LE(i * 4) + pcm48kStereo.readInt16LE(i * 4 + 2)) >> 1, o);
  }
  return out;
}

/** Discord plays 48 kHz stereo; speech models return 24 kHz mono. Doubles the rate by linear interpolation. */
export function upsample24kMonoTo48kStereo(pcm: Buffer): Buffer {
  const n = Math.floor(pcm.length / 2);
  const out = Buffer.alloc(n * 8);
  for (let i = 0; i < n; i++) {
    const a = pcm.readInt16LE(i * 2);
    const b = i + 1 < n ? pcm.readInt16LE(i * 2 + 2) : a;
    const mid = (a + b) >> 1;
    out.writeInt16LE(a, i * 8);
    out.writeInt16LE(a, i * 8 + 2);
    out.writeInt16LE(mid, i * 8 + 4);
    out.writeInt16LE(mid, i * 8 + 6);
  }
  return out;
}

/** Root-mean-square level, 0..1. Used to drop clips that are only background noise. */
export function level(pcm: Buffer): number {
  const n = Math.floor(pcm.length / 2);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = pcm.readInt16LE(i * 2) / 32768;
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

/** Turns a Discord-markdown reply into text worth reading aloud, capped so long replies do not hold the channel. */
export function speakable(text: string, max = 600): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, ' (code is in the chat) ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/^\s*(#{1,6}|[-*>]|\d+\.)\s+/gm, '')
    .replace(/[*_~|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= max) return plain;
  const cut = plain.slice(0, max);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
  return `${stop > max / 2 ? cut.slice(0, stop + 1) : cut} The rest is in the chat.`;
}

/** In a shared call the bot answers only speech that names it; alone with one person it answers everything. */
export function addressed(transcript: string, botName: string, humans: number): boolean {
  if (humans <= 1) return true;
  return new RegExp(`\\b${botName.replace(/[^\w]/g, '')}\\b`, 'i').test(transcript);
}
