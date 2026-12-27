import type { Graph } from '../ledger/git1.js';

export type MemoryRelation = 'updates' | 'extends' | 'derives';
export type MemoryEdgeLabel = 'source' | MemoryRelation | 'forgets';
export type MemoryKind = 'fact' | 'preference' | 'episode';
export type DreamingMode = 'dynamic' | 'instant';
export type SearchMode = 'memories' | 'chunks' | 'hybrid';

export type MemoryMetadata = Record<string, string | number | boolean>;

export const DEFAULT_BUCKETS: Record<string, string> = {
  preferences: 'Explicit user preferences, formatting conventions, tools, and style constraints.',
};

export const NAMESPACE_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;

export interface DocumentPayload {
  kind: 'document';
  namespace: string;
  docId: string;
  content: string;
  title?: string;
  metadata?: MemoryMetadata;
  createdAt: string;
}

export interface MemoryPayload {
  kind: 'memory';
  namespace: string;
  memory: string;
  memoryKind: MemoryKind;
  isStatic: boolean;
  isInference: boolean;
  buckets: string[];
  forgetAfter?: string | null;
  metadata?: MemoryMetadata;
  createdAt: string;
}

export interface TombstonePayload {
  kind: 'tombstone';
  namespace: string;
  reason: string;
  actor?: string;
  createdAt: string;
}

export type MemoryVertexPayload = DocumentPayload | MemoryPayload | TombstonePayload;

export interface MemoryDahState {
  graph: Graph;
  payloads: Map<string, MemoryVertexPayload>;
  root: string;
}

export interface MemoryRelationLink {
  label: MemoryEdgeLabel;
  direction: 'in' | 'out';
  peerVid: string;
}

export interface MemoryView {
  vid: string;
  id: string;
  rank: number;
  namespace: string;
  memory: string;
  memoryKind: MemoryKind;
  isStatic: boolean;
  isInference: boolean;
  isLatest: boolean;
  isForgotten: boolean;
  forgetAfter: string | null;
  forgetReason: string | null;
  buckets: string[];
  metadata?: MemoryMetadata;
  createdAt: string;
  relations: MemoryRelationLink[];
}

export interface MemoryProfile {
  namespace: string;
  root: string;
  static: MemoryView[];
  dynamic: MemoryView[];
  buckets: Record<string, MemoryView[]>;
}

export interface MemorySearchResult {
  kind: 'memory' | 'chunk';
  id: string;
  vid: string;
  namespace: string;
  text: string;
  score: number;
  memory?: MemoryView;
  docId?: string;
  chunkIndex?: number;
  related?: MemoryView[];
}

export interface MemorySearchOptions {
  query: string;
  mode?: SearchMode;
  limit?: number;
  includeRelated?: boolean;
  includeForgotten?: boolean;
  includeSuperseded?: boolean;
  now?: number;
}

export interface MemoryAddInput {
  content: string;
  id?: string;
  title?: string;
  metadata?: MemoryMetadata;
  dreaming?: DreamingMode;
  createdAt?: string;
}

export interface MemoryAddResult {
  namespace: string;
  docId: string;
  docVid: string;
  root: string;
  chunksIndexed: number;
  dreaming: DreamingMode;
  extractedCount: number;
}

export interface MemoryForgetResult {
  namespace: string;
  count: number;
  matches: { vid: string; id: string; memory: string }[];
  errors: { id: string; error: string }[];
  root: string;
}

export interface MemoryConfig {
  enabled?: boolean;
  model?: string;
  buckets?: Record<string, string>;
  maxRecallBytes?: number;
  maxProfileItems?: number;
  maxSearchResults?: number;
  dreaming?: DreamingMode;
}
