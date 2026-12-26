import type { Fetch } from '../context/github.js';
import { RESEARCH_PROMPT } from './research-prompt.js';

const ARXIV_URL = 'https://export.arxiv.org/api/query';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const REQUEST_TIMEOUT_MS = 180_000;
const MAX_PAPERS = 12;
const MAX_SUMMARY_LENGTH = 1200;

export interface ArxivPaper {
  id: string;
  title: string;
  published: string;
  summary: string;
}

export interface ResearchDeps {
  apiKey: string;
  model: string;
  fetchFn?: Fetch;
  now?: () => Date;
}

interface ChatResponse {
  choices?: { message?: { content?: string | null } }[];
}

export function researchTerms(subject: string): string[] {
  const terms = subject.match(/\p{L}{3,}/gu) ?? [];
  const seen = new Set<string>();
  return terms
    .filter((term) => {
      const key = term.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 6);
}

function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal: string) => String.fromCodePoint(Number.parseInt(decimal, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function atomField(entry: string, name: string): string | null {
  const match = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(entry);
  if (!match) return null;
  return decodeXml(match[1]!)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function publishedTime(published: string): number {
  const time = Date.parse(published);
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

export function parseAtom(xml: string): ArxivPaper[] {
  const papers: ArxivPaper[] = [];
  for (const match of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const entry = match[1]!;
    const rawId = atomField(entry, 'id');
    const title = atomField(entry, 'title');
    const publishedValue = atomField(entry, 'published');
    if (!rawId || !title || !publishedValue) continue;
    const idPath = rawId.includes('/abs/') ? rawId.slice(rawId.lastIndexOf('/abs/') + 5) : rawId;
    const id = idPath.replace(/\/+$/, '').replace(/v\d+$/i, '');
    if (!id) continue;
    papers.push({
      id,
      title,
      published: publishedValue.slice(0, 10),
      summary: (atomField(entry, 'summary') ?? '').slice(0, MAX_SUMMARY_LENGTH),
    });
  }
  return papers
    .sort((left, right) => publishedTime(right.published) - publishedTime(left.published))
    .slice(0, MAX_PAPERS);
}

function searchUrl(terms: string[], operator: 'AND' | 'OR'): string {
  const params = new URLSearchParams();
  params.set('search_query', `all:${terms.join(`+${operator}+`)}`);
  params.set('sortBy', 'relevance');
  params.set('max_results', '25');
  return `${ARXIV_URL}?${params.toString()}`;
}

async function searchArxiv(fetchFn: Fetch, terms: string[], operator: 'AND' | 'OR'): Promise<ArxivPaper[]> {
  const response = await fetchFn(searchUrl(terms, operator), {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`arXiv ${response.status}`);
  return parseAtom(await response.text());
}

function sourceList(papers: ArxivPaper[]): string {
  return papers
    .map((paper) => `[arXiv ${paper.id}] ${paper.title} (${paper.published})\n${paper.summary}`)
    .join('\n\n');
}

export async function research(subject: string, deps: ResearchDeps): Promise<string> {
  const fetchFn = deps.fetchFn ?? fetch;
  const terms = researchTerms(subject);
  let papers: ArxivPaper[] = [];
  if (terms.length > 0) {
    papers = await searchArxiv(fetchFn, terms, 'AND');
    if (papers.length === 0) papers = await searchArxiv(fetchFn, terms, 'OR');
  }

  const date = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  const userContent = `SUBJECT: ${subject}\nDATE: ${date}\n\nSOURCES:\n${sourceList(papers)}`;
  const response = await fetchFn(OPENROUTER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${deps.apiKey}` },
    body: JSON.stringify({
      model: deps.model.replace(/^openrouter\//, ''),
      messages: [
        { role: 'system', content: RESEARCH_PROMPT },
        { role: 'user', content: userContent },
      ],
      plugins: [{ id: 'web', max_results: 8 }],
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`OpenRouter ${response.status}`);
  let data: ChatResponse;
  try {
    data = (await response.json()) as ChatResponse;
  } catch {
    throw new Error('OpenRouter returned invalid JSON');
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('empty OpenRouter response');
  return content.trim();
}
