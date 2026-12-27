import { parseAmountSpec } from './decimal.js';
import type { AmountSpec, InvestMode, TradeRequest, TradeSide, VenueName } from './types.js';

const USD_PEGGED = new Set(['USD', 'USDC', 'USDT']);
const ASSET_TOKEN = /^[A-Za-z][A-Za-z0-9._-]{0,15}$/;
const AMOUNT_TOKEN = /^\$?(?:0|[1-9]\d*(?:,\d{3})*|\d+)(?:\.\d{1,18})?\$?%?$/;

export interface FromTo {
  from: string;
  to: string;
  amount?: string;
  side?: TradeSide;
  venue?: VenueName;
}

export interface ParsedFromTo {
  from: string;
  to: string;
  amount: string;
  amountSpec: AmountSpec;
  side: TradeSide;
  asset: string;
  quote: string;
}

function cleanAsset(raw: string, label: string): string {
  const stripped = raw.trim().replace(/^\$+/, '').replace(/\$+$/, '').toUpperCase();
  if (!stripped || !ASSET_TOKEN.test(stripped)) {
    throw new Error(`Invalid ${label} currency: "${raw.trim()}". Use a ticker like USDC, USD, BTC, ETH, or SOL.`);
  }
  return stripped;
}

function cleanAmount(raw: string): string {
  const trimmed = raw.trim();
  const isPercent = trimmed.endsWith('%');
  const withoutPct = isPercent ? trimmed.slice(0, -1).trim() : trimmed;
  const withoutDollar = withoutPct.replace(/^\$+/, '').replace(/\$+$/, '').replace(/,/g, '');
  return isPercent ? `${withoutDollar}%` : withoutDollar;
}

/**
 * Parse a `from` token such as `$25`, `$25 USDC`, `25 USDC`, `50% SOL`, `USDC 25`, or `SOL 100%`.
 */
export function parseFrom(raw: string, explicitAmount?: string): { amount: string; from: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('`from` cannot be empty. Examples: "$25 USDC", "50% SOL", "$20".');
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);

  if (parts.length === 1) {
    const only = parts[0]!;
    if (AMOUNT_TOKEN.test(only)) {
      const cleaned = cleanAmount(only);
      parseAmountSpec(cleaned);
      return { amount: cleaned, from: 'USDC' };
    }
    const from = cleanAsset(only, 'from');
    if (!explicitAmount?.trim()) {
      throw new Error(`\`from\` "${trimmed}" needs an amount (e.g. "25 ${from}" or "50% ${from}").`);
    }
    const cleaned = cleanAmount(explicitAmount);
    parseAmountSpec(cleaned);
    return { amount: cleaned, from };
  }

  if (parts.length === 2) {
    const [first, second] = parts as [string, string];
    if (AMOUNT_TOKEN.test(first)) {
      const cleaned = cleanAmount(first);
      parseAmountSpec(cleaned);
      return { amount: cleaned, from: cleanAsset(second, 'from') };
    }
    if (AMOUNT_TOKEN.test(second)) {
      const cleaned = cleanAmount(second);
      parseAmountSpec(cleaned);
      return { amount: cleaned, from: cleanAsset(first, 'from') };
    }
  }

  throw new Error(
    `Could not parse \`from\` "${trimmed}". Use "<amount> <ASSET>" (e.g. "$25 USDC", "50% SOL", or "$25").`,
  );
}

/**
 * Parse `$[ from:, to: ]` into a normalized `{ from, to, amount, side, asset, quote }`.
 */
export function parseFromTo(input: FromTo): ParsedFromTo {
  if (input.venue === 'hyperliquid' && input.side === 'swap') {
    throw new Error('Hyperliquid supports perpetual orders (buy, sell, long, short, close), not spot swaps.');
  }
  const { amount, from } = parseFrom(input.from, input.amount);
  const to = cleanAsset(input.to, 'to');
  if (from === to) {
    throw new Error(`\`from\` and \`to\` cannot be the same currency (${from}).`);
  }
  const amountSpec = parseAmountSpec(amount);
  const fromIsUsd = USD_PEGGED.has(from);
  const toIsUsd = USD_PEGGED.has(to);

  let side: TradeSide;
  let asset: string;
  let quote: string;

  if (fromIsUsd && !toIsUsd) {
    if (input.side && input.side !== 'buy' && input.side !== 'long' && input.side !== 'swap') {
      throw new Error(
        `Conflicting side "${input.side}" for ${from} -> ${to} (spending ${from} for ${to} is a buy/long/swap).`,
      );
    }
    side = input.side === 'long' ? 'long' : 'buy';
    asset = to;
    quote = from;
  } else if (!fromIsUsd && toIsUsd) {
    if (
      input.side &&
      input.side !== 'sell' &&
      input.side !== 'short' &&
      input.side !== 'close' &&
      input.side !== 'swap'
    ) {
      throw new Error(
        `Conflicting side "${input.side}" for ${from} -> ${to} (spending ${from} for ${to} is a sell/short/close/swap).`,
      );
    }
    side = input.side && input.side !== 'swap' ? input.side : 'sell';
    asset = from;
    quote = to;
  } else if (fromIsUsd && toIsUsd) {
    if (from === 'USD') {
      // e.g. $25 USD -> USDC buys USDC on the USDC/USD market
      if (input.side && input.side !== 'buy' && input.side !== 'swap') {
        throw new Error(`Conflicting side "${input.side}" for ${from} -> ${to} (use buy or omit side).`);
      }
      side = 'buy';
      asset = to;
      quote = from;
    } else {
      // e.g. $25 USDC -> USD sells USDC on the USDC/USD market
      if (input.side && input.side !== 'sell' && input.side !== 'swap') {
        throw new Error(`Conflicting side "${input.side}" for ${from} -> ${to} (use sell or omit side).`);
      }
      side = 'sell';
      asset = from;
      quote = to;
    }
  } else {
    if (input.side && input.side !== 'swap' && input.side !== 'sell') {
      throw new Error(`Conflicting side "${input.side}" for ${from} -> ${to} (use swap or omit side).`);
    }
    side = input.side ?? 'swap';
    asset = from;
    quote = to;
  }

  return { from, to, amount, amountSpec, side, asset, quote };
}

/** Transform simplified `$[ from:, to: ]` input directly into Discord/service `TradeRequest` args. */
export function toDiscordArgs(
  input: FromTo & { mode: InvestMode; venue: VenueName; limitPrice?: string },
): TradeRequest {
  const parsed = parseFromTo(input);
  return {
    mode: input.mode,
    venue: input.venue,
    side: parsed.side,
    asset: parsed.asset,
    quoteAsset: parsed.quote,
    amount: parsed.amount,
    ...(input.limitPrice ? { limitPrice: input.limitPrice } : {}),
  };
}

/** Parse a single-line `from -> to` expression (e.g. `$25 USDC -> ETH`, `50% SOL -> USDC`). */
export function parseTradeExpression(expr: string, venue?: VenueName): ParsedFromTo {
  const normalized = expr.trim().replace(/^from\s+/i, '');
  const arrowMatch = normalized.match(/^(.+?)\s*(?:->|=>|→|\bto\b)\s*(.+)$/i);
  if (!arrowMatch) {
    throw new Error(
      `Could not parse "${expr.trim()}". Use "from -> to" syntax (e.g. "$25 USDC -> ETH" or "50% SOL -> USDC").`,
    );
  }
  return parseFromTo({ from: arrowMatch[1]!, to: arrowMatch[2]!, venue });
}

/** Format a `from -> to` route for Discord cards. */
export function formatFromTo(from: string, to: string, amount: string): string {
  const prefix = USD_PEGGED.has(from.toUpperCase()) && !amount.endsWith('%') ? '$' : '';
  return `${prefix}${amount} ${from.toUpperCase()} -> ${to.toUpperCase()}`;
}

/** Derive `{ from, to }` assets from a trade's `(side, asset, quote)`. */
export function tradeToFromTo(side: TradeSide, asset: string, quote: string): { from: string; to: string } {
  if (side === 'buy' || side === 'long') {
    return { from: quote.toUpperCase(), to: asset.toUpperCase() };
  }
  return { from: asset.toUpperCase(), to: quote.toUpperCase() };
}
