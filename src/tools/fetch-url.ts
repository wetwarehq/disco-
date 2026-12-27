import { lookup as dnsLookup } from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const USER_AGENT = 'disco-explain/1.0 (+https://github.com/wetwarehq/disco-)';
const ACCEPTED_CONTENT_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'text/plain',
  'text/markdown',
  'application/json',
]);

const blockedAddresses = new BlockList();
const blockedIpv4Ranges = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const;

for (const [address, prefix] of blockedIpv4Ranges) {
  blockedAddresses.addSubnet(address, prefix, 'ipv4');
  blockedAddresses.addSubnet(`::ffff:${address}`, prefix + 96, 'ipv6');
}
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blockedAddresses.addSubnet(address, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const normalized = address.split('%', 1)[0]!;
  const family = isIP(normalized);
  if (family === 4) return !blockedAddresses.check(normalized, 'ipv4');
  if (family === 6) return !blockedAddresses.check(normalized, 'ipv6');
  return false;
}

function lookupError(message: string, code: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error) {
      callback(error, '', 0);
      return;
    }
    if (addresses.some(({ address }) => !isPublicAddress(address))) {
      callback(lookupError('hostname resolves to a non-public address', 'EACCES'), '', 0);
      return;
    }
    const requestedFamily = typeof options === 'number' ? options : options.family;
    const matching = addresses.filter(({ family }) => !requestedFamily || family === requestedFamily);
    if (!matching.length) {
      callback(lookupError('hostname has no address in the requested family', 'ENOTFOUND'), '', 0);
      return;
    }
    if (typeof options === 'object' && options.all) {
      callback(null, matching);
      return;
    }
    const first = matching[0]!;
    callback(null, first.address, first.family);
  });
};

/** GETs a public address without following redirects, buffering at most `maxBytes`. */
export function publicFetch(
  input: string | URL | Request,
  init: RequestInit = {},
  maxBytes = MAX_BODY_BYTES,
): Promise<Response> {
  const url = input instanceof Request ? new URL(input.url) : input instanceof URL ? input : new URL(input);
  const tooLarge = `response body exceeds ${maxBytes / (1024 * 1024)} MB`;
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const request = client.request(url, {
      method: 'GET',
      headers,
      lookup: publicLookup,
      signal: init.signal as AbortSignal | undefined,
    });
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    request.on('error', fail);
    request.on('response', (response) => {
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (value !== undefined) {
          responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : value);
        }
      }
      const contentLength = Number(responseHeaders.get('content-length'));
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        const error = new Error(tooLarge);
        response.destroy(error);
        request.destroy(error);
        fail(error);
        return;
      }

      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer | string) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.length;
        if (size > maxBytes) {
          const error = new Error(tooLarge);
          response.destroy(error);
          request.destroy(error);
          fail(error);
          return;
        }
        chunks.push(bytes);
      });
      response.on('error', fail);
      response.on('end', () => {
        if (settled) return;
        try {
          const status = response.statusCode ?? 500;
          const body = [101, 103, 204, 205, 304].includes(status) ? null : Buffer.concat(chunks);
          const result = new Response(body, {
            status,
            statusText: response.statusMessage,
            headers: responseHeaders,
          });
          settled = true;
          resolve(result);
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
    request.end();
  });
}

export const nodeFetchForTest = publicFetch;

export function validateUrl(value: string | URL): URL {
  let url: URL;
  try {
    url = value instanceof URL ? new URL(value.href) : new URL(value);
  } catch {
    throw new Error('invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('unsupported URL scheme');
  const raw = value instanceof URL ? value.href : value;
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(raw)?.[1] ?? '';
  if (url.username || url.password || authority.includes('@')) throw new Error('URL userinfo is not allowed');
  if (url.port) throw new Error('non-default URL port is not allowed');
  if (!url.hostname) throw new Error('URL hostname is required');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) throw new Error('URL host is not public');
  return url;
}

function decodeEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|nbsp|#39|#\d+|#x[0-9a-f]+);/gi, (entity) => {
    const named: Record<string, string> = {
      '&amp;': '&',
      '&lt;': '<',
      '&gt;': '>',
      '&quot;': '"',
      '&#39;': "'",
      '&nbsp;': '\u00a0',
    };
    const value = named[entity.toLowerCase()];
    if (value !== undefined) return value;
    const hex = /^&#x([0-9a-f]+);$/i.exec(entity);
    const decimal = /^&#(\d+);$/.exec(entity);
    const codePoint = Number.parseInt(hex?.[1] ?? decimal?.[1] ?? '', hex ? 16 : 10);
    if (!Number.isInteger(codePoint) || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      return '\ufffd';
    }
    return String.fromCodePoint(codePoint);
  });
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function charsetFromContentType(contentType: string): string | undefined {
  const match = /(?:^|;)\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/i.exec(contentType);
  return (match?.[1] ?? match?.[2] ?? match?.[3])?.trim() || undefined;
}

function htmlAttribute(tag: string, name: string): string | undefined {
  const match = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>/'"]+))`,
    'i',
  ).exec(tag);
  return (match?.[1] ?? match?.[2] ?? match?.[3])?.trim() || undefined;
}

function charsetFromHtmlMeta(bytes: Buffer): string | undefined {
  const prefix = bytes.subarray(0, 2_048).toString('latin1');
  for (const match of prefix.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    const charset = htmlAttribute(tag, 'charset');
    if (charset) return charset;
    if (htmlAttribute(tag, 'http-equiv')?.toLowerCase() === 'content-type') {
      const content = htmlAttribute(tag, 'content');
      const contentCharset = content ? charsetFromContentType(content) : undefined;
      if (contentCharset) return contentCharset;
    }
  }
  return undefined;
}

function decodeText(bytes: Buffer, charset?: string): string {
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function stripHtmlBlocks(html: string): string {
  const lower = html.toLowerCase();
  const openings = /<(script|style|noscript|svg|template)\b/g;
  const output: string[] = [];
  const missingClosingTags = new Set<string>();
  let copyStart = 0;
  let lowerOffset = 0;
  let originalOffset = 0;
  const originalIndex = (index: number): number => {
    while (lowerOffset < index) {
      const codePoint = html.codePointAt(originalOffset);
      if (codePoint === undefined) return html.length;
      const character = String.fromCodePoint(codePoint);
      const nextLowerOffset = lowerOffset + character.toLowerCase().length;
      if (nextLowerOffset > index) return originalOffset;
      lowerOffset = nextLowerOffset;
      originalOffset += character.length;
    }
    return originalOffset;
  };

  let opening: RegExpExecArray | null;
  while ((opening = openings.exec(lower)) !== null) {
    const start = originalIndex(opening.index);
    output.push(html.slice(copyStart, start));
    const name = opening[1]!;
    const openingEnd = lower.indexOf('>', openings.lastIndex);
    if (openingEnd < 0) return output.join('');
    if (lower[openingEnd - 1] === '/') {
      copyStart = originalIndex(openingEnd + 1);
      openings.lastIndex = openingEnd + 1;
      continue;
    }
    if (missingClosingTags.has(name)) {
      copyStart = originalIndex(openingEnd + 1);
      openings.lastIndex = openingEnd + 1;
      continue;
    }
    const closingStart = lower.indexOf(`</${name}`, openingEnd + 1);
    if (closingStart < 0) {
      missingClosingTags.add(name);
      copyStart = originalIndex(openingEnd + 1);
      openings.lastIndex = openingEnd + 1;
      continue;
    }
    const closingEnd = lower.indexOf('>', closingStart);
    if (closingEnd < 0) {
      missingClosingTags.add(name);
      copyStart = originalIndex(openingEnd + 1);
      openings.lastIndex = openingEnd + 1;
      continue;
    }
    copyStart = originalIndex(closingEnd + 1);
    openings.lastIndex = closingEnd + 1;
  }
  output.push(html.slice(copyStart));
  return output.join('');
}

function stripHtmlTags(html: string, replacement = ' '): string {
  const output: string[] = [];
  let copyStart = 0;
  let scan = 0;
  while (scan < html.length) {
    const opening = html.indexOf('<', scan);
    if (opening < 0) break;
    const closing = html.indexOf('>', opening + 1);
    if (closing < 0) {
      output.push(html.slice(copyStart));
      return output.join('');
    }
    output.push(html.slice(copyStart, opening), replacement);
    copyStart = closing + 1;
    scan = copyStart;
  }
  output.push(html.slice(copyStart));
  return output.join('');
}

function extractTitle(html: string): string {
  const lower = html.toLowerCase();
  let lowerOffset = 0;
  let originalOffset = 0;
  const originalIndex = (index: number): number => {
    while (lowerOffset < index) {
      const codePoint = html.codePointAt(originalOffset);
      if (codePoint === undefined) return html.length;
      const character = String.fromCodePoint(codePoint);
      const nextLowerOffset = lowerOffset + character.toLowerCase().length;
      if (nextLowerOffset > index) return originalOffset;
      lowerOffset = nextLowerOffset;
      originalOffset += character.length;
    }
    return originalOffset;
  };

  let opening = lower.indexOf('<title');
  while (opening >= 0) {
    const boundary = lower[opening + 6];
    if (boundary === undefined || !/[a-z0-9_]/.test(boundary)) break;
    opening = lower.indexOf('<title', opening + 1);
  }
  if (opening < 0) return '';
  const openingEnd = lower.indexOf('>', opening + 6);
  if (openingEnd < 0) return '';

  let closing = lower.indexOf('</title', openingEnd + 1);
  while (closing >= 0) {
    let closingEnd = closing + 7;
    const boundary = lower[closingEnd];
    if (boundary !== undefined && /[a-z0-9_]/.test(boundary)) {
      closing = lower.indexOf('</title', closing + 1);
      continue;
    }
    while (closingEnd < lower.length && /\s/.test(lower[closingEnd]!)) closingEnd += 1;
    if (lower[closingEnd] === '>') {
      return html.slice(originalIndex(openingEnd + 1), originalIndex(closing));
    }
    closing = lower.indexOf('</title', closing + 1);
  }
  return '';
}

function htmlText(html: string, fallbackLabel: string): { label: string; text: string } {
  const titleMarkup = extractTitle(html);
  const label = collapseWhitespace(decodeEntities(stripHtmlTags(titleMarkup, ''))) || fallbackLabel;
  const text = collapseWhitespace(decodeEntities(
    stripHtmlTags(stripHtmlBlocks(html)),
  ));
  return { label, text };
}

function redirectUrl(response: Response, current: URL): URL | null {
  if (![301, 302, 303, 307, 308].includes(response.status)) return null;
  const location = response.headers.get('location');
  if (!location) throw new Error('redirect has no location');
  return validateUrl(new URL(location, current));
}

export async function fetchPublicDocument(
  input: string | URL,
  fetchFn: typeof fetch = publicFetch,
): Promise<{ url: string; contentType: string; body: string }> {
  let current = validateUrl(input);
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Response | undefined;
  for (let redirects = 0; ; redirects += 1) {
    response = await fetchFn(current, {
      method: 'GET',
      headers: { 'user-agent': USER_AGENT },
      redirect: 'manual',
      signal,
    });
    if (signal.aborted) throw new Error('request timed out');
    const next = redirectUrl(response, current);
    if (!next) break;
    if (redirects >= MAX_REDIRECTS) throw new Error('too many redirects');
    current = next;
  }
  if (!response?.ok || response.status === 205) {
    throw new Error(`page returned HTTP ${response?.status ?? 'unknown'}`);
  }
  const contentTypeHeader = response.headers.get('content-type') ?? '';
  const contentType = contentTypeHeader.split(';', 1)[0]?.trim().toLowerCase();
  if (!contentType || !ACCEPTED_CONTENT_TYPES.has(contentType)) {
    throw new Error(`unsupported content type: ${contentType ?? 'missing'}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_BODY_BYTES) throw new Error('response body exceeds 2 MB');
  const isHtml = contentType === 'text/html' || contentType === 'application/xhtml+xml';
  const charset = charsetFromContentType(contentTypeHeader) ??
    (isHtml ? charsetFromHtmlMeta(bytes) : undefined);
  const body = decodeText(bytes, charset);
  return { url: current.href, contentType, body };
}

export async function fetchPublicText(
  input: string | URL,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ label: string; text: string }> {
  const document = await fetchPublicDocument(input, options.fetchImpl ?? publicFetch);
  const hostname = new URL(document.url).hostname;
  const isHtml = document.contentType === 'text/html' || document.contentType === 'application/xhtml+xml';
  if (isHtml) {
    return htmlText(document.body, hostname);
  }
  return { label: hostname, text: document.body };
}
