import { randomUUID } from 'node:crypto';
import { WalletError, assertWalletUser } from '../policy.js';
import type { InvestChain, InvestRecord, InvestTerms, WalletStore } from '../store.js';
import { EvmVenue } from './evm.js';
import { SolanaVenue } from './solana.js';
import { SwapReverted, hopDepth, type FetchFn, type InvestTarget, type Quote, type SellVenue, type SwapHooks, type Venue } from './venue.js';

const USDC_UNITS = 1_000_000;
const DEFAULT_CAP_USD = 50;
const APPROVAL_TTL_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** The requester and approver recorded for scheduled runs. */
export const AUTO_USER = 'auto';
const ALL = '*';
/** The operator's main wallet: where `/wallet retrieve` pays unless another listed address is picked. */
export const MAIN_PAYOUT = '0x88A177F34a005B25Cd52D76b1Cc1440E66069F9c';

export interface AutoInvestTargetConfig {
  chain: InvestChain;
  /** Token contract on an EVM chain, or mint on Solana. */
  address: string;
  decimals: number;
  /** Buys this much on a schedule without asking; off when absent. */
  auto?: { budgetUsd: number; everyHours: number };
}

export interface AutoInvestConfig {
  /** Tickers that may be bought, by symbol; nothing can be bought when empty. */
  targets?: Record<string, AutoInvestTargetConfig>;
  /** Most swaps a route may chain (default 3). */
  maxHops?: number;
  /** Most the price may slip between the quote and the swap, in basis points (default 100). */
  maxSlippageBps?: number;
  /** Most value a route may lose to price impact and fees, in basis points (default 200). */
  maxPriceImpactBps?: number;
  /** Channel where scheduled runs are reported. */
  channel?: string;
  rpcUrls?: Partial<Record<InvestChain, string>>;
  /** Further wallets `/wallet retrieve` may pay when asked to (EVM addresses), besides the main wallet. */
  payoutAddresses?: string[];
}

export interface AutoInvestOptions {
  config?: AutoInvestConfig;
  evmKey?: string;
  solanaKey?: string;
  maxPaymentUsd?: number;
  maxDailyUsd?: number;
  fetchFn?: FetchFn;
  /** Replaces the real chains, for tests. */
  venues?: Partial<Record<InvestChain, Venue>>;
}

export interface InvestRequest {
  ticker: string;
  budgetUsd: number;
  maxHops?: number;
}

export interface InvestResult {
  record: InvestRecord;
  detail: string | null;
}

const reason = (error: unknown) => (error instanceof Error ? error.message.replace(/[`\n]/g, ' ').slice(0, 300) : 'unknown error');

/** Buys allowlisted tickers with USDC from Disco's own wallet, one atomic multi-hop swap per run. */
export class AutoInvestService {
  readonly maxPayment: number;
  readonly maxDaily: number;
  readonly maxHops: number;
  readonly slippageBps: number;
  readonly impactBps: number;
  private targets: Map<string, InvestTarget & { auto?: AutoInvestTargetConfig['auto'] }>;
  private venues: Partial<Record<InvestChain, Venue>>;
  private ticking = false;
  /** Swaps run one at a time, so two never share an account nonce. */
  private swapping: Promise<unknown> = Promise.resolve();
  private lastSkip = new Map<string, string>();
  private payouts: string[];

  constructor(
    private store: WalletStore,
    private allowedUsers: string[],
    opts: AutoInvestOptions = {},
  ) {
    const config = opts.config ?? {};
    this.maxPayment = Math.round((opts.maxPaymentUsd ?? DEFAULT_CAP_USD) * USDC_UNITS);
    this.maxDaily = Math.round((opts.maxDailyUsd ?? DEFAULT_CAP_USD) * USDC_UNITS);
    this.maxHops = config.maxHops ?? 3;
    this.slippageBps = config.maxSlippageBps ?? 100;
    this.impactBps = config.maxPriceImpactBps ?? 200;
    this.payouts = [MAIN_PAYOUT, ...(config.payoutAddresses ?? [])];
    this.targets = new Map(
      Object.entries(config.targets ?? {}).map(([ticker, target]) => [ticker.toUpperCase(), { ticker: ticker.toUpperCase(), ...target }]),
    );
    const { fetchFn, evmKey, solanaKey } = opts;
    this.venues = opts.venues ?? {
      base: new EvmVenue({ chain: 'base', evmKey, fetchFn, rpcUrl: config.rpcUrls?.base }),
      polygon: new EvmVenue({ chain: 'polygon', evmKey, fetchFn, rpcUrl: config.rpcUrls?.polygon }),
      ethereum: new EvmVenue({ chain: 'ethereum', evmKey, fetchFn, rpcUrl: config.rpcUrls?.ethereum }),
      bsc: new EvmVenue({ chain: 'bsc', evmKey, fetchFn, rpcUrl: config.rpcUrls?.bsc }),
      solana: new SolanaVenue({ solanaKey, fetchFn, rpcUrl: config.rpcUrls?.solana }),
    };
    for (const cut of this.store.interruptInvests()) {
      if (cut.requestedBy === AUTO_USER) this.store.setAutoPaused(cut.terms.ticker, true);
    }
  }

  /** Tickers that may be bought, for suggestions. */
  tickers(): string[] {
    return [...this.targets.keys()];
  }

  /** Whether any target is bought on a schedule. */
  get scheduled(): boolean {
    return [...this.targets.values()].some((target) => target.auto);
  }

  get paused(): boolean {
    return this.store.autoState(ALL).paused;
  }

  /** Whether all scheduled buying is paused, or a ticker is halted after an unconfirmed swap. */
  get held(): boolean {
    return this.paused || [...this.targets.values()].some((target) => target.auto && this.store.autoState(target.ticker).paused);
  }

  /** Stops or restarts scheduled buying; restarting also clears a ticker halted by an unconfirmed swap. */
  setPaused(paused: boolean, userId: string): void {
    assertWalletUser(userId, this.allowedUsers);
    this.store.setAutoPaused(ALL, paused);
    if (!paused) for (const ticker of this.targets.keys()) this.store.setAutoPaused(ticker, false);
  }

  /** Quotes a route into the ticker without buying, and stores it for approval. */
  async request(request: InvestRequest, requestedBy: string): Promise<InvestRecord> {
    if (requestedBy !== AUTO_USER) assertWalletUser(requestedBy, this.allowedUsers);
    const { target, venue } = this.resolve(request.ticker);
    const amount = Math.round(request.budgetUsd * USDC_UNITS);
    if (!Number.isFinite(amount) || amount <= 0) throw new WalletError('Give a budget in USD above zero.');
    if (amount > this.maxPayment) {
      throw new WalletError(`$${request.budgetUsd} is over the ${formatUsd(this.maxPayment)} cap per run.`);
    }
    const maxHops = Math.min(request.maxHops ?? this.maxHops, this.maxHops);
    if (!Number.isInteger(maxHops) || maxHops < 1) throw new WalletError('max_hops must be a whole number of at least 1.');
    await venue.prepare(target, BigInt(amount));
    const quote = await venue.quote(target, BigInt(amount), this.slippageBps);
    const hops = this.vet(quote, target, venue, maxHops);
    const terms: InvestTerms = {
      ticker: target.ticker,
      chain: target.chain,
      token: target.address,
      decimals: target.decimals,
      amount,
      expectedOut: quote.expectedOut.toString(),
      minOut: quote.minOut.toString(),
      maxHops,
      hops,
    };
    return this.store.createInvest(randomUUID(), terms, requestedBy, APPROVAL_TTL_MS);
  }

  /** Quotes selling everything Disco holds of the ticker for USDC paid to a listed payout wallet, and stores it for approval. */
  async requestRetrieve(ticker: string, requestedBy: string, address?: string | null): Promise<InvestRecord> {
    assertWalletUser(requestedBy, this.allowedUsers);
    const { target, venue, payout } = this.resolveSell(ticker, address);
    const tokens = await venue.holding(target);
    if (tokens <= 0n) throw new WalletError(`Disco's wallet holds no ${target.ticker} on ${venue.name}.`);
    const quote = await venue.quoteSell(target, tokens, this.slippageBps);
    const hops = this.vet(quote, target, venue, this.maxHops, true);
    if (quote.minOut <= 0n) throw new WalletError(`The ${target.ticker} held is worth too little to sell.`);
    const terms: InvestTerms = {
      ticker: target.ticker,
      chain: target.chain,
      token: target.address,
      decimals: target.decimals,
      amount: 0,
      expectedOut: quote.expectedOut.toString(),
      minOut: quote.minOut.toString(),
      maxHops: this.maxHops,
      hops,
      sell: { tokens: tokens.toString(), payout },
    };
    return this.store.createInvest(randomUUID(), terms, requestedBy, APPROVAL_TTL_MS);
  }

  cancel(id: string, userId: string): boolean {
    assertWalletUser(userId, this.allowedUsers);
    return this.store.cancelInvest(id);
  }

  /** Signs at most one swap. Once signed, anything short of a confirmed outcome is `uncertain`. */
  async approve(id: string, userId: string): Promise<InvestResult> {
    if (userId !== AUTO_USER) assertWalletUser(userId, this.allowedUsers);
    const pending = this.store.invest(id);
    if (pending) this.resolve(pending.terms.ticker);
    const claimed = this.store.claimInvest(id, userId, this.maxDaily);
    if (typeof claimed === 'string') throw new WalletError(claimed);
    const turn = this.swapping.then(() => this.execute(claimed));
    this.swapping = turn.catch(() => {});
    return turn;
  }

  private async execute(claimed: InvestRecord): Promise<InvestResult> {
    const { id, terms } = claimed;
    const amount = BigInt(terms.amount);
    const floor = BigInt(terms.minOut);
    let signed = false;
    let transaction: string | null = null;
    try {
      if (claimed.requestedBy === AUTO_USER && this.paused) throw new WalletError('Scheduled buying was paused before this run started.');
      const { target, venue } = this.resolve(terms.ticker);
      if (target.address !== terms.token || target.chain !== terms.chain) throw new WalletError('The target changed after the quote.');
      const { sell } = terms;
      const seller = sell ? this.resolveSell(terms.ticker, sell.payout) : null;
      const tokens = BigInt(sell?.tokens ?? 0);
      if (seller && (await seller.venue.holding(target)) < tokens) throw new WalletError(`Disco's wallet no longer holds the ${terms.ticker} that was quoted.`);
      const requote = (slippageBps: number) => (seller ? seller.venue.quoteSell(target, tokens, slippageBps) : venue.quote(target, amount, slippageBps));
      let quote = await requote(this.slippageBps);
      // Leave half the allowed slippage for the swap itself, and never go below the approved minimum.
      const room = quote.expectedOut > floor ? Number(((quote.expectedOut - floor) * 10_000n) / quote.expectedOut) - 1 : 0;
      const slippage = Math.min(Math.ceil(this.slippageBps / 2), room);
      if (slippage < 5) throw new WalletError('The price moved past the approved minimum. Nothing was signed.');
      quote = await requote(slippage);
      this.vet(quote, target, venue, terms.maxHops, Boolean(sell));
      if (quote.minOut < floor) throw new WalletError('The price moved past the approved minimum. Nothing was signed.');
      const hooks: SwapHooks = {
        signing: () => {
          if (signed) throw new WalletError('This swap was already signed once.');
          this.store.noteInvestSigning(id);
          signed = true;
        },
        sent: (sent) => {
          transaction = sent;
          this.store.noteInvestTransaction(id, sent);
        },
      };
      const outcome = seller
        ? await seller.venue.sell(target, tokens, quote, floor, seller.payout, hooks)
        : await venue.swap(target, amount, quote, floor, hooks);
      return { record: this.store.finishInvest(id, 'paid', outcome.transaction, outcome.received.toString()), detail: null };
    } catch (error) {
      const reverted = error instanceof SwapReverted;
      const status = signed && !reverted ? 'uncertain' : 'failed';
      return { record: this.store.finishInvest(id, status, reverted ? error.transaction : transaction), detail: reason(error) };
    }
  }

  /** Runs every scheduled target that is due. Never throws; each run reports its own outcome. */
  async tick(now = Date.now()): Promise<InvestResult[]> {
    if (this.ticking || this.allowedUsers.length === 0 || this.paused) return [];
    this.ticking = true;
    const results: InvestResult[] = [];
    try {
      for (const target of this.targets.values()) {
        if (!target.auto || this.paused) continue;
        const state = this.store.autoState(target.ticker);
        const every = target.auto.everyHours * HOUR_MS;
        if (state.paused || now - state.lastRun < every) continue;
        this.store.setAutoRun(target.ticker, now);
        try {
          const record = await this.request({ ticker: target.ticker, budgetUsd: target.auto.budgetUsd }, AUTO_USER);
          const result = await this.approve(record.id, AUTO_USER);
          if (result.record.status === 'uncertain') this.store.setAutoPaused(target.ticker, true);
          this.lastSkip.delete(target.ticker);
          results.push(result);
        } catch (error) {
          // A run that could not start (no funds, cap reached, no route) is tried again within the hour, and reported once.
          this.store.setAutoRun(target.ticker, now - every + Math.min(every, HOUR_MS));
          const detail = reason(error);
          if (this.lastSkip.get(target.ticker) === detail) continue;
          this.lastSkip.set(target.ticker, detail);
          results.push({ record: this.skipped(target, target.auto.budgetUsd), detail });
        }
      }
    } finally {
      this.ticking = false;
    }
    return results;
  }

  status(): string {
    if (this.targets.size === 0) return 'Investing is off: set `integrations.wallet.autoinvest.targets` in fleet.json.';
    const lines = [`**Invest** — up to ${formatUsd(this.maxPayment)} per run, ${formatUsd(this.maxDaily)} per 24 hours, ${this.maxHops} hops.`];
    for (const target of this.targets.values()) {
      const venue = this.venues[target.chain]?.name ?? target.chain;
      const state = this.store.autoState(target.ticker);
      const auto = !target.auto
        ? 'on approval only'
        : this.paused || state.paused
          ? `auto $${target.auto.budgetUsd} every ${target.auto.everyHours}h, **paused**`
          : `auto $${target.auto.budgetUsd} every ${target.auto.everyHours}h, next <t:${Math.floor((state.lastRun + target.auto.everyHours * HOUR_MS) / 1000)}:R>`;
      lines.push(`- **${target.ticker}** on ${venue} (\`${target.address}\`): ${auto}`);
    }
    const recent = this.store.recentInvests(5);
    if (recent.length > 0) lines.push('Recent runs:', ...recent.map((record) => `- ${this.summary(record)}`));
    const text = lines.join('\n');
    return text.length > 1900 ? `${text.slice(0, 1900)}\n…` : text;
  }

  formatRequest(record: InvestRecord): string {
    const { terms } = record;
    if (terms.sell) {
      return [
        `**Sell ${formatToken(terms.sell.tokens, terms.decimals)} ${terms.ticker} on ${this.venues[terms.chain]?.name ?? terms.chain}?**`,
        `Expected: ${formatUsd(Number(terms.expectedOut))} USDC, at least ${formatUsd(Math.floor(Number(terms.minOut) / 10_000) * 10_000)}.`,
        `Paid to: \`${terms.sell.payout}\``,
        `Token: \`${terms.token}\``,
        `Route (${terms.hops.length} step${terms.hops.length === 1 ? '' : 's'}, one transaction):`,
        ...terms.hops.map((hop) => `- ${hop}`),
        `From: Disco's wallet. Requested by <@${record.requestedBy}>.`,
        `Expires <t:${Math.floor(record.expiresAt / 1000)}:R>.`,
      ].join('\n');
    }
    const venue = this.venues[terms.chain];
    return [
      `**Buy ${terms.ticker} with ${formatUsd(terms.amount)} on ${venue?.name ?? terms.chain}?**`,
      `Expected: ${formatToken(terms.expectedOut, terms.decimals)} ${terms.ticker}, at least ${formatToken(terms.minOut, terms.decimals)}.`,
      `Token: \`${terms.token}\``,
      `Route (${terms.hops.length} step${terms.hops.length === 1 ? '' : 's'}, one transaction):`,
      ...terms.hops.map((hop) => `- ${hop}`),
      `From: Disco's wallet, USDC. Requested by ${record.requestedBy === AUTO_USER ? 'the schedule' : `<@${record.requestedBy}>`}.`,
      `Expires <t:${Math.floor(record.expiresAt / 1000)}:R>.`,
    ].join('\n');
  }

  formatResult({ record, detail }: InvestResult): string {
    const { terms } = record;
    const venue = this.venues[terms.chain];
    const headline = terms.sell
      ? record.status === 'paid'
        ? `**Sold ${formatToken(terms.sell.tokens, terms.decimals)} ${terms.ticker} for ${formatUsd(Number(record.received ?? 0))} USDC, paid to \`${terms.sell.payout}\`.**`
        : record.status === 'uncertain'
          ? `**The sale of ${terms.ticker} was signed but not confirmed.** It may still go through. Check both wallets before retrieving again.`
          : `**${terms.ticker} not sold.** Nothing moved.`
      : record.status === 'paid'
        ? `**Bought ${formatToken(record.received ?? '0', terms.decimals)} ${terms.ticker} for ${formatUsd(terms.amount)}.**`
        : record.status === 'uncertain'
          ? `**The ${formatUsd(terms.amount)} swap into ${terms.ticker} was signed but not confirmed.** It may still go through. Check Disco's wallet before buying again.`
          : `**${terms.ticker} not bought.** No USDC moved.`;
    return [
      headline,
      ...(record.transaction && venue ? [`<${venue.explorer(record.transaction)}>`] : []),
      ...(detail ? [detail] : []),
      ...(record.status === 'uncertain' && record.requestedBy === AUTO_USER
        ? [`Scheduled buying of ${terms.ticker} is paused. Press Resume under \`/wallet invest\` once the wallet is checked.`]
        : []),
    ].join('\n');
  }

  private summary(record: InvestRecord): string {
    const { terms } = record;
    if (terms.sell) {
      const sold = record.status === 'paid' ? `sold for ${formatUsd(Number(record.received ?? 0))}` : `sale ${record.status}`;
      return `${terms.ticker} ${formatToken(terms.sell.tokens, terms.decimals)}: ${sold}`;
    }
    const what = record.status === 'paid' ? `bought ${formatToken(record.received ?? '0', terms.decimals)}` : record.status;
    return `${terms.ticker} ${formatUsd(terms.amount)}: ${what}${record.requestedBy === AUTO_USER ? ' (auto)' : ''}`;
  }

  private skipped(target: InvestTarget, budgetUsd: number): InvestRecord {
    return {
      id: '',
      terms: {
        ticker: target.ticker,
        chain: target.chain,
        token: target.address,
        decimals: target.decimals,
        amount: Math.round(budgetUsd * USDC_UNITS),
        expectedOut: '0',
        minOut: '0',
        maxHops: this.maxHops,
        hops: [],
      },
      requestedBy: AUTO_USER,
      status: 'failed',
      transaction: null,
      received: null,
      expiresAt: 0,
    };
  }

  private resolve(ticker: string): { target: InvestTarget; venue: Venue } {
    if (this.targets.size === 0) {
      throw new WalletError('Investing is off: set integrations.wallet.autoinvest.targets in fleet.json.');
    }
    const target = this.targets.get(ticker.trim().replace(/^\$/, '').toUpperCase());
    if (!target) throw new WalletError(`That ticker is not on the allowlist. Allowed: ${[...this.targets.keys()].join(', ')}.`);
    const venue = this.venues[target.chain];
    if (!venue) throw new WalletError(`${target.chain} is not available.`);
    return { target, venue };
  }

  /** `address` must be the main wallet or one listed in fleet.json; without it the main wallet is used. */
  private resolveSell(ticker: string, address?: string | null): { target: InvestTarget; venue: SellVenue; payout: string } {
    const { target, venue } = this.resolve(ticker);
    if (!('sell' in venue)) throw new WalletError(`Retrieving is not available on ${venue.name} yet.`);
    const wanted = address?.trim().toLowerCase();
    const payout = wanted ? this.payouts.find((listed) => listed.toLowerCase() === wanted) : this.payouts[0];
    if (!payout) throw new WalletError('That address is not an allowed payout wallet. Nothing can be sent to it.');
    return { target, venue: venue as SellVenue, payout };
  }

  /** Checks a quote against the hop and price limits, and returns its hops as display lines. A sale runs from the target to USDC. */
  private vet(quote: Quote, target: InvestTarget, venue: Venue, maxHops: number, selling = false): string[] {
    const fold = (address: string) => (target.chain === 'solana' ? address : address.toLowerCase());
    const hops = quote.hops.map((hop) => ({ ...hop, from: fold(hop.from), to: fold(hop.to) }));
    const [start, end] = selling ? [target.address, venue.usdc] : [venue.usdc, target.address];
    if (hops[0]?.from !== fold(start)) throw new WalletError(`The quoted route does not start from ${selling ? target.ticker : 'USDC'}.`);
    const depth = hopDepth(hops, fold(end));
    if (depth > maxHops) throw new WalletError(`The best route takes ${depth} hops, over the limit of ${maxHops}.`);
    if (quote.expectedOut <= 0n) throw new WalletError('The quote returns nothing.');
    if (quote.impactBps > this.impactBps) {
      throw new WalletError(`The route would lose ${(quote.impactBps / 100).toFixed(2)}% to price impact, over the ${(this.impactBps / 100).toFixed(2)}% limit.`);
    }
    const name = (address: string) =>
      address === fold(venue.usdc) ? 'USDC' : address === fold(target.address) ? target.ticker : `${address.slice(0, 6)}…${address.slice(-4)}`;
    return hops.slice(0, 12).map((hop) => `${name(hop.from)} → ${name(hop.to)} (${hop.via.replace(/[^\w .-]/g, '')})`);
  }
}

export function formatUsd(units: number): string {
  return `$${(units / USDC_UNITS).toFixed(2)}`;
}

export function formatToken(units: string, decimals: number): string {
  const padded = units.padStart(decimals + 1, '0');
  const whole = padded.slice(0, padded.length - decimals);
  const fraction = padded.slice(padded.length - decimals).slice(0, 8).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}
