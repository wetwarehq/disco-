import { blake3 } from '../ledger/blake3.js';
import {
  eid,
  joinValidated,
  root,
  vid,
  type Edge,
  type Graph,
  type Ref,
  type Vertex,
} from '../ledger/git1.js';
import { cosineSimilarity } from '../tools/openrouter-embeddings.js';
import { nomenclatureOverlap, splitNomenclature, type NomenclatureOptions } from './nomenclature.js';
import type {
  RestrictedNeighbor,
  SheafAtom,
  SheafAtomKind,
  SheafEdge,
  SheafTension,
  ThreadStalk,
} from './types.js';

const ZERO32 = new Uint8Array(32);

export interface KernelWeights {
  nomenclatureWeight: number;
  embeddingWeight: number;
}

export const DEFAULT_KERNEL_WEIGHTS: KernelWeights = {
  nomenclatureWeight: 0.55,
  embeddingWeight: 0.45,
};

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function fromHex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'hex'));
}

function compareRefs(left: Ref, right: Ref): number {
  return Buffer.compare(Buffer.from(left.vid), Buffer.from(right.vid));
}

function sortedRefs(refs: Ref[]): Ref[] {
  const unique = new Map<string, Ref>();
  for (const ref of refs) unique.set(hex(ref.vid), ref);
  return [...unique.values()].sort(compareRefs);
}

function safeIdSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64) || 'x';
}

export function payloadHash(kind: SheafAtomKind, topic: string, text: string, nomenclature: readonly string[]): Uint8Array {
  const canonical = JSON.stringify({
    kind,
    topic,
    text,
    nomenclature: [...nomenclature].sort(),
  });
  return blake3(Buffer.from(canonical, 'utf8'));
}

export function threadVertex(threadId: string, guildId: string, parentChannelId: string): Vertex {
  const id = `thread/${safeIdSegment(threadId)}`.slice(0, 128);
  const payload = blake3(Buffer.from(JSON.stringify({ threadId, guildId, parentChannelId }), 'utf8'));
  return { id, rank: 0, payload };
}

export function atomToVertex(atom: Pick<SheafAtom, 'id' | 'rank' | 'payloadHex'>): Vertex {
  return {
    id: atom.id,
    rank: atom.rank,
    payload: fromHex(atom.payloadHex),
  };
}

export function makeAtom(input: {
  threadId: string;
  kind: SheafAtomKind;
  topic: string;
  text: string;
  rank: number;
  createdAt?: number;
  supersedes?: string[];
  nomenclatureOptions?: NomenclatureOptions;
}): SheafAtom {
  const split = splitNomenclature(input.text, input.nomenclatureOptions);
  const topic = normalizeTopic(input.topic);
  const payload = payloadHash(input.kind, topic, input.text.trim(), split.tokens);
  const pHex = hex(payload);
  const rank = Math.max(1, Math.floor(input.rank));
  const id = `atom/${safeIdSegment(input.threadId)}/${pHex.slice(0, 16)}`.slice(0, 128);
  const vertex: Vertex = { id, rank, payload };
  const vHex = hex(vid(vertex));
  return {
    id,
    threadId: input.threadId,
    kind: input.kind,
    topic,
    text: input.text.trim(),
    nomenclature: split.tokens,
    prose: split.prose,
    rank,
    createdAt: input.createdAt ?? Date.now(),
    vidHex: vHex,
    payloadHex: pHex,
    ...(input.supersedes?.length ? { supersedes: [...new Set(input.supersedes)] } : {}),
  };
}

/** Fast O(n) active-atom filter without rebuilding or BLAKE3-validating the full DAH. */
export function filterActiveAtoms(atoms: readonly SheafAtom[]): SheafAtom[] {
  const atomByVid = new Map<string, SheafAtom>();
  for (const atom of atoms) atomByVid.set(atom.vidHex, atom);
  const inactive = new Set<string>();
  for (const atom of atoms) {
    if (!atom.supersedes?.length) continue;
    for (const oldHex of atom.supersedes) {
      const old = atomByVid.get(oldHex);
      if (old && old.rank < atom.rank) inactive.add(old.vidHex);
    }
  }
  return atoms.filter((a) => a.kind !== 'tombstone' && !inactive.has(a.vidHex));
}

/**
 * Builds a validated `git/1` join-semilattice DAH for a thread stalk.
 * Rank 0 = thread root vertex; rank >= 1 = atom vertices; strict D1 monotonicity.
 */
export function buildThreadGraph(
  threadId: string,
  guildId: string,
  parentChannelId: string,
  atoms: readonly SheafAtom[],
): { graph: Graph; rootHex: string; activeAtoms: SheafAtom[] } {
  const rootV = threadVertex(threadId, guildId, parentChannelId);
  const rootRef: Ref = { vid: vid(rootV), rank: rootV.rank };

  const atomByVid = new Map<string, SheafAtom>();
  for (const atom of atoms) atomByVid.set(atom.vidHex, atom);

  const vertices: Vertex[] = [rootV];
  const edges: Edge[] = [];
  const superseded = new Set<string>();
  const tombstoned = new Set<string>();

  for (const atom of atoms) {
    const v = atomToVertex(atom);
    vertices.push(v);
    const atomRef: Ref = { vid: vid(v), rank: v.rank };
    edges.push({
      label: atom.kind === 'tombstone' ? 'forgets' : 'contains',
      src: [rootRef],
      tgt: [atomRef],
      proof: ZERO32,
    });
    if (atom.supersedes?.length) {
      const srcRefs: Ref[] = [];
      for (const oldHex of atom.supersedes) {
        const old = atomByVid.get(oldHex);
        if (!old || old.rank >= atom.rank) continue;
        srcRefs.push({ vid: fromHex(old.vidHex), rank: old.rank });
        if (atom.kind === 'tombstone') tombstoned.add(old.vidHex);
        else superseded.add(old.vidHex);
      }
      if (srcRefs.length > 0) {
        edges.push({
          label: atom.kind === 'tombstone' ? 'forgets' : 'updates',
          src: sortedRefs(srcRefs),
          tgt: [atomRef],
          proof: ZERO32,
        });
      }
    }
  }

  const graph = joinValidated({ vertices: [], edges: [] }, { vertices, edges });
  const rootHex = hex(root(graph));
  const activeAtoms = atoms.filter(
    (atom) => atom.kind !== 'tombstone' && !superseded.has(atom.vidHex) && !tombstoned.has(atom.vidHex),
  );
  return { graph, rootHex, activeAtoms };
}

/** Monotone semilattice join `G_1 ⊔ G_2` across two or more thread graphs via `git/1`. */
export function joinThreadGraphs(graphs: readonly Graph[]): { graph: Graph; rootHex: string } {
  let acc: Graph = { vertices: [], edges: [] };
  for (const g of graphs) {
    acc = joinValidated(acc, g);
  }
  return { graph: acc, rootHex: hex(root(acc)) };
}

export function normalizeTopic(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'general';
}

const NEGATION_RE = /\b(not|no|never|don't|dont|do not|cannot|can't|cant|won't|wont|disable|disabled|remove|removed|avoid|drop|dropped|forbid|forbidden|skip)\b/i;

function hasNegation(text: string): boolean {
  return NEGATION_RE.test(text);
}

function contentWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4 && !STOPWORDS.has(w)),
  );
}

const STOPWORDS = new Set([
  'that', 'this', 'with', 'from', 'have', 'will', 'would', 'should', 'could', 'about',
  'into', 'over', 'after', 'before', 'between', 'under', 'their', 'there', 'these', 'those',
  'when', 'where', 'which', 'while', 'using', 'used', 'also', 'only', 'just', 'more', 'most',
  'some', 'such', 'than', 'then', 'them', 'they', 'what', 'were', 'been', 'being', 'both',
]);

const CONTRAST_RE = /\b(instead of|rather than|switch(?:ed|ing)? to|replac(?:e|ed|ing)|overrid(?:e|es|ing))\b/i;
const DECISION_TARGET_RE =
  /\b(?:use|using|pick(?:ed|ing)?|choos(?:e|ing)|chose|chosen|go(?:ing)?\s+with|adopt(?:ed|ing)?|keep(?:ing)?|store\s+in|run\s+on|migrat(?:e|ed|ing)\s+to|switch(?:ed|ing)?\s+to|standardiz(?:e|ed|ing)\s+on|default(?:ed|ing)?\s+to)\s+(.+?)(?=\s+\b(?:for|as|because|since|when|where|which|that|instead|rather)\b|[,.;:!?](?:\s|$)|$)(.*)/i;
const DECISION_URL_RE = /\bhttps?:\/\/([^\s,;!?]+)/gi;
const TAGGED_TOKEN_RE = /\b([a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+)\b/g;

function extractDecisionParts(text: string): { targets: Set<string>; purpose: Set<string> } {
  const m = DECISION_TARGET_RE.exec(text);
  if (!m?.[1]) return { targets: new Set(), purpose: new Set() };
  const rawTarget = m[1].trim();
  const targets = new Set<string>();

  // Preserve non-GitHub URLs (splitNomenclature strips them) and tagged tokens like postgres:16.
  let scrubbedTarget = rawTarget.replace(DECISION_URL_RE, (full, hostAndPath: string) => {
    if (/^https?:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+/i.test(full)) return full;
    targets.add(`url:${hostAndPath.replace(/\/+$/, '').toLowerCase()}`);
    return ' ';
  });
  scrubbedTarget = scrubbedTarget.replace(TAGGED_TOKEN_RE, (_, tagged: string) => {
    targets.add(`tag:${tagged.toLowerCase()}`);
    return ' ';
  });

  const targetSplit = splitNomenclature(scrubbedTarget);
  for (const tok of targetSplit.tokens) targets.add(tok);
  for (const w of contentWords(targetSplit.prose)) targets.add(w);

  const purposeSplit = splitNomenclature(m[2] ?? '');
  const purpose = new Set<string>([...purposeSplit.tokens, ...contentWords(purposeSplit.prose)]);
  return { targets, purpose };
}

function hasDisjointDecisionTarget(leftText: string, rightText: string): boolean {
  const left = extractDecisionParts(leftText);
  const right = extractDecisionParts(rightText);
  if (left.targets.size === 0 || right.targets.size === 0) return false;
  // Decisions for different jobs/purposes (e.g. SQLite for stalks vs Vitest for testing) are compatible.
  let sharedPurpose = false;
  for (const p of left.purpose) {
    if (right.purpose.has(p)) {
      sharedPurpose = true;
      break;
    }
  }
  if (!sharedPurpose) return false;
  for (const t of left.targets) {
    if (right.targets.has(t)) return false;
  }
  return true;
}

function hasDistinctConcreteChoice(leftNom: readonly string[], rightNom: readonly string[]): boolean {
  const leftSet = new Set(leftNom);
  const rightSet = new Set(rightNom);
  const isChoice = (tok: string) =>
    tok.startsWith('path:') ||
    tok.startsWith('proto:') ||
    tok.startsWith('repo:') ||
    tok.startsWith('sym:') ||
    tok.startsWith('name:');
  const leftOnly = [...leftSet].some((t) => isChoice(t) && !rightSet.has(t));
  const rightOnly = [...rightSet].some((t) => isChoice(t) && !leftSet.has(t));
  return leftOnly && rightOnly;
}

/**
 * Computes coboundary tensions `delta_e = F_{u <= e}(x_u) ⊖ F_{v <= e}(x_v)`:
 * flags cross-thread disagreements (opposing polarity on the same topic/nomenclature,
 * or divergent concrete decision choices on the same topic) rather than silently averaging them.
 */
export function computeCoboundaryTensions(left: ThreadStalk, right: ThreadStalk): SheafTension[] {
  const tensions: SheafTension[] = [];
  const seen = new Set<string>();

  for (const a of left.atoms) {
    if (a.kind !== 'decision' && a.kind !== 'fact') continue;
    const aWords = contentWords(a.prose);
    const aNeg = hasNegation(a.text);
    for (const b of right.atoms) {
      if (b.kind !== 'decision' && b.kind !== 'fact') continue;
      if (a.text.toLowerCase() === b.text.toLowerCase()) continue;

      const nom = nomenclatureOverlap(a.nomenclature, b.nomenclature);
      const sameTopic = a.topic !== 'general' && a.topic === b.topic;
      if (!sameTopic && nom.shared.length === 0) continue;

      const bWords = contentWords(b.prose);
      let sharedWordCount = 0;
      for (const w of aWords) if (bWords.has(w)) sharedWordCount += 1;

      const bNeg = hasNegation(b.text);
      const polarityClash = aNeg !== bNeg && (sameTopic || (nom.shared.length > 0 && sharedWordCount >= 2));
      const divergentChoiceClash =
        a.kind === 'decision' &&
        b.kind === 'decision' &&
        sameTopic &&
        (hasDistinctConcreteChoice(a.nomenclature, b.nomenclature) ||
          hasDisjointDecisionTarget(a.text, b.text) ||
          ((CONTRAST_RE.test(a.text) || CONTRAST_RE.test(b.text)) && sharedWordCount >= 1));

      if (!polarityClash && !divergentChoiceClash) continue;

      const key = `${a.topic}:${[a.vidHex, b.vidHex].sort().join(':')}`;
      if (seen.has(key)) continue;
      seen.add(key);

      tensions.push({
        topic: sameTopic ? a.topic : nom.shared[0] ?? a.topic,
        leftThreadId: left.threadId,
        rightThreadId: right.threadId,
        leftText: a.text,
        rightText: b.text,
        sharedNomenclature: nom.shared,
      });
    }
  }
  return tensions;
}

/**
 * Evaluates the lattice-connection kernel `K(u, v)` between two thread stalks:
 * - Lattice score: exact symbolic nomenclature overlap + shared non-general topic meet.
 * - Embedding score: cosine similarity over nomenclature-stripped prose (`max(0, <z_u, z_v>)`).
 * - Falls back purely to `latticeScore` when either stalk lacks an embedding.
 */
export function evaluateLatticeKernel(
  left: ThreadStalk,
  right: ThreadStalk,
  weights: KernelWeights = DEFAULT_KERNEL_WEIGHTS,
): SheafEdge {
  const [source, target] = left.threadId <= right.threadId ? [left, right] : [right, left];
  const nom = nomenclatureOverlap(source.nomenclature, target.nomenclature);

  const leftTopics = new Set(source.atoms.map((a) => a.topic).filter((t) => t !== 'general'));
  const rightTopics = new Set(target.atoms.map((a) => a.topic).filter((t) => t !== 'general'));
  const sharedTopics = [...leftTopics].filter((t) => rightTopics.has(t)).sort();
  const topicUnion = new Set([...leftTopics, ...rightTopics]).size;
  const topicScore = topicUnion > 0 ? sharedTopics.length / topicUnion : 0;

  // Exact lattice meet combines symbolic nomenclature overlap (primary) and shared topics.
  const latticeScore =
    nom.score > 0 && topicScore > 0
      ? Math.min(1, 0.75 * nom.score + 0.25 * topicScore)
      : Math.max(nom.score, topicScore * 0.6);

  const hasEmbeddings =
    source.embedding !== null &&
    target.embedding !== null &&
    source.embedding.length > 0 &&
    source.embedding.length === target.embedding.length;

  const embeddingScore = hasEmbeddings ? Math.max(0, cosineSimilarity(source.embedding!, target.embedding!)) : 0;

  const totalWeight = weights.nomenclatureWeight + weights.embeddingWeight;
  const kernelScore = hasEmbeddings && totalWeight > 0
    ? (weights.nomenclatureWeight * latticeScore + weights.embeddingWeight * embeddingScore) / totalWeight
    : latticeScore;

  const tensions = computeCoboundaryTensions(source, target);

  return {
    sourceThreadId: source.threadId,
    targetThreadId: target.threadId,
    latticeScore,
    embeddingScore,
    kernelScore,
    sharedNomenclature: nom.shared,
    sharedTopics,
    tensions,
    updatedAt: Date.now(),
  };
}

/**
 * Sheaf restriction map `F_{v <= e}: F(v) -> F(e)`:
 * Projects only the atoms of neighbor thread `v` coupled to the active thread `u`
 * and current turn query, keeping mutual context tight and relevant.
 */
export function restrictNeighborStalk(
  activeNomenclature: readonly string[],
  activeProse: string,
  neighbor: ThreadStalk,
  edge: SheafEdge,
  maxAtoms = 4,
): RestrictedNeighbor {
  const queryWords = contentWords(activeProse);
  const activeNomSet = new Set([...activeNomenclature, ...edge.sharedNomenclature]);
  const sharedTopicSet = new Set(edge.sharedTopics);

  const scored = neighbor.atoms
    .map((atom) => {
      let relevance = 0;
      for (const token of atom.nomenclature) {
        if (activeNomSet.has(token)) relevance += 3;
      }
      if (sharedTopicSet.has(atom.topic)) relevance += 2;
      for (const w of contentWords(atom.prose)) {
        if (queryWords.has(w)) relevance += 1;
      }
      const kindBonus = atom.kind === 'decision' ? 0.75 : atom.kind === 'fact' ? 0.5 : 0;
      return { atom, relevance, score: relevance + kindBonus };
    })
    .sort((a, b) => b.score - a.score || b.atom.createdAt - a.atom.createdAt);

  const relevant = scored.filter((entry) => entry.relevance > 0);
  // Only fall back to recent atoms when the edge coupled purely via prose embedding.
  const selected = (
    relevant.length > 0
      ? relevant
      : edge.embeddingScore > 0
        ? scored.slice(0, Math.min(2, maxAtoms))
        : []
  )
    .slice(0, maxAtoms)
    .map((entry) => entry.atom);

  return {
    threadId: neighbor.threadId,
    discordThreadId: neighbor.discordThreadId,
    label: neighbor.label,
    kernelScore: edge.kernelScore,
    latticeScore: edge.latticeScore,
    embeddingScore: edge.embeddingScore,
    sharedNomenclature: edge.sharedNomenclature,
    atoms: selected,
    tensions: edge.tensions,
  };
}

/**
 * Deterministic extraction of structured context atoms from a completed turn
 * (user prompt + assistant reply) so threads populate stalks with zero extra LLM calls.
 */
export function distillTurnAtoms(input: {
  threadId: string;
  userText: string;
  assistantText: string;
  nextRank: number;
  now?: number;
  nomenclatureOptions?: NomenclatureOptions;
}): SheafAtom[] {
  const now = input.now ?? Date.now();
  const atoms: SheafAtom[] = [];
  let rank = Math.max(1, input.nextRank);

  const candidates = extractSentences(`${input.userText}\n${input.assistantText}`);
  const seenText = new Set<string>();

  for (const sentence of candidates) {
    const cleaned = sentence.trim();
    if (cleaned.length < 24 || cleaned.length > 320) continue;
    const key = cleaned.toLowerCase();
    if (seenText.has(key)) continue;
    seenText.add(key);

    const kind = classifyAtomKind(cleaned);
    if (!kind) continue;

    const split = splitNomenclature(cleaned, input.nomenclatureOptions);
    const topic = inferTopic(split.tokens, split.prose);

    atoms.push(
      makeAtom({
        threadId: input.threadId,
        kind,
        topic,
        text: cleaned,
        rank,
        createdAt: now,
        nomenclatureOptions: input.nomenclatureOptions,
      }),
    );
    rank += 1;
    if (atoms.length >= 4) break;
  }

  // Fallback: always record a compact turn summary if no explicit decision/fact sentence matched.
  if (atoms.length === 0) {
    const combined = `${input.userText.trim().slice(0, 140)} -> ${input.assistantText.trim().slice(0, 160)}`.replace(/\s+/g, ' ').trim();
    if (combined.length >= 16) {
      const split = splitNomenclature(combined, input.nomenclatureOptions);
      atoms.push(
        makeAtom({
          threadId: input.threadId,
          kind: 'summary',
          topic: inferTopic(split.tokens, split.prose),
          text: combined,
          rank,
          createdAt: now,
          nomenclatureOptions: input.nomenclatureOptions,
        }),
      );
    }
  }

  return atoms;
}

function extractSentences(text: string): string[] {
  // Strip fenced code blocks before sentence splitting.
  const withoutFences = text.replace(/```[\s\S]*?```/g, '\n');
  return withoutFences
    .split(/\n+|(?<=[.!?])\s+/)
    .map((line) => line.replace(/^[-*#>\d.)\s]+/, '').trim())
    .filter(Boolean);
}

const DECISION_RE = /\b(decided|decision|use|using|switched to|adopt|adopted|default to|keep|keeping|require|requires|must|will use|should use|never|always|disable|enable|configured|pinned)\b/i;
const QUESTION_RE = /\?$/;

function classifyAtomKind(sentence: string): SheafAtomKind | null {
  if (QUESTION_RE.test(sentence)) return 'question';
  if (DECISION_RE.test(sentence)) return 'decision';
  if (sentence.length >= 40) return 'fact';
  return null;
}

function inferTopic(nomenclature: readonly string[], prose: string): string {
  // Prefer exact issue/repo/proto/path/symbol token as topic anchor when present.
  const anchor = nomenclature.find((t) =>
    t.startsWith('issue:') || t.startsWith('repo:') || t.startsWith('proto:') || t.startsWith('path:') || t.startsWith('sym:'),
  );
  if (anchor) return normalizeTopic(anchor.split(':').slice(1).join(':'));
  const words = [...contentWords(prose)].slice(0, 2);
  return words.length > 0 ? normalizeTopic(words.join('-')) : 'general';
}

export function edgeIdHex(edge: Edge): string {
  return hex(eid(edge));
}
