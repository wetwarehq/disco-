import { createHash } from 'node:crypto';
import { addDecimal, applyPercent, compareDecimal, formatUsd, parseAmountSpec, parsePositiveDecimal } from './decimal.js';
import {
  ALL_VENUES,
  VENUES_BY_MODE,
  type InvestMode,
  type InvestPolicyConfig,
  type QuotePreview,
  type ResolvedTrade,
  type TradeRequest,
  type VenueName,
} from './types.js';

export const DEFAULT_MAX_TRADE_USD = '50';
export const DEFAULT_MAX_DAILY_USD = '50';
export const DEFAULT_APPROVAL_TTL_MS = 2 * 60 * 1000;

export class InvestPolicyError extends Error {
  constructor(
    readonly code:
      | 'unauthorized'
      | 'paused'
      | 'invalid_venue'
      | 'venue_disabled'
      | 'temp_mode'
      | 'spend_limit'
      | 'invalid_amount'
      | 'insufficient_balance',
    message: string,
  ) {
    super(message);
    this.name = 'InvestPolicyError';
  }
}

export function isVenueName(value: string): value is VenueName {
  return (ALL_VENUES as readonly string[]).includes(value);
}

/**
 * Assimilated from coinbase/agents (WET-133):
 * - Explicit venue binding per mode; never silently fall back to another venue.
 * - Fail-closed user authorization.
 * - Per-trade and rolling 24h spend caps enforced on host; never split/reroute on refusal.
 * - Untrusted external data sanitization.
 */
export function assertAuthorizedUser(userId: string, config: InvestPolicyConfig): void {
  if (config.allowedUsers.length === 0) {
    throw new InvestPolicyError(
      'unauthorized',
      'Trading writes are disabled: configure integrations.invest.allowedUsers in fleet.json.',
    );
  }
  if (!config.allowedUsers.includes(userId)) {
    throw new InvestPolicyError('unauthorized', 'You are not authorized to execute trades.');
  }
}

export function assertVenueForMode(mode: InvestMode, venue: VenueName, config: InvestPolicyConfig): void {
  const valid = VENUES_BY_MODE[mode];
  if (!valid.includes(venue)) {
    throw new InvestPolicyError(
      'invalid_venue',
      `Venue "${venue}" is not valid for /${mode}. Allowed venues: ${valid.join(', ')}.`,
    );
  }
  if (config.enabledVenues && !config.enabledVenues.includes(venue)) {
    throw new InvestPolicyError('venue_disabled', `Venue "${venue}" is disabled in fleet.json.`);
  }
}

export function assertNotPaused(paused: boolean): void {
  if (paused) {
    throw new InvestPolicyError(
      'paused',
      'Trading is paused. Run `/invest resume` (or `/flip resume`) before submitting writes.',
    );
  }
}

export function assertWithinSpendLimits(
  estimatedUsd: string,
  spent24hUsd: string,
  config: InvestPolicyConfig,
): void {
  const tradeUsd = parsePositiveDecimal(estimatedUsd, 'estimated USD');
  if (compareDecimal(tradeUsd, config.maxTradeUsd) > 0) {
    throw new InvestPolicyError(
      'spend_limit',
      `Order ${formatUsd(tradeUsd)} exceeds per-trade cap ${formatUsd(config.maxTradeUsd)}. Do not split orders to bypass limits.`,
    );
  }
  const projected24h = addDecimal(spent24hUsd, tradeUsd);
  if (compareDecimal(projected24h, config.maxDailyUsd) > 0) {
    throw new InvestPolicyError(
      'spend_limit',
      `Order ${formatUsd(tradeUsd)} would push 24h spend to ${formatUsd(projected24h)}, exceeding daily cap ${formatUsd(config.maxDailyUsd)}.`,
    );
  }
}

export function resolveTradeAmount(
  req: TradeRequest,
  availableBalance: string | undefined,
  amountUnit: 'base' | 'quote',
): ResolvedTrade {
  let amountSpec;
  try {
    amountSpec = parseAmountSpec(req.amount);
  } catch (error) {
    throw new InvestPolicyError('invalid_amount', error instanceof Error ? error.message : 'Invalid amount');
  }
  let limitPrice: string | undefined;
  if (req.limitPrice !== undefined && req.limitPrice.trim() !== '') {
    try {
      limitPrice = parsePositiveDecimal(req.limitPrice, 'limit price');
    } catch (error) {
      throw new InvestPolicyError('invalid_amount', error instanceof Error ? error.message : 'Invalid limit price');
    }
  }
  let resolvedAmount: string;
  if (amountSpec.kind === 'fixed') {
    resolvedAmount = amountSpec.value;
  } else {
    if (!availableBalance || compareDecimal(availableBalance, '0') <= 0) {
      const unitLabel = amountUnit === 'base' ? req.asset : req.quoteAsset;
      throw new InvestPolicyError(
        'insufficient_balance',
        `Cannot compute ${amountSpec.percent}% on ${req.venue}: available ${unitLabel} balance is 0.`,
      );
    }
    resolvedAmount = applyPercent(availableBalance, amountSpec.percent);
    if (compareDecimal(resolvedAmount, '0') <= 0) {
      throw new InvestPolicyError(
        'insufficient_balance',
        `${amountSpec.percent}% of available balance (${availableBalance}) rounds to 0.`,
      );
    }
  }
  return {
    mode: req.mode,
    venue: req.venue,
    side: req.side,
    asset: req.asset.trim().toUpperCase(),
    quoteAsset: req.quoteAsset.trim().toUpperCase(),
    amountInput: req.amount.trim(),
    amountSpec,
    resolvedAmount,
    amountUnit,
    ...(limitPrice ? { limitPrice } : {}),
    ...(req.slippageBps !== undefined ? { slippageBps: req.slippageBps } : {}),
  };
}

export function previewHash(preview: QuotePreview): string {
  const canonical = JSON.stringify({
    venue: preview.venue,
    mode: preview.mode,
    side: preview.side,
    asset: preview.asset,
    quoteAsset: preview.quoteAsset,
    resolvedAmount: preview.resolvedAmount,
    amountUnit: preview.amountUnit,
    limitPrice: preview.limitPrice ?? null,
    estimatedPrice: preview.estimatedPrice,
    estimatedUsd: preview.estimatedUsd,
    estimatedFeeUsd: preview.estimatedFeeUsd ?? null,
    estimatedOutput: preview.estimatedOutput ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function sanitizeUntrusted(text: string, maxLen = 280): string {
  return text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}
