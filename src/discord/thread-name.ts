import { THREAD_NAME_PROMPT } from './thread-prompt.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const FALLBACK_WORDS = ['research', 'thread', 'notes'];

export function fallbackThreadName(subject: string): string {
  const words = subject
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, 3)
    .map((word) => word.slice(0, 20));
  const used = new Set(words);
  for (const word of FALLBACK_WORDS) {
    if (words.length === 3) break;
    if (!used.has(word)) {
      words.push(word);
      used.add(word);
    }
  }
  return `${words.join('-')}-🧵`;
}

export async function threadName(
  subject: string,
  opts: { apiKey: string; model: string; fetchFn?: typeof fetch },
): Promise<string> {
  const fallback = fallbackThreadName(subject);
  try {
    const response = await (opts.fetchFn ?? fetch)(OPENROUTER_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({
        model: opts.model.replace(/^openrouter\//, ''),
        temperature: 0,
        max_tokens: 200,
        messages: [
          { role: 'system', content: THREAD_NAME_PROMPT },
          { role: 'user', content: subject.slice(0, 500) },
        ],
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return fallback;
    const json = (await response.json()) as {
      choices?: { message?: { content?: string | null } }[];
    };
    const content = json.choices?.[0]?.message?.content;
    if (typeof content !== 'string') return fallback;
    const match = /\{[\s\S]*?\}/.exec(content);
    if (!match) return fallback;
    const parsed: unknown = JSON.parse(match[0]);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    const result = parsed as { slugs?: unknown; emoji?: unknown };
    if (
      !Array.isArray(result.slugs) ||
      result.slugs.length !== 3 ||
      !result.slugs.every((slug) => typeof slug === 'string' && /^[a-z0-9]{1,20}$/.test(slug))
    ) {
      return fallback;
    }
    if (typeof result.emoji !== 'string' || !/\p{Extended_Pictographic}/u.test(result.emoji)) return fallback;
    const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(result.emoji)];
    if (graphemes.length !== 1) return fallback;
    return `${result.slugs.join('-')}-${result.emoji}`;
  } catch {
    return fallback;
  }
}
