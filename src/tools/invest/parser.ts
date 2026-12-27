import { parseAmountSpec } from './decimal.js';
import type { AmountSpec, InvestMode, TradeSide, VenueName } from './types.js';

const USD_PEGGED = new Set(['USD', 'USDC', 'USDT']);
const ASSET_TOKEN = /^[A-Za-z][A-Za-z0-9._-]{0,15}$/;
const AMOUNT_TOKEN = /^\$?(?:0|[1-9]\d*(?:,\d{3})*|\d+)(?:\.\d{1,18})?\$?%?$/;

export interface ParsedFromTo {
  fromAsset: string;
  toAsset: string;
  amount: string;
  amountSpec: AmountSpec;
  side: TradeSide;
  asset: string;
  quoteAsset: string;
  rawFrom: string;
  rawTo: string;
}

function cleanAssetSymbol(raw: string, label: string): string {
  const stripped = raw.trim().replace(/^\$+/, '').replace(/\$+$/, '').toUpperCase();
  if (!stripped || !ASSET_TOKEN.test(stripped)) {
    throw new Error(`Invalid ${label} currency: "${raw.trim()}". Use a ticker like USDC, USD, BTC, ETH, or SOL.`);
  }
  return stripped;
}

function cleanAmountToken(raw: string): string {
  const trimmed = raw.trim();
  const isPercent = trimmed.endsWith('%');
  const withoutPct = isPercent ? trimmed.slice(0, -1).trim() : trimmed;
  const withoutDollar = withoutPct.replace(/^\$+/, '').replace(/\$+$/, '').replace(/,/g, '');
  return isPercent ? `${withoutDollar}%` : withoutDollar;
}

/**
 * Parse a `FROM$` token such as `$25`, `$25 USDC`, `25 USDC`, `50% SOL`, `USDC 25`, or `SOL 100%`.
 * Returns `{ amount?, asset }` where `amount` may be omitted if supplied separately.
 */
export function parseFromSide(rawFrom: string, explicitAmount?: string): { amount: string; asset: string } {
  const trimmed = rawFrom.trim();
  if (!trimmed) {
    throw new Error('FROM$ cannot be empty. Examples: "$25 USDC", "50% SOL", "$20".');
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);

  if (parts.length === 1) {
    const only = parts[0]!;
    if (AMOUNT_TOKEN.test(only)) {
      const cleaned = cleanAmountToken(only);
      parseAmountSpec(cleaned);
      // Bare `$25` or `25` defaults to USDC; bare `50%` requires an explicit asset or defaults to USDC
      return { amount: cleaned, asset: 'USDC' };
    }
    const asset = cleanAssetSymbol(only, 'FROM$');
    if (!explicitAmount?.trim()) {
      throw new Error(`FROM$ "${trimmed}" needs an amount (e.g. "25 ${asset}" or "50% ${asset}").`);
    }
    const cleaned = cleanAmountToken(explicitAmount);
    parseAmountSpec(cleaned);
    return { amount: cleaned, asset };
  }

  if (parts.length === 2) {
    const [first, second] = parts as [string, string];
    if (AMOUNT_TOKEN.test(first)) {
      const cleaned = cleanAmountToken(first);
      parseAmountSpec(cleaned);
      return { amount: cleaned, asset: cleanAssetSymbol(second, 'FROM$') };
    }
    if (AMOUNT_TOKEN.test(second)) {
      const cleaned = cleanAmountToken(second);
      parseAmountSpec(cleaned);
      return { amount: cleaned, asset: cleanAssetSymbol(first, 'FROM$') };
    }
  }

  throw new Error(
    `Could not parse FROM$ "${trimmed}". Use "<amount> <ASSET>" (e.g. "$25 USDC", "50% SOL", or "$25").`,
  );
}

/**
 * Parse a `FROM$` / `TO$` pair into a normalized trade intent (`side`, `asset`, `quoteAsset`, `amount`).
 */
export function parseFromTo(params: {
  from: string;
  to: string;
  amount?: string;
  side?: TradeSide;
  mode?: InvestMode;
  venue?: VenueName;
}): ParsedFromTo {
  if (params.venue === 'hyperliquid' && params.side === 'swap') {
    throw new Error('Hyperliquid supports perpetual orders (buy, sell, long, short, close), not spot swaps.');
  }
  const { amount, asset: fromAsset } = parseFromSide(params.from, params.amount);
  const toAsset = cleanAssetSymbol(params.to, 'TO$');
  if (fromAsset === toAsset) {
    throw new Error(`FROM$ and TO$ cannot be the same currency (${fromAsset}).`);
  }
  const amountSpec = parseAmountSpec(amount);
  const fromIsUsd = USD_PEGGED.has(fromAsset);
  const toIsUsd = USD_PEGGED.has(toAsset);

  let side: TradeSide;
  let asset: string;
  let quoteAsset: string;

  if (fromIsUsd && !toIsUsd) {
    // e.g. FROM $25 USDC -> TO ETH  ==>  BUY ETH with USDC (accept explicit swap as buy)
    if (params.side && params.side !== 'buy' && params.side !== 'long' && params.side !== 'swap') {
      throw new Error(
        `Conflicting side "${params.side}" for FROM$ ${fromAsset} -> TO$ ${toAsset} (spending ${fromAsset} for ${toAsset} is a buy/long/swap).`,
      );
    }
    side = params.side === 'long' ? 'long' : 'buy';
    asset = toAsset;
    quoteAsset = fromAsset;
  } else if (!fromIsUsd && toIsUsd) {
    // e.g. FROM 50% SOL -> TO USDC  ==>  SELL SOL for USDC (accept explicit swap as sell)
    if (
      params.side &&
      params.side !== 'sell' &&
      params.side !== 'short' &&
      params.side !== 'close' &&
      params.side !== 'swap'
    ) {
      throw new Error(
        `Conflicting side "${params.side}" for FROM$ ${fromAsset} -> TO$ ${toAsset} (spending ${fromAsset} for ${toAsset} is a sell/short/close/swap).`,
      );
    }
    side = params.side && params.side !== 'swap' ? params.side : 'sell';
    asset = fromAsset;
    quoteAsset = toAsset;
  } else if (fromIsUsd && toIsUsd) {
    // Stablecoin/USD-to-USD conversion (e.g. $25 USDT -> USD) sells fromAsset for toAsset
    if (params.side && params.side !== 'sell' && params.side !== 'swap') {
      throw new Error(
        `Conflicting side "${params.side}" for FROM$ ${fromAsset} -> TO$ ${toAsset} (use sell or omit side).`,
      );
    }
    side = 'sell';
    asset = fromAsset;
    quoteAsset = toAsset;
  } else {
    // Crypto-to-crypto swap (e.g. 50% ETH -> SOL)
    if (params.side && params.side !== 'swap' && params.side !== 'sell') {
      throw new Error(
        `Conflicting side "${params.side}" for FROM$ ${fromAsset} -> TO$ ${toAsset} (use swap or omit side).`,
      );
    }
    side = params.side ?? 'swap';
    asset = fromAsset;
    quoteAsset = toAsset;
  }

  return {
    fromAsset,
    toAsset,
    amount,
    amountSpec,
    side,
    asset,
    quoteAsset,
    rawFrom: params.from.trim(),
    rawTo: params.to.trim(),
  };
}

/**
 * Parse a single-line `FROM$ -> TO$` trade expression such as:
 * - `$25 USDC -> ETH`
 * - `50% SOL -> USDC`
 * - `$20 -> BTC`
 * - `FROM $25 USDC TO ETH`
 */
export function parseTradeExpression(expr: string, mode?: InvestMode): ParsedFromTo {
  const normalized = expr.trim().replace(/^from\s+/i, '');
  const arrowMatch = normalized.match(/^(.+?)\s*(?:->|=>|→|\bto\b)\s*(.+)$/i);
  if (!arrowMatch) {
    throw new Error(
      `Could not parse "${expr.trim()}". Use "FROM$ -> TO$" syntax (e.g. "$25 USDC -> ETH" or "50% SOL -> USDC").`,
    );
  }
  return parseFromTo({ from: arrowMatch[1]!, to: arrowMatch[2]!, mode });
}

/** Format a parsed `FROM$ -> TO$` pair for Discord cards and buttons. */
export function formatFromTo(fromAsset: string, toAsset: string, amount: string): string {
  const prefix = USD_PEGGED.has(fromAsset.toUpperCase()) && !amount.endsWith('%') ? '$' : '';
  return `${prefix}${amount} ${fromAsset.toUpperCase()} -> ${toAsset.toUpperCase()}`;
}

/** Derive `FROM$` and `TO$` assets from an existing trade's `(side, asset, quoteAsset)`. */
export function tradeToFromTo(side: TradeSide, asset: string, quoteAsset: string): { fromAsset: string; toAsset: string } {
  if (side === 'buy' || side === 'long') {
    return { fromAsset: quoteAsset.toUpperCase(), toAsset: asset.toUpperCase() };
  }
  return { fromAsset: asset.toUpperCase(), toAsset: quoteAsset.toUpperCase() };
}
