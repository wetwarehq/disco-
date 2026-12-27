import { describe, expect, it, vi } from 'vitest';
import { crawl, htmlToMarkdown } from '../src/tools/parse.js';
import type { fetchPublicDocument } from '../src/tools/fetch-url.js';

type Document = { url: string; contentType: string; body: string };

function document(url: string, body: string, contentType = 'text/html'): Document {
  return { url, contentType, body };
}

function fromDocuments(documents: Map<string, Document>, calls: string[] = []): typeof fetchPublicDocument {
  return async (input) => {
    const url = new URL(String(input)).href;
    calls.push(url);
    const result = documents.get(url);
    if (!result) throw new Error(`missing document: ${url}`);
    return result;
  };
}

describe('htmlToMarkdown', () => {
  it('converts headings, lists, code blocks, tables and strikethrough', () => {
    const result = htmlToMarkdown(
      '<title>Page title</title><h2>Details</h2><ul><li>One</li><li>Two</li></ul>' +
        '<pre><code class="language-js">const x = 1;</code></pre>' +
        '<table><thead><tr><th>Name</th><th>Value</th></tr></thead>' +
        '<tbody><tr><td>Count</td><td>3</td></tr></tbody></table><del>old</del>',
      'https://example.com/page',
    );

    expect(result.title).toBe('Page title');
    expect(result.markdown).toContain('## Details');
    expect(result.markdown).toContain('One');
    expect(result.markdown).toContain('Two');
    expect(result.markdown).toContain('```js');
    expect(result.markdown).toContain('const x = 1;');
    expect(result.markdown).toContain('| Name | Value |');
    expect(result.markdown).toContain('~~old~~');
  });

  it('removes navigation, footer and script content and resolves links against the base URL', () => {
    const result = htmlToMarkdown(
      '<title>Article</title><nav>nav words</nav><script>secret()</script>' +
        '<article><p>Body <a href="../next#part">next page</a></p></article><footer>footer words</footer>',
      'https://example.com/docs/page',
    );

    expect(result.title).toBe('Article');
    expect(result.markdown).toContain('Body [next page](https://example.com/next#part)');
    expect(result.markdown).not.toMatch(/nav words|secret\(\)|footer words/);
    expect(result.links).toEqual(['https://example.com/next#part']);
  });

  it('writes absolute HTTP links and image URLs while preserving fragment and non-HTTP URLs', () => {
    const result = htmlToMarkdown(
      '<a href="/llms.txt">LLMs</a><a href="#intro">Intro</a>' +
        '<a href="mailto:team@example.com">Email</a><a href="javascript:void(0)">Action</a>' +
        '<img src="../images/icon.png" alt="Icon"><img src="#asset" alt="Fragment">',
      'https://docs.example.com/developers/page',
    );

    expect(result.markdown).toContain('[LLMs](https://docs.example.com/llms.txt)');
    expect(result.markdown).toContain('[Intro](#intro)');
    expect(result.markdown).toContain('[Email](mailto:team@example.com)');
    expect(result.markdown).toContain('[Action](javascript:void(0))');
    expect(result.markdown).toContain('![Icon](https://docs.example.com/images/icon.png)');
    expect(result.markdown).toContain('![Fragment](#asset)');
  });

  it('uses the first h1 and then the hostname as title fallbacks', () => {
    expect(htmlToMarkdown('<h1>First title</h1><h1>Second</h1>', 'https://example.com/a').title).toBe(
      'First title',
    );
    expect(htmlToMarkdown('<p>Body</p>', 'https://example.com/a').title).toBe('example.com');
  });
});

describe('crawl', () => {
  it('strips fragments, deduplicates links, accepts www equivalence, skips extensions and respects page order and cap', async () => {
    const calls: string[] = [];
    const documents = new Map<string, Document>([
      [
        'https://example.com/start',
        document(
          'https://www.example.com/start',
          '<title>Start</title><a href="/start#top">Start again</a><a href="/one#first">One</a><a href="/one#second">Again</a>' +
            '<a href="https://example.com/two">Two</a><a href="/file.pdf">PDF</a><a href="https://elsewhere.test/x">Other</a>',
        ),
      ],
      ['https://www.example.com/one', document('https://www.example.com/one', '<h1>One</h1>')],
      ['https://example.com/two', document('https://example.com/two', '<h1>Two</h1>')],
    ]);
    const result = await crawl('https://example.com/start#fragment', {
      fetchDocument: fromDocuments(documents, calls),
      maxPages: 3,
      now: () => new Date('2025-02-03T12:00:00Z'),
    });

    expect(calls).toEqual([
      'https://example.com/start',
      'https://www.example.com/one',
      'https://example.com/two',
    ]);
    expect(result.url).toBe('https://www.example.com/start');
    expect(result.pages.map((page) => page.title)).toEqual(['Start', 'One', 'Two']);
    expect(result.markdown).toContain('Crawled: 3 pages on 2025-02-03');
    expect(result.markdown.indexOf('## One')).toBeLessThan(result.markdown.indexOf('## Two'));
  });

  it('keeps at most the configured number of child requests in flight and preserves document order', async () => {
    const links = Array.from({ length: 5 }, (_, index) => `<a href="/p${index}">P${index}</a>`).join('');
    let active = 0;
    let maximum = 0;
    const fetchDocument: typeof import('../src/tools/fetch-url.js').fetchPublicDocument = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/start') return document(url.href, links);
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, Number(url.pathname.slice(2)) === 0 ? 20 : 2));
      active -= 1;
      return document(url.href, `<h1>${url.pathname.slice(2)}</h1>`);
    };

    const result = await crawl('https://example.com/start', { fetchDocument, maxPages: 6, concurrency: 3 });

    expect(maximum).toBeLessThanOrEqual(3);
    expect(result.pages.map((page) => page.title)).toEqual(['example.com', '0', '1', '2', '3', '4']);
  });

  it('deduplicates child pages that redirect to the same final URL', async () => {
    const fetchDocument: typeof import('../src/tools/fetch-url.js').fetchPublicDocument = async (input) => {
      const requested = new URL(String(input));
      if (requested.pathname === '/start') {
        return document(requested.href, '<a href="/first">First</a><a href="/second">Second</a>');
      }
      if (requested.pathname === '/first') {
        return document('https://example.com/shared#first', '<h1>Shared</h1>');
      }
      return document('https://www.example.com/shared#second', '<h1>Duplicate</h1>');
    };

    const result = await crawl('https://example.com/start', { fetchDocument, maxPages: 3 });

    expect(result.pages.map((page) => page.title)).toEqual(['example.com', 'Shared']);
    expect(result.pages.map((page) => page.url)).toEqual(['https://example.com/start', 'https://example.com/shared']);
    expect(new Set(result.pages.map((page) => page.url)).size).toBe(result.pages.length);
  });

  it('drops child pages redirected to another host or a non-HTTP scheme', async () => {
    const fetchDocument: typeof import('../src/tools/fetch-url.js').fetchPublicDocument = async (input) => {
      const requested = new URL(String(input));
      if (requested.pathname === '/start') {
        return document(requested.href, '<a href="/offsite">Offsite</a><a href="/ftp">FTP</a>');
      }
      if (requested.pathname === '/offsite') {
        return document('https://elsewhere.example/page', '<h1>Offsite</h1>');
      }
      return document('ftp://example.com/page', '<h1>FTP</h1>');
    };

    const result = await crawl('https://example.com/start', { fetchDocument, maxPages: 3 });

    expect(result.pages.map((page) => page.title)).toEqual(['example.com']);
  });

  it('skips failed child pages but rejects when the start page fails', async () => {
    const fetchDocument: typeof import('../src/tools/fetch-url.js').fetchPublicDocument = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/start') {
        return document(url.href, '<a href="/bad">Bad</a><a href="/good">Good</a>');
      }
      if (url.pathname === '/bad') throw new Error('child failed');
      return document(url.href, '<h1>Good</h1>');
    };
    const result = await crawl('https://example.com/start', { fetchDocument });
    expect(result.pages.map((page) => page.title)).toEqual(['example.com', 'Good']);

    await expect(
      crawl('https://example.com/start', {
        fetchDocument: async () => {
          throw new Error('start failed');
        },
      }),
    ).rejects.toThrow('start failed');
  });

  it('caps flattened output by UTF-8 bytes and marks truncation', async () => {
    const result = await crawl('https://example.com/', {
      fetchDocument: async (input) => document(String(input), '😀'.repeat(100), 'text/plain'),
      maxBytes: 80,
    });

    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.markdown, 'utf8')).toBeLessThanOrEqual(80);
    expect(result.markdown.endsWith('\n[truncated]')).toBe(true);
  });

  it('keeps plain text and Markdown as-is and wraps JSON in a fence', async () => {
    const plain = await crawl('https://example.com/plain', {
      fetchDocument: async (input) => document(String(input), ' plain text\n', 'text/plain'),
    });
    expect(plain.pages[0]?.markdown).toBe(' plain text\n');

    const markdown = await crawl('https://example.com/markdown', {
      fetchDocument: async (input) => document(String(input), '## Raw Markdown', 'text/markdown'),
    });
    expect(markdown.pages[0]?.markdown).toBe('## Raw Markdown');

    const json = await crawl('https://example.com/data', {
      fetchDocument: async (input) => document(String(input), '{"key":1}', 'application/json'),
    });
    expect(json.pages[0]?.markdown).toBe('```json\n{"key":1}\n```');
  });

  it('uses depth one only', async () => {
    const calls: string[] = [];
    const fetchDocument = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      calls.push(url.href);
      if (url.pathname === '/') {
        return document(url.href, '<a href="/child">Child</a>');
      }
      return document(url.href, '<a href="/grandchild">Grandchild</a>');
    });

    const result = await crawl('https://example.com/', { fetchDocument });

    expect(result.pages).toHaveLength(2);
    expect(calls).toEqual(['https://example.com/', 'https://example.com/child']);
  });

  it('keeps only the start page when maxPages is one', async () => {
    const calls: string[] = [];
    const result = await crawl('https://example.com/', {
      fetchDocument: fromDocuments(
        new Map([
          ['https://example.com/', document('https://example.com/', '<a href="/child">Child</a>')],
        ]),
        calls,
      ),
      maxPages: 1,
    });

    expect(result.pages).toHaveLength(1);
    expect(calls).toEqual(['https://example.com/']);
  });
});
