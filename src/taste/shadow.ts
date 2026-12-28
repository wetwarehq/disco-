import type { Labeller } from './alpha.js';
import type { TasteService } from './index.js';
import { dropContradictions, FULL_MASK, TasteLattice, toAttributes } from './lattice.js';
import { gate, tasteLoss } from './loss.js';

/** Placeholders until real picks show where the loss settles; they only affect what is logged. */
export const SHADOW_THRESHOLD = 0.1;
export const SHADOW_PROBE_RATE = 0.1;
const BACKFILL_LIMIT = 50;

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
    for (const id of this.taste.unlabelled(BACKFILL_LIMIT)) this.observe(id);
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
    const [request = 0, ...options] = await this.label([set.request, ...set.options.map((option) => option.prompt)]);
    this.taste.saveLabels(id, request, options.map(dropContradictions));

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
      probeRate: SHADOW_PROBE_RATE,
      random: this.random,
    });
    this.taste.saveDecision(id, { ...score, ...decision });
    this.log('taste shadow', { set: id, medium: set.medium, node: toAttributes(node), ...score, ...decision, ...size });
  }
}
