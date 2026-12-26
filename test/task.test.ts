import { describe, expect, it } from 'vitest';
import { taskOf } from '../src/router/task.js';

describe('taskOf', () => {
  it('routes prose questions to conversation', () => {
    expect(taskOf('Can you explain why this happened?')).toBe('conversation');
    expect(taskOf('what is WET-198?')).toBe('conversation');
  });

  it('prioritizes simulation over representation and engineering cues', () => {
    expect(taskOf('make a three.js world with a disco floor')).toBe('simulation');
    expect(taskOf('build a 3D game page')).toBe('simulation');
    expect(taskOf('plan a 3d world')).toBe('simulation');
  });

  it('routes Three.js scenes to simulation', () => {
    expect(taskOf('make a three.js scene')).toBe('simulation');
    expect(taskOf('build it in Three.js')).toBe('simulation');
    expect(taskOf('fix the bug in app.ts')).toBe('engineering');
  });

  it('routes apps and pages to simulation and video styles to representation', () => {
    expect(taskOf('build a page with a spinning disco ball')).toBe('simulation');
    expect(taskOf('build an app')).toBe('simulation');
    expect(taskOf('make a short anime video intro')).toBe('representation');
    expect(taskOf('make an anime clip')).toBe('representation');
    expect(taskOf('landing page roadmap')).toBe('simulation');
  });

  it('ignores code filenames in simulation and representation terms', () => {
    expect(taskOf('fix the bug in app.ts')).toBe('engineering');
    expect(taskOf('edit index.html')).toBe('simulation');
    expect(taskOf('edit styles.css')).toBe('simulation');
    expect(taskOf('build an app')).toBe('simulation');
    expect(taskOf('publish to ./public-app')).toBe('simulation');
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
    expect(taskOf('publish to ./public-app')).toBe('simulation');
  });

  it('matches engineering words on boundaries', () => {
    expect(taskOf('The error is in the code.')).toBe('engineering');
    expect(taskOf('That sounds like terror.')).toBe('conversation');
  });
});
