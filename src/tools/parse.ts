import TurndownService from 'turndown';
import { gfm } from '@joplin/turndown-plugin-gfm';
import { fetchPublicDocument } from './fetch-url.js';

export interface ParsedPage {
  url: string;
  title: string;
  markdown: string;
}

export interface ParseResult {
  url: string;
  title: string;
  pages: ParsedPage[];
  markdown: string;
  truncated: boolean;
}

export interface HtmlToMarkdownResult {
  title: string;
  markdown: string;
  links: string[];
}

const REMOVED_ELEMENTS = ['script', 'style', 'noscript', 'svg', 'template', 'nav', 'header', 'footer', 'aside', 'form', 'iframe'];
const SKIPPED_EXTENSIONS = /\.(?:pdf|zip|gz|png|jpg|jpeg|gif|webp|svg|ico|mp4|mp3|wav|css|js|xml)$/i;
const DEFAULT_MAX_PAGES = 8;
const DEFAULT_MAX_BYTES = 200_000;
const DEFAULT_CONCURRENCY = 3;
const TRUNCATED_MARKER = '\n[truncated]';

export function htmlToMarkdown(html: string, baseUrl: string): HtmlToMarkdownResult {
  const base = new URL(baseUrl);
  let htmlTitle = '';
  let firstHeading = '';
  const links: string[] = [];
  const service = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  service.use(gfm);
  for (const element of REMOVED_ELEMENTS) service.remove(element);
  service.addRule('pageTitle', {
    filter: ['title', 'h1'],
    replacement(content, node) {
      const text = (node.textContent ?? content).replace(/\s+/g, ' ').trim();
      if (node.nodeName.toLowerCase() === 'title') {
        if (!htmlTitle) htmlTitle = text;
        return '';
      }
      if (!firstHeading) firstHeading = text;
      return `\n\n# ${content}\n\n`;
    },
  });
  service.addRule('recordLinks', {
    filter: 'a',
    replacement(content, node) {
      const href = node.getAttribute('href');
      if (!href) return content;
      const resolved = resolveHttpUrl(href, base);
      if (resolved) links.push(resolved.href);
      const destination = href.startsWith('#') ? href : resolved?.href ?? href;
      return `[${content}](${destination})`;
    },
  });
  service.addRule('absoluteImages', {
    filter: 'img',
    replacement(_content, node) {
      const src = node.getAttribute('src');
      if (!src) return '';
      const resolved = resolveHttpUrl(src, base);
      const destination = src.startsWith('#') ? src : resolved?.href ?? src;
      const alt = node.getAttribute('alt') ?? '';
      const title = node.getAttribute('title');
      return `![${alt}](${destination}${title ? ` "${title}"` : ''})`;
    },
  });

  const markdown = service.turndown(html).trim();
  return {
    title: htmlTitle || firstHeading || base.hostname,
    markdown,
    links,
  };
}

export async function crawl(
  url: string,
  opts: {
    maxPages?: number;
    maxBytes?: number;
    concurrency?: number;
    fetchDocument?: typeof fetchPublicDocument;
    now?: () => Date;
  } = {},
): Promise<ParseResult> {
  const fetchDocument = opts.fetchDocument ?? fetchPublicDocument;
  const startUrl = new URL(url);
  startUrl.hash = '';
  const start = await fetchDocument(startUrl.href);
  const startPage = parseDocument(start);
  const maxPages = positiveInteger(opts.maxPages, DEFAULT_MAX_PAGES);
  const maxBytes = nonNegativeInteger(opts.maxBytes, DEFAULT_MAX_BYTES);
  const concurrency = positiveInteger(opts.concurrency, DEFAULT_CONCURRENCY);
  const startFinalUrl = startPage.url;
  const seenLinks = new Set([canonicalPageUrl(startUrl.href), canonicalPageUrl(startFinalUrl)]);
  const seenPages = new Set([canonicalPageUrl(startFinalUrl)]);
  const host = equivalentHost(new URL(startFinalUrl).hostname);
  const links =
    start.contentType === 'text/html' || start.contentType === 'application/xhtml+xml'
      ? htmlToMarkdown(start.body, start.url).links
      : [];
  const children: string[] = [];

  for (const link of links) {
    if (children.length >= maxPages - 1) break;
    const candidate = eligibleLink(link, start.url, host);
    if (!candidate) continue;
    const candidateKey = canonicalPageUrl(candidate);
    if (seenLinks.has(candidateKey)) continue;
    seenLinks.add(candidateKey);
    children.push(candidate);
  }

  const childDocuments = await mapLimit(children, concurrency, async (childUrl) => {
    try {
      return await fetchDocument(childUrl);
    } catch {
      return null;
    }
  });
  const pages = [startPage];
  for (const child of childDocuments) {
    if (!child) continue;
    try {
      const finalUrl = new URL(child.url);
      if (
        (finalUrl.protocol !== 'http:' && finalUrl.protocol !== 'https:') ||
        equivalentHost(finalUrl.hostname) !== host
      ) {
        continue;
      }
      const key = canonicalPageUrl(finalUrl.href);
      if (seenPages.has(key)) continue;
      seenPages.add(key);
      pages.push(parseDocument(child));
    } catch {}
  }
  const date = (opts.now ?? (() => new Date()))().toISOString().slice(0, 10);
  const markdown = flatten(startPage, pages, date);
  const capped = capUtf8(markdown, maxBytes);

  return {
    url: startPage.url,
    title: startPage.title,
    pages,
    markdown: capped.markdown,
    truncated: capped.truncated,
  };
}

function parseDocument(document: { url: string; contentType: string; body: string }): ParsedPage {
  const baseUrl = stripFragment(document.url);
  const hostname = new URL(baseUrl).hostname;
  if (document.contentType === 'text/html' || document.contentType === 'application/xhtml+xml') {
    const parsed = htmlToMarkdown(document.body, baseUrl);
    return { url: baseUrl, title: parsed.title, markdown: parsed.markdown };
  }
  const markdown =
    document.contentType === 'application/json' ? `\`\`\`json\n${document.body}\n\`\`\`` : document.body;
  return { url: baseUrl, title: hostname, markdown };
}

function flatten(start: ParsedPage, pages: ParsedPage[], date: string): string {
  const pageList = pages.map((page, index) => `${index + 1}. [${page.title}](${page.url})`).join('\n');
  return [
    `# ${start.title}`,
    `Source: ${start.url}\nCrawled: ${pages.length} pages on ${date}`,
    `## Pages\n${pageList}`,
    '---',
    ...pages.flatMap((page) => [`## ${page.title}`, page.url, page.markdown]),
  ].join('\n\n');
}

function eligibleLink(link: string, baseUrl: string, host: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(link, baseUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (equivalentHost(parsed.hostname) !== host || SKIPPED_EXTENSIONS.test(parsed.pathname)) return null;
  parsed.hash = '';
  return parsed.href;
}

function resolveHttpUrl(value: string, base: URL): URL | null {
  try {
    const parsed = new URL(value, base);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
}

function canonicalPageUrl(value: string): string {
  const parsed = new URL(value);
  parsed.hash = '';
  parsed.hostname = equivalentHost(parsed.hostname);
  return parsed.href;
}

function equivalentHost(hostname: string): string {
  const host = hostname.toLowerCase();
  return host.startsWith('www.') ? host.slice(4) : host;
}

function stripFragment(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  return parsed.href;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.floor(value!)) : fallback;
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value!)) : fallback;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function capUtf8(text: string, maxBytes: number): { markdown: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= maxBytes) return { markdown: text, truncated: false };
  const markerBytes = Buffer.byteLength(TRUNCATED_MARKER, 'utf8');
  const prefixBudget = Math.max(0, maxBytes - markerBytes);
  const prefix = takeUtf8(text, prefixBudget);
  if (maxBytes < markerBytes) return { markdown: takeUtf8(TRUNCATED_MARKER, maxBytes), truncated: true };
  return { markdown: `${prefix}${TRUNCATED_MARKER}`, truncated: true };
}

function takeUtf8(text: string, maxBytes: number): string {
  let output = '';
  let bytes = 0;
  for (const character of text) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > maxBytes) break;
    output += character;
    bytes += characterBytes;
  }
  return output;
}
