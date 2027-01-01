import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { runAgentLoop, untrusted, type AgentLoop } from '../agent/loop.js';
import { chunk } from '../discord/chunk.js';
import type { Envelope } from '../envelope.js';
import { isGitHubRepo } from '../fleet/config.js';
import { analyzeModule, diffLattice, type LatticeAnalysis, type LatticeDiff } from '../lattice/analysis.js';
import { evaluateAutomergeGate, type AutomergeDecision } from '../improve/automerge.js';
import {
  type AbstractionConfig,
  COARSE_ABSTRACTION,
  type AbstractionLoss,
  normalizeAbstraction,
} from '../lattice/abstraction.js';
import { isProtectedSteeringPath } from '../lattice/core.js';
import { projectLatticeToDah } from '../lattice/dah.js';
import { latticeTools } from '../lattice/introspect.js';
import type { ModuleOp } from '../lattice/ir.js';
import { lowerRepository } from '../lattice/lower.js';
import { runCegarLoop, type CegarResult } from '../rsi/cegar.js';
import { printMlir, printModuleSummary } from '../lattice/printer.js';
import { runLatticeRsi } from '../rsi/engine.js';
import { bottom, candidate, top } from '../rsi/lattice.js';
import type { BuildReservation, BuildStartResult, GitHubBuilds } from './build.js';
import {
  IMPROVE_BUILD_TASK,
  IMPROVE_CHECK_HEADER,
  IMPROVE_INTROSPECT_INSTRUCTIONS,
  IMPROVE_LESSON_INSTRUCTIONS,
  IMPROVE_PLAN_INSTRUCTIONS,
} from './improve-prompts.js';
import type { ParsedTextResult } from './parse-run.js';
import { repoTools, withRepoCheckout } from './repo-tools.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const DEFAULT_RSI_RESEARCH_MODEL = 'openrouter/google/gemini-4-neon';
export const DEFAULT_RSI_ENGINEERING_MODEL = 'openrouter/x-ai/grok-4.7';
export const DEFAULT_IMPROVE_REPO = 'wetwarehq/disco-';
const SPEC_LIMIT = 24_000;

const DEFAULT_SKILL_TEXT = `SKILL recursive-self-improvement:
1. Represent all source code as an MLIR multi-dialect lattice (sym, dep, call, effect) projected to git/1 DAH.
2. Introspect via lattice_summary, lattice_deps, lattice_dataflow, lattice_query, lattice_symbol, lattice_print_mlir.
3. Propose minimal, verifiable improvements preserving zero new dependency cycles and zero new taint regressions.`;

export type ImproveMode = 'introspect' | 'apply';

export interface ImproveThread {
  channelId: string;
  send(content: string): Promise<void>;
}

export type ImproveThreadOpener = (
  name: string,
  header: string,
  spec: string,
  mlir: string,
) => Promise<ImproveThread>;

export interface ImproveDeps {
  githubToken?: string;
  apiKey?: string;
  researchModel: string;
  pins?: AgentLoop['pins'];
  engineeringModel?: string;
  conversationModel: string;
  defaultRepo?: string;
  maxFiles?: number;
  maxFileBytes?: number;
  maxRefinementRounds?: number;
  workDir?: string;
  checkout?: typeof withRepoCheckout;
  fetchFn?: typeof fetch;
  builds: Pick<GitHubBuilds, 'start' | 'preflight' | 'reserve' | 'releaseReservation' | 'allowedRepos'>;
  check?: (prUrl: string) => Promise<ParsedTextResult>;
  notifyLinear?: (title: string, body: string) => Promise<void>;
  log?: (message: string, extra: Record<string, unknown>) => void;
}

export interface ImproveRequest {
  goal?: string;
  repo?: string;
  mode?: ImproveMode;
  pathPrefix?: string;
  dialect?: string;
  username: string;
  channelId: string;
  envelope: Envelope;
  tempMode?: boolean;
  background?: boolean;
  onPrOpened?: (prUrl: string) => void;
}

export interface ImproveIntrospectResult {
  status: 'ok';
  mode: 'introspect';
  repo: string;
  dahRoot: string;
  report: string;
  mlir: string;
  stats: ModuleOp['stats'];
  cycles: number;
  taintFindings: number;
}

export interface ImproveSnapshot {
  repo: string;
  cegarStatus: CegarResult['status'];
  fixpointConverged: boolean;
  sourceRoot: string;
  dahRoot: string;
  stats: ModuleOp['stats'];
  cycles: number;
  coarseFindings: number;
  real: number;
  spurious: number;
  loss: AbstractionLoss;
  abstraction: AbstractionConfig;
  implications: string[];
  traceRoot: string;
  goal: string;
}

export type ImproveResult =
  | ImproveIntrospectResult
  | BuildStartResult
  | { status: 'temp' }
  | { status: 'invalid'; error: string };

function replaceAll(template: string, values: Record<string, string>): string {
  let out = template;
  for (const [key, value] of Object.entries(values)) {
    out = out.replaceAll(`{${key}}`, () => value);
  }
  return out;
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48)
      .replace(/-+$/g, '') || 'improve'
  );
}

async function readSafeFile(tree: string, relPath: string): Promise<string | null> {
  try {
    const realRoot = await realpath(resolve(tree));
    const abs = resolve(realRoot, relPath);
    const rel = relative(realRoot, abs);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) return null;
    const info = await lstat(abs);
    if (!info.isFile() || info.isSymbolicLink()) return null;
    return await readFile(abs, 'utf8');
  } catch {
    return null;
  }
}

async function appendSafeLesson(tree: string, relPath: string, line: string): Promise<boolean> {
  try {
    const realRoot = await realpath(resolve(tree));
    const abs = resolve(realRoot, relPath);
    const rel = relative(realRoot, abs);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) return false;
    const parent = dirname(abs);
    await mkdir(parent, { recursive: true });
    const realParent = await realpath(parent);
    const parentRel = relative(realRoot, realParent);
    if (parentRel === '..' || parentRel.startsWith(`..${sep}`)) return false;
    let existing = '';
    try {
      const info = await lstat(abs);
      if (info.isSymbolicLink() || !info.isFile()) return false;
      existing = await readFile(abs, 'utf8');
    } catch {
      existing = '# /improve lessons\n\n';
    }
    const next = `${existing.trimEnd()}\n- ${line.trim()}\n`;
    await writeFile(abs, next, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function formatLatticeDiffMarkdown(
  beforeRoot: string,
  afterRoot: string,
  diff: LatticeDiff,
): string {
  const rows = [
    `| Before \`git/1\` DAH root | \`${beforeRoot.slice(0, 16)}\` |`,
    `| After \`git/1\` DAH root | \`${afterRoot.slice(0, 16)}\` |`,
    `| Files (+ / ~ / -) | +${diff.filesAdded.length} / ~${diff.filesChanged.length} / -${diff.filesRemoved.length} |`,
    `| Symbols (+ / -) | +${diff.symbolsAdded.length} / -${diff.symbolsRemoved.length} |`,
    `| Ops delta | ${diff.opsDelta >= 0 ? `+${diff.opsDelta}` : diff.opsDelta} |`,
    `| Lines delta | ${diff.linesDelta >= 0 ? `+${diff.linesDelta}` : diff.linesDelta} |`,
    `| Dependency cycles (+ / -) | +${diff.newCycles.length} / -${diff.resolvedCycles.length} |`,
    `| Taint findings (+ / -) | +${diff.newTaintFindings.length} / -${diff.resolvedTaintFindings.length} |`,
  ];
  return ['### MLIR Source Lattice Diff', '| Metric | Value |', '| --- | --- |', ...rows].join('\n');
}

function fallbackIntrospectReport(
  repo: string,
  module: ModuleOp,
  analysis: LatticeAnalysis,
  dahRoot: string,
): string {
  const cyclesTable =
    analysis.cycles.length > 0
      ? analysis.cycles.slice(0, 10).map((c, i) => `| ${i + 1} | ${c.map((f) => `\`${f}\``).join(' -> ')} |`).join('\n')
      : '| - | (none) |';
  const taintTable =
    analysis.taintFindings.length > 0
      ? analysis.taintFindings
          .slice(0, 15)
          .map((f) => `| ${f.severity} | \`${f.rule}\` | \`${f.file}\` | ${f.detail} |`)
          .join('\n')
      : '| - | - | (none) | - |';
  const hotspotTable =
    analysis.hotspots.length > 0
      ? analysis.hotspots
          .slice(0, 10)
          .map((h) => `| \`${h.file}\` | ${h.score} | ${h.lines} | ${h.fanIn} | ${h.fanOut} | ${h.effects} |`)
          .join('\n')
      : '| (none) | 0 | 0 | 0 | 0 | 0 |';

  return [
    `# Lattice Introspection: ${repo}`,
    '',
    printModuleSummary(module),
    '',
    '| Lattice Check | Value |',
    '| --- | --- |',
    `| \`git/1\` DAH root | \`${dahRoot.slice(0, 16)}\` |`,
    `| Fixpoint iterations | ${analysis.fixpointIterations} (converged: ${analysis.fixpointConverged}) |`,
    `| Import cycles | ${analysis.cycles.length} |`,
    `| Taint findings | ${analysis.taintFindings.length} |`,
    `| Potentially unused exports | ${analysis.unusedExports.length} |`,
    '',
    '## Dependency Cycles',
    '| # | Cycle |',
    '| --- | --- |',
    cyclesTable,
    '',
    '## Taint & Secret-Isolation Findings',
    '| Severity | Rule | File | Detail |',
    '| --- | --- | --- | --- |',
    taintTable,
    '',
    '## Complexity Hotspots',
    '| File | Score | Lines | Fan-In | Fan-Out | Effects |',
    '| --- | --- | --- | --- | --- | --- |',
    hotspotTable,
  ].join('\n');
}

async function directLesson(
  apiKey: string,
  model: string,
  input: string,
  fetchFn: typeof fetch,
): Promise<string> {
  const response = await fetchFn(OPENROUTER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: model.replace(/^openrouter\//, ''),
      messages: [
        { role: 'system', content: IMPROVE_LESSON_INSTRUCTIONS },
        { role: 'user', content: input.slice(0, 12_000).toWellFormed() },
      ],
      temperature: 0,
    }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) return '';
  let data: { choices?: { message?: { content?: string | null } }[] };
  try {
    data = (await response.json()) as { choices?: { message?: { content?: string | null } }[] };
  } catch {
    return '';
  }
  return (data.choices?.[0]?.message?.content ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 220);
}

export interface ImproveAutomergeChecks {
  readonly typecheck: boolean;
  readonly tests: boolean;
}

export function evaluateImproveAutomerge(
  diff: Pick<LatticeDiff, 'newCycles' | 'newTaintFindings'>,
  checks: ImproveAutomergeChecks,
): AutomergeDecision {
  return evaluateAutomergeGate({
    typecheck: checks.typecheck,
    tests: checks.tests,
    newCycles: diff.newCycles.length,
    newTaintFindings: diff.newTaintFindings.length,
  });
}

export class ImproveService {
  private readonly fetchFn: typeof fetch;
  private readonly defaultRepo: string;
  private readonly checkout: typeof withRepoCheckout;

  constructor(private readonly deps: ImproveDeps) {
    this.fetchFn = deps.fetchFn ?? fetch;
    this.defaultRepo = deps.defaultRepo ?? DEFAULT_IMPROVE_REPO;
    this.checkout = deps.checkout ?? withRepoCheckout;
  }

  resolveRepo(repo?: string): string {
    return repo?.trim() || this.defaultRepo;
  }

  preflight(
    repo?: string,
    mode: ImproveMode = 'introspect',
  ): Exclude<BuildStartResult, { status: 'started' }> | null {
    const target = this.resolveRepo(repo);
    if (mode === 'apply') {
      return this.deps.builds.preflight(target);
    }
    const allowed = this.deps.builds.allowedRepos();
    if (!isGitHubRepo(target) || (allowed.length > 0 && !allowed.includes(target))) {
      return { status: 'disallowed', allowed };
    }
    return null;
  }

  async run(request: ImproveRequest, openThread?: ImproveThreadOpener): Promise<ImproveResult> {
    const mode: ImproveMode = request.mode ?? 'introspect';
    const repo = this.resolveRepo(request.repo);
    const goal =
      request.goal?.trim() ||
      'Introspect the MLIR source lattice for dependency cycles, taint/secret-isolation risks, complexity hotspots, and high-leverage improvements.';

    if (goal.length > 2000) {
      return { status: 'invalid', error: 'goal must be at most 2,000 characters' };
    }

    if (mode === 'introspect') {
      const check = this.preflight(repo, 'introspect');
      if (check) return check;
      return await this.runIntrospect(repo, goal, request.pathPrefix, request.dialect);
    }

    if (request.tempMode || request.envelope.ephemeral || request.envelope.voice) {
      return { status: 'temp' };
    }
    if (!openThread) {
      return { status: 'invalid', error: 'thread opener is required for apply mode' };
    }
    if (!this.deps.apiKey) {
      return { status: 'unconfigured' };
    }
    const reserved = this.deps.builds.reserve(repo);
    if (reserved.status !== 'reserved') return reserved;
    try {
      return await this.runApply(request, repo, goal, openThread, reserved.reservation);
    } catch (error) {
      this.deps.builds.releaseReservation(reserved.reservation);
      throw error;
    }
  }

  private async loadLattice(
    tree: string,
    repo: string,
    pathPrefix?: string,
    abstraction: AbstractionConfig = COARSE_ABSTRACTION,
    maxRefinementRounds?: number,
  ) {
    const module = await lowerRepository(tree, {
      name: repo,
      ...(pathPrefix ? { pathPrefix } : {}),
      ...(this.deps.maxFiles ? { maxFiles: this.deps.maxFiles } : {}),
      ...(this.deps.maxFileBytes ? { maxFileBytes: this.deps.maxFileBytes } : {}),
    });
    const analysis = analyzeModule(module, COARSE_ABSTRACTION);
    const normalized = normalizeAbstraction(abstraction, module.files.map((file) => file.path));
    const cegar = await runCegarLoop({
      module,
      abstraction: normalized,
      ...((maxRefinementRounds ?? this.deps.maxRefinementRounds) !== undefined
        ? { maxRounds: maxRefinementRounds ?? this.deps.maxRefinementRounds }
        : {}),
    });
    const dah = projectLatticeToDah(module, cegar.analysis, undefined, {
      generation: cegar.abstraction.generation,
      loss: cegar.loss.loss,
      refinedFiles: cegar.abstraction.symbolScopedFiles,
    });
    const coarseDah = projectLatticeToDah(module, analysis);
    return { module, analysis, cegar, dah, coarseDah };
  }

  async snapshot(
    repoInput?: string,
    abstraction: AbstractionConfig = COARSE_ABSTRACTION,
    maxRefinementRounds?: number,
  ): Promise<ImproveSnapshot> {
    const repo = this.resolveRepo(repoInput);
    const check = this.preflight(repo, 'introspect');
    if (check) throw new Error(`improve snapshot unavailable: ${check.status}`);
    const [owner, name] = repo.split('/') as [string, string];
    const workDir = this.deps.workDir ?? join(tmpdir(), 'disco-improve');
    return await this.checkout(
      { owner, name },
      {
        workDir,
        ...(this.deps.githubToken ? { token: this.deps.githubToken } : {}),
      },
      async (tree) => {
        const loaded = await this.loadLattice(tree, repo, undefined, abstraction, maxRefinementRounds);
        const { module, analysis, cegar } = loaded;
        const realKeys = new Set(cegar.real.map((finding) => `${finding.file}::${finding.rule}`));
        const spuriousKeys = new Set(cegar.spurious.map((finding) => `${finding.file}::${finding.rule}`));
        const realHigh = cegar.analysis.taintFindings.find((finding) =>
          finding.severity === 'high' &&
          !spuriousKeys.has(`${finding.file}::${finding.rule}`) &&
          ((finding.rule !== 'untrusted-to-exec' && finding.rule !== 'secret-near-exec') ||
            realKeys.has(`${finding.file}::${finding.rule}`)),
        );
        let goal: string;
        if (realHigh) {
          goal = `Remove the real ${realHigh.rule} risk in ${realHigh.file} without changing behavior.`;
        } else if (analysis.cycles[0]) {
          goal = `Break the dependency cycle ${analysis.cycles[0].join(' -> ')} without changing behavior.`;
        } else if (cegar.analysis.hotspots[0]) {
          goal = `Reduce complexity in ${cegar.analysis.hotspots[0].file} without changing behavior.`;
        } else {
          goal = 'Complete a full lattice audit without changing behavior.';
        }
        return {
          repo,
          cegarStatus: cegar.status,
          fixpointConverged: analysis.fixpointConverged && cegar.analysis.fixpointConverged,
          sourceRoot: loaded.coarseDah.rootHex,
          dahRoot: loaded.dah.rootHex,
          stats: module.stats,
          cycles: analysis.cycles.length,
          coarseFindings: analysis.taintFindings.length,
          real: cegar.real.length,
          spurious: cegar.spurious.length,
          loss: cegar.loss,
          abstraction: cegar.abstraction,
          implications: cegar.implications.slice(0, 8).map((implication) =>
            `${implication.premise.join(', ')} -> ${implication.conclusion.join(', ')}`,
          ),
          traceRoot: cegar.traceRoot,
          goal,
        };
      },
    );
  }

  private async runIntrospect(
    repo: string,
    goal: string,
    pathPrefix?: string,
    dialect?: string,
  ): Promise<ImproveIntrospectResult> {
    const [owner, name] = repo.split('/') as [string, string];
    const workDir = this.deps.workDir ?? join(tmpdir(), 'disco-improve');
    return await this.checkout(
      { owner, name },
      {
        workDir,
        ...(this.deps.githubToken ? { token: this.deps.githubToken } : {}),
      },
      async (tree, gitContext) => {
        const { module, cegar, dah } = await this.loadLattice(tree, repo, pathPrefix);
        const analysis = cegar.analysis;
        const mlir = printMlir(module, {
          ...(pathPrefix ? { file: pathPrefix } : {}),
          ...(dialect ? { dialect } : {}),
          maxBytes: 24 * 1024,
        });
        const skillText = (await readSafeFile(tree, 'skills/recursive-self-improvement.md')) ?? DEFAULT_SKILL_TEXT;
        const lessons = (await readSafeFile(tree, 'skills/improve.md')) ?? '(none)';

        let report: string;
        if (this.deps.apiKey) {
          const instructions = replaceAll(IMPROVE_INTROSPECT_INSTRUCTIONS, {
            REPO: repo,
            GOAL: goal,
            SKILL: untrusted(skillText, 4_000),
            LESSONS: untrusted(lessons, 3_000),
          });
          const tools = [
            ...latticeTools(module, analysis, dah.rootHex, cegar),
            ...repoTools(tree, gitContext),
          ];
          try {
            const loopResult = await runAgentLoop({
              apiKey: this.deps.apiKey,
              model: this.deps.researchModel,
              pins: this.deps.pins,
              instructions,
              input: `Introspect ${repo} (git/1 DAH root ${dah.rootHex.slice(0, 16)}) for goal: ${goal}\nAbstraction loss: ${cegar.loss.loss} (real ${cegar.loss.real}, spurious ${cegar.loss.spurious}).`,
              tools,
              maxSteps: 12,
              maxCostUsd: 0.35,
              timeoutMs: 420_000,
              enableCompaction: true,
              fetchFn: this.fetchFn,
            });
            report = loopResult.text.trim() || fallbackIntrospectReport(repo, module, analysis, dah.rootHex);
          } catch (error) {
            this.deps.log?.('improve introspect loop failed; using deterministic report', {
              repo,
              error: error instanceof Error ? error.message : String(error),
            });
            report = fallbackIntrospectReport(repo, module, analysis, dah.rootHex);
          }
        } else {
          report = fallbackIntrospectReport(repo, module, analysis, dah.rootHex);
        }

        return {
          status: 'ok',
          mode: 'introspect',
          repo,
          dahRoot: dah.rootHex,
          report,
          mlir,
          stats: module.stats,
          cycles: analysis.cycles.length,
          taintFindings: analysis.taintFindings.length,
        };
      },
    );
  }

  private async runApply(
    request: ImproveRequest,
    repo: string,
    goal: string,
    openThread: ImproveThreadOpener,
    reservation: BuildReservation,
  ): Promise<ImproveResult> {
    const [owner, name] = repo.split('/') as [string, string];
    const workDir = this.deps.workDir ?? join(tmpdir(), 'disco-improve');
    const planned = await this.checkout(
      { owner, name },
      {
        workDir,
        ...(this.deps.githubToken ? { token: this.deps.githubToken } : {}),
      },
      async (tree, gitContext) => {
        const before = await this.loadLattice(tree, repo, request.pathPrefix);
        const mlir = printMlir(before.module, {
          ...(request.pathPrefix ? { file: request.pathPrefix } : {}),
          ...(request.dialect ? { dialect: request.dialect } : {}),
          maxBytes: 24 * 1024,
        });
        const skillText = (await readSafeFile(tree, 'skills/recursive-self-improvement.md')) ?? DEFAULT_SKILL_TEXT;
        const lessons = (await readSafeFile(tree, 'skills/improve.md')) ?? '(none)';
        const instructions = replaceAll(IMPROVE_PLAN_INSTRUCTIONS, {
          REPO: repo,
          GOAL: goal,
          SKILL: untrusted(skillText, 4_000),
          LESSONS: untrusted(lessons, 3_000),
        });
        const tools = [
          ...latticeTools(before.module, before.cegar.analysis, before.dah.rootHex, before.cegar),
          ...repoTools(tree, gitContext),
        ];
        const loopResult = await runAgentLoop({
          apiKey: this.deps.apiKey!,
          model: this.deps.researchModel,
          pins: this.deps.pins,
          instructions,
          input: `Plan a minimal recursive self-improvement on ${repo} (git/1 DAH root ${before.dah.rootHex.slice(0, 16)}) for goal: ${goal}\nAbstraction loss: ${before.cegar.loss.loss} (real ${before.cegar.loss.real}, spurious ${before.cegar.loss.spurious}).`,
          tools,
          maxSteps: 14,
          maxCostUsd: 0.45,
          timeoutMs: 420_000,
          enableCompaction: true,
          fetchFn: this.fetchFn,
        });
        return { spec: loopResult.text.trim(), mlir, before };
      },
    );

    if (!planned.spec) {
      this.deps.builds.releaseReservation(reservation);
      return { status: 'invalid', error: 'improvement spec was empty' };
    }
    if (planned.spec.length > SPEC_LIMIT) {
      this.deps.builds.releaseReservation(reservation);
      return { status: 'invalid', error: `improvement spec exceeded ${SPEC_LIMIT} characters` };
    }

    const threadName = `improve-${slugify(goal)}`;
    const header = `${request.background ? '**autoimprove:**' : '**/improve:**'} ${goal.slice(0, 120)} on ${repo} (lattice \`${planned.before.dah.rootHex.slice(0, 12)}\`)`;
    const thread = await openThread(threadName, header, planned.spec, planned.mlir);

    let buildSummary = '';
    let diffMarkdown = '';
    const task = IMPROVE_BUILD_TASK.replace('{SPEC}', () => planned.spec);
    const envelope: Envelope = {
      ...request.envelope,
      id: `disco:improve:${Date.now()}`,
      channelId: thread.channelId,
      parentChannelId: request.envelope.parentChannelId || request.channelId,
      threadId: thread.channelId,
      text: task,
      attachments: [],
    };

    return await this.deps.builds.start(
      {
        repo,
        task,
        username: request.username,
        channelId: thread.channelId,
        envelope,
        ...(this.deps.engineeringModel ? { model: this.deps.engineeringModel } : {}),
        onAgentSummary: (summary) => {
          buildSummary = summary;
        },
        beforeCommit: async (tree, changedFiles) => {
          const protectedTouched = changedFiles.filter(isProtectedSteeringPath);
          if (protectedTouched.length > 0) {
            throw new Error(
              `steering guardrail blocked RSI commit touching protected path(s): ${protectedTouched.join(', ')}`,
            );
          }
          const preLessonAfter = await this.loadLattice(tree, repo, request.pathPrefix);
          const preLessonDiff = diffLattice(
            planned.before.module,
            planned.before.analysis,
            preLessonAfter.module,
            preLessonAfter.analysis,
          );
          const newHighTaint = preLessonDiff.newTaintFindings.filter((f) => f.severity === 'high');
          const regression = preLessonDiff.newCycles.length > 0 || newHighTaint.length > 0;
          const conflict = top();
          const invariants = ['no new dependency cycles', 'no new high-severity taint findings'];
          const base = bottom(invariants);
          const proposal = regression ? conflict : candidate(invariants, [{
            id: preLessonAfter.coarseDah.rootHex,
            target: repo,
            form: preLessonAfter.coarseDah.rootHex,
            cost: changedFiles.length,
          }]);
          const admission = await runLatticeRsi({
            initial: base,
            domain: proposal.conflict ? [base, conflict] : [base, proposal, conflict],
            propose: () => [proposal],
            critic: {
              namedMutants: new Set(),
              evaluate: (state) => ({
                passedChecks: state.invariants,
                criticUtility: 0,
                killedMutants: new Set(),
              }),
            },
          });
          if (admission.status !== 'fixed-point' || admission.candidate.conflict) {
            if (!regression) throw new Error('lattice admission blocked commit');
            throw new Error(
              `lattice regression blocked commit: ${preLessonDiff.newCycles.length} new cycle(s), ${newHighTaint.length} new high-severity taint finding(s)`,
            );
          }
          diffMarkdown = formatLatticeDiffMarkdown(
            planned.before.coarseDah.rootHex,
            preLessonAfter.coarseDah.rootHex,
            preLessonDiff,
          );
          let lesson = '';
          if (this.deps.apiKey) {
            try {
              lesson = await directLesson(
                this.deps.apiKey,
                this.deps.conversationModel,
                `${planned.spec}\n\nBuild summary:\n${buildSummary}\n\n${diffMarkdown}`,
                this.fetchFn,
              );
            } catch {}
          }
          const date = new Date().toISOString().slice(0, 10);
          const entry = `${date} | ${slugify(goal)} | root ${planned.before.dah.rootHex.slice(0, 8)}->${preLessonAfter.dah.rootHex.slice(0, 8)} | ${lesson || 'Verified MLIR source lattice diff.'}`;
          const wrote = await appendSafeLesson(tree, 'skills/improve.md', entry);
          if (wrote) {
            const finalAfter = await this.loadLattice(tree, repo, request.pathPrefix);
            const finalDiff = diffLattice(
              planned.before.module,
              planned.before.analysis,
              finalAfter.module,
              finalAfter.analysis,
            );
            diffMarkdown = formatLatticeDiffMarkdown(
              planned.before.coarseDah.rootHex,
              finalAfter.coarseDah.rootHex,
              finalDiff,
            );
          }
          return wrote ? ['skills/improve.md'] : [];
        },
        prBody: () => diffMarkdown,
        onOpened: async (prUrl) => {
          request.onPrOpened?.(prUrl);
          if (diffMarkdown) {
            for (const part of chunk(diffMarkdown)) {
              try {
                await thread.send(part);
              } catch {}
            }
          }
          if (this.deps.notifyLinear) {
            try {
              await this.deps.notifyLinear(
                `[RSI/improve] ${goal.slice(0, 100)} (${repo})`,
                `PR: ${prUrl}\n\n${diffMarkdown || goal}`,
              );
            } catch {}
          }
          if (!this.deps.check) return;
          let result = 'Check unavailable.';
          try {
            result = (await this.deps.check(prUrl)).text;
          } catch {
            result = 'Check failed.';
          }
          const comment = `${IMPROVE_CHECK_HEADER}\n\n${result}`;
          for (const part of chunk(comment)) {
            try {
              await thread.send(part);
            } catch {}
          }
        },
      },
      async () => {},
      reservation,
    );
  }
}
