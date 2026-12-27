export type WorkspaceBackend = 'docker' | 'firecracker';

export interface EnsembleConfig {
  enabled?: boolean;
  maxRooms?: number;
  roomTtlMs?: number;
  rustpadUrl?: string;
  publicBaseUrl?: string;
  workspaceBackend?: WorkspaceBackend;
}

export type EnsembleRoomStatus = 'active' | 'closed';

export interface EnsembleRoom {
  id: string;
  channelId: string;
  threadId: string | null;
  topic: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  participants: string[];
  rustpadDocId: string;
  rustpadUrl: string;
  status: EnsembleRoomStatus;
  borePort?: number | null;
  boreUrl?: string | null;
  sshxUrl?: string | null;
  percivalAppId?: string | null;
  workspaceId?: string | null;
}

export type OtComponent = number | string;

export interface RustpadSnapshot {
  docId: string;
  text: string;
  revision: number;
  language?: string;
}

export const DEFAULT_ENSEMBLE_MAX_ROOMS = 8;
export const DEFAULT_ENSEMBLE_ROOM_TTL_MS = 2 * 60 * 60 * 1000;
export const ENSEMBLE_ROOM_ID = /^[a-z0-9][a-z0-9-]{2,39}$/;
