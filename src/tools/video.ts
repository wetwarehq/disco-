import type { VideoModels } from '../fleet/config.js';
import { parseDrafts, renderDrafts, shuffle, varyByNarrative, type Limiter, type OptionCount, type OptionDraft } from '../taste/options.js';
import { generateOpenArt, hasOpenArtCredentials, type OpenArtOpts } from './openart.js';

export type VideoStyle = 'photoreal' | 'pseudoreal' | 'anime';

export const VIDEO_PRODUCER_TEMPERATURE: Partial<Record<VideoStyle, number>> = {
  pseudoreal: 1,
  photoreal: 0.2,
};

export interface VideoInput {
  text: string;
  style?: VideoStyle;
}

export interface VideoOpts extends OpenArtOpts {
  apiKey: string;
  klingApiKey?: string;
  models: VideoModels;
  resolution?: string;
  duration?: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

export interface VideoResult {
  style: VideoStyle;
  prompt: string;
  model: string;
  duration: number;
  bytes: Buffer;
}

export interface VideoOption extends OptionDraft {
  bytes: Buffer;
}

export interface VideoOptionsResult {
  style: VideoStyle;
  model: string;
  duration: number;
  options: VideoOption[];
}

interface ProducerResult {
  style?: unknown;
  options?: unknown;
  prompt?: unknown;
  duration?: unknown;
  aspect_ratio?: unknown;
}

interface VideoJob {
  style: VideoStyle;
  prompt: string;
  duration: number;
  aspectRatio: string;
}

type JsonObject = Record<string, unknown>;

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_VIDEO_URL = 'https://openrouter.ai/api/v1/videos';
const OPENROUTER_VIDEO_PREFIX = 'https://openrouter.ai/api/v1/videos/';
const KLING_SUBMIT_URL = 'https://api-singapore.klingai.com/text-to-video/';
const KLING_TASKS_URL = 'https://api-singapore.klingai.com/tasks';
export const VIDEO_PRODUCER_SYSTEM_PROMPT =
  'You are the producer of a short video. Pick its style: photoreal (looks like real camera footage), pseudoreal (looks like real camera footage, but one impossible event happens in it and the shot treats it as ordinary: real lenses, light, physics and textures; never CGI, 3D render, painterly or game-like), or anime (2D anime or cartoon). If the user names a style, keep it. Write one prompt for the video model covering subject, action, setting, camera movement, lighting and mood, in at most 600 characters, present tense, with no meta text. Pick duration in seconds from 4 to 10 (default 5) and aspect_ratio from 16:9, 9:16 or 1:1 (default 16:9; 9:16 when the user asks for vertical, portrait or phone). Reply with only JSON: {"style":"...","prompt":"...","duration":5,"aspect_ratio":"16:9"}';
const VIDEO_OPTIONS_REPLY =
  'Every option shares one style, duration and aspect_ratio, and has its own prompt under the same limits. Reply with only JSON: {"style":"...","duration":5,"aspect_ratio":"16:9","options":[{"label":"...","prompt":"..."}]}';
const VALID_STYLES: readonly VideoStyle[] = ['photoreal', 'pseudoreal', 'anime'];
const VALID_ASPECT_RATIOS = ['16:9', '9:16', '1:1'] as const;

function record(value: unknown): JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};
}

function asMessage(value: unknown): string {
  if (typeof value === 'string' && value) return value;
  if (value !== undefined) return JSON.stringify(value) ?? String(value);
  return 'unknown provider error';
}

function isVideoStyle(value: unknown): value is VideoStyle {
  return typeof value === 'string' && VALID_STYLES.includes(value as VideoStyle);
}

function producerJson(content: string): ProducerResult {
  const stripped = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const first = stripped.indexOf('{');
  const last = stripped.lastIndexOf('}');
  if (first < 0 || last < first) throw new Error('video producer returned invalid JSON');
  try {
    return record(JSON.parse(stripped.slice(first, last + 1)));
  } catch {
    throw new Error('video producer returned invalid JSON');
  }
}

function clampDuration(value: unknown): number {
  const duration = Number(value);
  return Number.isFinite(duration) ? Math.min(10, Math.max(4, Math.trunc(duration))) : 5;
}

function limitPrompt(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('video producer returned an empty prompt');
  const prompt = value.trim();
  if (prompt.length <= 600) return prompt;
  const bounded = prompt.slice(0, 600);
  const space = bounded.lastIndexOf(' ');
  return (space > 0 ? bounded.slice(0, space) : bounded).trim();
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function jsonResponse(response: Response, provider: string): Promise<JsonObject> {
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new Error(`${provider} returned invalid JSON`);
  }
  const body = record(value);
  if (!response.ok) throw new Error(`${provider} HTTP ${response.status}: ${asMessage(body.error ?? body.message)}`);
  return body;
}

type Shot = Omit<VideoJob, 'prompt'>;

async function produce(
  input: VideoInput,
  opts: VideoOpts,
  systemPrompt = VIDEO_PRODUCER_SYSTEM_PROMPT,
): Promise<{ shot: Shot; result: ProducerResult }> {
  const userText = isVideoStyle(input.style) ? `${input.text}\n\nStyle: ${input.style}.` : input.text;
  const temperature = isVideoStyle(input.style) ? VIDEO_PRODUCER_TEMPERATURE[input.style] : undefined;
  const response = await (opts.fetchFn ?? fetch)(OPENROUTER_CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
    body: JSON.stringify({
      model: opts.models.producer.replace(/^openrouter\//, ''),
      ...(temperature !== undefined ? { temperature } : {}),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userText },
      ],
    }),
    redirect: 'error',
    signal: requestSignal(opts.signal, 30_000),
  });
  const body = await jsonResponse(response, 'OpenRouter producer');
  const choices = body.choices;
  const content = Array.isArray(choices) ? record(choices[0]).message : undefined;
  const rawContent = record(content).content;
  if (typeof rawContent !== 'string' || !rawContent.trim()) {
    throw new Error('OpenRouter producer returned an empty response');
  }
  const result = producerJson(rawContent);
  const style = isVideoStyle(input.style) ? input.style : isVideoStyle(result.style) ? result.style : 'photoreal';
  const aspectRatio =
    typeof result.aspect_ratio === 'string' &&
    (VALID_ASPECT_RATIOS as readonly string[]).includes(result.aspect_ratio)
      ? result.aspect_ratio
      : '16:9';
  const duration =
    opts.duration !== undefined && Number.isFinite(opts.duration)
      ? Math.trunc(opts.duration)
      : clampDuration(result.duration);
  return { shot: { style, duration, aspectRatio }, result };
}

function isOpenRouterVideoUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.origin === 'https://openrouter.ai' &&
      url.pathname.startsWith('/api/v1/videos/')
    );
  } catch {
    return false;
  }
}

function statusOf(body: JsonObject): string {
  return typeof body.status === 'string' ? body.status.toLowerCase() : '';
}

function failedStatus(status: string): boolean {
  return ['failed', 'cancelled', 'canceled', 'expired'].includes(status);
}

function errorFrom(body: JsonObject): string {
  return asMessage(body.error ?? body.task_status_msg ?? body.message);
}

async function download(
  url: string,
  headers: Record<string, string>,
  opts: VideoOpts,
  deadline: number,
): Promise<Buffer> {
  const response = await (opts.fetchFn ?? fetch)(url, {
    headers,
    redirect: 'error',
    signal: requestSignal(opts.signal, Math.min(30_000, deadline - Date.now())),
  });
  if (!response.ok) throw new Error(`video download HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function pollDelay(opts: VideoOpts, deadline: number): Promise<void> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('video generation timed out');
  const delay = Math.min(opts.pollIntervalMs ?? 10_000, remaining);
  await sleep(delay, opts.signal);
  if (delay >= remaining || Date.now() >= deadline) throw new Error('video generation timed out');
}

async function openRouterVideo(
  job: VideoJob,
  model: string,
  opts: VideoOpts,
): Promise<Buffer> {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` };
  const response = await (opts.fetchFn ?? fetch)(OPENROUTER_VIDEO_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: model.replace(/^openrouter\//, ''),
      prompt: job.prompt,
      duration: job.duration,
      resolution: opts.resolution ?? '720p',
      aspect_ratio: job.aspectRatio,
    }),
    redirect: 'error',
    signal: requestSignal(opts.signal, 30_000),
  });
  let body = await jsonResponse(response, 'OpenRouter video');
  const deadline = Date.now() + (opts.timeoutMs ?? 15 * 60_000);
  let pollingUrl = typeof body.polling_url === 'string' ? body.polling_url : undefined;
  for (;;) {
    const status = statusOf(body);
    if (failedStatus(status)) throw new Error(`OpenRouter video ${status}: ${errorFrom(body)}`);
    if (status === 'completed' || status === 'succeeded') {
      const urls = body.unsigned_urls;
      const url = Array.isArray(urls) ? urls[0] : undefined;
      if (typeof url !== 'string' || !isOpenRouterVideoUrl(url)) {
        throw new Error('OpenRouter video download URL refused');
      }
      return download(url, headers, opts, deadline);
    }
    if (!pollingUrl || !isOpenRouterVideoUrl(pollingUrl)) {
      throw new Error('OpenRouter video polling URL refused');
    }
    if (Date.now() >= deadline) throw new Error('video generation timed out');
    await pollDelay(opts, deadline);
    const pollResponse = await (opts.fetchFn ?? fetch)(pollingUrl, {
      headers,
      redirect: 'error',
      signal: requestSignal(opts.signal, Math.min(30_000, deadline - Date.now())),
    });
    body = await jsonResponse(pollResponse, 'OpenRouter video poll');
    pollingUrl = typeof body.polling_url === 'string' ? body.polling_url : pollingUrl;
  }
}

function klingData(body: JsonObject): JsonObject {
  const data = body.data;
  return Array.isArray(data) ? record(data[0]) : record(data);
}

function checkKlingCode(body: JsonObject): void {
  if (body.code !== undefined && body.code !== 0) {
    throw new Error(`Kling: ${asMessage(body.message)}`);
  }
}

function klingVideoUrl(task: JsonObject): string | undefined {
  const result = record(task.task_result);
  const videos = result.videos;
  const video = Array.isArray(videos) ? record(videos[0]) : {};
  const url = video.url ?? task.video_url;
  return typeof url === 'string' ? url : undefined;
}

async function klingVideo(job: VideoJob, opts: VideoOpts, model: string): Promise<Buffer> {
  if (!opts.klingApiKey) throw new Error('anime video needs KLING_API_KEY');
  const modelName = model.slice('kling/'.length);
  if (!/^[a-z0-9.-]+$/i.test(modelName)) throw new Error(`invalid Kling model name "${modelName}"`);
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${opts.klingApiKey}` };
  const response = await (opts.fetchFn ?? fetch)(`${KLING_SUBMIT_URL}${modelName}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      prompt: job.prompt,
      duration: job.duration,
      resolution: opts.resolution ?? '1080p',
      aspect_ratio: job.aspectRatio,
    }),
    redirect: 'error',
    signal: requestSignal(opts.signal, 30_000),
  });
  const submitted = await jsonResponse(response, 'Kling submit');
  checkKlingCode(submitted);
  const taskId = klingData(submitted).task_id ?? submitted.task_id;
  if (typeof taskId !== 'string' || !taskId) throw new Error('Kling submit did not return a task id');

  const deadline = Date.now() + (opts.timeoutMs ?? 15 * 60_000);
  for (;;) {
    if (Date.now() >= deadline) throw new Error('video generation timed out');
    await pollDelay(opts, deadline);
    const url = new URL(KLING_TASKS_URL);
    url.searchParams.set('task_ids', taskId);
    const pollResponse = await (opts.fetchFn ?? fetch)(url, {
      headers: { authorization: `Bearer ${opts.klingApiKey}` },
      redirect: 'error',
      signal: requestSignal(opts.signal, Math.min(30_000, deadline - Date.now())),
    });
    const body = await jsonResponse(pollResponse, 'Kling poll');
    checkKlingCode(body);
    const task = klingData(body);
    const status = typeof task.task_status === 'string' ? task.task_status.toLowerCase() : '';
    if (status === 'failed') throw new Error(`Kling video failed: ${errorFrom(task)}`);
    if (status === 'succeed' || status === 'success' || status === 'completed') {
      const videoUrl = klingVideoUrl(task);
      if (!videoUrl) throw new Error('Kling succeeded without a video URL');
      let parsed: URL;
      try {
        parsed = new URL(videoUrl);
      } catch {
        throw new Error('Kling returned an invalid video URL');
      }
      if (parsed.protocol !== 'https:') throw new Error('Kling returned an invalid video URL');
      return download(parsed.href, {}, opts, deadline);
    }
  }
}

async function renderClip(job: VideoJob, model: string, opts: VideoOpts): Promise<Buffer> {
  if (model.startsWith('openart/')) {
    if (!hasOpenArtCredentials(opts)) throw new Error('OpenArt credentials unavailable');
    return generateOpenArt(
      {
        media: 'video',
        model,
        prompt: job.prompt,
        duration: job.duration,
        aspectRatio: job.aspectRatio,
        ...(model.toLowerCase().includes('kling') ? { resolution: '1080p' } : {}),
      },
      opts,
    );
  }
  if (model.startsWith('kling/')) return klingVideo(job, opts, model);
  if (model.startsWith('openrouter/')) return openRouterVideo(job, model, opts);
  throw new Error(`unsupported video provider for "${model}"`);
}

function modelsFor(style: VideoStyle, opts: VideoOpts): string[] {
  const configured = opts.models[style];
  return Array.isArray(configured) ? configured : [configured];
}

function checkInput(input: VideoInput, opts: VideoOpts): void {
  if (!opts.apiKey) throw new Error('video needs OPENROUTER_API_KEY');
  if (!input.text.trim()) throw new Error('video prompt is required');
}

export async function makeVideo(input: VideoInput, opts: VideoOpts): Promise<VideoResult> {
  checkInput(input, opts);
  const { shot, result } = await produce(input, opts);
  const job: VideoJob = { ...shot, prompt: limitPrompt(result.prompt) };
  let lastError: unknown;
  for (const model of modelsFor(job.style, opts)) {
    try {
      const bytes = await renderClip(job, model, opts);
      return { style: job.style, prompt: job.prompt, model, duration: job.duration, bytes };
    } catch (error) {
      lastError = error;
      logVideoProvider('video provider failed', job.style, model, error);
      if (opts.signal?.aborted) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('video has no available provider');
}

/** Clips that each tell a different story. One model makes the whole set, so a pick never compares models. */
export async function makeVideos(
  input: VideoInput,
  opts: VideoOpts & { count: OptionCount; limit: Limiter },
): Promise<VideoOptionsResult> {
  checkInput(input, opts);
  const { shot, result } = await produce(
    input,
    opts,
    `${VIDEO_PRODUCER_SYSTEM_PROMPT}\n\nInstead of one video, ${varyByNarrative(opts.count)} ${VIDEO_OPTIONS_REPLY}`,
  );
  const drafts = shuffle(parseDrafts(result.options, opts.count, limitPrompt));
  let single: VideoOptionsResult | undefined;
  let lastError: unknown;
  for (const model of modelsFor(shot.style, opts)) {
    try {
      const options = await renderDrafts(drafts, async (draft): Promise<VideoOption> => {
        try {
          return { ...draft, bytes: await opts.limit(() => renderClip({ ...shot, prompt: draft.prompt }, model, opts)) };
        } catch (error) {
          logVideoProvider('video option failed', shot.style, model, error);
          throw error;
        }
      });
      const set = { style: shot.style, model, duration: shot.duration, options };
      if (options.length > 1) return set;
      single ??= set;
    } catch (error) {
      lastError = error;
    }
    if (opts.signal?.aborted) throw lastError ?? abortError(opts.signal);
  }
  if (single) return single;
  throw lastError instanceof Error ? lastError : new Error('video has no available provider');
}

function logVideoProvider(msg: string, style: VideoStyle, model: string, error: unknown): void {
  console.log(
    JSON.stringify({
      t: new Date().toISOString(),
      msg,
      style,
      model,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}
