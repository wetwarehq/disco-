import { describe, expect, it } from 'vitest';
import { fetchPublicDocument, fetchPublicText, isPublicAddress } from '../src/tools/fetch-url.js';

function response(
  body: string | null,
  contentType: string,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': contentType, ...headers },
  });
}

describe('public URL fetching', () => {
  it.each([
    '127.0.0.1',
    '10.2.3.4',
    '169.254.169.254',
    '::1',
    '::ffff:127.0.0.1',
    'fd00::1',
  ])('rejects non-public address %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it('allows a public IPv4 address', () => {
    expect(isPublicAddress('93.184.216.34')).toBe(true);
  });

  it('rejects non-default ports before fetching', async () => {
    const fetchImpl: typeof fetch = async () => response('unused', 'text/plain');
    await expect(fetchPublicText('http://example.com:8080/', { fetchImpl })).rejects.toThrow(
      'non-default URL port',
    );
  });

  it('rejects userinfo before fetching', async () => {
    const fetchImpl: typeof fetch = async () => response('unused', 'text/plain');
    await expect(fetchPublicText('https://user:pass@example.com/', { fetchImpl })).rejects.toThrow(
      'userinfo',
    );
    await expect(fetchPublicText('https://@example.com/', { fetchImpl })).rejects.toThrow('userinfo');
  });

  it('rejects a redirect to a private address without making another request', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return response(null, 'text/plain', 302, { location: 'http://127.0.0.1/admin' });
    };

    await expect(fetchPublicText('https://93.184.216.34/', { fetchImpl })).rejects.toThrow(
      'URL host is not public',
    );
    expect(calls).toBe(1);
  });

  it('stops after three redirects', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return response(null, 'text/plain', 302, { location: `/redirect-${calls}` });
    };

    await expect(fetchPublicText('https://93.184.216.34/start', { fetchImpl })).rejects.toThrow(
      'too many redirects',
    );
    expect(calls).toBe(4);
  });

  it('aborts responses larger than 2 MB', async () => {
    const fetchImpl: typeof fetch = async () => response('x'.repeat(2 * 1024 * 1024 + 1), 'text/plain');
    await expect(fetchPublicText('https://93.184.216.34/large', { fetchImpl })).rejects.toThrow(
      'response body exceeds 2 MB',
    );
  });

  it('converts HTML to text and uses the decoded title as its label', async () => {
    const html = [
      '<html><head><title>Fish &amp; Chips</title><script>alert(1)</script></head>',
      '<body><h1>Hello</h1><style>hidden</style> &lt;world&gt; &#128512; &nbsp;',
      '<noscript>no script</noscript><svg><text>vector</text></svg>',
      '<template>template text</template></body></html>',
    ].join('');
    let userAgent: string | null = null;
    const fetchImpl: typeof fetch = async (_input, init) => {
      userAgent = new Headers(init?.headers).get('user-agent');
      return response(html, 'text/html; charset=utf-8');
    };

    await expect(fetchPublicText('https://93.184.216.34/page', { fetchImpl })).resolves.toEqual({
      label: 'Fish & Chips',
      text: 'Fish & Chips Hello <world> 😀',
    });
    expect(userAgent).toBe('disco-explain/1.0 (+https://github.com/wetwarehq/disco-)');
  });

  it('returns the final URL, media type and decoded body from fetchPublicDocument', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/start') {
        return response(null, 'text/html', 302, { location: '/final' });
      }
      return response('<title>Page</title><p>Body</p>', 'text/html; charset=utf-8');
    };

    await expect(fetchPublicDocument('https://93.184.216.34/start', fetchImpl)).resolves.toEqual({
      url: 'https://93.184.216.34/final',
      contentType: 'text/html',
      body: '<title>Page</title><p>Body</p>',
    });
  });

  it('strips many unclosed script tags in linear time', async () => {
    const html = '<script>'.repeat(50_000) + 'x';
    const fetchImpl: typeof fetch = async () => response(html, 'text/html');
    const start = performance.now();

    const result = await fetchPublicText('https://93.184.216.34/page', { fetchImpl });

    expect(performance.now() - start).toBeLessThan(1_000);
    expect(result.text).toBe('x');
  });

  it('keeps text after a self-closing SVG tag', async () => {
    const html = '<svg viewBox="0 0 1 1"/><article>Hello</article>';
    const fetchImpl: typeof fetch = async () => response(html, 'text/html');

    await expect(fetchPublicText('https://93.184.216.34/self-closing', { fetchImpl })).resolves.toMatchObject({
      text: 'Hello',
    });
  });

  it('keeps article text after a block tag without a closing tag', async () => {
    const html = '<template>x<p>Body</p>';
    const fetchImpl: typeof fetch = async () => response(html, 'text/html');

    await expect(fetchPublicText('https://93.184.216.34/unclosed-template', { fetchImpl })).resolves.toMatchObject({
      text: 'x Body',
    });
  });

  it('strips many malformed tags in linear time', async () => {
    const html = '<a'.repeat(500_000);
    const fetchImpl: typeof fetch = async () => response(html, 'text/html');
    const start = performance.now();

    const result = await fetchPublicText('https://93.184.216.34/malformed-tags', { fetchImpl });

    expect(performance.now() - start).toBeLessThan(1_000);
    expect(result.text).toBe(html);
  });

  it('finds no title after many unclosed title tags in linear time', async () => {
    const html = '<title>'.repeat(200_000);
    const fetchImpl: typeof fetch = async () => response(html, 'text/html');
    const start = performance.now();

    const result = await fetchPublicText('https://93.184.216.34/malformed-titles', { fetchImpl });

    expect(performance.now() - start).toBeLessThan(1_000);
    expect(result.label).toBe('93.184.216.34');
    expect(result.text).toBe('');
  });

  it('rejects unsupported content types', async () => {
    const fetchImpl: typeof fetch = async () => response('binary', 'application/pdf');
    await expect(fetchPublicText('https://93.184.216.34/file', { fetchImpl })).rejects.toThrow(
      'unsupported content type',
    );
  });

  it('decodes a Windows-1252 response from its Content-Type charset', async () => {
    const bytes = Uint8Array.of(0x93, 0x68, 0x69, 0x94);
    const fetchImpl: typeof fetch = async () => new Response(bytes, {
      headers: { 'content-type': 'text/plain; charset=windows-1252' },
    });

    await expect(fetchPublicText('https://93.184.216.34/page', { fetchImpl })).resolves.toEqual({
      label: '93.184.216.34',
      text: '“hi”',
    });
  });

  it.each([
    '<meta charset="windows-1252">',
    '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">',
  ])('decodes HTML using its %s declaration', async (meta) => {
    const prefix = new TextEncoder().encode(`${meta}<p>`);
    const content = Uint8Array.of(0x93, 0x68, 0x69, 0x94);
    const suffix = new TextEncoder().encode('</p>');
    const bytes = new Uint8Array(prefix.length + content.length + suffix.length);
    bytes.set(prefix);
    bytes.set(content, prefix.length);
    bytes.set(suffix, prefix.length + content.length);
    const fetchImpl: typeof fetch = async () => new Response(bytes, {
      headers: { 'content-type': 'text/html' },
    });

    await expect(fetchPublicText('https://93.184.216.34/page', { fetchImpl })).resolves.toEqual({
      label: '93.184.216.34',
      text: '“hi”',
    });
  });

  it('falls back to UTF-8 when the declared charset is unsupported', async () => {
    const fetchImpl: typeof fetch = async () => new Response('plain text', {
      headers: { 'content-type': 'text/plain; charset=unsupported-charset' },
    });
    await expect(fetchPublicText('https://93.184.216.34/page', { fetchImpl })).resolves.toMatchObject({
      text: 'plain text',
    });
  });
});
