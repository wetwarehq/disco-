import { compareDecimal, formatUsd } from './decimal.js';
import { formatFromTo, parseFromTo, parseTradeExpression, tradeToFromTo } from './parser.js';
import {
  DEFAULT_APPROVAL_TTL_MS,
  DEFAULT_MAX_DAILY_USD,
  DEFAULT_MAX_TRADE_USD,
  InvestPolicyError,
  assertAuthorizedUser,
  assertNotPaused,
  assertVenueForMode,
  assertWithinSpendLimits,
  resolveTradeAmount,
  sanitizeUntrusted,
} from './policy.js';
import { InvestStore } from './store.js';
import {
  VENUES_BY_MODE,
  type ApprovalRecord,
  type BalanceRow,
  type InvestMode,
  type InvestPolicyConfig,
  type OrderReceipt,
  type OrderRow,
  type PositionRow,
  type TradeRequest,
  type VenueAdapter,
  type VenueName,
} from './types.js';
import { CoinbaseAdapter } from './venues/coinbase.js';
import { HyperliquidAdapter } from './venues/hyperliquid.js';
import { KrakenAdapter } from './venues/kraken.js';
import { PhantomAdapter } from './venues/phantom.js';
import { RainbowAdapter } from './venues/rainbow.js';
import { DiscoAgentWallet } from './wallet.js';

export interface InvestServiceOptions {
  dbPath: string;
  policy?: Partial<InvestPolicyConfig>;
  wallet?: DiscoAgentWallet;
  adapters?: Partial<Record<VenueName, VenueAdapter>>;
  credentials?: {
    coinbaseApiKeyName?: string;
    coinbaseApiPrivateKey?: string;
    coinbasePortfolioId?: string;
    hyperliquidPrivateKey?: string;
    hyperliquidAccountAddress?: string;
    krakenApiKey?: string;
    krakenApiSecret?: string;
    discoWalletEvmKey?: string;
    discoWalletSolanaKey?: string;
    evmRpcUrl?: string;
    solanaRpcUrl?: string;
    rainbowSwapApiUrl?: string;
    rainbowSwapApiKey?: string;
    connectOrigin?: string;
  };
}

export class InvestService {
  readonly store: InvestStore;
  readonly policy: InvestPolicyConfig;
  readonly wallet: DiscoAgentWallet;
  private readonly adapters: Map<VenueName, VenueAdapter>;

  constructor(opts: InvestServiceOptions) {
    this.store = new InvestStore(opts.dbPath);
    this.policy = {
      allowedUsers: opts.policy?.allowedUsers ?? [],
      enabledVenues: opts.policy?.enabledVenues,
      maxTradeUsd: opts.policy?.maxTradeUsd ?? DEFAULT_MAX_TRADE_USD,
      maxDailyUsd: opts.policy?.maxDailyUsd ?? DEFAULT_MAX_DAILY_USD,
      approvalTtlMs: opts.policy?.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS,
    };
    const creds = opts.credentials ?? {};
    this.wallet =
      opts.wallet ?? new DiscoAgentWallet(creds.discoWalletEvmKey, creds.discoWalletSolanaKey);

    const defaults: Record<VenueName, VenueAdapter> = {
      coinbase: new CoinbaseAdapter({
        apiKeyName: creds.coinbaseApiKeyName,
        apiPrivateKey: creds.coinbaseApiPrivateKey,
        portfolioId: creds.coinbasePortfolioId,
      }),
      hyperliquid: new HyperliquidAdapter({
        apiWalletPrivateKey: creds.hyperliquidPrivateKey ?? creds.discoWalletEvmKey,
        accountAddress: creds.hyperliquidAccountAddress ?? this.wallet.evmAddress ?? undefined,
      }),
      rainbow: new RainbowAdapter({
        wallet: this.wallet,
        rpcUrl: creds.evmRpcUrl,
        swapApiUrl: creds.rainbowSwapApiUrl,
        swapApiKey: creds.rainbowSwapApiKey,
        connectOrigin: creds.connectOrigin,
      }),
      kraken: new KrakenAdapter({
        apiKey: creds.krakenApiKey,
        apiSecret: creds.krakenApiSecret,
      }),
      phantom: new PhantomAdapter({
        wallet: this.wallet,
        rpcUrl: creds.solanaRpcUrl,
        connectOrigin: creds.connectOrigin,
      }),
    };

    this.adapters = new Map<VenueName, VenueAdapter>();
    for (const [name, adapter] of Object.entries(defaults) as [VenueName, VenueAdapter][]) {
      this.adapters.set(name, opts.adapters?.[name] ?? adapter);
    }
  }

  private getAdapter(mode: InvestMode, venue: VenueName): VenueAdapter {
    assertVenueForMode(mode, venue, this.policy);
    const adapter = this.adapters.get(venue);
    if (!adapter) throw new InvestPolicyError('invalid_venue', `Adapter "${venue}" is not registered.`);
    return adapter;
  }

  private venuesFor(mode: InvestMode, venue?: VenueName): VenueAdapter[] {
    if (venue) return [this.getAdapter(mode, venue)];
    return VENUES_BY_MODE[mode]
      .filter((v) => !this.policy.enabledVenues || this.policy.enabledVenues.includes(v))
      .map((v) => this.adapters.get(v)!)
      .filter((a) => a.configured());
  }

  walletInfo(): { evmAddress: string | null; solanaAddress: string | null; venues: Array<{ venue: VenueName; mode: InvestMode; configured: boolean }> } {
    return {
      evmAddress: this.wallet.evmAddress,
      solanaAddress: this.wallet.solanaAddress,
      venues: [...this.adapters.values()].map((a) => ({
        venue: a.name,
        mode: a.mode,
        configured: a.configured(),
      })),
    };
  }

  async balances(mode: InvestMode, venue?: VenueName): Promise<{ rows: BalanceRow[]; errors: string[] }> {
    const targets = this.venuesFor(mode, venue);
    if (targets.length === 0) {
      return { rows: [], errors: [`No configured venues for /${mode} (${VENUES_BY_MODE[mode].join(', ')}).`] };
    }
    const rows: BalanceRow[] = [];
    const errors: string[] = [];
    await Promise.all(
      targets.map(async (adapter) => {
        try {
          rows.push(...(await adapter.balances()));
        } catch (error) {
          errors.push(`${adapter.name}: ${sanitizeUntrusted(error instanceof Error ? error.message : String(error))}`);
        }
      }),
    );
    return { rows, errors };
  }

  async positions(mode: InvestMode, venue?: VenueName): Promise<{ rows: PositionRow[]; errors: string[] }> {
    const targets = this.venuesFor(mode, venue).filter((a) => typeof a.positions === 'function');
    const rows: PositionRow[] = [];
    const errors: string[] = [];
    await Promise.all(
      targets.map(async (adapter) => {
        try {
          rows.push(...(await adapter.positions!()));
        } catch (error) {
          errors.push(`${adapter.name}: ${sanitizeUntrusted(error instanceof Error ? error.message : String(error))}`);
        }
      }),
    );
    return { rows, errors };
  }

  async orders(mode: InvestMode, venue?: VenueName): Promise<{ rows: OrderRow[]; errors: string[] }> {
    const targets = this.venuesFor(mode, venue).filter((a) => typeof a.orders === 'function');
    const rows: OrderRow[] = [];
    const errors: string[] = [];
    await Promise.all(
      targets.map(async (adapter) => {
        try {
          rows.push(...(await adapter.orders!()));
        } catch (error) {
          errors.push(`${adapter.name}: ${sanitizeUntrusted(error instanceof Error ? error.message : String(error))}`);
        }
      }),
    );
    return { rows, errors };
  }

  /**
   * Resolves fixed or `%` (`--allow-%`) sizing, fetches a live quote/preview from the exact venue,
   * validates policy and spend caps, and persists a short-lived `pending` approval in SQLite.
   */
  async prepareTrade(
    req: TradeRequest,
    actor: { userId: string; channelId: string; readOnlyPreview?: boolean },
  ): Promise<ApprovalRecord> {
    const adapter = this.getAdapter(req.mode, req.venue);
    if (!actor.readOnlyPreview) {
      assertAuthorizedUser(actor.userId, this.policy);
      assertNotPaused(this.store.isPaused());
    }
    const isBuy = req.side === 'buy' || req.side === 'long';
    // Buying specifies spend in quote currency (e.g. USDC/USD); selling/closing specifies base asset
    const amountUnit: 'base' | 'quote' = isBuy ? 'quote' : 'base';
    let availableBalance: string | undefined;
    if (req.amount.trim().endsWith('%')) {
      const balances = await adapter.balances();
      const targetAsset = (amountUnit === 'base' ? req.asset : req.quoteAsset).trim().toUpperCase();
      const match = balances.find((b) => b.asset.toUpperCase() === targetAsset);
      availableBalance = match?.available;
    }
    const resolved = resolveTradeAmount(req, availableBalance, amountUnit);
    const preview = await adapter.quote(resolved);
    if (!actor.readOnlyPreview) {
      const spent24h = this.store.rollingSpend24hUsd();
      assertWithinSpendLimits(preview.estimatedUsd, spent24h, this.policy);
    }
    return this.store.createApproval({
      preview,
      userId: actor.userId,
      channelId: actor.channelId,
      ttlMs: this.policy.approvalTtlMs,
    });
  }

  async approve(approvalId: string, userId: string): Promise<{ record: ApprovalRecord; receipt?: OrderReceipt; error?: string }> {
    assertAuthorizedUser(userId, this.policy);
    const claim = this.store.claimApproval(approvalId, userId, this.policy);
    if (!claim.ok) {
      const existing = this.store.getApproval(approvalId);
      if (existing) return { record: existing, error: claim.reason };
      throw new Error(claim.reason);
    }
    const rec = claim.record;
    const adapter = this.getAdapter(rec.mode, rec.venue);
    const resolved = {
      mode: rec.mode,
      venue: rec.venue,
      side: rec.side,
      asset: rec.asset,
      quoteAsset: rec.quoteAsset,
      amountInput: rec.amountInput,
      amountSpec: rec.amountInput.endsWith('%')
        ? ({ kind: 'percent', percent: rec.amountInput.slice(0, -1).trim() } as const)
        : ({ kind: 'fixed', value: rec.amountInput } as const),
      resolvedAmount: rec.resolvedAmount,
      amountUnit: rec.preview.amountUnit,
      ...(rec.preview.limitPrice ? { limitPrice: rec.preview.limitPrice } : {}),
    };
    try {
      const receipt = await adapter.execute(resolved, rec.preview, rec.idempotencyKey);
      const status =
        receipt.status === 'rejected'
          ? 'failed'
          : receipt.status === 'uncertain'
            ? 'uncertain'
            : 'completed';
      const updated = this.store.finishApproval(
        rec.id,
        status,
        receipt,
        receipt.status === 'rejected' ? receipt.message ?? 'Order rejected' : null,
      );
      return { record: updated, receipt };
    } catch (error) {
      // coinbase/agents safety rule: on uncertain write/timeout, mark `uncertain` and never blind-retry
      const message = sanitizeUntrusted(error instanceof Error ? error.message : String(error));
      const updated = this.store.finishApproval(rec.id, 'uncertain', null, message);
      return {
        record: updated,
        error: `Write outcome uncertain (${message}). Check status with \`/${rec.mode} status id:${rec.id}\` before retrying.`,
      };
    }
  }

  reject(approvalId: string, userId: string): { ok: boolean; reason?: string; record?: ApprovalRecord } {
    const res = this.store.rejectApproval(approvalId, userId);
    return res.ok ? { ok: true, record: res.record } : { ok: false, reason: res.reason };
  }

  async checkStatus(approvalId: string): Promise<{ record: ApprovalRecord; live?: OrderReceipt }> {
    const rec = this.store.getApproval(approvalId);
    if (!rec) throw new Error(`Approval "${approvalId}" not found.`);
    const adapter = this.adapters.get(rec.venue);
    if (!adapter || (!rec.externalId && rec.status !== 'uncertain')) return { record: rec };
    const live = await adapter.status(rec.externalId ?? '', rec.idempotencyKey);
    const hasFill = Boolean(live.filledSize && compareDecimal(live.filledSize, '0') > 0);
    const nextStatus =
      live.status === 'filled' || live.status === 'open' || live.status === 'submitted' || hasFill
        ? 'completed'
        : live.status === 'rejected' || live.status === 'canceled'
          ? 'failed'
          : 'uncertain';
    const updated = this.store.finishApproval(rec.id, nextStatus, live, rec.error);
    return { record: updated, live };
  }

  async cancelOrder(
    mode: InvestMode,
    venue: VenueName,
    orderId: string,
    userId: string,
  ): Promise<{ canceled: boolean; message: string }> {
    assertAuthorizedUser(userId, this.policy);
    const adapter = this.getAdapter(mode, venue);
    if (!adapter.cancel) {
      return { canceled: false, message: `Venue "${venue}" does not support canceling submitted transactions.` };
    }
    return adapter.cancel(orderId);
  }

  setPaused(paused: boolean, userId: string): void {
    assertAuthorizedUser(userId, this.policy);
    this.store.setPaused(paused, userId);
  }

  limitsSummary(): {
    paused: boolean;
    maxTradeUsd: string;
    maxDailyUsd: string;
    spent24hUsd: string;
    allowedUsersCount: number;
  } {
    return {
      paused: this.store.isPaused(),
      maxTradeUsd: this.policy.maxTradeUsd,
      maxDailyUsd: this.policy.maxDailyUsd,
      spent24hUsd: this.store.rollingSpend24hUsd(),
      allowedUsersCount: this.policy.allowedUsers.length,
    };
  }

  close(): void {
    this.store.close();
  }
}

// --- Markdown table formatters ---

export function formatBalancesMarkdown(mode: InvestMode, rows: BalanceRow[], errors: string[]): string {
  const lines: string[] = [];
  if (rows.length === 0) {
    lines.push(`No non-zero balances found for \`/${mode}\`.`);
  } else {
    lines.push('| Venue | Asset | Available | Total |');
    lines.push('| --- | --- | --- | --- |');
    for (const r of rows) {
      lines.push(`| ${r.venue} | ${r.asset} | ${r.available} | ${r.total} |`);
    }
  }
  if (errors.length > 0) {
    lines.push('', `Warnings: ${errors.join(' · ')}`);
  }
  return lines.join('\n');
}

export function formatPositionsMarkdown(rows: PositionRow[], errors: string[]): string {
  const lines: string[] = [];
  if (rows.length === 0) {
    lines.push('No open positions.');
  } else {
    lines.push('| Venue | Asset | Side | Size | Entry | uPnL |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const p of rows) {
      lines.push(
        `| ${p.venue} | ${p.asset} | ${p.side} | ${p.size} | ${p.entryPrice ?? '-'} | ${p.unrealizedPnlUsd ?? '-'} |`,
      );
    }
  }
  if (errors.length > 0) lines.push('', `Warnings: ${errors.join(' · ')}`);
  return lines.join('\n');
}

export function formatOrdersMarkdown(rows: OrderRow[], errors: string[]): string {
  const lines: string[] = [];
  if (rows.length === 0) {
    lines.push('No open orders.');
  } else {
    lines.push('| Venue | Order ID | Pair | Side | Size | Price | Status |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const o of rows) {
      lines.push(`| ${o.venue} | \`${o.orderId}\` | ${o.asset} | ${o.side} | ${o.size} | ${o.price ?? 'mkt'} | ${o.status} |`);
    }
  }
  if (errors.length > 0) lines.push('', `Warnings: ${errors.join(' · ')}`);
  return lines.join('\n');
}

export { formatFromTo, parseFromTo, parseTradeExpression, tradeToFromTo } from './parser.js';
export type { ParsedFromTo } from './parser.js';

export function formatApprovalMarkdown(record: ApprovalRecord): string {
  const p = record.preview;
  const ttlSec = Math.max(0, Math.round((record.expiresAt - Date.now()) / 1000));
  const { fromAsset, toAsset } = tradeToFromTo(p.side, p.asset, p.quoteAsset);
  const lines = [
    `**/${record.mode} approval \`${record.id}\`** (${record.status}, expires in ${ttlSec}s)`,
    '| Field | Value |',
    '| --- | --- |',
    `| Venue | ${p.venue} |`,
    `| FROM$ -> TO$ | ${formatFromTo(fromAsset, toAsset, p.amountInput)} |`,
    `| Action | ${p.side.toUpperCase()} ${p.asset}/${p.quoteAsset} |`,
    `| Amount | ${p.amountInput} -> ${p.resolvedAmount} ${p.amountUnit === 'base' ? p.asset : p.quoteAsset} |`,
    `| Est. Price | ${p.estimatedPrice} |`,
    `| Est. USD | ${formatUsd(p.estimatedUsd)} |`,
  ];
  if (p.estimatedOutput) lines.push(`| Est. Output | ${p.estimatedOutput} |`);
  if (p.estimatedFeeUsd) lines.push(`| Est. Fee | ${formatUsd(p.estimatedFeeUsd)} |`);
  if (p.routeSummary) lines.push(`| Route | ${p.routeSummary} |`);
  if (p.approvalUrl) lines.push(`| Wallet Surface | ${p.approvalUrl} |`);
  return lines.join('\n');
}

export function formatLimitsMarkdown(summary: ReturnType<InvestService['limitsSummary']>): string {
  return [
    '| Guard | Value |',
    '| --- | --- |',
    `| Status | ${summary.paused ? 'PAUSED' : 'ACTIVE'} |`,
    `| Per-trade cap | ${formatUsd(summary.maxTradeUsd)} |`,
    `| Rolling 24h cap | ${formatUsd(summary.maxDailyUsd)} |`,
    `| Spent (24h) | ${formatUsd(summary.spent24hUsd)} |`,
    `| Authorized users | ${summary.allowedUsersCount} |`,
  ].join('\n');
}

export function formatWalletMarkdown(info: ReturnType<InvestService['walletInfo']>): string {
  const lines = [
    '| Key / Venue | Value |',
    '| --- | --- |',
    `| Disco EVM (Base/Hyperliquid) | ${info.evmAddress ? `\`${info.evmAddress}\`` : 'not provisioned (`pnpm invest-key`)'} |`,
    `| Disco Solana (Phantom) | ${info.solanaAddress ? `\`${info.solanaAddress}\`` : 'not provisioned (`pnpm invest-key`)'} |`,
  ];
  for (const v of info.venues) {
    lines.push(`| ${v.venue} (/${v.mode}) | ${v.configured ? 'configured' : 'unconfigured'} |`);
  }
  return lines.join('\n');
}
