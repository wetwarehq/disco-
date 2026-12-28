import type { LatticeAnalysis, TaintFinding } from '../lattice/analysis.js';
import { fileOps, type ModuleOp } from '../lattice/ir.js';

export const MAX_FCA_ATTRIBUTES = 16;

export interface FormalContext {
  objects: string[];
  attributes: string[];
  incidence: Record<string, string[]>;
}

export interface Implication {
  premise: string[];
  conclusion: string[];
}

export interface FormalConcept {
  extent: string[];
  intent: string[];
}

function validateContext(ctx: FormalContext): void {
  if (ctx.attributes.length > MAX_FCA_ATTRIBUTES) {
    throw new Error(`FCA contexts support at most ${MAX_FCA_ATTRIBUTES} attributes`);
  }
}

function orderedSubset(order: readonly string[], values: Iterable<string>): string[] {
  const set = new Set(values);
  return order.filter((value) => set.has(value));
}

export function extent(ctx: FormalContext, attrs: Iterable<string>): string[] {
  validateContext(ctx);
  const required = new Set(attrs);
  return [...ctx.objects].filter((object) =>
    [...required].every((attribute) => ctx.incidence[object]?.includes(attribute)),
  ).sort();
}

export function intent(ctx: FormalContext, objects: Iterable<string>): string[] {
  validateContext(ctx);
  const selected = [...objects];
  if (selected.length === 0) return [...ctx.attributes];
  const common = new Set(ctx.attributes);
  for (const object of selected) {
    const attributes = new Set(ctx.incidence[object] ?? []);
    for (const attribute of common) if (!attributes.has(attribute)) common.delete(attribute);
  }
  return orderedSubset(ctx.attributes, common);
}

export function closure(ctx: FormalContext, attrs: Iterable<string>): string[] {
  return intent(ctx, extent(ctx, attrs));
}

function setKey(attrs: Iterable<string>): string {
  return JSON.stringify([...attrs].sort());
}

function nextClosure(
  ctx: FormalContext,
  current: readonly string[],
  close: (attrs: Iterable<string>) => string[] = (attrs) => closure(ctx, attrs),
): string[] | null {
  const currentSet = new Set(current);
  for (let index = ctx.attributes.length - 1; index >= 0; index -= 1) {
    const attribute = ctx.attributes[index]!;
    if (currentSet.has(attribute)) continue;
    const prefix = ctx.attributes.slice(0, index).filter((item) => currentSet.has(item));
    const candidate = new Set(close([...prefix, attribute]));
    let lectic = true;
    for (let before = 0; before < index; before += 1) {
      const item = ctx.attributes[before]!;
      if (candidate.has(item) !== currentSet.has(item)) {
        lectic = false;
        break;
      }
    }
    if (lectic) return orderedSubset(ctx.attributes, candidate);
  }
  return null;
}

export function concepts(ctx: FormalContext): FormalConcept[] {
  validateContext(ctx);
  const result: FormalConcept[] = [];
  let current = closure(ctx, []);
  while (true) {
    result.push({ intent: current, extent: extent(ctx, current) });
    const next = nextClosure(ctx, current);
    if (!next) break;
    current = next;
  }
  return result;
}

function comparePremises(ctx: FormalContext, left: readonly string[], right: readonly string[]): number {
  const leftBits = ctx.attributes.map((attribute) => left.includes(attribute) ? '1' : '0').join('');
  const rightBits = ctx.attributes.map((attribute) => right.includes(attribute) ? '1' : '0').join('');
  return leftBits.localeCompare(rightBits);
}

export function stemBase(ctx: FormalContext): Implication[] {
  validateContext(ctx);
  const pseudoIntents: Implication[] = [];
  const closeUnderBase = (attrs: Iterable<string>): string[] => {
    const derived = new Set(attrs);
    let changed = true;
    while (changed) {
      changed = false;
      for (const implication of pseudoIntents) {
        if (!implication.premise.every((attribute) => derived.has(attribute))) continue;
        for (const attribute of implication.conclusion) {
          if (derived.has(attribute)) continue;
          derived.add(attribute);
          changed = true;
        }
      }
    }
    return orderedSubset(ctx.attributes, derived);
  };
  let current: string[] | null = closeUnderBase([]);
  while (current) {
    const contextClosure = closure(ctx, current);
    if (current.length !== contextClosure.length || current.some((attribute) => !contextClosure.includes(attribute))) {
      pseudoIntents.push({ premise: current, conclusion: contextClosure });
    }
    current = nextClosure(ctx, current, closeUnderBase);
  }
  return pseudoIntents
    .map((premise) => ({
      premise: premise.premise,
      conclusion: premise.conclusion.filter((attribute) => !premise.premise.includes(attribute)),
    }))
    .filter((implication) => implication.conclusion.length > 0)
    .sort((a, b) => comparePremises(ctx, a.premise, b.premise));
}

function implicationKey(implication: Implication): string {
  return `${setKey(implication.premise)}=>${setKey(implication.conclusion)}`;
}

export type Critic = (
  implication: Implication,
) => { accept: true } | { accept: false; counterexample: { object: string; attributes: string[] } };

export interface AttributeExplorationResult {
  context: FormalContext;
  implications: Implication[];
  accepted: Implication[];
  counterexamples: number;
  steps: number;
  complete: boolean;
}

export function exploreAttributes(
  ctx: FormalContext,
  critic: Critic,
  maxSteps = 32,
): AttributeExplorationResult {
  validateContext(ctx);
  let context: FormalContext = {
    objects: [...ctx.objects].sort(),
    attributes: [...ctx.attributes],
    incidence: Object.fromEntries(
      [...ctx.objects].sort().map((object) => [object, orderedSubset(ctx.attributes, ctx.incidence[object] ?? [])]),
    ),
  };
  const accepted: Implication[] = [];
  const confirmed = new Set<string>();
  let counterexamples = 0;
  let steps = 0;

  while (steps < maxSteps) {
    const implications = stemBase(context);
    const next = implications.find((implication) => !confirmed.has(implicationKey(implication)));
    if (!next) {
      return { context, implications, accepted, counterexamples, steps, complete: true };
    }
    const answer = critic(next);
    steps += 1;
    if (answer.accept) {
      accepted.push(next);
      confirmed.add(implicationKey(next));
      continue;
    }
    const attrs = new Set(answer.counterexample.attributes);
    const premiseHolds = next.premise.every((attribute) => attrs.has(attribute));
    const conclusionFails = next.conclusion.some((attribute) => !attrs.has(attribute));
    if (!premiseHolds || !conclusionFails) {
      throw new Error('counterexample does not violate the implication');
    }
    if (context.objects.includes(answer.counterexample.object)) {
      throw new Error('counterexample object already exists in the context');
    }
    if ([...attrs].some((attribute) => !context.attributes.includes(attribute))) {
      throw new Error('counterexample contains an unknown attribute');
    }
    context = {
      ...context,
      objects: [...context.objects, answer.counterexample.object].sort(),
      incidence: {
        ...context.incidence,
        [answer.counterexample.object]: orderedSubset(context.attributes, attrs),
      },
    };
    counterexamples += 1;
  }
  const implications = stemBase(context);
  return {
    context,
    implications,
    accepted,
    counterexamples,
    steps,
    complete: implications.every((implication) => confirmed.has(implicationKey(implication))),
  };
}

export const LATTICE_FCA_ATTRIBUTES = [
  'direct:untrusted',
  'direct:secret',
  'direct:exec',
  'direct:eval',
  'direct:fs-write',
  'direct:network',
  'prop:exec',
  'prop:network',
  'in-cycle',
  'hotspot',
  'fan-in>=5',
  'finding:high',
  'finding:medium',
  'symbol-coexist',
] as const;

function isTestFile(file: string): boolean {
  return file.startsWith('test/') || file.endsWith('.test.ts');
}

export function latticeFcaContext(
  module: ModuleOp,
  coarse: LatticeAnalysis,
  refined: LatticeAnalysis,
  objects?: string[],
): FormalContext {
  const defaultObjects = [...new Set(coarse.taintFindings.filter((finding) => !isTestFile(finding.file)).map((finding) => finding.file))];
  const selected = [...new Set(objects ?? defaultObjects)].filter((file) => !isTestFile(file)).sort();
  const cycles = new Set(coarse.cycles.flat());
  const hotspots = new Set(coarse.hotspots.map((hotspot) => hotspot.file));
  const findings = new Map<string, TaintFinding[]>();
  for (const finding of coarse.taintFindings) {
    const current = findings.get(finding.file) ?? [];
    current.push(finding);
    findings.set(finding.file, current);
  }
  const fileOpsByPath = new Map(fileOps(module).map((op) => [op.loc.file, op]));
  const incidence: Record<string, string[]> = {};
  for (const file of selected) {
    const direct = new Set(coarse.directEffects[file]?.tags ?? []);
    const propagated = new Set(coarse.propagatedEffects[file]?.tags ?? []);
    const flagged = findings.get(file) ?? [];
    const hasCoexistence = refined.refinement.symbolScopedFiles.includes(file) && refined.taintFindings.some((finding) =>
      finding.file === file && (finding.rule === 'untrusted-to-exec' || finding.rule === 'secret-near-exec'),
    );
    const attrs = new Set<string>();
    for (const tag of ['untrusted', 'secret', 'exec', 'eval', 'fs-write', 'network']) {
      if (direct.has(tag as never)) attrs.add(`direct:${tag}`);
    }
    if (propagated.has('exec')) attrs.add('prop:exec');
    if (propagated.has('network')) attrs.add('prop:network');
    if (cycles.has(file)) attrs.add('in-cycle');
    if (hotspots.has(file)) attrs.add('hotspot');
    if ((coarse.fanIn[file] ?? 0) >= 5) attrs.add('fan-in>=5');
    if (flagged.some((finding) => finding.severity === 'high')) attrs.add('finding:high');
    if (flagged.some((finding) => finding.severity === 'medium')) attrs.add('finding:medium');
    if (hasCoexistence) attrs.add('symbol-coexist');
    if (!fileOpsByPath.has(file)) incidence[file] = [];
    else incidence[file] = LATTICE_FCA_ATTRIBUTES.filter((attribute) => attrs.has(attribute));
  }
  return { objects: selected, attributes: [...LATTICE_FCA_ATTRIBUTES], incidence };
}

export function fullContextCritic(fullCtx: FormalContext): Critic {
  validateContext(fullCtx);
  return (implication) => {
    const premise = new Set(implication.premise);
    const conclusion = new Set(implication.conclusion);
    for (const object of [...fullCtx.objects].sort()) {
      const attributes = fullCtx.incidence[object] ?? [];
      const present = new Set(attributes);
      if ([...premise].every((attribute) => present.has(attribute)) && [...conclusion].some((attribute) => !present.has(attribute))) {
        return { accept: false, counterexample: { object, attributes: [...attributes].sort() } };
      }
    }
    return { accept: true };
  };
}
