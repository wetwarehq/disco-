import { parseDrafts, renderDrafts, shuffle, varyByTraits, type OptionCount, type OptionDraft } from '../taste/options.js';
import { generateRecraftBytes, resolveLatestRecraftModel } from './emote-gen.js';
import { midjourneyFlags } from './midjourney.js';

export { midjourneyFlags, stripMidjourneyFlags } from './midjourney.js';

export type ImageStyle = 'photoreal' | 'anime';

export interface ImageInput {
  text: string;
  style?: ImageStyle;
}

export interface ImageOpts {
  apiKey: string;
  producerModel: string;
  count: OptionCount;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

/** `prompt` is the option's Midjourney prompt; `bytes` is a preview rendered from the same text. */
export interface ImageOption extends OptionDraft {
  bytes: Buffer;
  contentType: string;
}

export interface ImageResult {
  style: ImageStyle;
  model: string;
  options: ImageOption[];
}

interface ProducerResult {
  style?: unknown;
  options?: unknown;
  aspect_ratio?: unknown;
}

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const VALID_STYLES: readonly ImageStyle[] = ['photoreal', 'anime'];
const VALID_ASPECT_RATIOS = ['16:9', '9:16', '1:1', '2:3', '3:2'] as const;
const IMAGE_PRODUCER_SYSTEM_PROMPT =
  'You are writing Midjourney prompts. Pick one style for all of them: photoreal (looks like a real photograph or film still) or anime (2D anime or cartoon). If the user names a style, keep it. Write each prompt as comma-separated descriptive phrases covering subject, setting, composition, lighting and mood, in at most 600 characters, with no meta text and no Midjourney parameters (no -- flags). Pick one aspect_ratio for all of them from 16:9, 9:16, 1:1, 2:3 or 3:2 (default 16:9; 9:16 when the user asks for vertical, portrait or phone). Reply with only JSON: {"style":"...","aspect_ratio":"16:9","options":[{"label":"...","prompt":"..."}]}';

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
  const prompt = value.trim().replace(/[\r\n]+/g, ' ');
  if (prompt.length <= 600) return prompt;
  const bounded = prompt.slice(0, 600);
  const space = bounded.lastIndexOf(' ');
  return (space > 0 ? bounded.slice(0, space) : bounded).trim();
}

async function produce(
  input: ImageInput,
  opts: ImageOpts,
): Promise<{ style: ImageStyle; aspectRatio: string; drafts: OptionDraft[] }> {
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, AbortSignal.timeout(30_000)])
    : AbortSignal.timeout(30_000);
  const response = await (opts.fetchFn ?? fetch)(OPENROUTER_CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
    body: JSON.stringify({
      model: opts.producerModel.replace(/^openrouter\//, ''),
      messages: [
        { role: 'system', content: `${IMAGE_PRODUCER_SYSTEM_PROMPT}\n\n${varyByTraits(opts.count)}` },
        {
          role: 'user',
          content: input.style ? `${input.text}\n\nStyle: ${input.style}` : input.text,
        },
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
  const aspectRatio =
    typeof produced.aspect_ratio === 'string' && VALID_ASPECT_RATIOS.includes(produced.aspect_ratio as (typeof VALID_ASPECT_RATIOS)[number])
      ? produced.aspect_ratio
      : '16:9';
  const drafts = parseDrafts(produced.options, opts.count, (prompt) =>
    boundedPrompt(typeof prompt === 'string' ? prompt.trim().replace(/\s--[a-z][\s\S]*$/i, '') : prompt).replace(/`/g, 'ˋ'),
  );
  return { style, aspectRatio, drafts };
}

export async function makeImages(input: ImageInput, opts: ImageOpts): Promise<ImageResult> {
  if (!opts.apiKey) throw new Error('image needs OPENROUTER_API_KEY');
  if (!input.text.trim()) throw new Error('image prompt is required');
  const [{ style, aspectRatio, drafts }, model] = await Promise.all([
    produce(input, opts),
    resolveLatestRecraftModel({ fetchFn: opts.fetchFn, signal: opts.signal }),
  ]);
  const look = style === 'anime' ? '2D anime illustration' : 'photograph';
  const options = await renderDrafts(shuffle(drafts), async ({ label, prompt }): Promise<ImageOption> => ({
    label,
    prompt: `${prompt} ${midjourneyFlags(style, aspectRatio)}`,
    ...(await generateRecraftBytes(model, `${look}, ${prompt}`, opts, aspectRatio)),
  }));
  return { style, model, options };
}
