import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { htmlToMarkdown } from '../src/tools/html-md.js';

const baseUrl = 'https://example.com/docs/page';

describe('htmlToMarkdown', () => {
  it('tokenizes quoted and unquoted attributes, comments, doctypes, and malformed nesting', () => {
    const result = htmlToMarkdown(
      '<!doctype html><!-- hidden --><title>Example</title><p data-x=plain>One<div>Two</p>Three' +
        '<img alt="a > b" src=/image.png>',
      baseUrl,
    );

    expect(result.title).toBe('Example');
    expect(result.markdown).toContain('One');
    expect(result.markdown).toContain('Two');
    expect(result.markdown).toContain('Three');
    expect(result.markdown).toContain('![a > b](https://example.com/image.png)');
    expect(result.markdown).not.toContain('hidden');
  });

  it('keeps only the title from head and tolerates unclosed elements and stray closers', () => {
    const result = htmlToMarkdown(
      '<head><title>Head title</title><meta name="description" content="hidden"><style>hidden</style></head>' +
        '</p><body><p>Body</p><section>Unclosed',
      baseUrl,
    );

    expect(result.title).toBe('Head title');
    expect(result.markdown).toContain('Body');
    expect(result.markdown).toContain('Unclosed');
    expect(result.markdown).not.toContain('hidden');
  });

  it('consumes raw-text elements without tokenizing their contents', () => {
    const result = htmlToMarkdown(
      '<head><title>Compare a < b</title></head>' +
        '<script>if (a<b) run();</script><article><p>Article survives</p><a href="/kept">Kept link</a></article>' +
        '<style>.x{width:a<b}</style><p>After style</p><textarea>a<b</textarea><p>After textarea</p>',
      baseUrl,
    );

    expect(result.title).toBe('Compare a < b');
    expect(result.markdown).toContain('Article survives');
    expect(result.markdown).toContain('After style');
    expect(result.markdown).toContain('a<b');
    expect(result.markdown).toContain('After textarea');
    expect(result.links).toEqual(['https://example.com/kept']);
  });

  it('applies implied end tags to heads, paragraphs, lists, tables, terms, and options', () => {
    const result = htmlToMarkdown(
      '<head><title>Head</title><body><p>Body without an explicit head close</p>' +
        '<ul><li>First<li>Second</ul>' +
        '<table><tr><th>Left<th>Right<tr><td>One<td>Two</table>' +
        '<p>Paragraph</p><section>Section</section>' +
        '<dl><dt>Term one<dd>Definition one<dt>Term two<dd>Definition two</dl>' +
        '<select><option>Option one<option>Option two</select>',
      baseUrl,
    );

    expect(result.markdown).toContain('Body without an explicit head close');
    expect(result.markdown).toContain('- First\n- Second');
    expect(result.markdown).toContain('| Left | Right |');
    expect(result.markdown).toContain('| One | Two |');
    expect(result.markdown).toMatch(/Paragraph\n{2,}Section/);
    expect(result.markdown).toMatch(/Term one\n{2,}Definition one\n{2,}Term two\n{2,}Definition two/);
    expect(result.markdown).toMatch(/Option one\n{2,}Option two/);
  });

  it('converts headings, blocks, inline formatting, and line breaks', () => {
    const result = htmlToMarkdown(
      '<h1>Main</h1><h2>Section</h2><h3>Third</h3><h4>Fourth</h4><h5>Fifth</h5><h6>Sixth</h6>' +
        '<p>Text <strong>bold</strong> <b>also bold</b> <em>italic</em> <i>also italic</i> ' +
        '<del>gone</del> <s>removed</s><br>next</p><blockquote><p>Quoted</p></blockquote><hr>' +
        '<section>Section body</section><article>Article body</article><main>Main body</main>' +
        '<nav>nav</nav><header>header</header><footer>footer</footer><aside>aside</aside>' +
        '<form>form</form><iframe>frame</iframe><noscript>no js</noscript><svg>svg</svg><template>template</template>',
      baseUrl,
    );

    expect(result.title).toBe('Main');
    for (const heading of ['# Main', '## Section', '### Third', '#### Fourth', '##### Fifth', '###### Sixth']) {
      expect(result.markdown).toContain(heading);
    }
    expect(result.markdown).toContain('**bold**');
    expect(result.markdown).toContain('**also bold**');
    expect(result.markdown).toContain('_italic_');
    expect(result.markdown).toContain('_also italic_');
    expect(result.markdown).toContain('~~gone~~');
    expect(result.markdown).toContain('~~removed~~');
    expect(result.markdown).toContain('Text');
    expect(result.markdown).toContain('next');
    expect(result.markdown).toContain('> Quoted');
    expect(result.markdown).toContain('---');
    expect(result.markdown).toContain('Section body');
    expect(result.markdown).toContain('Article body');
    expect(result.markdown).toContain('Main body');
    expect(result.markdown).not.toMatch(/nav|header|footer|aside|form|frame|no js|svg|template/);
  });

  it('drops heading permalink anchors and collapses blockquote empty lines', () => {
    const result = htmlToMarkdown(
      '<h2><a href="#getting-started"></a>Getting Started</h2>' +
        '<h2><a href="#intro">#</a>Intro</h2><h2><a href="#symbol">¶</a>Symbol</h2>' +
        '<h2><a href="#section">§</a>Section</h2><h2><a href="#icon">🔗</a>Icon</h2>' +
        '<h2><a href="#same">same</a>Same</h2>' +
        '<h2><a href="#intro">Intro</a></h2><h2><a href="#intro">intro</a></h2>' +
        '<h2><a href="#image"><img src="/icon.png" alt="Icon"></a></h2>' +
        '<blockquote><p>First paragraph</p><p>Second paragraph</p></blockquote>',
      baseUrl,
    );

    expect(result.markdown).toContain('## Getting Started');
    expect(result.markdown).toContain('## Intro');
    expect(result.markdown).toContain('## Symbol');
    expect(result.markdown).toContain('## Section');
    expect(result.markdown).toContain('## Icon');
    expect(result.markdown).toContain('## [same](#same)Same');
    expect(result.markdown).toContain('## [Intro](#intro)');
    expect(result.markdown).toContain('## [intro](#intro)');
    expect(result.markdown).toContain('## [![Icon](https://example.com/icon.png)](#image)');
    expect(result.markdown).not.toContain('#getting-started');
    expect(result.markdown).not.toContain('[#]');
    expect(result.markdown).toContain('> First paragraph\n>\n> Second paragraph');
    expect(result.markdown).not.toContain('>\n>\n>');
  });

  it('preserves blank lines inside blockquote code fences', () => {
    const result = htmlToMarkdown(
      '<blockquote><pre><code>First\n\n\nLast</code></pre></blockquote>',
      baseUrl,
    );

    expect(result.markdown).toContain('> ```\n> First\n>\n>\n> Last\n> ```');
  });

  it('renders nested lists and ordered-list start values', () => {
    const result = htmlToMarkdown(
      '<ul><li>One<ul><li>Nested</li></ul></li><li>Two</li></ul>' +
        '<ol start="3"><li>Third</li><li>Fourth</li></ol>',
      baseUrl,
    );

    expect(result.markdown).toContain('- One\n  - Nested\n- Two');
    expect(result.markdown).toContain('3. Third\n4. Fourth');
  });

  it('keeps the opening paragraph on the list marker line despite source indentation', () => {
    const result = htmlToMarkdown(
      '<ul>\n  <li>\n    <p>One</p>\n    <p>Two</p>\n  </li>\n</ul>',
      baseUrl,
    );

    expect(result.markdown).toBe('- One\n\n  Two');
  });

  it('renders checked and unchecked task-list checkboxes at the start of each item', () => {
    const result = htmlToMarkdown(
      '<ul><li><p><input type="checkbox">Open</p></li>' +
        '<li><input type="checkbox" checked>Done</li><li><input type="text">Plain</li></ul>',
      baseUrl,
    );

    expect(result.markdown).toContain('- [ ] Open\n- [x] Done\n- Plain');
  });

  it('does not treat checkboxes inside removed subtrees as list task markers', () => {
    const result = htmlToMarkdown(
      '<ul><li><form><input type="checkbox"></form>Form</li>' +
        '<li><iframe><input type="checkbox"></iframe>Frame</li>' +
        '<li><svg><input type="checkbox"></svg>Vector</li></ul>',
      baseUrl,
    );

    expect(result.markdown).toBe('- Form\n- Frame\n- Vector');
  });

  it('preserves list code blocks, paragraphs, and marker-width continuations', () => {
    const result = htmlToMarkdown(
      '<ol start="10"><li>Step<p>Paragraph</p>' +
        '<pre><code class="language-js">const x = 1;\n  run();\n</code></pre>' +
        '<ul><li>Nested<p>Nested paragraph</p></li></ul><p>After nested</p></li></ol>' +
        '<ol><li>First<ul><li>Child</li></ul></li></ol>',
      baseUrl,
    );

    expect(result.markdown).toContain('10. Step\n\n    Paragraph');
    expect(result.markdown).toContain(
      '    ```js\n    const x = 1;\n      run();\n    ```',
    );
    expect(result.markdown).toContain('10. Step\n\n    Paragraph\n\n    ```js');
    expect(result.markdown).toMatch(/    - Nested\n{2,}      Nested paragraph/);
    expect(result.markdown).toContain('    After nested');
    expect(result.markdown).toContain('1. First\n   - Child');
  });

  it('indents nested lists by the full ordered marker width', () => {
    const result = htmlToMarkdown(
      '<ol><li>One<ul><li>Child</li></ul></li></ol>' +
        '<ol start="10"><li>Ten<ul><li>Child</li></ul></li></ol>',
      baseUrl,
    );

    expect(result.markdown).toContain('1. One\n   - Child');
    expect(result.markdown).toContain('10. Ten\n    - Child');
  });

  it('uses long code fences when code contains backticks and keeps preformatted whitespace', () => {
    const result = htmlToMarkdown(
      '<p><code>one`two</code></p><pre><code class="language-js">  const x = ```;\n  return x;\n</code></pre>' +
        '<pre class="lang-rust"><code>fn main() {}</code></pre>',
      baseUrl,
    );

    expect(result.markdown).toContain('``one`two``');
    expect(result.markdown).toContain('````js\n  const x = ```;\n  return x;\n````');
    expect(result.markdown).toContain('```rust\nfn main() {}\n```');
  });

  it('renders GFM tables, escapes pipes, and flattens cell newlines', () => {
    const result = htmlToMarkdown(
      '<table><thead><tr><th>Name</th><th>Value</th></tr></thead>' +
        '<tbody><tr><td>A|B</td><td>Line<br>Two</td></tr></tbody></table>',
      baseUrl,
    );

    expect(result.markdown).toContain('| Name | Value |');
    expect(result.markdown).toContain('| --- | --- |');
    expect(result.markdown).toContain('| A\\|B | Line Two |');
  });

  it('decodes common and numeric entities, resolves links and images, and keeps non-HTTP URLs', () => {
    const result = htmlToMarkdown(
      '<p>&amp; &lt; &gt; &quot; &apos; &nbsp; &copy; &reg; &hellip; &mdash; &ndash; ' +
        '&lsquo;x&rsquo; &ldquo;y&rdquo; &#169; &#x1F600; a=1&b=2&amp;c=3</p>' +
        '<a href="../next">Next</a><a href="/empty"></a><a href="#part">Part</a>' +
        '<a href="mailto:team@example.com">Email</a><a href="javascript:void(0)">Action</a>' +
        '<a href="/search?a=1&b=2&amp;c=3">Query</a>' +
        '<img src="../image.png" alt="Icon" title="Image"><img src="#asset" alt="Fragment">',
      baseUrl,
    );

    expect(result.markdown).toContain('& < > " \' © ® … — – ‘x’ “y” © 😀 a=1&b=2&c=3');
    expect(result.markdown).toContain('[Next](https://example.com/next)');
    expect(result.markdown).toContain('https://example.com/empty');
    expect(result.markdown).toContain('[Part](#part)');
    expect(result.markdown).toContain('[Email](mailto:team@example.com)');
    expect(result.markdown).toContain('[Action](javascript:void(0))');
    expect(result.markdown).toContain('[Query](https://example.com/search?a=1&b=2&c=3)');
    expect(result.markdown).toContain('![Icon](https://example.com/image.png "Image")');
    expect(result.markdown).toContain('![Fragment](#asset)');
    expect(result.links).toEqual([
      'https://example.com/next',
      'https://example.com/empty',
      'https://example.com/docs/page#part',
      'https://example.com/search?a=1&b=2&c=3',
    ]);
  });

  it('escapes Markdown syntax in text while keeping normal text unchanged', () => {
    const result = htmlToMarkdown(
      '<p># heading<br>- item<br>+ item<br>1. item<br>literal * _ ` [ ] and user_name; syntax *bold*</p>',
      baseUrl,
    );
    expect(result.markdown).toContain('\\# heading');
    expect(result.markdown).toContain('\\- item');
    expect(result.markdown).toContain('\\+ item');
    expect(result.markdown).toContain('\\1. item');
    expect(result.markdown).toContain('literal * _ ` [ ] and user_name; syntax \\*bold\\*');
  });

  it('converts a 2 MB text body in under 500 ms', () => {
    const body = 'plain text '.repeat(190_651);
    const started = performance.now();
    const result = htmlToMarkdown(body, baseUrl);
    const elapsed = performance.now() - started;

    expect(body.length).toBeGreaterThanOrEqual(2 * 1024 * 1024);
    expect(result.markdown).toBe(body.trim());
    expect(elapsed).toBeLessThan(500);
  });
});
