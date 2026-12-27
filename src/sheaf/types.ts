import type { Graph } from '../ledger/git1.js';

export type SheafScope = 'channel' | 'guild';

export interface SheafConfig {
  enabled?: boolean;
  scope?: SheafScope;
  embeddingModel?: string;
  maxNeighbors?: number;
  minKernelScore?: number;
  maxBytes?: number;
  nomenclatureWeight?: number;
  embeddingWeight?: number;
  ttlDays?: number;
}

export interface ResolvedSheafConfig {
  enabled: boolean;
  scope: SheafScope;
  embeddingModel: string;
  maxNeighbors: number;
  minKernelScore: number;
  maxBytes: number;
  nomenclatureWeight: number;
  embeddingWeight: number;
  ttlDays: number;
}

export type SheafAtomKind = 'fact' | 'decision' | 'question' | 'summary' | 'tombstone';

export interface SheafAtom {
  id: string;
  threadId: string;
  kind: SheafAtomKind;
  topic: string;
  text: string;
  nomenclature: string[];
  prose: string;
  rank: number;
  createdAt: number;
  vidHex: string;
  payloadHex: string;
  supersedes?: string[];
}

export interface ThreadStalk {
  threadId: string;
  guildId: string;
  parentChannelId: string;
  discordThreadId: string | null;
  label: string;
  graph: Graph;
  rootHex: string;
  atoms: SheafAtom[];
  nomenclature: string[];
  prose: string;
  proseHash: string;
  embedding: Float32Array | null;
  updatedAt: number;
}

export interface SheafTension {
  topic: string;
  leftThreadId: string;
  rightThreadId: string;
  leftText: string;
  rightText: string;
  sharedNomenclature: string[];
}

export interface SheafEdge {
  sourceThreadId: string;
  targetThreadId: string;
  latticeScore: number;
  embeddingScore: number;
  kernelScore: number;
  sharedNomenclature: string[];
  sharedTopics: string[];
  tensions: SheafTension[];
  updatedAt: number;
}

export interface RestrictedNeighbor {
  threadId: string;
  discordThreadId: string | null;
  label: string;
  kernelScore: number;
  latticeScore: number;
  embeddingScore: number;
  sharedNomenclature: string[];
  atoms: SheafAtom[];
  tensions: SheafTension[];
}

export interface MutualContextResult {
  threadId: string;
  neighbors: RestrictedNeighbor[];
  tensions: SheafTension[];
  joinedRootHex: string | null;
  formatted: string;
}
