import { describe, expect, it } from 'vitest';
import type { Envelope } from '../src/envelope.js';
import { capEffort, EFFORTS, effortOf } from '../src/router/effort.js';
import type { Task } from '../src/router/task.js';

const envelope = (text: string, voice = false): Pick<Envelope, 'text' | 'voice'> => ({ text, voice });

describe('effortOf', () => {
  it.each([
    ['conversation', 'low'],
    ['engineering', 'medium'],
    ['representation', 'medium'],
    ['planning', 'high'],
    ['simulation', 'high'],
  ] as const)('uses %s task base effort', (task, expected) => {
    expect(effortOf(envelope('ordinary request'), task as Task)).toBe(expected);
  });

  it('uses low effort for voice turns before text switches', () => {
    expect(effortOf(envelope('ultrathink this', true), 'planning')).toBe('low');
  });

  it('uses max for an explicit up-switch', () => {
    expect(effortOf(envelope('think hard about the architecture'), 'planning')).toBe('max');
  });

  it('uses low for a quick request', () => {
    expect(effortOf(envelope('quick: what is WET-198'), 'conversation')).toBe('low');
    expect(effortOf(envelope('quick: plan the architecture'), 'planning')).toBe('low');
  });

  it('does not treat quick sort as a down-switch', () => {
    expect(effortOf(envelope('Fix quick sort in main.ts'), 'engineering')).toBe('medium');
  });

  it('recognizes quick questions and brief requests as down-switches', () => {
    expect(effortOf(envelope('quick question: what is WET-198'), 'conversation')).toBe('low');
    expect(effortOf(envelope('briefly, what is X'), 'conversation')).toBe('low');
  });

  it('bumps a long planning request to xhigh, never max by bump alone', () => {
    expect(effortOf(envelope('x'.repeat(800)), 'planning')).toBe('xhigh');
  });

  it('bumps engineering with a fenced block to high', () => {
    expect(effortOf(envelope('Fix this:\n```ts\nconst x = 1;\n```'), 'engineering')).toBe('high');
  });

  it('bumps conversation with two questions to medium', () => {
    expect(effortOf(envelope('What is this? Why now?'), 'conversation')).toBe('medium');
  });

  it('caps effort by the configured maximum', () => {
    expect(capEffort('max', 'high')).toBe('high');
    expect(EFFORTS).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  });
});
