export type InvestMode = 'invest' | 'flip';
export type InvestVenue = 'coinbase' | 'rainbow' | 'hyperliquid';
export type FlipVenue = 'kraken' | 'phantom';
export type VenueName = InvestVenue | FlipVenue;

export const INVEST_VENUES: readonly InvestVenue[] = ['coinbase', 'rainbow', 'hyperliquid'] as const;
export const FLIP_VENUES: readonly FlipVenue[] = ['kraken', 'phantom'] as const;
export const ALL_VENUES: readonly VenueName[] = [...INVEST_VENUES, ...FLIP_VENUES] as const;

export const VENUES_BY_MODE: Readonly<Record<InvestMode, readonly VenueName[]>> = {
  invest: INVEST_VENUES,
  flip: FLIP_VENUES,
};

export type TradeSide = 'buy' | 'sell' | 'swap' | 'long' | 'short' | 'close';

export type AmountSpec =
  | { kind: 'fixed'; value: string }
  | { kind: 'percent'; percent: string };

export type ApprovalStatus =
  | 'pending'
  | 'executing'
  | 'completed'
  | 'rejected'
  | 'expired'
  | 'failed'
  | 'uncertain';

export interface BalanceRow {
  venue: VenueName;
  asset: string;
  available: string;
  total: string;
  usdValue?: string;
}

export interface PositionRow {
  venue: VenueName;
  asset: string;
  side: 'long' | 'short';
  size: string;
  entryPrice?: string;
  markPrice?: string;
  unrealizedPnlUsd?: string;
  leverage?: string;
}

export interface OrderRow {
  venue: VenueName;
  orderId: string;
  clientOrderId?: string;
  asset: string;
  side: string;
  size: string;
  price?: string;
  status: string;
  createdAt?: string;
}

export interface TradeRequest {
  mode: InvestMode;
  venue: VenueName;
  side: TradeSide;
  asset: string;
  quoteAsset: string;
  amount: string;
  limitPrice?: string;
  slippageBps?: number;
}

export interface ResolvedTrade {
  mode: InvestMode;
  venue: VenueName;
  side: TradeSide;
  asset: string;
  quoteAsset: string;
  amountInput: string;
  amountSpec: AmountSpec;
  resolvedAmount: string;
  amountUnit: 'base' | 'quote';
  limitPrice?: string;
  slippageBps?: number;
}

export interface QuotePreview {
  venue: VenueName;
  mode: InvestMode;
  side: TradeSide;
  asset: string;
  quoteAsset: string;
  amountInput: string;
  resolvedAmount: string;
  amountUnit: 'base' | 'quote';
  limitPrice?: string;
  estimatedPrice: string;
  estimatedUsd: string;
  estimatedFeeUsd?: string;
  estimatedOutput?: string;
  routeSummary?: string;
  approvalUrl?: string;
  expiresAt?: number;
  rawPayload?: Record<string, unknown>;
}

export interface OrderReceipt {
  venue: VenueName;
  orderId: string;
  idempotencyKey: string;
  status: 'submitted' | 'filled' | 'open' | 'canceled' | 'rejected' | 'uncertain';
  filledSize?: string;
  avgPrice?: string;
  txHash?: string;
  explorerUrl?: string;
  message?: string;
}

export interface ApprovalRecord {
  id: string;
  idempotencyKey: string;
  mode: InvestMode;
  venue: VenueName;
  side: TradeSide;
  asset: string;
  quoteAsset: string;
  amountInput: string;
  resolvedAmount: string;
  estimatedUsd: string;
  preview: QuotePreview;
  previewHash: string;
  userId: string;
  channelId: string;
  status: ApprovalStatus;
  externalId: string | null;
  receipt: OrderReceipt | null;
  error: string | null;
  createdAt: number;
  expiresAt: number;
  updatedAt: number;
}

export interface InvestPolicyConfig {
  allowedUsers: string[];
  enabledVenues?: VenueName[];
  maxTradeUsd: string;
  maxDailyUsd: string;
  approvalTtlMs: number;
}

export interface VenueAdapter {
  readonly name: VenueName;
  readonly mode: InvestMode;
  configured(): boolean;
  balances(): Promise<BalanceRow[]>;
  positions?(): Promise<PositionRow[]>;
  orders?(): Promise<OrderRow[]>;
  quote(trade: ResolvedTrade): Promise<QuotePreview>;
  execute(trade: ResolvedTrade, preview: QuotePreview, idempotencyKey: string): Promise<OrderReceipt>;
  status(orderId: string, idempotencyKey: string): Promise<OrderReceipt>;
  cancel?(orderId: string): Promise<{ canceled: boolean; message: string }>;
}
