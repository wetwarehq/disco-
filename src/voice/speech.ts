import type { Fetch } from '../context/github.js';
import { pcmToWav } from './audio.js';

export interface SpeechConfig {
  apiKey: string;
  sttModel: string;
  ttsModel: string;
  ttsVoice: string;
  ttsUrl?: string;
  ttsKey?: string;
  ttsUrlVoice?: string;
  fetchFn?: Fetch;
}

const BASE = 'https://openrouter.ai/api/v1';

const call = async (c: SpeechConfig, path: string, body: unknown): Promise<Response> => {
  const res = await (c.fetchFn ?? fetch)(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${c.apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`OpenRouter ${path} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res;
};

/** `pcm16kMono` is signed 16-bit PCM. */
export async function transcribe(c: SpeechConfig, pcm16kMono: Buffer): Promise<string> {
  const data = pcmToWav(pcm16kMono, 16000, 1).toString('base64');
  const res = await call(c, '/audio/transcriptions', { model: c.sttModel, input_audio: { data, format: 'wav' } });
  return ((await res.json()) as { text?: string }).text?.trim() ?? '';
}

export async function warm(c: SpeechConfig): Promise<void> {
  if (!c.ttsUrl) return;
  try {
    await (c.fetchFn ?? fetch)(`${c.ttsUrl}/health`, {
      headers: { authorization: `Bearer ${c.ttsKey ?? ''}` },
      signal: AbortSignal.timeout(45_000),
    });
  } catch {}
}

/** Returns 24 kHz mono signed 16-bit PCM. */
export async function synthesize(c: SpeechConfig, text: string): Promise<Buffer> {
  if (c.ttsUrl) {
    try {
      const res = await (c.fetchFn ?? fetch)(`${c.ttsUrl}/audio/speech`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${c.ttsKey ?? ''}` },
        body: JSON.stringify({
          model: c.ttsModel,
          input: text,
          voice: c.ttsUrlVoice ?? 'conversational_a',
          response_format: 'pcm',
        }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!res.ok) throw new Error(`TTS endpoint returned ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch {}
  }
  const res = await call(c, '/audio/speech', { model: c.ttsModel, input: text, voice: c.ttsVoice, response_format: 'pcm' });
  return Buffer.from(await res.arrayBuffer());
}
