import { evaluateGate } from '../lattice/core.js';
import type { Labeller } from './alpha.js';
import type { TasteService } from './index.js';
import { dropContradictions, FULL_MASK, TasteLattice, toAttributes } from './lattice.js';
import { tasteLoss } from './loss.js';
import type { OptionCount } from './options.js';

/** Placeholders until real picks show where the loss settles; they only affect what is logged. */
export const SHADOW_THRESHOLD = 0.1;
export const SHADOW_PROBE_RATE = 0.1;
const BACKFILL_LIMIT = 50;

export interface GateOptions {
  threshold: number;
  support?: number;
  /** Share of low-loss requests explored anyway. */
  probeRate: number;
  random?: () => number;
}

export function gate(loss: number, opts: GateOptions): { options: OptionCount; probe: boolean } {
  const decision = evaluateGate(
    { value: 2, support: opts.support ?? 1, completeness: 'complete', provenance: [] },
    { mode: 'shadow', minSupport: 1, maxLoss: opts.threshold, requireComplete: true },
    { loss },
  );
  if (decision.reason !== 'shadow_only') return { options: 4, probe: false };
  const probe = (opts.random ?? Math.random)() < opts.probeRate;
  return { options: probe ? 4 : 2, probe };
}

type Log = (msg: string, extra: object) => void;

/** Records what the lattice would have decided for each stored set. Never changes what users get. */
export class TasteShadow {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly taste: TasteService,
    private readonly label: Labeller,
    private readonly log: Log,
    private readonly random: () => number = Math.random,
  ) {}

  start(): void {
    for (const id of this.taste.pendingDecisions(BACKFILL_LIMIT)) this.observe(id);
    this.taste.onStored = (id) => this.observe(id);
  }

  observe(id: string): void {
    this.queue = this.queue
      .then(() => this.record(id))
      .catch((error) => this.log('taste shadow failed', { set: id, error: error instanceof Error ? error.message : String(error) }));
  }

  idle(): Promise<void> {
    return this.queue;
  }

  private async record(id: string): Promise<void> {
    const set = this.taste.get(id);
    if (!set) return;
    let request = this.taste.requestLabel(id);
    if (request === null) {
      const [label = 0, ...options] = await this.label([set.request, ...set.options.map((option) => option.prompt)]);
      request = label;
      this.taste.saveLabels(id, request, options.map(dropContradictions));
    }

    const { reads, at } = this.taste.history(id);
    const lattice = new TasteLattice();
    for (const read of reads) lattice.insert(read.node);
    const node = lattice.insert(request);
    const size = { nodes: lattice.nodes().length, covers: lattice.covers().length };
    if (node === null) {
      this.log('taste shadow', { set: id, medium: set.medium, contradiction: toAttributes(request), ...size });
      return;
    }
    const score = tasteLoss(node, reads, { now: at, active: FULL_MASK });
    const decision = gate(score.loss, {
      threshold: SHADOW_THRESHOLD,
      support: score.judged,
      probeRate: SHADOW_PROBE_RATE,
      random: this.random,
    });
    this.taste.saveDecision(id, { ...score, ...decision });
    this.log('taste shadow', { set: id, medium: set.medium, node: toAttributes(node), ...score, ...decision, ...size });
  }
}
