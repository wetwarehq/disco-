import { createSign, randomBytes } from 'node:crypto';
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

export interface CoinbaseAdapterOptions {
  apiKeyName?: string;
  apiPrivateKey?: string;
  portfolioId?: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export function buildCoinbaseJwt(
  apiKeyName: string,
  apiPrivateKeyPem: string,
  method: string,
  host: string,
  path: string,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const header = {
    alg: 'ES256',
    typ: 'JWT',
    kid: apiKeyName,
    nonce: randomBytes(16).toString('hex'),
  };
  const payload = {
    sub: apiKeyName,
    iss: 'cdp',
    nbf: nowSec,
    exp: nowSec + 120,
    uri: `${method.toUpperCase()} ${host}${path}`,
  };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
  const signer = createSign('SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign({ key: apiPrivateKeyPem.replace(/\\n/g, '\n'), dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${base64Url(sig)}`;
}

export class CoinbaseAdapter implements VenueAdapter {
  readonly name = 'coinbase' as const;
  readonly mode = 'invest' as const;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: CoinbaseAdapterOptions) {
    this.baseUrl = (opts.baseUrl ?? 'https://api.coinbase.com').replace(/\/+$/, '');
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  configured(): boolean {
    return Boolean(this.opts.apiKeyName && this.opts.apiPrivateKey);
  }

  private async request<T>(method: string, path: string, body?: Record<string, unknown>): Promise<T> {
    if (!this.opts.apiKeyName || !this.opts.apiPrivateKey) {
      throw new Error('Coinbase CDP credentials (COINBASE_API_KEY_NAME, COINBASE_API_PRIVATE_KEY) are not configured.');
    }
    const url = new URL(`${this.baseUrl}${path}`);
    const jwt = buildCoinbaseJwt(this.opts.apiKeyName, this.opts.apiPrivateKey, method, url.host, url.pathname);
    const res = await this.fetchFn(url, {
      method,
      headers: {
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Coinbase ${method} ${url.pathname} failed (${res.status}): ${sanitizeUntrusted(text)}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async balances(): Promise<BalanceRow[]> {
    const query = this.opts.portfolioId ? `?retail_portfolio_id=${encodeURIComponent(this.opts.portfolioId)}` : '';
    const data = await this.request<{
      accounts?: Array<{
        currency?: string;
        available_balance?: { value?: string };
        hold?: { value?: string };
      }>;
    }>('GET', `/api/v3/brokerage/accounts${query}`);
    const rows: BalanceRow[] = [];
    for (const acc of data.accounts ?? []) {
      const asset = (acc.currency ?? '').toUpperCase();
      const avail = normalizeDecimal(acc.available_balance?.value ?? '0');
      const hold = normalizeDecimal(acc.hold?.value ?? '0');
      if (!asset || (compareDecimal(avail, '0') === 0 && compareDecimal(hold, '0') === 0)) continue;
      rows.push({
        venue: this.name,
        asset,
        available: avail,
        total: normalizeDecimal(String(Number(avail) + Number(hold))),
      });
    }
    return rows;
  }

  async orders(): Promise<OrderRow[]> {
    const query = this.opts.portfolioId
      ? `?order_status=OPEN&retail_portfolio_id=${encodeURIComponent(this.opts.portfolioId)}`
      : '?order_status=OPEN';
    const data = await this.request<{
      orders?: Array<{
        order_id?: string;
        client_order_id?: string;
        product_id?: string;
        side?: string;
        status?: string;
        created_time?: string;
        order_configuration?: Record<string, Record<string, string>>;
      }>;
    }>('GET', `/api/v3/brokerage/orders/historical/batch${query}`);
    return (data.orders ?? []).map((o) => {
      const cfg = Object.values(o.order_configuration ?? {})[0] ?? {};
      return {
        venue: this.name,
        orderId: o.order_id ?? 'unknown',
        clientOrderId: o.client_order_id,
        asset: o.product_id ?? 'unknown',
        side: (o.side ?? '').toLowerCase(),
        size: cfg.base_size ?? cfg.quote_size ?? '0',
        price: cfg.limit_price,
        status: (o.status ?? 'unknown').toLowerCase(),
        createdAt: o.created_time,
      };
    });
  }

  private orderConfiguration(trade: ResolvedTrade): Record<string, unknown> {
    if (trade.limitPrice) {
      const baseSize =
        trade.amountUnit === 'quote'
          ? divDecimal(trade.resolvedAmount, trade.limitPrice, 8)
          : trade.resolvedAmount;
      return {
        limit_limit_gtc: {
          base_size: baseSize,
          limit_price: trade.limitPrice,
        },
      };
    }
    if (trade.side === 'buy' && trade.amountUnit === 'quote') {
      return { market_market_ioc: { quote_size: trade.resolvedAmount } };
    }
    return { market_market_ioc: { base_size: trade.resolvedAmount } };
  }

  async quote(trade: ResolvedTrade): Promise<QuotePreview> {
    if (!['USD', 'USDC', 'USDT'].includes(trade.quoteAsset.toUpperCase())) {
      throw new Error(
        `Coinbase spend caps require a USD-pegged quote currency (USD, USDC, or USDT); got "${trade.quoteAsset}".`,
      );
    }
    const productId = `${trade.asset}-${trade.quoteAsset}`;
    const product = await this.request<{ price?: string }>('GET', `/api/v3/brokerage/products/${encodeURIComponent(productId)}`);
    const price = normalizeDecimal(trade.limitPrice ?? product.price ?? '0');
    if (compareDecimal(price, '0') <= 0) {
      throw new Error(`Coinbase returned invalid price for ${productId}`);
    }
    const side = trade.side === 'sell' || trade.side === 'close' ? 'SELL' : 'BUY';
    const previewBody: Record<string, unknown> = {
      product_id: productId,
      side,
      order_configuration: this.orderConfiguration(trade),
      ...(this.opts.portfolioId ? { retail_portfolio_id: this.opts.portfolioId } : {}),
    };
    const preview = await this.request<{
      order_total?: string;
      commission_total?: string;
      base_size?: string;
      quote_size?: string;
      errs?: string[];
    }>('POST', '/api/v3/brokerage/orders/preview', previewBody);
    if (preview.errs?.length) {
      throw new Error(`Coinbase preview rejected: ${sanitizeUntrusted(preview.errs.join('; '))}`);
    }
    const estimatedUsd =
      preview.order_total && compareDecimal(preview.order_total, '0') > 0
        ? normalizeDecimal(preview.order_total)
        : trade.amountUnit === 'quote'
          ? trade.resolvedAmount
          : mulDecimal(trade.resolvedAmount, price);
    const estimatedOutput =
      side === 'BUY'
        ? preview.base_size ?? (trade.amountUnit === 'quote' ? divDecimal(trade.resolvedAmount, price) : trade.resolvedAmount)
        : preview.quote_size ?? mulDecimal(trade.resolvedAmount, price);
    return {
      venue: this.name,
      mode: this.mode,
      side: trade.side,
      asset: trade.asset,
      quoteAsset: trade.quoteAsset,
      amountInput: trade.amountInput,
      resolvedAmount: trade.resolvedAmount,
      amountUnit: trade.amountUnit,
      ...(trade.limitPrice ? { limitPrice: trade.limitPrice } : {}),
      estimatedPrice: price,
      estimatedUsd,
      estimatedFeeUsd: preview.commission_total ? normalizeDecimal(preview.commission_total) : undefined,
      estimatedOutput: normalizeDecimal(estimatedOutput),
      routeSummary: `Coinbase Advanced Trade ${productId} (${trade.limitPrice ? 'LIMIT GTC' : 'MARKET IOC'})`,
    };
  }

  async execute(trade: ResolvedTrade, _preview: QuotePreview, idempotencyKey: string): Promise<OrderReceipt> {
    const productId = `${trade.asset}-${trade.quoteAsset}`;
    const side = trade.side === 'sell' || trade.side === 'close' ? 'SELL' : 'BUY';
    const body: Record<string, unknown> = {
      client_order_id: idempotencyKey,
      product_id: productId,
      side,
      order_configuration: this.orderConfiguration(trade),
      ...(this.opts.portfolioId ? { retail_portfolio_id: this.opts.portfolioId } : {}),
    };
    const res = await this.request<{
      success?: boolean;
      order_id?: string;
      success_response?: { order_id?: string; client_order_id?: string };
      error_response?: { error?: string; message?: string };
    }>('POST', '/api/v3/brokerage/orders', body);
    if (res.success === false || res.error_response) {
      const msg = res.error_response?.message ?? res.error_response?.error ?? 'Order rejected';
      return {
        venue: this.name,
        orderId: res.order_id ?? idempotencyKey,
        idempotencyKey,
        status: 'rejected',
        message: sanitizeUntrusted(msg),
      };
    }
    const orderId = res.success_response?.order_id ?? res.order_id ?? idempotencyKey;
    return {
      venue: this.name,
      orderId,
      idempotencyKey,
      status: 'submitted',
      message: `Submitted ${side} ${productId}`,
    };
  }

  async status(orderId: string, idempotencyKey: string): Promise<OrderReceipt> {
    let order:
      | { order_id?: string; status?: string; filled_size?: string; average_filled_price?: string }
      | undefined;
    if (orderId) {
      const res = await this.request<{
        order?: { order_id?: string; status?: string; filled_size?: string; average_filled_price?: string };
      }>('GET', `/api/v3/brokerage/orders/historical/${encodeURIComponent(orderId)}`);
      order = res.order;
    } else {
      const res = await this.request<{
        orders?: Array<{
          order_id?: string;
          client_order_id?: string;
          status?: string;
          filled_size?: string;
          average_filled_price?: string;
        }>;
      }>('GET', `/api/v3/brokerage/orders/historical/batch?limit=50`);
      order = (res.orders ?? []).find((o) => o.client_order_id === idempotencyKey);
    }
    const raw = (order?.status ?? 'UNKNOWN').toUpperCase();
    const mapped: OrderReceipt['status'] =
      raw === 'FILLED'
        ? 'filled'
        : raw === 'OPEN' || raw === 'PENDING'
          ? 'open'
          : raw === 'CANCELLED' || raw === 'EXPIRED'
            ? 'canceled'
            : raw === 'FAILED'
              ? 'rejected'
              : 'uncertain';
    return {
      venue: this.name,
      orderId: order?.order_id ?? (orderId || idempotencyKey),
      idempotencyKey,
      status: mapped,
      filledSize: order?.filled_size,
      avgPrice: order?.average_filled_price,
    };
  }

  async cancel(orderId: string): Promise<{ canceled: boolean; message: string }> {
    const res = await this.request<{ results?: Array<{ success?: boolean; failure_reason?: string }> }>(
      'POST',
      '/api/v3/brokerage/orders/batch_cancel',
      { order_ids: [orderId] },
    );
    const first = res.results?.[0];
    return {
      canceled: Boolean(first?.success),
      message: first?.success ? `Canceled Coinbase order ${orderId}` : sanitizeUntrusted(first?.failure_reason ?? 'Cancel failed'),
    };
  }
}
