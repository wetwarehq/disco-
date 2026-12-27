import type { OtComponent, RustpadSnapshot } from './types.js';

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'close' | 'error', listener: (event: unknown) => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

const DEFAULT_TIMEOUT_MS = 10_000;
const EMPTY_HISTORY_GRACE_MS = 500;

/**
 * Applies a single ekzhang/rustpad Operational Transformation sequence to `base`.
 * Positive integer = retain N Unicode scalar values (Rust `char`s), string = insert text,
 * negative integer = delete |N| Unicode scalar values.
 */
export function applyOtOperation(base: string, operation: readonly OtComponent[]): string {
  const chars = Array.from(base);
  let cursor = 0;
  let out = '';
  for (const component of operation) {
    if (typeof component === 'string') {
      out += component;
    } else if (typeof component === 'number' && Number.isInteger(component)) {
      if (component > 0) {
        if (cursor + component > chars.length) {
          throw new Error(`rustpad: retain ${component} exceeds document length ${chars.length} at ${cursor}`);
        }
        out += chars.slice(cursor, cursor + component).join('');
        cursor += component;
      } else if (component < 0) {
        const del = -component;
        if (cursor + del > chars.length) {
          throw new Error(`rustpad: delete ${del} exceeds document length ${chars.length} at ${cursor}`);
        }
        cursor += del;
      }
    } else {
      throw new Error(`rustpad: invalid OT component "${String(component)}"`);
    }
  }
  if (cursor !== chars.length) {
    throw new Error(`rustpad: OT operation length mismatch (consumed ${cursor} of ${chars.length})`);
  }
  return out;
}

export function buildAppendOperation(currentText: string, addition: string): OtComponent[] {
  const ops: OtComponent[] = [];
  const len = Array.from(currentText).length;
  if (len > 0) ops.push(len);
  if (addition.length > 0) ops.push(addition);
  return ops;
}

export function buildReplaceOperation(currentText: string, nextText: string): OtComponent[] {
  const ops: OtComponent[] = [];
  const len = Array.from(currentText).length;
  if (len > 0) ops.push(-len);
  if (nextText.length > 0) ops.push(nextText);
  return ops;
}

export function rustpadSocketUrl(baseUrl: string, docId: string): string {
  const parsed = new URL(baseUrl);
  parsed.protocol = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'wss:' : 'ws:';
  const prefix = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = `${prefix}/api/socket/${encodeURIComponent(docId)}`;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

function defaultWebSocketFactory(url: string): WebSocketLike {
  const Ws = (globalThis as unknown as { WebSocket?: new (u: string) => WebSocketLike }).WebSocket;
  if (!Ws) throw new Error('rustpad: global WebSocket is unavailable in this runtime');
  return new Ws(url);
}

interface ParsedHistory {
  start: number;
  operations: Array<{ operation?: OtComponent[] } | OtComponent[]>;
}

function extractOperation(entry: { operation?: OtComponent[] } | OtComponent[]): OtComponent[] {
  if (Array.isArray(entry)) return entry;
  if (entry && Array.isArray(entry.operation)) return entry.operation;
  return [];
}

/**
 * Thin WebSocket client for ekzhang/rustpad's /api/socket/<docId> OT protocol.
 */
export class RustpadClient {
  private readonly baseUrl: string;
  private readonly createSocket: WebSocketFactory;
  private readonly timeoutMs: number;
  private readonly emptyHistoryGraceMs: number;

  constructor(
    baseUrl: string,
    options: { createSocket?: WebSocketFactory; timeoutMs?: number; emptyHistoryGraceMs?: number } = {},
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.createSocket = options.createSocket ?? defaultWebSocketFactory;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.emptyHistoryGraceMs = options.emptyHistoryGraceMs ?? EMPTY_HISTORY_GRACE_MS;
  }

  async read(docId: string): Promise<RustpadSnapshot> {
    return this.withSession(docId, async (state) => state);
  }

  async append(docId: string, addition: string, author?: string): Promise<RustpadSnapshot> {
    const prefix = author ? `\n\n<!-- ${author} -->\n` : '\n';
    return this.withSession(docId, async (state, send, waitForRevision) => {
      const payload =
        state.text.length > 0 ? `${prefix}${addition}` : author ? `<!-- ${author} -->\n${addition}` : addition;
      const operation = buildAppendOperation(state.text, payload);
      if (operation.length === 0) return state;
      send({ Edit: { revision: state.revision, operation } });
      return await waitForRevision(state.revision + 1);
    });
  }

  async replace(docId: string, nextText: string): Promise<RustpadSnapshot> {
    return this.withSession(docId, async (state, send, waitForRevision) => {
      const operation = buildReplaceOperation(state.text, nextText);
      if (operation.length === 0) return state;
      send({ Edit: { revision: state.revision, operation } });
      return await waitForRevision(state.revision + 1);
    });
  }

  async setLanguage(docId: string, language: string): Promise<void> {
    await this.withSession(docId, async (state, send) => {
      send({ SetLanguage: language });
      return { ...state, language };
    });
  }

  private withSession<T>(
    docId: string,
    action: (
      snapshot: RustpadSnapshot,
      send: (msg: Record<string, unknown>) => void,
      waitForRevision: (targetRev: number) => Promise<RustpadSnapshot>,
    ) => Promise<T>,
  ): Promise<T> {
    const url = rustpadSocketUrl(this.baseUrl, docId);
    return new Promise<T>((resolvePromise, rejectPromise) => {
      let settled = false;
      let startedAction = false;
      let text = '';
      let revision = 0;
      let language: string | undefined;
      let gotIdentity = false;
      let gotHistory = false;
      let historyGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let pendingAck: { targetRev: number; resolve: (snap: RustpadSnapshot) => void; reject: (err: Error) => void } | null =
        null;
      let ws: WebSocketLike;

      const snapshot = (): RustpadSnapshot => ({
        docId,
        text,
        revision,
        ...(language ? { language } : {}),
      });

      const finish = (err: unknown, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (historyGraceTimer) clearTimeout(historyGraceTimer);
        if (pendingAck && err !== null) {
          const ack = pendingAck;
          pendingAck = null;
          ack.reject(err instanceof Error ? err : new Error(String(err)));
        }
        try {
          ws?.close(1000, 'done');
        } catch {
          // ignore close errors
        }
        if (err !== null) rejectPromise(err);
        else resolvePromise(value as T);
      };

      const timer = setTimeout(() => finish(new Error(`rustpad: timed out connecting to ${docId}`)), this.timeoutMs);

      try {
        ws = this.createSocket(url);
      } catch (error) {
        finish(error);
        return;
      }

      const send = (msg: Record<string, unknown>) => {
        ws.send(JSON.stringify(msg));
      };

      const waitForRevision = (targetRev: number): Promise<RustpadSnapshot> => {
        if (revision >= targetRev) return Promise.resolve(snapshot());
        return new Promise<RustpadSnapshot>((resolveAck, rejectAck) => {
          pendingAck = { targetRev, resolve: resolveAck, reject: rejectAck };
        });
      };

      const startAction = () => {
        if (startedAction || settled) return;
        startedAction = true;
        if (historyGraceTimer) {
          clearTimeout(historyGraceTimer);
          historyGraceTimer = null;
        }
        void Promise.resolve()
          .then(() => action(snapshot(), send, waitForRevision))
          .then((result) => finish(null, result))
          .catch((error) => finish(error));
      };

      const maybeAct = () => {
        if (!gotIdentity || startedAction || settled) return;
        if (gotHistory) {
          startAction();
          return;
        }
        // Rustpad omits the initial History frame on untouched empty documents;
        // wait briefly after Identity in case History follows immediately.
        if (!historyGraceTimer) {
          historyGraceTimer = setTimeout(() => {
            historyGraceTimer = null;
            startAction();
          }, this.emptyHistoryGraceMs);
        }
      };

      ws.addEventListener('error', () => {
        finish(new Error(`rustpad: websocket error on ${docId}`));
      });

      ws.addEventListener('close', () => {
        if (!settled) finish(new Error(`rustpad: websocket closed before confirmation on ${docId}`));
      });

      ws.addEventListener('message', (event) => {
        if (settled) return;
        let parsed: Record<string, unknown>;
        try {
          const raw = typeof event.data === 'string' ? event.data : String(event.data);
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }
        if ('Identity' in parsed) {
          gotIdentity = true;
          maybeAct();
          return;
        }
        if ('Language' in parsed && typeof parsed.Language === 'string') {
          language = parsed.Language;
          return;
        }
        if ('History' in parsed && parsed.History && typeof parsed.History === 'object') {
          const history = parsed.History as ParsedHistory;
          const start = typeof history.start === 'number' ? history.start : 0;
          const ops = Array.isArray(history.operations) ? history.operations : [];
          try {
            const skip = Math.max(0, revision - start);
            for (const entry of ops.slice(skip)) {
              text = applyOtOperation(text, extractOperation(entry));
            }
          } catch (error) {
            finish(error);
            return;
          }
          revision = Math.max(revision, start + ops.length);
          gotHistory = true;
          if (pendingAck && revision >= pendingAck.targetRev) {
            const ack = pendingAck;
            pendingAck = null;
            ack.resolve(snapshot());
            return;
          }
          maybeAct();
        }
      });
    });
  }
}
