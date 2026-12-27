import type { Graph } from '../ledger/git1.js';

export type SheafMapType = 'bundle' | 'diag' | 'general';
export type OrthogonalMapType = 'cayley' | 'householder' | 'euler';
export type SheafScope = 'channel' | 'guild';

export interface SheafConfig {
  enabled: boolean;
  embeddingModel: string;
  stalkDim: number;
  mapType: SheafMapType;
  orthMap: OrthogonalMapType;
  addLp: boolean;
  addHp: boolean;
  steps: number;
  stepSize: number;
  nonlinear: boolean;
  scope: SheafScope;
  maxNeighbors: number;
  minKernelScore: number;
  conflictThreshold: number;
  nomenclatureWeight: number;
  embeddingWeight: number;
  maxBytes: number;
  ttlDays: number;
  maxCandidates: number;
}

export const DEFAULT_SHEAF_CONFIG: SheafConfig = {
  enabled: true,
  embeddingModel: 'openai/text-embedding-3-small',
  stalkDim: 8,
  mapType: 'bundle',
  orthMap: 'cayley',
  addLp: true,
  addHp: true,
  steps: 2,
  stepSize: 0.5,
  nonlinear: false,
  scope: 'channel',
  maxNeighbors: 4,
  minKernelScore: 0.15,
  conflictThreshold: 0.45,
  nomenclatureWeight: 0.6,
  embeddingWeight: 0.4,
  maxBytes: 12 * 1024,
  ttlDays: 30,
  maxCandidates: 200,
};

export interface ContextAtom {
  id: string;
  vidHex: string;
  rank: number;
  summary: string;
  /** Nomenclature-stripped prose captured prior to summary truncation. */
  maskedProse?: string;
  nomenclature: string[];
  createdAt: number;
  author: string;
}

export interface ThreadStalk {
  threadKey: string;
  guildId: string;
  parentChannelId: string;
  threadId: string;
  bot: string;
  title: string;
  graph: Graph;
  rootHex: string;
  atoms: ContextAtom[];
  nomenclature: string[];
  proseHash: string;
  embeddingModel?: string | null;
  embedding: Float32Array | null;
  stalk: Float32Array;
  updatedAt: number;
}

export interface SheafEdge {
  sourceIdx: number;
  targetIdx: number;
  sourceKey: string;
  targetKey: string;
  /** Symmetric lattice-connection kernel weight in (0, 1]. */
  weight: number;
  nomenclatureScore: number;
  embeddingScore: number;
  sharedSymbols: string[];
  /** Restriction map F_{source <= e}: d x d (bundle/general) or d (diag). */
  leftMap: Float32Array;
  /** Restriction map F_{target <= e}: d x d (bundle/general) or d (diag). */
  rightMap: Float32Array;
}

export interface EdgeTension {
  sourceKey: string;
  targetKey: string;
  weight: number;
  energy: number;
  sharedSymbols: string[];
  conflict: boolean;
}

export interface NeighborContext {
  threadKey: string;
  threadId: string;
  title: string;
  weight: number;
  energy: number;
  conflict: boolean;
  sharedSymbols: string[];
  atoms: ContextAtom[];
}

export interface MutualContextResult {
  markdown: string;
  neighbors: NeighborContext[];
  totalEnergy: number;
  diffusedStalk: Float32Array | null;
}
