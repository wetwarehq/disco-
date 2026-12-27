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

export interface ImageRenderOpts extends OpenArtOpts {
  apiKey?: string;
  style?: ImageStyle;
}

export interface ImageResult {
  style: ImageStyle;
  prompt: string;
  model: string;
  extension: string;
  bytes: Buffer;
}

export interface ImageRenderResult {
  model: string;
  extension: string;
  mimeType: string;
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

const TRAILING_MIDJOURNEY_FLAGS = [
  /(?:^|\s+)--(?:ar|aspect)\s+\d+(?:\.\d+)?:\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--niji(?:\s+\d+)?\s*$/i,
  /(?:^|\s+)--(?:version|v)\s+\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--style\s+\S+\s*$/i,
  /(?:^|\s+)--(?:stylize|s)\s+\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--(?:chaos|c)\s+\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--(?:quality|q)\s+\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--seed\s+\d+\s*$/i,
  /(?:^|\s+)--no(?:\s+(?!--)\S+)+\s*$/i,
  /(?:^|\s+)--(?:weird|w)\s+\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--tile\s*$/i,
  /(?:^|\s+)--raw\s*$/i,
  /(?:^|\s+)--iw\s+\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--(?:sref|cref)(?:\s+(?!--)\S+)+\s*$/i,
  /(?:^|\s+)--p(?:\s+\S+)?\s*$/i,
];

export function stripMidjourneyFlags(prompt: string): string {
  let result = prompt;
  while (true) {
    const match = TRAILING_MIDJOURNEY_FLAGS.map((flag) => flag.exec(result)).find(Boolean);
    if (!match) return result;
    result = result.slice(0, match.index).trimEnd();
  }
}

function extensionForMimeType(mimeType: string): string {
  const subtype = mimeType.slice('image/'.length).toLowerCase();
  if (subtype === 'jpeg') return 'jpg';
  if (subtype === 'svg+xml') return 'svg';
  return subtype;
}

function mimeTypeForExtension(extension: string): string {
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg';
  if (extension === 'svg') return 'image/svg+xml';
  return `image/${extension}`;
}

async function openRouterImage(
  prompt: string,
  model: string,
  opts: ImageRenderOpts,
): Promise<ImageRenderResult> {
  if (!opts.apiKey) throw new Error('image needs OPENROUTER_API_KEY');
  const response = await (opts.fetchFn ?? fetch)(OPENROUTER_CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
    body: JSON.stringify({
      model: model.replace(/^openrouter\//, ''),
      messages: [{ role: 'user', content: prompt }],
      modalities: ['image', 'text'],
    }),
    redirect: 'error',
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!response.ok) throw new Error(`OpenRouter image render HTTP ${response.status}`);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error('OpenRouter image render returned invalid JSON');
  }
  const choices = record(body).choices;
  const message = Array.isArray(choices) ? record(choices[0]).message : undefined;
  const images = record(message).images;
  const imageUrl = Array.isArray(images) ? record(images[0]).image_url : undefined;
  const dataUrl = record(imageUrl).url;
  if (typeof dataUrl !== 'string') throw new Error('OpenRouter image render returned no image data URL');
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(dataUrl);
  if (!match) throw new Error('OpenRouter image render returned an invalid image data URL');
  const mimeType = match[1]!.toLowerCase();
  return {
    model,
    extension: extensionForMimeType(mimeType),
    mimeType,
    bytes: Buffer.from(match[2]!, 'base64'),
  };
}

export async function renderImagePrompt(
  prompt: string,
  models: string | string[],
  opts: ImageRenderOpts,
): Promise<ImageRenderResult> {
  if (!prompt.trim()) throw new Error('image prompt is required');
  const cleanPrompt = stripMidjourneyFlags(prompt);
  const preferences = Array.isArray(models) ? models : [models];
  let lastError: unknown;
  for (const model of preferences) {
    if (model.startsWith('openart/') && !hasOpenArtCredentials(opts)) continue;
    try {
      if (model.startsWith('openrouter/')) {
        return await openRouterImage(cleanPrompt, model, opts);
      }
      if (model.startsWith('openart/')) {
        const asset = await generateOpenArtAsset({ media: 'image', model, prompt: cleanPrompt }, opts);
        const extension = new URL(asset.url).pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? 'png';
        return { model, extension, mimeType: mimeTypeForExtension(extension), bytes: asset.bytes };
      }
      throw new Error(`unsupported image model: ${model}`);
    } catch (error) {
      lastError = error;
      logImageProvider(opts.style ?? 'photoreal', model, error);
      if (opts.signal?.aborted) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('image has no available provider model');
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
  const job = await produce(input, opts);
  const configured = opts.models[job.style];
  const models = Array.isArray(configured) ? configured : [configured];
  if (models.every((model) => model.startsWith('openart/')) && !hasOpenArtCredentials(opts)) {
    throw new Error('image needs OPENART_TOKEN or OpenArt CLI credentials');
  }
  const result = await renderImagePrompt(job.prompt, models, { ...opts, style: job.style });
  return { ...job, model: result.model, extension: result.extension, bytes: result.bytes };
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
