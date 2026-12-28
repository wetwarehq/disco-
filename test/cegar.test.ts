import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { symbolScopeOracle, type TaintFinding } from '../src/lattice/analysis.js';
import { lowerRepository } from '../src/lattice/lower.js';
import { runCegarLoop } from '../src/rsi/cegar.js';

async function analyzeSource(source: string, python?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'disco-cegar-test-'));
  try {
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src/app.ts'), source);
    if (python) await writeFile(join(dir, 'src/helper.py'), python);
    const module = await lowerRepository(dir, { name: 'test/cegar' });
    return { dir, module };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function analyzeFiles(files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'disco-cegar-test-'));
  try {
    await mkdir(join(dir, 'src'), { recursive: true });
    await Promise.all(
      Object.entries(files).map(([name, source]) => writeFile(join(dir, 'src', name), source)),
    );
    const module = await lowerRepository(dir, { name: 'test/cegar' });
    return { dir, module };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

const spuriousSource = `import { execFile } from 'node:child_process';
export function readInput() {
  return untrusted;
}
export function runCommand() {
  return execFile('echo', ['safe']);
}
`;

describe('bounded lattice CEGAR loop', () => {
  it('refines unrelated same-file scopes and converges with a chained git/1 trace', async () => {
    const { dir, module } = await analyzeSource(spuriousSource);
    try {
      const result = await runCegarLoop({ module });
      expect(result.coarse.taintFindings.some((finding) => finding.rule === 'untrusted-to-exec')).toBe(true);
      expect(result.status).toBe('converged');
      expect(result.abstraction.symbolScopedFiles).toEqual(['src/app.ts']);
      expect(result.analysis.taintFindings.some((finding) => finding.rule === 'untrusted-to-exec')).toBe(false);
      expect(result.spurious).toHaveLength(1);
      expect(result.loss.loss).toBeLessThan(1);
      expect(result.traceRoot).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps a finding real when one same-file symbol calls the other', async () => {
    const { dir, module } = await analyzeSource(`import { execFile } from 'node:child_process';
export function readInput(req: { body: string }) {
  const raw = req.body;
  return runCommand(raw);
}
export function runCommand(value: string) {
  return execFile('echo', [value]);
}
`);
    try {
      const result = await runCegarLoop({ module });
      expect(result.status).toBe('converged');
      expect(result.real.some((finding) => finding.rule === 'untrusted-to-exec')).toBe(true);
      expect(result.spurious).toEqual([]);
      expect(result.analysis.taintFindings.some((finding) => finding.rule === 'untrusted-to-exec')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps findings real across duplicate symbol names and calls', async () => {
    const { dir, module } = await analyzeSource(`import { execFile } from 'node:child_process';
export function duplicate() {
  return untrusted;
}
export function duplicate() {
  return execFile('echo', ['safe']);
}
export function caller() {
  return duplicate();
}
`);
    try {
      const result = await runCegarLoop({ module });
      expect(result.status).toBe('converged');
      expect(result.real.some((finding) => finding.rule === 'untrusted-to-exec')).toBe(true);
      expect(result.analysis.taintFindings.some((finding) => finding.rule === 'untrusted-to-exec')).toBe(true);
      expect(result.analysis.refinement.symbolScopedFiles).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('treats module-scope effects as present in every symbol scope', async () => {
    const { dir, module } = await analyzeSource(`import { execFile } from 'node:child_process';
const raw = request.body;
export function runCommand() {
  return execFile('echo', [raw]);
}
`);
    try {
      const result = await runCegarLoop({ module });
      expect(result.real.some((finding) => finding.rule === 'untrusted-to-exec')).toBe(true);
      expect(result.spurious).toEqual([]);
      expect(result.analysis.taintFindings.some((finding) => finding.rule === 'untrusted-to-exec')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('returns unknown for a non-TS file and leaves the coarse finding intact', async () => {
    const { dir, module } = await analyzeSource(
      spuriousSource,
      'import os\nimport subprocess\napi = os.environ["API_KEY"]\nsubprocess.run(["echo"])\n',
    );
    try {
      const pythonFinding: TaintFinding = {
        file: 'src/helper.py',
        severity: 'high',
        rule: 'untrusted-to-exec',
        tags: ['untrusted', 'exec'],
        detail: 'test',
      };
      expect(symbolScopeOracle(module, pythonFinding)).toBe('unknown');
      const result = await runCegarLoop({ module });
      expect(result.abstraction.symbolScopedFiles).toEqual(['src/app.ts']);
      expect(result.analysis.refinement.symbolScopedFiles).not.toContain('src/helper.py');
      expect(result.analysis.taintFindings.some((finding) => finding.file === 'src/helper.py' && finding.rule === 'secret-near-exec')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('respects the maximum refinement-round bound', async () => {
    const { dir, module } = await analyzeSource(spuriousSource);
    try {
      const result = await runCegarLoop({ module, maxRounds: 1 });
      expect(result.status).toBe('max-rounds');
      expect(result.rounds).toBe(1);
      expect(result.abstraction.symbolScopedFiles).toEqual(['src/app.ts']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('returns only accepted FCA implications when the step budget is exhausted', async () => {
    const { dir, module } = await analyzeSource(spuriousSource);
    try {
      const result = await runCegarLoop({ module, maxFcaSteps: 0 });
      expect(result.fcaComplete).toBe(false);
      expect(result.implications).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('measures only unresolved findings after converging across real and spurious files', async () => {
    const { dir, module } = await analyzeFiles({
      'real-module.ts': `import { execFile } from 'node:child_process';
const input = request.body;
export function runCommand() {
  return execFile('echo', [input]);
}
`,
      'real-function.ts': `import { execFile } from 'node:child_process';
export function runCommand() {
  const input = untrusted;
  return execFile('echo', [input]);
}
`,
      'spurious.ts': spuriousSource,
    });
    try {
      const result = await runCegarLoop({ module });
      expect(result.status).toBe('converged');
      expect(result.real).toHaveLength(2);
      expect(result.spurious).toHaveLength(1);
      expect(result.loss.falsePositiveRate).toBe(0);
      expect(result.loss.coarseness).toBe(0);
      expect(result.loss.spurious).toBe(0);
      expect(result.loss.real).toBe(2);
      expect(result.loss.loss).toBeLessThanOrEqual(0.25);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not re-query unknown findings after later refinement rounds', async () => {
    const { dir, module } = await analyzeFiles({
      'spurious.ts': spuriousSource,
      'unknown.ts': spuriousSource,
    });
    try {
      const oracle = vi.fn((_module, finding: TaintFinding) =>
        finding.file === 'src/unknown.ts' ? 'unknown' : 'spurious',
      );
      const result = await runCegarLoop({ module, oracle });
      expect(result.status).toBe('converged');
      expect(oracle.mock.calls.filter(([, finding]) => finding.file === 'src/unknown.ts')).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
