import { WalletError } from '../policy.js';
import type { InvestChain } from '../store.js';

export interface InvestTarget {
  ticker: string;
  chain: InvestChain;
  /** Token contract (EVM) or mint (Solana). */
  address: string;
  decimals: number;
}

export interface Hop {
  from: string;
  to: string;
  via: string;
}

export interface Quote {
  expectedOut: bigint;
  /** The least the venue will accept at the quoted slippage. */
  minOut: bigint;
  hops: Hop[];
  impactBps: number;
  raw: unknown;
}

export interface SwapOutcome {
  transaction: string;
  received: bigint;
}

/** The swap was signed and confirmed as failed on chain, so no USDC moved. */
export class SwapReverted extends WalletError {
  constructor(readonly transaction: string) {
    super('The swap was sent but failed on chain, so no USDC moved.');
  }
}

export interface SwapHooks {
  /** Called right before the swap is signed; from then on an unconfirmed outcome is uncertain. */
  signing: () => void;
  /** Called once the swap's transaction ID is known. */
  sent: (transaction: string) => void;
}

/** One chain with one aggregator that swaps USDC into a target in a single atomic transaction. */
export interface Venue {
  readonly name: string;
  readonly usdc: string;
  explorer(transaction: string): string;
  /** Throws unless the target matches the chain and the wallet can fund the swap and its fee. */
  prepare(target: InvestTarget, amount: bigint): Promise<void>;
  quote(target: InvestTarget, amount: bigint, slippageBps: number): Promise<Quote>;
  /** Signs at most one swap, and only if it enforces at least `floor` of the target. */
  swap(target: InvestTarget, amount: bigint, quote: Quote, floor: bigint, hooks: SwapHooks): Promise<SwapOutcome>;
}

/** A venue that can also sell a target back to USDC, paid straight to a fixed wallet. USDC amounts are millionths. */
export interface SellVenue extends Venue {
  /** The wallet's balance of the target, in base units. */
  holding(target: InvestTarget): Promise<bigint>;
  quoteSell(target: InvestTarget, tokens: bigint, slippageBps: number): Promise<Quote>;
  /** Signs at most one swap, and only if it pays at least `floor` USDC to `payout`. */
  sell(target: InvestTarget, tokens: bigint, quote: Quote, floor: bigint, payout: string, hooks: SwapHooks): Promise<SwapOutcome>;
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const API_TIMEOUT_MS = 15_000;

/** `patienceMs` is how long, in total, to wait out HTTP 429 (rate limited: the request was not served) before giving up. */
export async function fetchJson(
  fetchFn: FetchFn,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
  patienceMs = 0,
): Promise<any> {
  const host = new URL(url).hostname;
  let response: Response;
  for (let waited = 0; ; ) {
    response = await attempt(fetchFn, url, host, body, headers);
    if (response.status !== 429) break;
    const seconds = Number(response.headers.get('retry-after') ?? response.headers.get('x-ratelimit-reset-after'));
    const pause = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 5_000;
    if (waited + pause > patienceMs) throw new WalletError(`${host} is rate limiting Disco. Try again in a minute.`);
    await new Promise((resolve) => setTimeout(resolve, pause));
    waited += pause;
  }
  if (!response.ok) throw new WalletError(`${host} answered HTTP ${response.status}.`);
  try {
    return await response.json();
  } catch {
    throw new WalletError(`${host} sent an unreadable answer.`);
  }
}

async function attempt(fetchFn: FetchFn, url: string, host: string, body: unknown, headers: Record<string, string>): Promise<Response> {
  try {
    return await fetchFn(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch {
    throw new WalletError(`${host} did not answer.`);
  }
}

export function toBigInt(value: unknown, what: string): bigint {
  if (typeof value !== 'string' || !/^\d{1,78}$/.test(value)) throw new WalletError(`The quote has no valid ${what}.`);
  return BigInt(value);
}

/** Longest chain of swaps from the first hop's input to `target`. */
export function hopDepth(hops: Hop[], target: string): number {
  const depth = new Map<string, number>();
  if (hops[0]) depth.set(hops[0].from, 0);
  for (const hop of hops) {
    const from = depth.get(hop.from);
    if (from === undefined) throw new WalletError('The quoted route is not connected.');
    depth.set(hop.to, Math.max(depth.get(hop.to) ?? 0, from + 1));
  }
  const total = depth.get(target);
  if (!total) throw new WalletError('The quoted route does not reach the target.');
  return total;
}
