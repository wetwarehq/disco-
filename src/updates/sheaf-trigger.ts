import { computeLatticeKernel } from '../sheaf/index.js';
import { extractNomenclature } from '../sheaf/nomenclature.js';
import { DEFAULT_SHEAF_CONFIG } from '../sheaf/types.js';
import type { FeedItem } from './types.js';

const STALK_DIM = 64;

/** Deterministic bag-of-words stalk for masked prose, so scoring needs no embedding call. */
export function proseStalk(prose: string): Float32Array {
  const stalk = new Float32Array(STALK_DIM);
  for (const word of prose.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []) {
    let h = 2166136261;
    for (let i = 0; i < word.length; i += 1) h = Math.imul(h ^ word.charCodeAt(i), 16777619);
    stalk[(h >>> 0) % STALK_DIM]! += 1;
  }
  return stalk;
}

export interface TriggerScore {
  matched: boolean;
  score: number;
  shared: string[];
}

/**
 * Scores a feed item against a feed's topics with the thread sheaf's lattice kernel:
 * exact nomenclature overlap plus prose-stalk cosine. A feed without topics keeps everything.
 */
export function scoreItem(item: FeedItem, topics: readonly string[], minScore: number): TriggerScore {
  if (topics.length === 0) return { matched: true, score: 1, shared: [] };
  const itemSplit = extractNomenclature(`${item.title}\n${item.summary}\n${item.url}`);
  const topicSplit = extractNomenclature(topics.join('\n'));
  const itemStalk = proseStalk(itemSplit.maskedProse);
  const topicStalk = proseStalk(topicSplit.maskedProse);
  const hasProse = itemStalk.some((v) => v > 0) && topicStalk.some((v) => v > 0);
  const kernel = computeLatticeKernel(
    itemSplit.symbols,
    topicSplit.symbols,
    null,
    null,
    hasProse ? itemStalk : new Float32Array(0),
    hasProse ? topicStalk : new Float32Array(0),
    DEFAULT_SHEAF_CONFIG,
  );
  const score = Math.max(kernel.weight, kernel.nomenclatureScore);
  return { matched: score >= minScore, score, shared: kernel.sharedSymbols };
}
