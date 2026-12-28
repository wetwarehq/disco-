import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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
});
