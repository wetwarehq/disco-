import { createHash } from 'node:crypto';
import { compareDecimal, divDecimal, mulDecimal, normalizeDecimal } from '../decimal.js';
import { sanitizeUntrusted } from '../policy.js';
import { evmAddressFromPrivateKey, keccak256, signEvmDigest } from '../wallet.js';
import type {
  BalanceRow,
  OrderReceipt,
  OrderRow,
  PositionRow,
  QuotePreview,
  ResolvedTrade,
  VenueAdapter,
} from '../types.js';

export interface HyperliquidAdapterOptions {
  apiWalletPrivateKey?: string;
  accountAddress?: string;
  baseUrl?: string;
  isTestnet?: boolean;
  fetchFn?: typeof fetch;
}

function cloidFromIdempotency(idempotencyKey: string): string {
  return `0x${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32)}`;
}

// EIP-712 Phantom Agent digest for Hyperliquid L1 actions
const EIP712_DOMAIN_TYPEHASH = keccak256(
  Buffer.from('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
);
const AGENT_TYPEHASH = keccak256(Buffer.from('Agent(string source,bytes32 connectionId)'));
const EXCHANGE_NAME_HASH = keccak256(Buffer.from('Exchange'));
const VERSION_HASH = keccak256(Buffer.from('1'));

function encodeUint256(value: bigint): Buffer {
  return Buffer.from(value.toString(16).padStart(64, '0'), 'hex');
}

function hyperliquidDomainSeparator(): Buffer {
  return keccak256(
    Buffer.concat([
      EIP712_DOMAIN_TYPEHASH,
      EXCHANGE_NAME_HASH,
      VERSION_HASH,
      encodeUint256(1337n),
      Buffer.alloc(32), // address(0)
    ]),
  );
}

/** Minimal canonical MessagePack encoder for Hyperliquid L1 action hashing. */
export function encodeMsgpack(value: unknown): Buffer {
  if (value === null || value === undefined) return Buffer.from([0xc0]);
  if (typeof value === 'boolean') return Buffer.from([value ? 0xc3 : 0xc2]);
  if (typeof value === 'number') {
    if (Number.isInteger(value)) {
      if (value >= 0 && value <= 0x7f) return Buffer.from([value]);
      if (value < 0 && value >= -32) return Buffer.from([value & 0xff]);
      if (value >= 0 && value <= 0xff) return Buffer.from([0xcc, value]);
      if (value >= 0 && value <= 0xffff) {
        const b = Buffer.alloc(3);
        b[0] = 0xcd;
        b.writeUInt16BE(value, 1);
        return b;
      }
      if (value >= 0 && value <= 0xffffffff) {
        const b = Buffer.alloc(5);
        b[0] = 0xce;
        b.writeUInt32BE(value, 1);
        return b;
      }
      const b = Buffer.alloc(9);
      b[0] = value >= 0 ? 0xcf : 0xd3;
      if (value >= 0) b.writeBigUInt64BE(BigInt(value), 1);
      else b.writeBigInt64BE(BigInt(value), 1);
      return b;
    }
    const b = Buffer.alloc(9);
    b[0] = 0xcb;
    b.writeDoubleBE(value, 1);
    return b;
  }
  if (typeof value === 'string') {
    const utf8 = Buffer.from(value, 'utf8');
    if (utf8.length <= 31) return Buffer.concat([Buffer.from([0xa0 | utf8.length]), utf8]);
    if (utf8.length <= 0xff) return Buffer.concat([Buffer.from([0xd9, utf8.length]), utf8]);
    const h = Buffer.alloc(3);
    h[0] = 0xda;
    h.writeUInt16BE(utf8.length, 1);
    return Buffer.concat([h, utf8]);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => encodeMsgpack(item));
    const header =
      value.length <= 15
        ? Buffer.from([0x90 | value.length])
        : (() => {
            const h = Buffer.alloc(3);
            h[0] = 0xdc;
            h.writeUInt16BE(value.length, 1);
            return h;
          })();
    return Buffer.concat([header, ...items]);
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    const header =
      entries.length <= 15
        ? Buffer.from([0x80 | entries.length])
        : (() => {
            const h = Buffer.alloc(3);
            h[0] = 0xde;
            h.writeUInt16BE(entries.length, 1);
            return h;
          })();
    const parts: Buffer[] = [header];
    for (const [k, v] of entries) {
      parts.push(encodeMsgpack(k), encodeMsgpack(v));
    }
    return Buffer.concat(parts);
  }
  throw new Error(`Unsupported MessagePack value type: ${typeof value}`);
}

export function signHyperliquidAction(
  action: Record<string, unknown>,
  nonce: number,
  privateKeyHex: string,
  isTestnet = false,
): { r: string; s: string; v: 27 | 28 } {
  const nonceBuf = Buffer.alloc(8);
  nonceBuf.writeBigUInt64BE(BigInt(nonce));
  const actionHash = keccak256(
    Buffer.concat([encodeMsgpack(action), nonceBuf, Buffer.from([0x00])]),
  );
  const sourceHash = keccak256(Buffer.from(isTestnet ? 'b' : 'a'));
  const structHash = keccak256(Buffer.concat([AGENT_TYPEHASH, sourceHash, actionHash]));
  const digest = keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), hyperliquidDomainSeparator(), structHash]));
  const sig = signEvmDigest(digest, privateKeyHex);
  return { r: sig.r, s: sig.s, v: sig.v };
}

export class HyperliquidAdapter implements VenueAdapter {
  readonly name = 'hyperliquid' as const;
  readonly mode = 'invest' as const;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly isTestnet: boolean;

  constructor(private readonly opts: HyperliquidAdapterOptions) {
    this.isTestnet = Boolean(opts.isTestnet);
    this.baseUrl = (
      opts.baseUrl ?? (this.isTestnet ? 'https://api.hyperliquid-testnet.xyz' : 'https://api.hyperliquid.xyz')
    ).replace(/\/+$/, '');
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  configured(): boolean {
    return Boolean(this.opts.apiWalletPrivateKey && this.accountAddress());
  }

  private accountAddress(): string | null {
    if (this.opts.accountAddress) return this.opts.accountAddress;
    if (this.opts.apiWalletPrivateKey) return evmAddressFromPrivateKey(this.opts.apiWalletPrivateKey);
    return null;
  }

  private async info<T>(payload: Record<string, unknown>): Promise<T> {
    const res = await this.fetchFn(`${this.baseUrl}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Hyperliquid /info failed (${res.status}): ${sanitizeUntrusted(text)}`);
    }
    return JSON.parse(text) as T;
  }

  private async exchange<T>(action: Record<string, unknown>): Promise<T> {
    if (!this.opts.apiWalletPrivateKey) {
      throw new Error('Hyperliquid signing key (HYPERLIQUID_API_WALLET_PRIVATE_KEY or DISCO_WALLET_EVM_KEY) is not configured.');
    }
    const nonce = Date.now();
    const signature = signHyperliquidAction(action, nonce, this.opts.apiWalletPrivateKey, this.isTestnet);
    const res = await this.fetchFn(`${this.baseUrl}/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, nonce, signature }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Hyperliquid /exchange failed (${res.status}): ${sanitizeUntrusted(text)}`);
    }
    return JSON.parse(text) as T;
  }

  async balances(): Promise<BalanceRow[]> {
    const user = this.accountAddress();
    if (!user) throw new Error('Hyperliquid account address is not configured.');
    const state = await this.info<{
      marginSummary?: { accountValue?: string };
      withdrawable?: string;
    }>({ type: 'clearinghouseState', user });
    const rows: BalanceRow[] = [];
    const withdrawable = normalizeDecimal(state.withdrawable ?? '0');
    const total = normalizeDecimal(state.marginSummary?.accountValue ?? withdrawable);
    if (compareDecimal(total, '0') > 0 || compareDecimal(withdrawable, '0') > 0) {
      rows.push({
        venue: this.name,
        asset: 'USDC',
        available: withdrawable,
        total,
        usdValue: total,
      });
    }
    return rows;
  }

  async positions(): Promise<PositionRow[]> {
    const user = this.accountAddress();
    if (!user) throw new Error('Hyperliquid account address is not configured.');
    const state = await this.info<{
      assetPositions?: Array<{
        position?: {
          coin?: string;
          szi?: string;
          entryPx?: string;
          unrealizedPnl?: string;
          leverage?: { value?: number };
        };
      }>;
    }>({ type: 'clearinghouseState', user });
    const out: PositionRow[] = [];
    for (const item of state.assetPositions ?? []) {
      const p = item.position;
      if (!p?.coin || !p.szi || compareDecimal(p.szi, '0') === 0) continue;
      const isShort = p.szi.startsWith('-');
      out.push({
        venue: this.name,
        asset: p.coin.toUpperCase(),
        side: isShort ? 'short' : 'long',
        size: isShort ? p.szi.slice(1) : p.szi,
        entryPrice: p.entryPx,
        unrealizedPnlUsd: p.unrealizedPnl,
        leverage: p.leverage?.value ? `${p.leverage.value}x` : undefined,
      });
    }
    return out;
  }

  async orders(): Promise<OrderRow[]> {
    const user = this.accountAddress();
    if (!user) throw new Error('Hyperliquid account address is not configured.');
    const open = await this.info<
      Array<{
        oid?: number;
        cloid?: string;
        coin?: string;
        side?: string;
        sz?: string;
        limitPx?: string;
      }>
    >({ type: 'openOrders', user });
    return open.map((o) => ({
      venue: this.name,
      orderId: String(o.oid ?? 'unknown'),
      clientOrderId: o.cloid,
      asset: (o.coin ?? 'unknown').toUpperCase(),
      side: o.side === 'B' ? 'buy' : 'sell',
      size: o.sz ?? '0',
      price: o.limitPx,
      status: 'open',
    }));
  }

  private async resolveAssetIndexAndMid(asset: string): Promise<{ index: number; mid: string }> {
    const [meta, mids] = await Promise.all([
      this.info<{ universe?: Array<{ name: string }> }>({ type: 'meta' }),
      this.info<Record<string, string>>({ type: 'allMids' }),
    ]);
    const index = (meta.universe ?? []).findIndex((u) => u.name.toUpperCase() === asset.toUpperCase());
    if (index < 0) throw new Error(`Hyperliquid asset "${asset}" not found in perp universe.`);
    const mid = mids[asset.toUpperCase()] ?? mids[meta.universe![index]!.name];
    if (!mid || compareDecimal(mid, '0') <= 0) {
      throw new Error(`Hyperliquid mid price unavailable for ${asset}.`);
    }
    return { index, mid: normalizeDecimal(mid) };
  }

  async quote(trade: ResolvedTrade): Promise<QuotePreview> {
    const { index, mid } = await this.resolveAssetIndexAndMid(trade.asset);
    const price = trade.limitPrice ?? mid;
    const isBuy = trade.side === 'buy' || trade.side === 'long';
    const baseSize =
      trade.amountUnit === 'quote' ? divDecimal(trade.resolvedAmount, price, 6) : trade.resolvedAmount;
    const estimatedUsd =
      trade.amountUnit === 'quote' ? trade.resolvedAmount : mulDecimal(baseSize, price);
    return {
      venue: this.name,
      mode: this.mode,
      side: trade.side,
      asset: trade.asset,
      quoteAsset: 'USDC',
      amountInput: trade.amountInput,
      resolvedAmount: baseSize,
      amountUnit: 'base',
      ...(trade.limitPrice ? { limitPrice: trade.limitPrice } : {}),
      estimatedPrice: price,
      estimatedUsd,
      estimatedOutput: isBuy ? baseSize : estimatedUsd,
      routeSummary: `Hyperliquid Perp #${index} ${trade.asset}-USDC (${trade.limitPrice ? 'LIMIT GTC' : 'IOC'})`,
      rawPayload: { assetIndex: index, isBuy, baseSize, price },
    };
  }

  async execute(trade: ResolvedTrade, preview: QuotePreview, idempotencyKey: string): Promise<OrderReceipt> {
    // Safety guard (coinbase/agents + Hyperliquid): verify signing wallet role if using a separate agent key
    if (this.opts.apiWalletPrivateKey && this.opts.accountAddress) {
      const signerAddr = evmAddressFromPrivateKey(this.opts.apiWalletPrivateKey);
      if (signerAddr.toLowerCase() !== this.opts.accountAddress.toLowerCase()) {
        const role = await this.info<{ role?: string }>({ type: 'userRole', user: signerAddr });
        if (role.role && role.role !== 'agent' && role.role !== 'user') {
          throw new Error(`Hyperliquid signing key ${signerAddr} has invalid role "${role.role}".`);
        }
      }
    }
    const raw = preview.rawPayload ?? {};
    const assetIndex = typeof raw.assetIndex === 'number' ? raw.assetIndex : (await this.resolveAssetIndexAndMid(trade.asset)).index;
    const isBuy = trade.side === 'buy' || trade.side === 'long';
    const cloid = cloidFromIdempotency(idempotencyKey);
    const action = {
      type: 'order',
      orders: [
        {
          a: assetIndex,
          b: isBuy,
          p: preview.estimatedPrice,
          s: preview.resolvedAmount,
          r: trade.side === 'close',
          t: { limit: { tif: trade.limitPrice ? 'Gtc' : 'Ioc' } },
          c: cloid,
        },
      ],
      grouping: 'na',
    };
    const res = await this.exchange<{
      status?: string;
      response?: {
        data?: {
          statuses?: Array<{
            resting?: { oid?: number };
            filled?: { oid?: number; totalSz?: string; avgPx?: string };
            error?: string;
          }>;
        };
      };
    }>(action);
    const first = res.response?.data?.statuses?.[0];
    if (first?.error || res.status !== 'ok') {
      return {
        venue: this.name,
        orderId: cloid,
        idempotencyKey,
        status: 'rejected',
        message: sanitizeUntrusted(first?.error ?? `Hyperliquid status: ${res.status ?? 'error'}`),
      };
    }
    if (first?.filled) {
      return {
        venue: this.name,
        orderId: String(first.filled.oid ?? cloid),
        idempotencyKey,
        status: 'filled',
        filledSize: first.filled.totalSz,
        avgPrice: first.filled.avgPx,
      };
    }
    return {
      venue: this.name,
      orderId: String(first?.resting?.oid ?? cloid),
      idempotencyKey,
      status: 'open',
      message: `Resting on Hyperliquid (${trade.asset})`,
    };
  }

  async status(orderId: string, idempotencyKey: string): Promise<OrderReceipt> {
    const user = this.accountAddress();
    if (!user) throw new Error('Hyperliquid account address is not configured.');
    const oid = /^\d+$/.test(orderId) ? Number(orderId) : cloidFromIdempotency(idempotencyKey);
    const res = await this.info<{
      status?: string;
      order?: { status?: string; order?: { sz?: string; origSz?: string; limitPx?: string } };
    }>({
      type: 'orderStatus',
      user,
      oid,
    });
    const st = (res.order?.status ?? res.status ?? 'unknown').toLowerCase();
    const mapped: OrderReceipt['status'] =
      st === 'filled' ? 'filled' : st === 'open' ? 'open' : st.includes('cancel') ? 'canceled' : 'uncertain';
    const ord = res.order?.order;
    let filledSize: string | undefined;
    if (mapped === 'filled') {
      filledSize = ord?.origSz ?? ord?.sz;
    } else if (ord?.origSz && ord?.sz) {
      // Hyperliquid `sz` is remaining size; filled = origSz - sz
      const diff = Number(ord.origSz) - Number(ord.sz);
      if (Number.isFinite(diff) && diff > 0) filledSize = normalizeDecimal(diff.toFixed(8));
    }
    return {
      venue: this.name,
      orderId,
      idempotencyKey,
      status: mapped,
      filledSize,
      avgPrice: ord?.limitPx,
    };
  }

  async cancel(orderId: string): Promise<{ canceled: boolean; message: string }> {
    const orders = await this.orders();
    const match = orders.find((o) => o.orderId === orderId);
    if (!match) return { canceled: false, message: `Open order ${orderId} not found on Hyperliquid.` };
    const { index } = await this.resolveAssetIndexAndMid(match.asset);
    const res = await this.exchange<{ status?: string }>({
      type: 'cancel',
      cancels: [{ a: index, o: Number(orderId) }],
    });
    return {
      canceled: res.status === 'ok',
      message: res.status === 'ok' ? `Canceled Hyperliquid order ${orderId}` : 'Hyperliquid cancel failed',
    };
  }
}
