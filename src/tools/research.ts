import type { Fetch } from '../context/github.js';
import { runAgentLoop } from '../agent/loop.js';
import { RESEARCH_PROMPT } from './research-prompt.js';
import type { ParseResult } from './parse.js';
import { citedPageBlock, parseFirstUrl, parsedContext, type ParsedTextResult } from './parse-run.js';

const ARXIV_URL = 'https://export.arxiv.org/api/query';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const ALPHAXIV_URL = 'https://api.alphaxiv.org/mcp/v1';
const REQUEST_TIMEOUT_MS = 180_000;
const MAX_PAPERS = 12;
const MAX_SUMMARY_LENGTH = 1200;
const ALPHAXIV_TIMEOUT_MS = 60_000;
const ALPHAXIV_PAPER_TIMEOUT_MS = 30_000;
const MAX_ALPHAXIV_TEXT_LENGTH = 12_000;
const MAX_ALPHAXIV_REPORT_LENGTH = 6_000;
const MAX_ALPHAXIV_CODE_LENGTH = 600;
const MAX_ALPHAXIV_PAPERS = 4;

export interface ArxivPaper {
  id: string;
  title: string;
  published: string;
  summary: string;
}

export interface ResearchDeps {
  apiKey: string;
  model: string;
  alphaxivApiKey?: string;
  fetchFn?: Fetch;
  now?: () => Date;
  parse?: (url: string) => Promise<ParseResult>;
}

export interface ResearchOptions {
  depth?: 'quick' | 'deep';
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanAlphaxivText(value: string): string {
  const cleaned = value.replace(/https?:\/\/[^\s<>"'`)\]]+/gi, (matched) => {
    const punctuation = /[.,!?;:]+$/.exec(matched)?.[0] ?? '';
    const candidate = punctuation ? matched.slice(0, -punctuation.length) : matched;
    try {
      const url = new URL(candidate);
      if (!/(^|\.)alphaxiv\.org$/i.test(url.hostname)) return matched;
      for (const key of [...url.searchParams.keys()]) {
        if (/^utm_/i.test(key)) url.searchParams.delete(key);
      }
      return `${url.origin}${url.pathname}${url.search}${url.hash}${punctuation}`;
    } catch {
      return matched;
    }
  });
  return cleaned.trim();
}

function parseAlphaxivResponse(payload: unknown): string | null {
  if (!isRecord(payload) || 'error' in payload || !isRecord(payload.result)) return null;
  const result = payload.result;
  if (result.isError === true || !Array.isArray(result.content)) return null;
  const text = result.content
    .filter((item): item is Record<string, unknown> => isRecord(item))
    .filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text as string)
    .join('\n');
  const cleaned = cleanAlphaxivText(text);
  return cleaned || null;
}

export async function callAlphaxivTool(
  fetchFn: Fetch,
  apiKey: string,
  name: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<string | null> {
  try {
    const response = await fetchFn(ALPHAXIV_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const body = await response.text();
    let payload: unknown;
    if (response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
      const dataLine = body.split(/\r?\n/).filter((line) => line.startsWith('data:')).at(-1);
      if (!dataLine) return null;
      payload = JSON.parse(dataLine.slice('data:'.length).trimStart()) as unknown;
    } else {
      payload = JSON.parse(body) as unknown;
    }
    return parseAlphaxivResponse(payload);
  } catch {
    return null;
  }
}

export async function discoverAlphaxiv(
  fetchFn: Fetch,
  apiKey: string,
  subject: string,
  difficulty = 5,
): Promise<string | null> {
  const trimmedSubject = subject.trim();
  const text = await callAlphaxivTool(
    fetchFn,
    apiKey,
    'discover_papers',
    {
      keywords: [trimmedSubject.slice(0, 200)],
      question: trimmedSubject,
      difficulty,
      prioritize: 'recency',
    },
    ALPHAXIV_TIMEOUT_MS,
  );
  return text?.slice(0, MAX_ALPHAXIV_TEXT_LENGTH) ?? null;
}

export interface AlphaxivPaperReport {
  id: string;
  report: string | null;
  code: string | null;
}

export async function getAlphaxivPaperReports(
  fetchFn: Fetch,
  apiKey: string,
  text: string,
): Promise<AlphaxivPaperReport[]> {
  const ids = [...text.matchAll(/\[ID=([^\]\s]+)\]/g)]
    .slice(0, MAX_ALPHAXIV_PAPERS)
    .map((match) => match[1]!);
  return Promise.all(
    ids.map(async (id) => {
      const url = `https://www.alphaxiv.org/abs/${id}`;
      const [report, code] = await Promise.all([
        callAlphaxivTool(fetchFn, apiKey, 'get_paper_content', { url }, ALPHAXIV_PAPER_TIMEOUT_MS),
        callAlphaxivTool(fetchFn, apiKey, 'get_paper_code', { url }, ALPHAXIV_PAPER_TIMEOUT_MS),
      ]);
      const cappedCode = code?.slice(0, MAX_ALPHAXIV_CODE_LENGTH) ?? null;
      return {
        id,
        report: report?.slice(0, MAX_ALPHAXIV_REPORT_LENGTH) ?? null,
        code: cappedCode && /https?:\/\/(www\.)?github\.com\//i.test(cappedCode) ? cappedCode : null,
      };
    }),
  );
}

export async function gatherSources(
  subject: string,
  deps: ResearchDeps,
  depth: NonNullable<ResearchOptions['depth']>,
): Promise<{ sources: string; hasCodeText: boolean }> {
  const fetchFn = deps.fetchFn ?? fetch;
  const terms = researchTerms(subject);
  const arxivPromise = (async () => {
    let papers: ArxivPaper[] = [];
    if (terms.length > 0) {
      papers = await searchArxiv(fetchFn, terms, 'AND');
      if (papers.length === 0) papers = await searchArxiv(fetchFn, terms, 'OR');
    }
    return papers;
  })();
  const alphaxivPromise = deps.alphaxivApiKey
    ? (async () => {
        const text = await discoverAlphaxiv(fetchFn, deps.alphaxivApiKey!, subject, depth === 'quick' ? 3 : 7);
        const reports = text && depth === 'deep' ? await getAlphaxivPaperReports(fetchFn, deps.alphaxivApiKey!, text) : [];
        return { text, reports };
      })()
    : Promise.resolve({ text: null, reports: [] as AlphaxivPaperReport[] });
  const [papers, alphaxiv] = await Promise.all([arxivPromise, alphaxivPromise]);

  const date = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  const paperReports = alphaxiv.reports
    .filter((paper) => paper.report || paper.code)
    .map(
      (paper) =>
        `\n### ${paper.id}${paper.report ? `\n${paper.report}` : ''}${paper.code ? `\n#### code\n${paper.code}` : ''}`,
    )
    .join('');
  const reportSection = depth === 'deep' && paperReports ? `\n\n## alphaXiv paper reports${paperReports}` : '';
  const sources = alphaxiv.text
    ? `## alphaXiv discover_papers\n${alphaxiv.text}${reportSection}\n\n## arXiv\n${sourceList(papers)}`
    : sourceList(papers);
  const hasCodeText = depth === 'deep' && alphaxiv.reports.some((paper) => paper.code);
  return { sources, hasCodeText };
}

export async function research(
  subject: string,
  deps: ResearchDeps,
  options: ResearchOptions = {},
): Promise<ParsedTextResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const depth = options.depth ?? 'deep';
  const [gathered, parsed] = await Promise.all([
    gatherSources(subject, deps, depth),
    deps.parse ? parseFirstUrl(subject, deps.parse).catch(() => null) : Promise.resolve(null),
  ]);
  const sources = [parsed ? citedPageBlock(parsed) : '', gathered.sources].filter(Boolean).join('\n\n');
  const { hasCodeText } = gathered;
  const date = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  const userContent =
    `SUBJECT: ${subject}\nDATE: ${date}\n\nSOURCES:\n${sources}` +
    (hasCodeText
      ? "\n\nWhen a paper's source lists an implementation, add its GitHub link after that paper in Frontier papers."
      : '');
  try {
    const { RESEARCH_TOOLS_NOTE, researchTools } = await import('./research-agent.js');
    const result = await runAgentLoop({
      apiKey: deps.apiKey,
      model: deps.model,
      instructions: `${RESEARCH_PROMPT}\n\n${RESEARCH_TOOLS_NOTE}`,
      input: userContent,
      tools: researchTools(deps),
      plugins: [{ id: 'web', max_results: 8 }],
      maxSteps: 12,
      maxCostUsd: 0.5,
      timeoutMs: 240_000,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    });
    return { text: result.text, ...(parsed ? { context: parsedContext(parsed) } : {}) };
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    for (const secret of [deps.apiKey, deps.alphaxivApiKey]) {
      if (secret) message = message.replaceAll(secret, '[REDACTED]');
    }
    console.error('research agent failed, falling back', { error: message });
  }

  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetchFn(OPENROUTER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${deps.apiKey}` },
    body: JSON.stringify({
      model: deps.model.replace(/^openrouter\//, ''),
      messages: [
        { role: 'system', content: RESEARCH_PROMPT },
        { role: 'user', content: userContent.toWellFormed() },
      ],
      plugins: [{ id: 'web', max_results: 8 }],
    }),
    signal,
  });
  if (!response.ok) throw new Error(`OpenRouter ${response.status}`);
  let data: ChatResponse;
  try {
    data = (await response.json()) as ChatResponse;
  } catch {
    if (signal.aborted) throw new Error('OpenRouter request timed out');
    throw new Error('OpenRouter returned invalid JSON');
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('empty OpenRouter response');
  return { text: content.trim(), ...(parsed ? { context: parsedContext(parsed) } : {}) };
}
