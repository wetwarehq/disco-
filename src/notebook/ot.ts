import type { NotebookCell, NotebookSpec } from './types.js';

/**
 * Rustpad-style Operational Transformation (OT) over plain text strings.
 * Operations are arrays of components:
 *  - positive integer `n`: retain `n` UTF-16 code units
 *  - negative integer `-n`: delete `n` UTF-16 code units
 *  - non-empty string `s`: insert `s`
 */
export type OpComponent = number | string;
export type TextOp = OpComponent[];

export function normalizeOp(op: TextOp): TextOp {
  const out: TextOp = [];
  for (const part of op) {
    if (part === 0 || part === '') continue;
    const prev = out.at(-1);
    if (typeof part === 'number' && typeof prev === 'number' && ((part > 0 && prev > 0) || (part < 0 && prev < 0))) {
      out[out.length - 1] = prev + part;
    } else if (typeof part === 'string' && typeof prev === 'string') {
      out[out.length - 1] = prev + part;
    } else {
      out.push(part);
    }
  }
  return out;
}

export function baseLength(op: TextOp): number {
  let len = 0;
  for (const part of op) {
    if (typeof part === 'number') len += Math.abs(part);
  }
  return len;
}

export function targetLength(op: TextOp): number {
  let len = 0;
  for (const part of op) {
    if (typeof part === 'number') {
      if (part > 0) len += part;
    } else {
      len += part.length;
    }
  }
  return len;
}

export function applyTextOp(text: string, op: TextOp): string {
  if (baseLength(op) !== text.length) {
    throw new Error(`OT baseLength mismatch: expected ${text.length}, got ${baseLength(op)}`);
  }
  const out: string[] = [];
  let idx = 0;
  for (const part of op) {
    if (typeof part === 'number') {
      if (part > 0) {
        out.push(text.slice(idx, idx + part));
        idx += part;
      } else {
        idx += -part;
      }
    } else {
      out.push(part);
    }
  }
  return out.join('');
}

/**
 * Transforms two concurrent operations `a` and `b` against the same base document,
 * returning `[aPrime, bPrime]` such that:
 *   apply(apply(doc, a), bPrime) === apply(apply(doc, b), aPrime)
 */
export function transformTextOp(a: TextOp, b: TextOp): [TextOp, TextOp] {
  if (baseLength(a) !== baseLength(b)) {
    throw new Error(`OT transform baseLength mismatch: ${baseLength(a)} vs ${baseLength(b)}`);
  }
  const aPrime: TextOp = [];
  const bPrime: TextOp = [];
  let ia = 0;
  let ib = 0;
  let ca: OpComponent | undefined = a[ia++];
  let cb: OpComponent | undefined = b[ib++];

  while (ca !== undefined || cb !== undefined) {
    if (typeof ca === 'string') {
      aPrime.push(ca);
      bPrime.push(ca.length);
      ca = a[ia++];
      continue;
    }
    if (typeof cb === 'string') {
      aPrime.push(cb.length);
      bPrime.push(cb);
      cb = b[ib++];
      continue;
    }
    if (ca === undefined || cb === undefined) {
      throw new Error('OT transform exhausted unexpectedly');
    }
    const la = Math.abs(ca);
    const lb = Math.abs(cb);
    const min = Math.min(la, lb);

    if (ca > 0 && cb > 0) {
      aPrime.push(min);
      bPrime.push(min);
    } else if (ca < 0 && cb < 0) {
      // Both deleted the same range: nothing left to emit.
    } else if (ca < 0 && cb > 0) {
      aPrime.push(-min);
    } else if (ca > 0 && cb < 0) {
      bPrime.push(-min);
    }

    if (la === min) ca = a[ia++];
    else ca = ca > 0 ? la - min : -(la - min);

    if (lb === min) cb = b[ib++];
    else cb = cb > 0 ? lb - min : -(lb - min);
  }

  return [normalizeOp(aPrime), normalizeOp(bPrime)];
}

/** Shifts a cursor offset through an applied TextOp. */
export function transformCursor(pos: number, op: TextOp): number {
  let newPos = pos;
  let idx = 0;
  for (const part of op) {
    if (idx > pos) break;
    if (typeof part === 'number') {
      if (part > 0) {
        idx += part;
      } else {
        const del = -part;
        if (idx + del <= pos) {
          newPos -= del;
        } else {
          newPos -= pos - idx;
        }
        idx += del;
      }
    } else {
      newPos += part.length;
    }
  }
  return Math.max(0, newPos);
}

/** Computes a minimal TextOp transforming `before` into `after`. */
export function diffToTextOp(before: string, after: string): TextOp {
  if (before === after) return before.length > 0 ? [before.length] : [];
  let prefix = 0;
  const minLen = Math.min(before.length, after.length);
  while (prefix < minLen && before.charCodeAt(prefix) === after.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix++;
  }
  const deleted = before.length - prefix - suffix;
  const inserted = after.slice(prefix, after.length - suffix);
  const op: TextOp = [];
  if (prefix > 0) op.push(prefix);
  if (deleted > 0) op.push(-deleted);
  if (inserted.length > 0) op.push(inserted);
  if (suffix > 0) op.push(suffix);
  return normalizeOp(op);
}

export type NotebookOp =
  | { type: 'text'; cellId: string; op: TextOp }
  | { type: 'add_cell'; cell: NotebookCell; index?: number }
  | { type: 'delete_cell'; cellId: string }
  | { type: 'move_cell'; cellId: string; toIndex: number }
  | { type: 'control'; key: string; value: unknown }
  | { type: 'meta'; title?: string; summary?: string };

export interface HistoryEntry {
  revision: number;
  clientId: string;
  op: NotebookOp;
}

export interface NotebookRoomState {
  revision: number;
  spec: NotebookSpec;
  history: HistoryEntry[];
}

export function createRoomState(spec: NotebookSpec): NotebookRoomState {
  return {
    revision: 0,
    spec: structuredClone(spec),
    history: [],
  };
}

/**
 * Applies a client operation generated against `clientRevision` to the authoritative room state.
 * For `text` operations, transforms against all intervening `text` operations on the same cell.
 */
export function applyRoomOp(
  state: NotebookRoomState,
  clientRevision: number,
  clientId: string,
  incoming: NotebookOp,
): { revision: number; op: NotebookOp } {
  if (clientRevision < 0 || clientRevision > state.revision) {
    throw new Error(`invalid client revision ${clientRevision} (server at ${state.revision})`);
  }

  let op: NotebookOp = incoming;
  if (op.type === 'text') {
    const cellId = op.cellId;
    let textOp = normalizeOp(op.op);
    for (const entry of state.history) {
      if (entry.revision <= clientRevision) continue;
      if (entry.op.type === 'delete_cell' && entry.op.cellId === cellId) {
        throw new Error(`cell ${cellId} was deleted`);
      }
      if (entry.op.type === 'text' && entry.op.cellId === cellId) {
        const [transformed] = transformTextOp(textOp, entry.op.op);
        textOp = transformed;
      }
    }
    const cell = state.spec.cells.find((c) => c.id === cellId);
    if (!cell) throw new Error(`unknown cell ${cellId}`);
    cell.source = applyTextOp(cell.source, textOp);
    op = { type: 'text', cellId, op: textOp };
  } else if (op.type === 'add_cell') {
    const newCell = op.cell;
    if (state.spec.cells.some((c) => c.id === newCell.id)) {
      throw new Error(`cell ${newCell.id} already exists`);
    }
    const idx =
      op.index === undefined
        ? state.spec.cells.length
        : Math.max(0, Math.min(state.spec.cells.length, Math.floor(op.index)));
    state.spec.cells.splice(idx, 0, structuredClone(newCell));
  } else if (op.type === 'delete_cell') {
    const cellId = op.cellId;
    const idx = state.spec.cells.findIndex((c) => c.id === cellId);
    if (idx >= 0) state.spec.cells.splice(idx, 1);
  } else if (op.type === 'move_cell') {
    const cellId = op.cellId;
    const from = state.spec.cells.findIndex((c) => c.id === cellId);
    if (from >= 0) {
      const [cell] = state.spec.cells.splice(from, 1);
      const to = Math.max(0, Math.min(state.spec.cells.length, Math.floor(op.toIndex)));
      state.spec.cells.splice(to, 0, cell!);
    }
  } else if (op.type === 'control') {
    state.spec.controls = { ...(state.spec.controls ?? {}), [op.key]: op.value };
  } else if (op.type === 'meta') {
    if (op.title !== undefined) state.spec.title = op.title;
    if (op.summary !== undefined) state.spec.summary = op.summary;
  }

  state.revision += 1;
  state.history.push({ revision: state.revision, clientId, op });
  // Cap retained history while keeping recent revisions for concurrent OT clients
  if (state.history.length > 500) {
    state.history.splice(0, state.history.length - 500);
  }
  return { revision: state.revision, op };
}
