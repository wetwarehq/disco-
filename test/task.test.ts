import { describe, expect, it } from 'vitest';
import { taskOf } from '../src/router/task.js';

describe('taskOf', () => {
  it('routes prose questions to research', () => {
    expect(taskOf('Can you explain why this happened?')).toBe('research');
    expect(taskOf('what is WET-198?')).toBe('research');
  });

  it('routes engineering requests based on task language or code context', () => {
    expect(taskOf('build a page with a spinning disco ball')).toBe('engineering');
    expect(taskOf('```ts\nconst value = 1;\n```')).toBe('engineering');
    expect(taskOf('Say `hello` exactly.')).toBe('engineering');
    expect(taskOf('fix the bug in gateway.ts')).toBe('engineering');
    expect(taskOf('inspect server.py')).toBe('engineering');
    expect(taskOf('publish to ./public-app')).toBe('engineering');
  });

  it('matches engineering words on boundaries', () => {
    expect(taskOf('The error is in the code.')).toBe('engineering');
    expect(taskOf('That sounds like terror.')).toBe('research');
  });
});
