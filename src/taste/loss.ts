import { leq, type Mask } from './lattice.js';

/** One request. `picks` holds one entry per critic who picked: an option index, or null for "none". */
export interface TasteRead {
  at: number;
  node: Mask;
  options: Mask[];
  picks: (number | null)[];
}

export interface TasteLoss {
  loss: number;
  /** Decayed share of all reads that fall inside this node. */
  query: number;
  /** Share of judged reads here where the critic picked none; 1 when none are judged. */
  miss: number;
  /** Share of judged pairs here whose options have the same attributes; 1 when there are none. */
  merge: number;
  judged: number;
}

export interface LossOptions {
  now: number;
  /** Attributes the lattice can currently see. */
  active: Mask;
  missWeight?: number;
  halfLifeMs?: number;
  /** Minimum Jaccard overlap when strict containment (`leq`) does not hold. Default 0.25; set 1 for strict only. */
  minJaccard?: number;
}

const HALF_LIFE_MS = 30 * 24 * 60 * 60_000;
const DEFAULT_MIN_JACCARD = 0.25;

function popcount(mask: Mask): number {
  let n = mask >>> 0;
  let count = 0;
  while (n !== 0) {
    n &= n - 1;
    count += 1;
  }
  return count;
}

function maskSimilarity(node: Mask, readNode: Mask, minJaccard: number): number {
  if (leq(node, readNode)) return 1;
  if (minJaccard >= 1) return 0;
  const inter = popcount(node & readNode);
  if (inter === 0) return 0;
  const union = popcount(node | readNode);
  const jaccard = union > 0 ? inter / union : 0;
  return jaccard >= minJaccard ? jaccard : 0;
}

export function tasteLoss(node: Mask, reads: readonly TasteRead[], opts: LossOptions): TasteLoss {
  const halfLife = opts.halfLifeMs ?? HALF_LIFE_MS;
  const missWeight = opts.missWeight ?? 0.5;
  const minJaccard = opts.minJaccard ?? DEFAULT_MIN_JACCARD;
  let total = 0;
  let here = 0;
  let judgedWeight = 0;
  let missed = 0;
  let pairedWeight = 0;
  let merged = 0;
  let judged = 0;
  for (const read of reads) {
    const baseWeight = 2 ** (-Math.max(0, opts.now - read.at) / halfLife);
    total += baseWeight;
    const sim = maskSimilarity(node, read.node, minJaccard);
    if (sim <= 0) continue;
    const weight = baseWeight * sim;
    here += weight;
    for (const position of read.picks) {
      judged += 1;
      judgedWeight += weight;
      if (position === null) {
        missed += weight;
        continue;
      }
      const picked = read.options[position];
      const others = read.options.filter((_, index) => index !== position);
      if (picked === undefined || others.length === 0) continue;
      // One pick is one choice, however many options it beat.
      pairedWeight += weight;
      merged += (weight * others.filter((other) => ((other ^ picked) & opts.active) === 0).length) / others.length;
    }
  }
  const query = total ? here / total : 0;
  const miss = judgedWeight ? missed / judgedWeight : 1;
  const merge = pairedWeight ? merged / pairedWeight : 1;
  return { loss: query * (missWeight * miss + (1 - missWeight) * merge), query, miss, merge, judged };
}
