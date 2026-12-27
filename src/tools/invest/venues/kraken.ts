import { createHash, createHmac } from 'node:crypto';
import { compareDecimal, divDecimal, mulDecimal, normalizeDecimal } from '../decimal.js';
import { sanitizeUntrusted } from '../policy.js';
import type {
  BalanceRow,
  OrderReceipt,
  OrderRow,
  QuotePreview,
  ResolvedTrade,
  VenueAdapter,
} from '../types.js';

export interface KrakenAdapterOptions {
  apiKey?: string;
  apiSecret?: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
}

export function buildKrakenSignature(path: string, nonce: string, postData: string, apiSecretBase64: string): string {
  const sha256 = createHash('sha256').update(nonce + postData).digest();
  const message = Buffer.concat([Buffer.from(path, 'utf8'), sha256]);
  return createHmac('sha512', Buffer.from(apiSecretBase64, 'base64')).update(message).digest('base64');
}

const KRAKEN_ASSET_ALIASES: Record<string, string> = {
  XXBT: 'BTC',
  XBT: 'BTC',
  XETH: 'ETH',
  ZUSD: 'USD',
  ZEUR: 'EUR',
};

function normalizeKrakenAsset(raw: string): string {
  const upper = raw.toUpperCase();
  return KRAKEN_ASSET_ALIASES[upper] ?? upper;
}

export class KrakenAdapter implements VenueAdapter {
  readonly name = 'kraken' as const;
  readonly mode = 'flip' as const;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private lastNonce = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: KrakenAdapterOptions) {
    this.baseUrl = (opts.baseUrl ?? 'https://api.kraken.com').replace(/\/+$/, '');
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  configured(): boolean {
    return Boolean(this.opts.apiKey && this.opts.apiSecret);
  }

  private nextNonce(): string {
    const nowMicros = Date.now() * 1000;
    this.lastNonce = Math.max(this.lastNonce + 1, nowMicros);
    return String(this.lastNonce);
  }

  private async publicGet<T>(path: string): Promise<T> {
    const res = await this.fetchFn(`${this.baseUrl}${path}`);
    const text = await res.text();
    if (!res.ok) throw new Error(`Kraken GET ${path} failed (${res.status}): ${sanitizeUntrusted(text)}`);
    const parsed = JSON.parse(text) as { error?: string[]; result?: T };
    if (parsed.error?.length) {
      throw new Error(`Kraken error: ${sanitizeUntrusted(parsed.error.join('; '))}`);
    }
    return parsed.result as T;
  }

  /** Serialized private call with strictly monotonic microsecond nonce. */
  private privatePost<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    const run = async (): Promise<T> => {
      if (!this.opts.apiKey || !this.opts.apiSecret) {
        throw new Error('Kraken credentials (KRAKEN_API_KEY, KRAKEN_API_SECRET) are not configured.');
      }
      const nonce = this.nextNonce();
      const body = new URLSearchParams({ nonce, ...params }).toString();
      const signature = buildKrakenSignature(path, nonce, body, this.opts.apiSecret);
      const res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'API-Key': this.opts.apiKey,
          'API-Sign': signature,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`Kraken POST ${path} failed (${res.status}): ${sanitizeUntrusted(text)}`);
      const parsed = JSON.parse(text) as { error?: string[]; result?: T };
      if (parsed.error?.length) {
        throw new Error(`Kraken error: ${sanitizeUntrusted(parsed.error.join('; '))}`);
      }
      return parsed.result as T;
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async balances(): Promise<BalanceRow[]> {
    const result = await this.privatePost<Record<string, string>>('/0/private/Balance');
    const rows: BalanceRow[] = [];
    for (const [rawAsset, rawAmount] of Object.entries(result ?? {})) {
      const amount = normalizeDecimal(rawAmount);
      if (compareDecimal(amount, '0') <= 0) continue;
      rows.push({
        venue: this.name,
        asset: normalizeKrakenAsset(rawAsset),
        available: amount,
        total: amount,
      });
    }
    return rows;
  }

  async orders(): Promise<OrderRow[]> {
    const result = await this.privatePost<{
      open?: Record<
        string,
        {
          status?: string;
          vol?: string;
          cl_ord_id?: string;
          descr?: { pair?: string; type?: string; price?: string };
        }
      >;
    }>('/0/private/OpenOrders');
    return Object.entries(result?.open ?? {}).map(([txid, o]) => ({
      venue: this.name,
      orderId: txid,
      clientOrderId: o.cl_ord_id,
      asset: o.descr?.pair ?? 'unknown',
      side: o.descr?.type ?? 'unknown',
      size: o.vol ?? '0',
      price: o.descr?.price,
      status: o.status ?? 'open',
    }));
  }

  private pairFor(trade: ResolvedTrade): string {
    const base = trade.asset === 'BTC' ? 'XBT' : trade.asset;
    return `${base}${trade.quoteAsset}`;
  }

  async quote(trade: ResolvedTrade): Promise<QuotePreview> {
    if (!['USD', 'USDC', 'USDT'].includes(trade.quoteAsset.toUpperCase())) {
      throw new Error(
        `Kraken spend caps require a USD-pegged quote currency (USD, USDC, or USDT); got "${trade.quoteAsset}".`,
      );
    }
    const pair = this.pairFor(trade);
    const ticker = await this.publicGet<Record<string, { c?: string[]; a?: string[]; b?: string[] }>>(
      `/0/public/Ticker?pair=${encodeURIComponent(pair)}`,
    );
    const entry = Object.values(ticker ?? {})[0];
    const isBuy = trade.side === 'buy' || trade.side === 'long';
    const rawPrice = trade.limitPrice ?? (isBuy ? entry?.a?.[0] : entry?.b?.[0]) ?? entry?.c?.[0];
    if (!rawPrice || compareDecimal(rawPrice, '0') <= 0) {
      throw new Error(`Kraken ticker unavailable for ${pair}.`);
    }
    const price = normalizeDecimal(rawPrice);
    const volume =
      trade.amountUnit === 'quote' ? divDecimal(trade.resolvedAmount, price, 8) : trade.resolvedAmount;
    const estimatedUsd =
      trade.amountUnit === 'quote' ? trade.resolvedAmount : mulDecimal(volume, price);
    // Validate-only preview against Kraken private API when credentials are configured
    if (this.configured()) {
      const useIocCap = isBuy && !trade.limitPrice;
      await this.privatePost('/0/private/AddOrder', {
        pair,
        type: isBuy ? 'buy' : 'sell',
        ordertype: trade.limitPrice || useIocCap ? 'limit' : 'market',
        volume,
        ...(trade.limitPrice ? { price: trade.limitPrice } : useIocCap ? { price, timeinforce: 'IOC' } : {}),
        validate: 'true',
      });
    }
    return {
      venue: this.name,
      mode: this.mode,
      side: trade.side,
      asset: trade.asset,
      quoteAsset: trade.quoteAsset,
      amountInput: trade.amountInput,
      resolvedAmount: volume,
      amountUnit: 'base',
      ...(trade.limitPrice ? { limitPrice: trade.limitPrice } : {}),
      estimatedPrice: price,
      estimatedUsd,
      estimatedOutput: isBuy ? volume : estimatedUsd,
      routeSummary: `Kraken ${pair} (${trade.limitPrice ? 'LIMIT' : isBuy ? 'LIMIT IOC (capped)' : 'MARKET'}, validated)`,
      rawPayload: { pair, volume, isBuy },
    };
  }

  async execute(trade: ResolvedTrade, preview: QuotePreview, idempotencyKey: string): Promise<OrderReceipt> {
    const pair = this.pairFor(trade);
    const isBuy = trade.side === 'buy' || trade.side === 'long';
    // Cap market buys as IOC limit orders at the approved preview price so fills cannot exceed budget/USD cap
    const useIocCap = isBuy && !trade.limitPrice;
    const res = await this.privatePost<{ txid?: string[]; descr?: { order?: string } }>('/0/private/AddOrder', {
      pair,
      type: isBuy ? 'buy' : 'sell',
      ordertype: trade.limitPrice || useIocCap ? 'limit' : 'market',
      volume: preview.resolvedAmount,
      ...(trade.limitPrice
        ? { price: trade.limitPrice }
        : useIocCap
          ? { price: preview.estimatedPrice, timeinforce: 'IOC' }
          : {}),
      cl_ord_id: idempotencyKey,
    });
    const txid = res.txid?.[0] ?? idempotencyKey;
    return {
      venue: this.name,
      orderId: txid,
      idempotencyKey,
      status: 'submitted',
      message: res.descr?.order ? sanitizeUntrusted(res.descr.order) : `Submitted Kraken order ${txid}`,
    };
  }

  async status(orderId: string, idempotencyKey: string): Promise<OrderReceipt> {
    let entry: [string, { status?: string; vol_exec?: string; price?: string }] | undefined;
    if (orderId) {
      const res = await this.privatePost<
        Record<string, { status?: string; vol_exec?: string; price?: string }>
      >('/0/private/QueryOrders', { txid: orderId });
      if (res?.[orderId]) entry = [orderId, res[orderId]!];
    } else {
      const open = await this.privatePost<{
        open?: Record<string, { status?: string; vol_exec?: string; price?: string; cl_ord_id?: string }>;
      }>('/0/private/OpenOrders');
      const matchOpen = Object.entries(open?.open ?? {}).find(([, o]) => o.cl_ord_id === idempotencyKey);
      if (matchOpen) {
        entry = matchOpen;
      } else {
        const closed = await this.privatePost<{
          closed?: Record<string, { status?: string; vol_exec?: string; price?: string; cl_ord_id?: string }>;
        }>('/0/private/ClosedOrders');
        entry = Object.entries(closed?.closed ?? {}).find(([, o]) => o.cl_ord_id === idempotencyKey);
      }
    }
    const resolvedId = entry?.[0] ?? (orderId || idempotencyKey);
    const o = entry?.[1];
    const st = (o?.status ?? 'unknown').toLowerCase();
    const mapped: OrderReceipt['status'] =
      st === 'closed'
        ? 'filled'
        : st === 'open' || st === 'pending'
          ? 'open'
          : st === 'canceled' || st === 'expired'
            ? 'canceled'
            : 'uncertain';
    return {
      venue: this.name,
      orderId: resolvedId,
      idempotencyKey,
      status: mapped,
      filledSize: o?.vol_exec,
      avgPrice: o?.price,
    };
  }

  async cancel(orderId: string): Promise<{ canceled: boolean; message: string }> {
    const res = await this.privatePost<{ count?: number }>('/0/private/CancelOrder', { txid: orderId });
    const ok = (res?.count ?? 0) > 0;
    return {
      canceled: ok,
      message: ok ? `Canceled Kraken order ${orderId}` : `Kraken order ${orderId} not canceled`,
    };
  }
}
