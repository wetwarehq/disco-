import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Form {
  form: string;
  cost: number;
}

export interface EgglogRule {
  from: Form;
  to: Form;
}

export type EgglogRunner = (source: string) => string | undefined;

export interface EgglogResult {
  backend: 'egglog' | 'ts-fallback';
  eggSource: string;
  bestForm: string | null;
  costBefore: number | null;
  costAfter: number | null;
  iterations: number;
  durationMs: number;
}

function egglog(source: string): string | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'disco-rsi-'));
  try {
    const path = join(dir, 'bench.egg');
    writeFileSync(path, source);
    const result = spawnSync('egglog', [path], { encoding: 'utf8', timeout: 30_000 });
    if (result.error && 'code' in result.error && result.error.code === 'ENOENT') return undefined;
    if (result.error || result.status !== 0) {
      throw new Error('egglog failed', { cause: result.error ?? result.stderr.trim() });
    }
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function compare(a: Form, b: Form): number {
  return a.cost - b.cost || (a.form < b.form ? -1 : a.form > b.form ? 1 : 0);
}

function formsByRank(initialForms: readonly Form[], rules: readonly EgglogRule[]): Form[] {
  const byName = new Map<string, Form>();
  for (const form of [...initialForms, ...rules.flatMap(({ from, to }) => [from, to])]) {
    if (!Number.isFinite(form.cost) || form.cost < 0) throw new Error('form cost must be finite and nonnegative');
    const previous = byName.get(form.form);
    if (previous && previous.cost !== form.cost) throw new Error('a form cannot have multiple costs');
    byName.set(form.form, form);
  }
  return [...byName.values()].sort(compare);
}

function saturate(seeds: readonly number[], rewrites: ReadonlyMap<number, readonly number[]>) {
  const reached = new Set(seeds);
  let frontier = [...seeds];
  let iterations = 0;
  while (frontier.length) {
    const next: number[] = [];
    for (const from of frontier) {
      for (const to of rewrites.get(from) ?? []) {
        if (reached.has(to)) continue;
        reached.add(to);
        next.push(to);
      }
    }
    frontier = next;
    iterations++;
  }
  return { best: minimum(reached), iterations };
}

function minimum(values: Iterable<number>): number | undefined {
  let best: number | undefined;
  for (const value of values) if (best === undefined || value < best) best = value;
  return best;
}

export function benchEgglog(
  initialForms: readonly Form[],
  rules: readonly EgglogRule[],
  { runner = egglog }: { runner?: EgglogRunner } = {},
): EgglogResult {
  const start = performance.now();
  const forms = formsByRank(initialForms, rules);
  const indices = new Map(forms.map((form, i) => [form.form, i]));
  const seeds = [...new Set(initialForms.map(({ form }) => indices.get(form)!))].sort((a, b) => a - b);
  const rewrites = new Map<number, number[]>();
  for (const { from, to } of rules) {
    const key = indices.get(from.form)!;
    const existing = rewrites.get(key) ?? [];
    rewrites.set(key, [...existing, indices.get(to.form)!]);
  }
  const eggSource = seeds.length ? [
    '; Constructor costs are ranks in (cost, form) order.',
    '(datatype Form',
    ...forms.map((_, i) => `  (F${i} :cost ${i + 1})`),
    ')',
    ...seeds.map((i) => `(let $seed${i} (F${i}))`),
    ...[...rewrites.keys()].sort((a, b) => a - b).flatMap((from) =>
      [...new Set(rewrites.get(from))].sort((a, b) => a - b).map((to) => `(rewrite (F${from}) (F${to}))`)),
    '(run-schedule (saturate (run)))',
    ...seeds.map((i) => `(extract $seed${i})`),
    '',
  ].join('\n') : '';

  const { best, iterations } = saturate(seeds, rewrites);
  const output = seeds.length ? runner(eggSource) : undefined;
  let extracted = best;
  if (output !== undefined) {
    const lines = output.trim().split(/\r?\n/);
    const ids = lines.map((line) => /^\s*\(F(\d+)\)\s*$/.exec(line)?.[1]);
    if (ids.length !== seeds.length || ids.some((id) => id === undefined || !forms[Number(id)])) {
      throw new Error('unexpected egglog extraction output');
    }
    extracted = minimum(ids.map(Number));
    if (extracted !== best) throw new Error('egglog extraction disagrees with the reachable minimum');
  }
  return {
    backend: output === undefined ? 'ts-fallback' : 'egglog',
    eggSource,
    bestForm: extracted === undefined ? null : forms[extracted]!.form,
    costBefore: seeds.length ? forms[seeds[0]!]!.cost : null,
    costAfter: extracted === undefined ? null : forms[extracted]!.cost,
    iterations,
    durationMs: performance.now() - start,
  };
}
