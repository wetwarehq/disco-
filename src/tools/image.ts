import type { ImageModels } from '../fleet/config.js';
import { generateOpenArtAsset, hasOpenArtCredentials, type OpenArtOpts } from './openart.js';
import { VIDEO_PRODUCER_SYSTEM_PROMPT, type VideoStyle } from './video.js';

export type ImageStyle = VideoStyle;

export interface ImageInput {
  text: string;
  style?: ImageStyle;
}

export interface ImageOpts extends OpenArtOpts {
  apiKey: string;
  producerModel: string;
  models: ImageModels;
}

export interface ImageResult {
  style: ImageStyle;
  prompt: string;
  model: string;
  extension: string;
  bytes: Buffer;
}

interface ProducerResult {
  style?: unknown;
  prompt?: unknown;
  aspect_ratio?: unknown;
}

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const VALID_STYLES: readonly ImageStyle[] = ['photoreal', 'pseudoreal', 'anime'];
const IMAGE_PRODUCER_SYSTEM_PROMPT = VIDEO_PRODUCER_SYSTEM_PROMPT
  .replace(/\bvideo\b/gi, 'image')
  .replace('camera movement, ', '')
  .replace(' Pick duration in seconds from 4 to 10 (default 5) and aspect_ratio', ' Pick aspect_ratio')
  .replace('"duration":5,', '');

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseProducer(content: string): ProducerResult {
  const stripped = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const first = stripped.indexOf('{');
  const last = stripped.lastIndexOf('}');
  if (first < 0 || last < first) throw new Error('image producer returned invalid JSON');
  try {
    return record(JSON.parse(stripped.slice(first, last + 1)));
  } catch {
    throw new Error('image producer returned invalid JSON');
  }
}

function boundedPrompt(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('image producer returned an empty prompt');
  const prompt = value.trim();
  if (prompt.length <= 600) return prompt;
  const bounded = prompt.slice(0, 600);
  const space = bounded.lastIndexOf(' ');
  return (space > 0 ? bounded.slice(0, space) : bounded).trim();
}

async function produce(input: ImageInput, opts: ImageOpts): Promise<{ style: ImageStyle; prompt: string }> {
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, AbortSignal.timeout(30_000)])
    : AbortSignal.timeout(30_000);
  const response = await (opts.fetchFn ?? fetch)(OPENROUTER_CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
    body: JSON.stringify({
      model: opts.producerModel.replace(/^openrouter\//, ''),
      messages: [
        { role: 'system', content: IMAGE_PRODUCER_SYSTEM_PROMPT },
        { role: 'user', content: input.text },
      ],
    }),
    redirect: 'error',
    signal,
  });
  if (!response.ok) throw new Error(`OpenRouter image producer HTTP ${response.status}`);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error('OpenRouter image producer returned invalid JSON');
  }
  const choices = record(body).choices;
  const message = Array.isArray(choices) ? record(choices[0]).message : undefined;
  const content = record(message).content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('OpenRouter image producer returned an empty response');
  const produced = parseProducer(content);
  const style =
    input.style && VALID_STYLES.includes(input.style)
      ? input.style
      : typeof produced.style === 'string' && VALID_STYLES.includes(produced.style as ImageStyle)
        ? (produced.style as ImageStyle)
        : 'photoreal';
  return { style, prompt: boundedPrompt(produced.prompt) };
}

export async function makeImage(input: ImageInput, opts: ImageOpts): Promise<ImageResult> {
  if (!opts.apiKey) throw new Error('image needs OPENROUTER_API_KEY');
  if (!input.text.trim()) throw new Error('image prompt is required');
  if (!hasOpenArtCredentials(opts)) throw new Error('image needs OPENART_TOKEN or OpenArt CLI credentials');
  const job = await produce(input, opts);
  const configured = opts.models[job.style];
  const models = Array.isArray(configured) ? configured : [configured];
  let lastError: unknown;
  for (const model of models) {
    try {
      const asset = await generateOpenArtAsset({ media: 'image', model, prompt: job.prompt }, opts);
      const extension = new URL(asset.url).pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? 'png';
      return { ...job, model, extension, bytes: asset.bytes };
    } catch (error) {
      lastError = error;
      logImageProvider(job.style, model, error);
      if (opts.signal?.aborted) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('image has no available OpenArt model');
}

function logImageProvider(style: ImageStyle, model: string, error: unknown): void {
  console.log(
    JSON.stringify({
      t: new Date().toISOString(),
      msg: 'image provider failed',
      style,
      model,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}
