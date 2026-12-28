import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import type { VideoModels } from '../fleet/config.js';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import { extname, join } from 'node:path';
import {
  generateOpenArt,
  hasOpenArtCredentials,
  openArtHome,
  type OpenArtOpts,
} from './openart.js';
import { AnchorElementLattice } from '../references/lattice.js';
import { ingestReferences, type ReferenceAsset, type ReferenceInput } from '../references/ingest.js';

export type VideoStyle = 'photoreal' | 'pseudoreal' | 'anime';

export interface VideoInput {
  text: string;
  style?: VideoStyle;
  references?: ReferenceInput[];
}

export interface VideoOpts extends OpenArtOpts {
  apiKey: string;
  klingApiKey?: string;
  models: VideoModels;
  resolution?: string;
  duration?: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  referenceRoots?: readonly string[];
  lookupFn?: (
    hostname: string,
    options: { all: true },
  ) => Promise<readonly { address: string; family: number }[]>;
}

export interface VideoResult {
  style: VideoStyle;
  prompt: string;
  model: string;
  duration: number;
  bytes: Buffer;
  references?: {
    count: number;
    root: string;
    mode: 'first_frame' | 'input_references' | 'image2video' | 'text';
    retention: number;
  };
}

interface ProducerResult {
  style?: unknown;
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
const BLOCKED_REFERENCE_IPV4 = new BlockList();
for (const [subnet, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED_REFERENCE_IPV4.addSubnet(subnet, prefix, 'ipv4');
}
const BLOCKED_REFERENCE_IPV6 = new BlockList();
for (const [subnet, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  BLOCKED_REFERENCE_IPV6.addSubnet(subnet, prefix, 'ipv6');
}
export const VIDEO_PRODUCER_SYSTEM_PROMPT =
  'You are the producer of a short video. Pick its style: photoreal (looks like real camera footage), pseudoreal (looks like real camera footage, but one impossible event happens in it and the shot treats it as ordinary: real lenses, light, physics and textures; never CGI, 3D render, painterly or game-like), or anime (2D anime or cartoon). If the user names a style, keep it. Write one prompt for the video model covering subject, action, setting, camera movement, lighting and mood, in at most 600 characters, present tense, with no meta text. Pick duration in seconds from 4 to 10 (default 5) and aspect_ratio from 16:9, 9:16 or 1:1 (default 16:9; 9:16 when the user asks for vertical, portrait or phone). Reply with only JSON: {"style":"...","prompt":"...","duration":5,"aspect_ratio":"16:9"}. When reference images or anchors are given, keep those characters, objects and environments recognisably the same, describe them concretely, and never mention references or images.';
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

async function produce(
  input: VideoInput,
  opts: VideoOpts,
  lattice?: AnchorElementLattice,
): Promise<VideoJob> {
  const images = lattice?.imageAssets(4) ?? [];
  const text = input.text.trim() || (images.length ? 'Animate the reference.' : 'Bring the referenced scene to life.');
  let userText = lattice ? `${text}\n\nReference anchors: ${lattice.cues()}` : text;
  if (isVideoStyle(input.style)) userText += `\n\nStyle: ${input.style}.`;
  const userContent = lattice
    ? [
        { type: 'text', text: userText },
        ...images.map((asset) => ({
          type: 'image_url',
          image_url: { url: asset.url ?? asset.dataUrl! },
        })),
      ]
    : userText;
  const response = await (opts.fetchFn ?? fetch)(OPENROUTER_CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
    body: JSON.stringify({
      model: opts.models.producer.replace(/^openrouter\//, ''),
      messages: [
        { role: 'system', content: VIDEO_PRODUCER_SYSTEM_PROMPT },
        { role: 'user', content: userContent },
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
  return {
    style,
    prompt: limitPrompt(result.prompt),
    duration: clampDuration(result.duration),
    aspectRatio,
  };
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

function ipv6Groups(address: string): string[] | undefined {
  let normalized = address.toLowerCase().split('%', 1)[0]!;
  if (isIP(normalized) !== 6) return undefined;
  if (normalized.includes('.')) {
    const separator = normalized.lastIndexOf(':');
    const ipv4 = normalized.slice(separator + 1);
    if (isIP(ipv4) !== 4) return undefined;
    const octets = ipv4.split('.').map(Number);
    const high = ((octets[0]! << 8) | octets[1]!).toString(16);
    const low = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, separator)}:${high}:${low}`;
  }
  const compression = normalized.indexOf('::');
  const left = compression < 0 ? normalized.split(':') : normalized.slice(0, compression).split(':').filter(Boolean);
  const right = compression < 0 ? [] : normalized.slice(compression + 2).split(':').filter(Boolean);
  const zeros = compression < 0 ? 0 : 8 - left.length - right.length;
  if ((compression < 0 && left.length !== 8) || zeros < 1) return undefined;
  const groups = [...left, ...Array.from({ length: zeros }, () => '0'), ...right];
  return groups.length === 8 && groups.every((group) => /^[0-9a-f]{1,4}$/.test(group)) ? groups : undefined;
}

function mappedIpv4(address: string): string | undefined {
  const groups = ipv6Groups(address);
  if (!groups || groups.slice(0, 5).some((group) => group !== '0') || groups[5] !== 'ffff') return undefined;
  const high = Number.parseInt(groups[6]!, 16);
  const low = Number.parseInt(groups[7]!, 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

function isBlockedReferenceAddress(address: string, family: number): boolean {
  const normalized = address.split('%', 1)[0]!;
  if (family === 4 || isIP(normalized) === 4) return BLOCKED_REFERENCE_IPV4.check(normalized, 'ipv4');
  const mapped = mappedIpv4(normalized);
  return (
    (mapped !== undefined && BLOCKED_REFERENCE_IPV4.check(mapped, 'ipv4')) ||
    BLOCKED_REFERENCE_IPV6.check(normalized, 'ipv6')
  );
}

async function assertPublicReferenceHost(url: string, opts: VideoOpts): Promise<void> {
  const hostname = new URL(url).hostname.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  const addresses = family
    ? [{ address: hostname, family }]
    : opts.lookupFn
      ? await opts.lookupFn(hostname, { all: true })
      : await dnsLookup(hostname, { all: true });
  if (addresses.some(({ address, family: addressFamily }) => isBlockedReferenceAddress(address, addressFamily))) {
    throw new Error('reference URL resolves to a private address');
  }
}

interface VideoModelCapability {
  id: string;
  supported_frame_images?: string[] | null;
  input_modalities?: Array<string | { type?: string }> | null;
}

let videoModelCatalogPromise: Promise<VideoModelCapability[]> | undefined;

export function resetVideoModelCatalog(): void {
  videoModelCatalogPromise = undefined;
}

async function videoModelCatalog(opts: VideoOpts): Promise<VideoModelCapability[] | null> {
  if (!videoModelCatalogPromise) {
    videoModelCatalogPromise = (async () => {
      const response = await (opts.fetchFn ?? fetch)('https://openrouter.ai/api/v1/videos/models', {
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`OpenRouter video model catalog HTTP ${response.status}`);
      const payload = record(await response.json());
      if (!Array.isArray(payload.data)) throw new Error('OpenRouter video model catalog returned invalid data');
      return payload.data
        .map((value) => record(value))
        .filter((value): value is JsonObject & { id: string } => typeof value.id === 'string')
        .map((value) => ({
          id: value.id,
          ...(Array.isArray(value.supported_frame_images)
            ? { supported_frame_images: value.supported_frame_images.filter((item): item is string => typeof item === 'string') }
            : { supported_frame_images: value.supported_frame_images === null ? null : undefined }),
          ...(Array.isArray(value.input_modalities)
            ? {
                input_modalities: value.input_modalities.filter(
                  (item): item is string | { type?: string } =>
                    typeof item === 'string' ||
                    (typeof item === 'object' && item !== null && !Array.isArray(item)),
                ) as Array<string | { type?: string }>,
              }
            : {}),
        }));
    })();
  }
  try {
    return await videoModelCatalogPromise;
  } catch {
    videoModelCatalogPromise = undefined;
    return null;
  }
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
  lattice?: AnchorElementLattice,
): Promise<{ bytes: Buffer; mode: 'first_frame' | 'input_references' | 'text' }> {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` };
  const images = lattice?.imageAssets(4) ?? [];
  let mode: 'first_frame' | 'input_references' | 'text' = 'text';
  const imageFields: JsonObject = {};
  if (images.length) {
    const catalog = await videoModelCatalog(opts);
    const capability = catalog?.find((entry) => entry.id === model.replace(/^openrouter\//, ''));
    if (capability?.supported_frame_images?.includes('first_frame')) {
      const primary = lattice!.primaryImage()!;
      imageFields.frame_images = [{
        type: 'image_url',
        image_url: { url: primary.url ?? primary.dataUrl! },
        frame_type: 'first_frame',
      }];
      mode = 'first_frame';
    } else {
      const acceptsImages = capability?.input_modalities?.some(
        (modality) => modality === 'image' || (typeof modality === 'object' && modality.type === 'image'),
      );
      if (acceptsImages || catalog === null) {
        imageFields.input_references = images.map((asset) => ({
          type: 'image_url',
          image_url: { url: asset.url ?? asset.dataUrl! },
        }));
        mode = 'input_references';
      }
    }
  }
  const response = await (opts.fetchFn ?? fetch)(OPENROUTER_VIDEO_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: model.replace(/^openrouter\//, ''),
      prompt: job.prompt,
      duration: job.duration,
      resolution: opts.resolution ?? '720p',
      aspect_ratio: job.aspectRatio,
      ...imageFields,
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
      return { bytes: await download(url, headers, opts, deadline), mode };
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

async function materializeOpenArtImage(asset: ReferenceAsset, opts: VideoOpts): Promise<string> {
  let bytes: Buffer;
  let contentType: string;
  if (asset.dataUrl) {
    const match = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]*={0,2})$/i.exec(asset.dataUrl);
    if (!match) throw new Error('invalid reference image data URL');
    bytes = Buffer.from(match[2]!, 'base64');
    contentType = `image/${match[1]!.toLowerCase()}`;
  } else if (asset.url) {
    await assertPublicReferenceHost(asset.url, opts);
    const response = await (opts.fetchFn ?? fetch)(asset.url, {
      redirect: 'error',
      signal: requestSignal(opts.signal, 10_000),
    });
    if (!response.ok) throw new Error(`reference image download HTTP ${response.status}`);
    contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (!contentType.startsWith('image/')) throw new Error('reference URL did not return an image');
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > 10 * 1024 * 1024) {
      throw new Error('reference image exceeds OpenArt size limit');
    }
    const reader = response.body?.getReader();
    if (!reader) {
      bytes = Buffer.alloc(0);
    } else {
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > 10 * 1024 * 1024) {
            await reader.cancel().catch(() => {});
            throw new Error('reference image exceeds OpenArt size limit');
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
      bytes = Buffer.concat(chunks, total);
    }
  } else {
    throw new Error('reference image has no source');
  }
  if (bytes.length > 10 * 1024 * 1024) throw new Error('reference image exceeds OpenArt size limit');
  const typeExt: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
  };
  const ext = typeExt[contentType] ?? extname(asset.name).slice(1).toLowerCase();
  if (!['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) {
    throw new Error('unsupported OpenArt reference image type');
  }
  const refsDir = join(openArtHome(opts), 'refs');
  await mkdir(refsDir, { recursive: true });
  const path = join(refsDir, `${asset.id}-${randomUUID()}.${ext}`);
  await writeFile(path, bytes, { mode: 0o600 });
  return path;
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

export async function makeVideo(input: VideoInput, opts: VideoOpts): Promise<VideoResult> {
  if (!opts.apiKey) throw new Error('video needs OPENROUTER_API_KEY');
  const assets = input.references?.length
    ? await ingestReferences(input.references, {
        ...(opts.referenceRoots?.length
          ? { allowedRoots: opts.referenceRoots, allowDirectoryInputs: true }
          : {}),
      })
    : [];
  const lattice = assets.length ? await AnchorElementLattice.build(assets, { context: input.text }) : undefined;
  if (!input.text.trim() && !lattice?.size) throw new Error('video prompt is required');
  const job = await produce(input, opts, lattice);
  const transport = lattice?.transport(job.prompt);
  if (transport) {
    const retention = transport.anchors.length
      ? transport.anchors.reduce((sum, anchor) => sum + anchor.retention, 0) / transport.anchors.length
      : 1;
    console.log(JSON.stringify({
      msg: 'video anchor transport',
      root: transport.root,
      retention,
      holonomyRad: transport.holonomyRad,
      anchors: transport.anchors,
    }));
  }
  const meanRetention = transport?.anchors.length
    ? transport.anchors.reduce((sum, anchor) => sum + anchor.retention, 0) / transport.anchors.length
    : 1;
  if (opts.duration !== undefined && Number.isFinite(opts.duration)) job.duration = Math.trunc(opts.duration);
  const configured = opts.models[job.style];
  const models = Array.isArray(configured) ? configured : [configured];
  let lastError: unknown;
  for (const model of models) {
    try {
      let bytes: Buffer;
      let mode: NonNullable<VideoResult['references']>['mode'] = 'text';
      if (model.startsWith('openart/')) {
        if (!hasOpenArtCredentials(opts)) {
          lastError = new Error('OpenArt credentials unavailable');
          logVideoProvider('video provider failed', job.style, model, lastError);
          continue;
        }
        const openArtModel = model.slice('openart/'.length);
        const primary = lattice?.primaryImage();
        let image: string | undefined;
        if (primary) {
          try {
            image = await materializeOpenArtImage(primary, opts);
          } catch (error) {
            logVideoProvider('video reference image materialization failed', job.style, model, error);
          }
        }
        try {
          bytes = await generateOpenArt({
            media: 'video',
            model,
            prompt: job.prompt,
            duration: job.duration,
            aspectRatio: job.aspectRatio,
            ...(openArtModel.toLowerCase().includes('kling') ? { resolution: '1080p' } : {}),
            ...(image ? { image } : {}),
          }, opts);
          if (image) mode = 'image2video';
        } finally {
          if (image) await rm(image, { force: true });
        }
      } else if (model.startsWith('kling/')) {
        if (!opts.klingApiKey) {
          lastError = new Error('anime video needs KLING_API_KEY');
          logVideoProvider('video provider failed', job.style, model, lastError);
          continue;
        }
        bytes = await klingVideo(job, opts, model);
      } else if (model.startsWith('openrouter/')) {
        const result = await openRouterVideo(job, model, opts, lattice);
        bytes = result.bytes;
        mode = result.mode;
      } else {
        throw new Error(`unsupported video provider for "${model}"`);
      }
      return {
        style: job.style,
        prompt: job.prompt,
        model,
        duration: job.duration,
        bytes,
        ...(lattice
          ? {
              references: {
                count: lattice.size,
                root: lattice.root(),
                mode,
                retention: meanRetention,
              },
            }
          : {}),
      };
    } catch (error) {
      lastError = error;
      logVideoProvider('video provider failed', job.style, model, error);
      if (opts.signal?.aborted) throw error;
    }
  }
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
