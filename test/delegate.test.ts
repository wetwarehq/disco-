import { describe, expect, it } from 'vitest';
import type { PersonaConfig } from '../src/fleet/config.js';
import { parseDelegations } from '../src/router/delegate.js';

const personas: PersonaConfig[] = [
  { name: 'engineer', displayName: 'Engineer', role: 'Build software.' },
  { name: 'planner', displayName: 'Planner', role: 'Make plans.' },
];

describe('parseDelegations', () => {
  it('replaces known directives and removes unknown personas', () => {
    const result = parseDelegations(
      [
        'Handle both:',
        '',
        '```delegate engineer',
        'Write a palindrome checker.',
        '```',
        '',
        '```delegate stranger',
        'Do something unknown.',
        '```',
        '',
        'I will summarize.',
      ].join('\n'),
      personas,
    );

    expect(result.delegations).toEqual([{ persona: 'engineer', text: 'Write a palindrome checker.' }]);
    expect(result.visible).toBe(
      'Handle both:\n\n→ **Engineer** is on it: Write a palindrome checker.\n\nI will summarize.',
    );
  });

  it('truncates the displayed first line to 100 characters with an ellipsis', () => {
    const line = 'x'.repeat(120);
    const result = parseDelegations(`\`\`\`delegate planner\n${line}\nMore detail.\n\`\`\``, personas);

    expect(result.delegations[0]?.text).toBe(`${line}\nMore detail.`);
    const summary = result.visible.split(': ')[1]!;
    expect(summary).toHaveLength(100);
    expect(summary).toBe(`${'x'.repeat(99)}…`);
  });

  it('keeps only four known delegations and removes the excess blocks', () => {
    const text = Array.from(
      { length: 5 },
      (_, i) => `\`\`\`delegate engineer\nInstruction ${i + 1}.\n\`\`\``,
    ).join('\n');
    const result = parseDelegations(text, personas);

    expect(result.delegations).toHaveLength(4);
    expect(result.visible.match(/→ \*\*Engineer\*\*/g)).toHaveLength(4);
    expect(result.visible).not.toContain('Instruction 5.');
  });

  it('skips empty directive bodies', () => {
    const result = parseDelegations('Before.\n```delegate engineer\n  \n```\nAfter.', personas);

    expect(result.delegations).toEqual([]);
    expect(result.visible).not.toContain('delegate engineer');
    expect(result.visible).toContain('Before.');
    expect(result.visible).toContain('After.');
  });

  it('returns text without directives unchanged', () => {
    const text = '  Keep this text.\n\n\nIncluding whitespace.  ';
    expect(parseDelegations(text, personas)).toEqual({ visible: text, delegations: [] });
  });
});
