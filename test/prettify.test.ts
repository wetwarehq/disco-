import { REST } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { chunk } from '../src/discord/chunk.js';
import { prettify, prettifyOutgoing } from '../src/discord/prettify.js';

const block = (lang: string, body: string) => `\`\`\`${lang}\n${body}\n\`\`\``;

const mathCases = [
  ['$$E = mc^2$$', block('latex', 'E = mc^2')],
  ['\\[\n\\int_0^1 x\\,dx\n\\]', block('latex', '\\int_0^1 x\\,dx')],
  ['So $$a+b$$ holds', `So \n${block('latex', 'a+b')}\n holds`],
  ['> $$a+b$$', '> ```latex\n> a+b\n> ```'],
  ['\\begin{align}\na &= b\n\\end{align}', block('latex', '\\begin{align}\na &= b\n\\end{align}')],
  ['Let $x$ and \\(y_1 \\in Y\\).', 'Let `x` and `y_1 \\in Y`.'],
  ['pay $5 ($x=2$)', 'pay $5 (`x=2`)'],
] as const;

const blockDslCases = [
  ['mermaid', 'graph TD\n  A --> B\n\n  B --> C'],
  ['mermaid', 'sequenceDiagram\n  A->>B: hi'],
  ['dot', 'digraph G {\n  a -> b;\n}'],
  ['json', '{\n  "url": "https://x.test",\n\n  "m": "$$x=1$$"\n}'],
  ['sql', 'SELECT a\nFROM t;'],
  ['xml', '<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>'],
  ['prolog', 'edge(a, b).\npath(X, Y) :- edge(X, Y).'],
  ['diff', 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n-a = "$x=1$"\n+a = "$x=2$"\n \n b = "$y=1$"'],
  ['', "RENDER All DSLs ( EXAMPLE Math ){ USE 'codeblocks' };"],
] as const;

describe('prettify math', () => {
  it.each(mathCases)('formats %j', (input, expected) => {
    expect(prettify(input)).toBe(expected);
    expect(prettify(expected)).toBe(expected);
  });

  it.each([
    ['So $\\frac{a}{b}$ is half', `So \n${block('latex', '\\frac{a}{b}')}\n is half`],
    ['\\(\\sum_i x_i\\)', block('latex', '\\sum_i x_i')],
    [
      'Result $a_1 + a_2 + a_3 + a_4 + a_5 + a_6 + a_7 + a_8$ is ready',
      `Result \n${block('latex', 'a_1 + a_2 + a_3 + a_4 + a_5 + a_6 + a_7 + a_8')}\n is ready`,
    ],
    ['$x^2$', '`x^2`'],
    ['\\(\\sqrt{2}\\)', '`\\sqrt{2}`'],
  ])('formats inline math %j', (input, expected) => {
    expect(prettify(input)).toBe(expected);
  });

  it('keeps heavy inline math idempotent', () => {
    const input = '$a_1 + a_2 + a_3 + a_4 + a_5 + a_6 + a_7 + a_8$ is a sum';
    const once = prettify(input);
    expect(prettify(once)).toBe(once);
  });

  it.each([
    'costs $5 or $10',
    'swap FROM$ 5 TO$ 10',
    '$HOME/a_b:$PATH=1',
    'buy $BTC and $ETH now',
    '\\[cmd\\]( /roll ) and \\[snake_case\\] \\(see the note\\)',
    'https://x.test/?a=$b=1$',
    '`$x^2$` and ``$y^2$``',
    '```js\nconst a = `$$x=1$$`;\n```',
    '```\n$$x=1$$',
    'it is $5 when a=1 but then less$',
  ])('leaves %j alone', (input) => {
    expect(prettify(input)).toBe(input);
  });
});

describe('prettify block DSLs', () => {
  it.each(blockDslCases)('fences %s', (lang, source) => {
    const expected = `Before\n\n${block(lang, source)}\n\nAfter`;
    expect(prettify(`Before\n\n${source}\n\nAfter`)).toBe(expected);
    expect(prettify(expected)).toBe(expected);
  });

  it.each(['[1]', '[1, 2]', 'timeline', 'graph TD is a header', 'SELECT the best one', 'API returns {id}', '<@123> hi', '- a\n- b', 'a | b\nc | d'])(
    'leaves %j alone',
    (input) => expect(prettify(input)).toBe(input),
  );
});

describe('prettify tables', () => {
  const expectTable = (input: string, expected: string) => {
    const output = prettify(input);
    expect(output).toBe(expected);
    expect(output).not.toContain('`');
    expect(prettify(output)).toBe(output);
  };

  it('renders Markdown tables as natural-language bullets', () => {
    const input = [
      'Summary:',
      '',
      '| Item | Qty | Price |',
      '| :--- | :---: | ---: |',
      '| Apple | 2 | $1.50 |',
      '| Pear | 10 | $12.00 |',
      '',
      'Done.',
    ].join('\n');
    expectTable(
      input,
      'Summary:\n\n- **Apple**: Qty is 2 and Price is $1.50\n- **Pear**: Qty is 10 and Price is $12.00\n\nDone.',
    );
  });

  it('handles tables without outer pipes, escaped pipes, and header-only tables', () => {
    const input = 'a | b\n---|---\nx \\| y | z';
    expectTable(input, '- **x | y**: b is z');

    const headerOnly = '- a\n- b\n\n| a | b |\n|---|---|';
    expectTable(headerOnly, '- a\n- b\n\n- Columns: a and b');
    expectTable('| a | b |\n|---|---|\n|  |  |', '- Columns: a and b');
    expectTable('|  |\n|---|', '');
  });

  it('preserves quotes and leaves already-fenced tables alone', () => {
    expectTable('> | k | v |\n> |---|---|\n> | x | 1 |', '> - **x**: v is 1');

    const fenced = '```md\n| a | b |\n|---|---|\n| 1 | 2 |\n```';
    expect(prettify(fenced)).toBe(fenced);
    expect(prettify(fenced)).toBe(prettify(prettify(fenced)));
  });

  it('stops tables before adjacent headings containing pipes and keeps single-cell rows inside', () => {
    const withHeading = '| a | b |\n|---|---|\n| 1 | 2 |\n## Next | Section | Extra';
    expectTable(withHeading, '- **1**: b is 2\n## Next | Section | Extra');

    const withSingleCell = '| a | b |\n|---|---|\nsolo\n| c | d |';
    expectTable(withSingleCell, '- **solo**\n- **c**: b is d');

    const withCrlfBreak = '| a | b |\r\n|---|---|\r\n| 1 | 2 |\r\n---\r\nNext section';
    expectTable(withCrlfBreak, '- **1**: b is 2\n---\r\nNext section');
  });

  it('joins clauses naturally, skips empty cells and rows, and keeps extra cells', () => {
    expectTable(
      '| label | A | B | C |\n|---|---|---|---|\n|  | a | b | c |',
      '- A is a, B is b, and C is c',
    );
    expectTable(
      '| a | b |\n|---|---|\n| one | |\n| | |\n| two | three | extra |',
      '- **one**\n- **two**: b is three and extra',
    );
    expectTable('| a |\n|---|\n| *star* |', '- **\\*star\\***');
  });

  it('escapes math-triggering cells without changing non-math prices and links', () => {
    expectTable(
      '| f | v |\n|---|---|\n| $\\frac{a}{b}$ | 1 |',
      '- **\\$\\\\frac{a}{b}\\$**: v is 1',
    );
    expectTable(
      '| k | v |\n|---|---|\n| $$ | pid=$$ |',
      '- **\\$\\$**: v is pid=\\$\\$',
    );
    expectTable(
      '| k | v |\n|---|---|\n| [Price $5](https://x.y) | 1 |',
      '- **[Price $5](https://x.y)**: v is 1',
    );
  });
});

it.each([
  ...mathCases.map(([, expected]) => expected),
  ...blockDslCases.map(([lang, source]) => `Before\n\n${block(lang, source)}\n\nAfter`),
])('is idempotent for %j', (input) => {
  const once = prettify(input);
  expect(prettify(once)).toBe(once);
});

it('fences a patch indented under a list item', () => {
  const patch = ['diff --git a/x b/x', '@@ -1,3 +1,3 @@', '-a = "$x=1$"', '+a = "$x=2$"', ' ', ' b = "$y=1$"'];
  const input = `- Patch:\n\n${patch.map((line) => `  ${line}`).join('\n')}\n\nDone`;
  expect(prettify(input)).toBe(`- Patch:\n\n${block('diff', patch.join('\n'))}\n\nDone`);
});

it('keeps trailing blank context inside an indented patch', () => {
  const patch = ['diff --git a/x b/x', '@@ -1,2 +1,2 @@', '-a = "$x=1$"', '+a = "$x=2$"', ' '];
  const input = `- Patch:\n\n${patch.map((line) => `  ${line}`).join('\n')}\n\nDone`;
  expect(prettify(input)).toBe(`- Patch:\n\n${block('diff', patch.join('\n'))}\n\nDone`);
});

it('keeps unindented context after an indented patch header', () => {
  const patch = ['@@ -1,3 +1,3 @@', '-a = "$x=1$"', '+a = "$x=2$"', ' b = "$y=1$"', ' c = 1'];
  const input = `- Patch:\n  diff --git a/x b/x\n${patch.join('\n')}\n\nDone`;
  expect(prettify(input)).toBe(`- Patch:\n${block('diff', ['diff --git a/x b/x', ...patch].join('\n'))}\n\nDone`);
});

it('stops an indented patch at the next list item', () => {
  const patch = ['diff --git a/x b/x', '@@ -1 +1 @@', '-a = "$x=1$"', '+a = "$x=2$"'];
  const input = `- Patch:\n${patch.map((line) => `  ${line}`).join('\n')}\n- Next`;
  expect(prettify(input)).toBe(`- Patch:\n${block('diff', patch.join('\n'))}\n- Next`);
});

it('keeps copied and rewritten files in one patch', () => {
  const patch = [
    'diff --git a/x b/x', '@@ -1 +1 @@', '-a = "$x=1$"', '+a = "$x=2$"',
    'diff --git a/x b/y', 'similarity index 90%', 'copy from x', 'copy to y', '@@ -1 +1 @@', '-b = "$y=1$"', '+b = "$y=2$"',
    'diff --git a/z b/z', 'dissimilarity index 80%', '@@ -1 +1 @@', '-c = "$z=1$"', '+c = "$z=2$"',
  ];
  expect(prettify(`Patch:\n${patch.join('\n')}`)).toBe(`Patch:\n${block('diff', patch.join('\n'))}`);
});

it('keeps a leading comparison in quoted heavy math', () => {
  expect(prettify('> p $> \\frac{1}{2}$')).toBe(`> p \n> ${block('latex', '> \\frac{1}{2}').split('\n').join('\n> ')}`);
});

describe('outgoing messages', () => {
  it('keeps chunks within the limit with balanced fences', () => {
    const parts = chunk(`$$\n${'x_1 + y^2 = z\n'.repeat(400)}$$`);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(2000);
      expect(part.match(/```/g)).toHaveLength(2);
      expect(prettify(part)).toBe(part);
    }
  });

  it.each([1900, 1980, 1990, 1991, 1992, 1993, 2100, 4000])('keeps a %i-character JSON line within the limit', (size) => {
    const json = JSON.stringify({ v: 'a'.repeat(size - 8) });
    const parts = chunk(json);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(2000);
      expect(part).toMatch(/^```json\n[^`]+\n```$/);
    }
    expect(parts.map((part) => part.slice(8, -4)).join('')).toBe(json);
  });

  it('stays within the limit when a long line follows a padded closing fence', () => {
    for (let size = 1960; size < 2000; size++) {
      const parts = chunk(`\`\`\`js\n${'a'.repeat(size)}\n\`\`\`   \n${'b'.repeat(3000)}`);
      expect(Math.max(...parts.map((part) => part.length))).toBeLessThanOrEqual(2000);
      expect(parts.join('').replace(/[^b]/g, '')).toHaveLength(3000);
    }
  });

  it.each(['', 'x'])('never splits an emoji (offset %j)', (pad) => {
    const parts = chunk(JSON.stringify({ v: pad + '😀'.repeat(2500) }));
    for (const part of parts) expect(part.isWellFormed()).toBe(true);
  });

  it('formats every message route and nothing else', async () => {
    const sent: any[] = [];
    const rest = new REST({
      makeRequest: async (_url, init) => {
        sent.push(JSON.parse(String(init.body)));
        return new Response('{}', { headers: { 'content-type': 'application/json' } }) as any;
      },
    }).setToken('x');
    prettifyOutgoing(rest);
    const content = '$x^2$';
    await rest.post('/channels/1/messages', { body: { content } });
    await rest.patch('/channels/1/messages/2', { body: { content, embeds: [{ description: content }] } });
    await rest.post('/webhooks/1/tok', { body: { content } });
    await rest.patch('/webhooks/1/tok/messages/@original', { body: { content } });
    await rest.post('/interactions/1/tok/callback', { body: { type: 4, data: { content } } });
    await rest.post('/channels/1/threads', { body: { name: content } });
    const long = `$$x=1$$${'a'.repeat(1990)}`;
    await rest.post('/channels/1/messages', { body: { content: long } });
    expect(sent).toEqual([
      { content: '`x^2`' },
      { content: '`x^2`', embeds: [{ description: '`x^2`' }] },
      { content: '`x^2`' },
      { content: '`x^2`' },
      { type: 4, data: { content: '`x^2`' } },
      { name: content },
      { content: long },
    ]);
  });
});
