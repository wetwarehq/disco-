/**
 * Core algebraic primitives for wetwarehq/disco- (issue #112).
 * Zero-dependency contracts shared across transport, memory, sheaf, taste, and RSI.
 */

/** Typed subsystem result: distinguishes empty match from degraded or failed recall. */
export type EnvelopeStatus = 'ok' | 'degraded' | 'failed';

export interface ResultEnvelope<T> {
  status: EnvelopeStatus;
  root: string | null;
  value: T | null;
  err?: string;
}

export function okEnvelope<T>(value: T, root: string | null = null): ResultEnvelope<T> {
  return { status: 'ok', root, value };
}

export function degradedEnvelope<T>(value: T | null, err: string, root: string | null = null): ResultEnvelope<T> {
  return { status: 'degraded', root, value, err };
}

export function failedEnvelope<T>(err: string, root: string | null = null): ResultEnvelope<T> {
  return { status: 'failed', root, value: null, err };
}

/** Unified transport-agnostic command/event carrier (replaces gateway.ts + hook.ts duplication). */
export interface FleetEvent<P = unknown> {
  id: string;
  source: 'discord' | 'http' | 'webhook' | 'cron';
  actor: string;
  scope: string;
  intent: string;
  payload: P;
  timestamp: number;
}

/** Complete lattice interface with explicit top conflict and widening/narrowing. */
export interface Lattice<T> {
  readonly bottom: T;
  readonly top: T;
  leq(a: T, b: T): boolean;
  join(a: T, b: T): T;
  meet(a: T, b: T): T;
  widen?(prev: T, next: T): T;
  narrow?(prev: T, next: T): T;
}

/** Knowledge/support order separated from truth/preference (Belnap-style bilattice). */
export type SupportState = 'unjudged' | 'partial' | 'widened' | 'corroborated' | 'conflicted';

export interface BilatticeValue<T> {
  value: T;
  support: SupportState;
  witnesses: readonly string[];
}

export function canPassGate<T>(entry: BilatticeValue<T>): boolean {
  return entry.support === 'corroborated';
}

/** Declarative external bridge adapter contract (replaces hand-rolled *-directives.ts files). */
export interface BridgeAdapter<I = unknown, O = unknown> {
  readonly name: string;
  validate(input: unknown): input is I;
  execute(input: I, ctx: { actor: string; scope: string }): Promise<ResultEnvelope<O>>;
  redact(output: O): O;
}
