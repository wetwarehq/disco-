import type { AmountSpec } from './types.js';

const POSITIVE_DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/;
const SCALE = 8;
const SCALE_FACTOR = 10n ** BigInt(SCALE);

export function parsePositiveDecimal(raw: string, label = 'amount'): string {
  const trimmed = raw.trim();
  if (!POSITIVE_DECIMAL.test(trimmed)) {
    throw new Error(`Invalid ${label}: "${trimmed}" must be a positive decimal number.`);
  }
  if (toScaled(trimmed) <= 0n) {
    throw new Error(`Invalid ${label}: "${trimmed}" must be greater than zero.`);
  }
  return normalizeDecimal(trimmed);
}

export function parseAmountSpec(raw: string): AmountSpec {
  const trimmed = raw.trim();
  if (trimmed.endsWith('%')) {
    const inner = trimmed.slice(0, -1).trim();
    const percent = parsePositiveDecimal(inner, 'percentage');
    if (compareDecimal(percent, '100') > 0) {
      throw new Error(`Invalid percentage: "${trimmed}" cannot exceed 100%.`);
    }
    return { kind: 'percent', percent };
  }
  return { kind: 'fixed', value: parsePositiveDecimal(trimmed, 'amount') };
}

export function normalizeDecimal(value: string): string {
  const trimmed = value.trim();
  const neg = trimmed.startsWith('-');
  const unsigned = neg ? trimmed.slice(1) : trimmed;
  const [intPart = '0', fracPart = ''] = unsigned.split('.');
  const cleanInt = intPart.replace(/^0+(?=\d)/, '') || '0';
  const cleanFrac = fracPart.replace(/0+$/, '');
  const joined = cleanFrac ? `${cleanInt}.${cleanFrac}` : cleanInt;
  if (joined === '0') return '0';
  return neg ? `-${joined}` : joined;
}

export function toScaled(value: string, scale = SCALE): bigint {
  const trimmed = value.trim();
  const neg = trimmed.startsWith('-');
  const unsigned = neg ? trimmed.slice(1) : trimmed;
  if (!/^\d+(?:\.\d+)?$/.test(unsigned)) {
    throw new Error(`Invalid decimal "${value}"`);
  }
  const [intPart = '0', fracPart = ''] = unsigned.split('.');
  const padded = (fracPart + '0'.repeat(scale)).slice(0, scale);
  const combined = BigInt(intPart) * 10n ** BigInt(scale) + BigInt(padded || '0');
  return neg ? -combined : combined;
}

export function fromScaled(value: bigint, scale = SCALE): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const factor = 10n ** BigInt(scale);
  const intPart = abs / factor;
  const fracPart = (abs % factor).toString().padStart(scale, '0').replace(/0+$/, '');
  const joined = fracPart ? `${intPart}.${fracPart}` : `${intPart}`;
  if (joined === '0') return '0';
  return neg ? `-${joined}` : joined;
}

export function compareDecimal(a: string, b: string): -1 | 0 | 1 {
  const sa = toScaled(a);
  const sb = toScaled(b);
  if (sa < sb) return -1;
  if (sa > sb) return 1;
  return 0;
}

export function addDecimal(a: string, b: string): string {
  return fromScaled(toScaled(a) + toScaled(b));
}

export function mulDecimal(a: string, b: string, scale = SCALE): string {
  const product = toScaled(a, scale) * toScaled(b, scale);
  const factor = 10n ** BigInt(scale);
  return fromScaled(product / factor, scale);
}

export function divDecimal(a: string, b: string, scale = SCALE): string {
  const denom = toScaled(b, scale);
  if (denom === 0n) throw new Error('Division by zero');
  const factor = 10n ** BigInt(scale);
  return fromScaled((toScaled(a, scale) * factor) / denom, scale);
}

/** Exact floor computation of `balance * percent / 100`. */
export function applyPercent(balance: string, percent: string, scale = SCALE): string {
  const bal = toScaled(balance, scale);
  const pct = toScaled(percent, scale);
  const factor = 10n ** BigInt(scale);
  const result = (bal * pct) / (100n * factor);
  return fromScaled(result, scale);
}

export function formatUsd(value: string): string {
  const scaled = toScaled(value, 2);
  const neg = scaled < 0n;
  const abs = neg ? -scaled : scaled;
  const whole = abs / 100n;
  const cents = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}$${whole}.${cents}`;
}

export { SCALE_FACTOR };
