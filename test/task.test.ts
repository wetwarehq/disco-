import { describe, expect, it } from 'vitest';
import { taskOf } from '../src/router/task.js';

describe('taskOf', () => {
  it('routes prose questions to research', () => {
    expect(taskOf('Can you explain why this happened?')).toBe('research');
    expect(taskOf('what is WET-198?')).toBe('research');
  });

  it('prioritizes simulation over representation and engineering cues', () => {
    expect(taskOf('make a three.js world with a disco floor')).toBe('simulation');
    expect(taskOf('build a 3D game page')).toBe('simulation');
  });

  it('routes visual and frontend requests to representation', () => {
    expect(taskOf('build a page with a spinning disco ball')).toBe('representation');
    expect(taskOf('make a short anime video intro')).toBe('representation');
  });

  it('routes engineering requests based on code context or task language', () => {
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
