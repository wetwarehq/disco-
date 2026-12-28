import type { ParsedTextResult } from './parse-run.js';
import { gatherSources, type ResearchOptions } from './research.js';

const ABLITERATION_URL = 'https://api.abliteration.ai/v1/chat/completions';
const REQUEST_TIMEOUT_MS = 180_000;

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

-# Academic-only: abstracts read; full PDFs not read.

No preamble, no closing summary, nothing outside that shape.
`;

export interface InvestigateDeps {
  apiKey: string;
  model: string;
  alphaxivApiKey?: string;
  fetchFn?: typeof fetch;
  now?: () => Date;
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
  const response = await fetchFn(ABLITERATION_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${deps.apiKey}` },
    body: JSON.stringify({
      model: deps.model,
      messages: [
        { role: 'system', content: INVESTIGATE_PROMPT },
        { role: 'user', content: `SUBJECT: ${subject}\nDATE: ${date}\n\nSOURCES:\n${gathered.sources}`.toWellFormed() },
      ],
      temperature: 0.2,
      max_tokens: 4000,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Abliteration ${response.status}`);
  const result = (await response.json()) as { choices?: { message?: { content?: string | null } }[] };
  const content = result.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('Abliteration returned an empty report');
  return { text: content.trim() };
}
