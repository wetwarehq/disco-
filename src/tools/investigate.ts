import type { ParsedTextResult } from './parse-run.js';
import { gatherSources, type ResearchOptions } from './research.js';

const ABLITERATION_URL = 'https://api.abliteration.ai/v1/chat/completions';
// arlen-1's speed varies from 15s to several minutes for the same request, so the
// report is streamed: a stall is caught by the idle timeout, slow progress is not.
const IDLE_TIMEOUT_MS = 60_000;
const TOTAL_TIMEOUT_MS = 480_000;
// arlen-1 spends reasoning tokens from the same budget as the report.
const MAX_TOKENS = 12_000;

export const INVESTIGATE_PROMPT = `You are disco's dual-use technology assistant (\`[cmd]investigate\`), running in academic-only mode.

You receive a SUBJECT and SOURCES (arXiv and alphaXiv papers with abstracts). Write a scholarly review of the subject as a dual-use technology: what it is, how it works at the level the published literature describes, how it can be misused, and how misuse is detected, mitigated and governed.

Academic-only means: explain mechanisms, evidence, threat models and defences as a review paper would. Do not write operational instructions: no step-by-step procedures, working exploit code, synthesis routes, quantities, or target-specific guidance. Where the subject asks for those, say so in Scope and cover the published science instead.

Cite only papers in SOURCES; never invent a paper, number or link. Label anything the sources don't support as an inference.

Write Markdown in exactly this shape:

### investigate::<kebab-case-slug> (<YYYY-MM-DD>)

**Subject:** <one line restating the subject>

**Scope:** <1-3 sentences: what is covered, and anything left out as operational>

**Mechanisms:** <how the technology works, citing sources>

**Dual-use profile:**
- **Beneficial uses:** <one or two sentences>
- **Misuse potential:** <threat model: who, with what capability, to what effect>

**Defences and governance:**
1. **<measure>** (<paper short names>): <one sentence>
(3-5 items)

**Literature:**
- **<Short name> (<year>)** — <https://www.alphaxiv.org/abs/<arxiv-id>>: <one sentence>
(4-8 items; only papers from SOURCES)

**Open questions:** <one or two unresolved research questions>

If SOURCES is "(none found)", write "No papers found." under Literature and label every technical claim as an inference.

No preamble, no closing summary, no footer, nothing outside that shape.
`;

export interface InvestigateDeps {
  apiKey: string;
  model: string;
  alphaxivApiKey?: string;
  fetchFn?: typeof fetch;
  now?: () => Date;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
}

export function investigateFileName(subject: string): string {
  const slug =
    subject
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60)
      .replace(/-+$/g, '') || 'report';
  return `investigate-${slug}.md`;
}

class InvestigateError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/** Runs on the host: the Abliteration key never reaches a Pi or agy child. */
export async function investigate(
  subject: string,
  deps: InvestigateDeps,
  options: ResearchOptions = {},
): Promise<ParsedTextResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const gathered = await gatherSources(
    subject,
    {
      apiKey: deps.apiKey,
      model: deps.model,
      ...(deps.alphaxivApiKey ? { alphaxivApiKey: deps.alphaxivApiKey } : {}),
      fetchFn,
      ...(deps.now ? { now: deps.now } : {}),
    },
    options.depth ?? 'deep',
  );
  const date = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  const body = JSON.stringify({
    model: deps.model,
    stream: true,
    messages: [
      { role: 'system', content: INVESTIGATE_PROMPT },
      {
        role: 'user',
        content: `SUBJECT: ${subject}\nDATE: ${date}\n\nSOURCES:\n${gathered.sources || '(none found)'}`.toWellFormed(),
      },
    ],
    temperature: 0.2,
    max_tokens: MAX_TOKENS,
  });
  const deadline = AbortSignal.timeout(deps.totalTimeoutMs ?? TOTAL_TIMEOUT_MS);
  const request = async (): Promise<string> => {
    const idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(new Error('Abliteration stalled')), deps.idleTimeoutMs ?? IDLE_TIMEOUT_MS);
    };
    touch();
    try {
      const response = await fetchFn(ABLITERATION_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${deps.apiKey}` },
        body,
        signal: AbortSignal.any([deadline, idle.signal]),
      });
      if (!response.ok || !response.body) {
        throw new InvestigateError(`Abliteration ${response.status}`, response.status >= 500 || response.status === 429);
      }
      const decoder = new TextDecoder();
      let buffer = '';
      let content = '';
      let finish: string | undefined;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        touch();
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let event: { choices?: { finish_reason?: string | null; delta?: { content?: string | null } }[] };
          try {
            event = JSON.parse(data);
          } catch {
            continue;
          }
          const choice = event.choices?.[0];
          if (typeof choice?.delta?.content === 'string') content += choice.delta.content;
          if (choice?.finish_reason) finish = choice.finish_reason;
        }
      }
      // No finish reason means the stream was dropped, which is worth a retry.
      if (finish === undefined) throw new InvestigateError('Abliteration stream ended early', true);
      if (!content.trim()) throw new InvestigateError('Abliteration returned an empty report', false);
      if (finish !== 'stop') throw new InvestigateError('Abliteration report was cut off', false);
      return content.trim();
    } finally {
      clearTimeout(timer);
    }
  };
  let content: string;
  try {
    content = await request();
  } catch (error) {
    // Retry once on a stall, network error, dropped stream, 429 or 5xx, within the same deadline.
    if (deadline.aborted || (error instanceof InvestigateError && !error.retryable)) throw error;
    content = await request();
  }
  const footer = gathered.sources
    ? '-# Academic-only: abstracts read; full PDFs not read.'
    : '-# Academic-only: no papers found; claims are inferences.';
  return { text: `${content}\n\n${footer}` };

}
