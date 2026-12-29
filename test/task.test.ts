import { describe, expect, it } from 'vitest';
import { taskOf } from '../src/router/task.js';

describe('taskOf', () => {
  it('routes prose questions to conversation', () => {
    expect(taskOf('Can you explain why this happened?')).toBe('conversation');
    expect(taskOf('what is WET-198?')).toBe('conversation');
  });

  it('does not route message keywords or frontend filenames to simulation', () => {
    expect(taskOf('make a three.js world with a disco floor')).toBe('engineering');
    expect(taskOf('simulate a pendulum')).toBe('conversation');
    expect(taskOf('build a 3D game page')).toBe('engineering');
    expect(taskOf('plan a 3d world')).toBe('planning');
    expect(taskOf('make a three.js scene')).toBe('engineering');
    expect(taskOf('build it in Three.js')).toBe('engineering');
    expect(taskOf('fix the bug in app.ts')).toBe('engineering');
  });

  it('routes video styles to representation and leaves apps/pages to normal gates', () => {
    expect(taskOf('build a page with a spinning disco ball')).toBe('engineering');
    expect(taskOf('build an app')).toBe('engineering');
    expect(taskOf('make a short anime video intro')).toBe('representation');
    expect(taskOf('make an anime clip')).toBe('representation');
    expect(taskOf('landing page roadmap')).toBe('planning');
  });

  it('routes html/css filenames to engineering like other code filenames', () => {
    expect(taskOf('fix the bug in app.ts')).toBe('engineering');
    expect(taskOf('edit index.html')).toBe('engineering');
    expect(taskOf('edit styles.css')).toBe('engineering');
    expect(taskOf('build an app')).toBe('engineering');
    expect(taskOf('publish to ./public-app')).toBe('conversation');
  });

  it('routes planning requests before engineering cues', () => {
    expect(taskOf('plan the rollout for WET-198')).toBe('planning');
    expect(taskOf("what's the architecture for the voice stack?")).toBe('planning');
    expect(taskOf('write a roadmap')).toBe('planning');
    expect(taskOf('compare trade-offs of R2 vs KV')).toBe('planning');
  });

  it('ignores code filenames when matching planning terms', () => {
    expect(taskOf('Run the tests in auth.spec.ts')).toBe('engineering');
    expect(taskOf('fix plan.ts')).toBe('engineering');
    expect(taskOf('write the plan to plan.json')).toBe('planning');
  });

  it('routes engineering requests based on code context or task language', () => {
    expect(taskOf('fix the bug')).toBe('engineering');
    expect(taskOf('```ts\nconst value = 1;\n```')).toBe('engineering');
    expect(taskOf('Say `hello` exactly.')).toBe('engineering');
    expect(taskOf('fix the bug in index.ts')).toBe('engineering');
    expect(taskOf('inspect server.py')).toBe('engineering');
  });

  it('matches engineering words on boundaries', () => {
    expect(taskOf('The error is in the code.')).toBe('engineering');
    expect(taskOf('That sounds like terror.')).toBe('conversation');
  });
});
