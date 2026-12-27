import { publicFetch, validateUrl } from '../tools/fetch-url.js';
import type { FeedItem } from './types.js';

const MAX_ITEMS = 50;
const MAX_TITLE = 300;
const MAX_SUMMARY = 1000;
const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT_MS = 20_000;
const USER_AGENT = 'disco-news/1 (+https://github.com/wetwarehq/disco-)';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name: string) => {
    if (name[0] === '#') {
      const code = name[1]?.toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    }
    return ENTITIES[name.toLowerCase()] ?? match;
  });
}

function plain(value: string, max: number): string {
  const cdata = value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  // Feed bodies are usually entity-escaped HTML, so decode, strip tags, then decode what the HTML itself escaped.
  const text = decodeEntities(decodeEntities(cdata).replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, max).toWellFormed();
}

function element(xml: string, names: string[]): string | null {
  for (const name of names) {
    const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i').exec(xml);
    if (match) return match[1]!;
  }
  return null;
}

function atomLink(entry: string): string {
  let fallback = '';
  for (const match of entry.matchAll(/<link\b([^>]*)\/?>/gi)) {
    const attrs = match[1]!;
    const href = /\bhref\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1];
    if (!href) continue;
    const rel = /\brel\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1];
    if (!rel || rel === 'alternate') return decodeEntities(href);
    fallback ||= decodeEntities(href);
  }
  return fallback;
}

function httpUrl(value: string, base?: string): string {
  if (!value.trim()) return '';
  try {
    const url = new URL(value.trim(), base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

function time(value: string | null | undefined): number {
  const parsed = value ? Date.parse(value.trim()) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function item(guid: string, title: string, url: string, summary: string, publishedAt: number): FeedItem | null {
  const cleanTitle = plain(title, MAX_TITLE);
  const id = guid.trim() || url || (cleanTitle && `${cleanTitle}\n${publishedAt}`);
  if (!id || !cleanTitle) return null;
  return { guid: id.slice(0, 1000), title: cleanTitle, url, summary: plain(summary, MAX_SUMMARY), publishedAt };
}

function parseJsonFeed(text: string, base?: string): FeedItem[] {
  const parsed = JSON.parse(text) as { items?: unknown };
  if (!Array.isArray(parsed.items)) throw new Error('feed has no items');
  const items: FeedItem[] = [];
  for (const raw of parsed.items) {
    if (raw === null || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const str = (key: string) => (typeof entry[key] === 'string' ? (entry[key] as string) : '');
    const url = httpUrl(str('url') || str('external_url'), base);
    const parsedItem = item(
      str('id') || String(typeof entry.id === 'number' ? entry.id : ''),
      str('title') || str('summary') || str('content_text'),
      url,
      str('summary') || str('content_text') || str('content_html'),
      time(str('date_published') || str('date_modified')),
    );
    if (parsedItem) items.push(parsedItem);
  }
  return items;
}

/** Parses RSS 2.0, Atom 1.0 and JSON Feed. Documents with a DTD are refused, so no entity is ever expanded. */
export function parseFeed(text: string, base?: string): FeedItem[] {
  const body = text.replace(/^\uFEFF/, '').trimStart();
  let items: FeedItem[];
  if (body.startsWith('{')) {
    items = parseJsonFeed(body, base);
  } else {
    if (/<!DOCTYPE|<!ENTITY/i.test(body)) throw new Error('feed declares a DTD');
    items = [];
    const atom = /<feed[\s>]/i.test(body);
    const blocks = body.matchAll(atom ? /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi : /<item\b[^>]*>([\s\S]*?)<\/item>/gi);
    for (const match of blocks) {
      const entry = match[1]!;
      const url = httpUrl(atom ? atomLink(entry) : plain(element(entry, ['link']) ?? '', 2000), base);
      const parsedItem = item(
        plain(element(entry, atom ? ['id'] : ['guid']) ?? '', 1000),
        element(entry, ['title']) ?? '',
        url,
        element(entry, atom ? ['summary', 'content'] : ['description', 'content:encoded']) ?? '',
        time(plain(element(entry, atom ? ['updated', 'published'] : ['pubDate', 'dc:date']) ?? '', 100)),
      );
      if (parsedItem) items.push(parsedItem);
    }
    if (items.length === 0 && !/<(?:feed|rss|rdf:RDF)[\s>]/i.test(body)) throw new Error('not a feed');
  }
  return items.sort((a, b) => b.publishedAt - a.publishedAt).slice(0, MAX_ITEMS);
}

export interface FeedFetchResult {
  notModified: boolean;
  items: FeedItem[];
  etag: string | null;
  lastModified: string | null;
}

/** Conditional GET of a public feed; redirects are re-validated against the SSRF rules. */
export async function fetchFeed(
  url: string,
  cursor: { etag?: string | null; lastModified?: string | null } = {},
  fetchFn: typeof fetch = publicFetch,
): Promise<FeedFetchResult> {
  let current = validateUrl(url);
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  for (let redirects = 0; ; redirects += 1) {
    const conditional = redirects === 0;
    const response = await fetchFn(current, {
      method: 'GET',
      headers: {
        'user-agent': USER_AGENT,
        accept: 'application/atom+xml, application/rss+xml, application/feed+json, application/xml, text/xml, application/json',
        ...(conditional && cursor.etag ? { 'if-none-match': cursor.etag } : {}),
        ...(conditional && cursor.lastModified ? { 'if-modified-since': cursor.lastModified } : {}),
      },
      redirect: 'manual',
      signal,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error('redirect has no location');
      if (redirects >= MAX_REDIRECTS) throw new Error('too many redirects');
      current = validateUrl(new URL(location, current));
      continue;
    }
    if (response.status === 304) {
      return { notModified: true, items: [], etag: cursor.etag ?? null, lastModified: cursor.lastModified ?? null };
    }
    if (!response.ok) throw new Error(`feed returned HTTP ${response.status}`);
    return {
      notModified: false,
      items: parseFeed(await response.text(), current.href),
      etag: redirects === 0 ? response.headers.get('etag') : null,
      lastModified: redirects === 0 ? response.headers.get('last-modified') : null,
    };
  }
}
