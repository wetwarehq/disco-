import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from './shared.js';

export interface ImproveStatusResponse {
  phase: 'disabled' | 'warming' | 'growing' | 'stalling';
  epoch: number;
  mode: 'disabled' | 'introspect' | 'apply';
  heartbeatAt: number | null;
  lastSnapshot: {
    repo: string;
    at: number;
    cegarStatus: 'converged' | 'max-rounds' | 'unsound' | 'inadmissible' | null;
    sourceRoot: string;
    dahRoot: string;
    loss: number;
    real: number;
    spurious: number;
    cycles: number;
    files: number;
    lines: number;
  } | null;
  lastAction: {
    repo: string;
    at: number;
    kind: 'apply' | 'recurse';
    sourceRoot: string;
    status: string;
  } | null;
}

export type ImproveStatusProvider = (repo?: string) => ImproveStatusResponse;

export function handleImproveStatusRequest(
  req: IncomingMessage,
  res: ServerResponse,
  provider: ImproveStatusProvider | undefined,
): void {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  if (!provider) {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  const repo = new URL(req.url ?? '/', 'http://localhost').searchParams.get('repo')?.trim() ?? '';
  if (repo.length > 200) {
    sendJson(res, 400, { error: 'invalid repo' });
    return;
  }
  sendJson(res, 200, provider(repo || undefined));
}
