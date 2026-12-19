import { DiffluentError } from './errors';

/**
 * Exact decimal quantities as strings (Mandatory safeguard: never binary float for quantities or
 * money). Values are non-negative inputs with at most 6 fractional digits; differences may be
 * negative. Arithmetic is BigInt over a common scale; output is canonical (no trailing zeros).
 */
const QTY = /^(\d{1,15})(?:\.(\d{1,6}))?$/;
const SIGNED = /^(-?)(\d{1,16})(?:\.(\d{1,6}))?$/;
const SCALE = 6;
const FACTOR = 10n ** BigInt(SCALE);

/** Accepts a decimal string or a safe non-negative integer number; returns the canonical string. */
export function toDecimalQty(value: unknown, field: string): string {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new DiffluentError('VALIDATION_ERROR', `${field} must be a non-negative exact decimal (as text) or a whole number.`);
    return String(value);
  }
  if (typeof value !== 'string' || !QTY.test(value.trim())) {
    throw new DiffluentError('VALIDATION_ERROR', `${field} must be a non-negative exact decimal with at most 6 decimal places.`);
  }
  return fromScaled(toScaled(value.trim()));
}

function toScaled(v: string): bigint {
  const m = SIGNED.exec(v);
  if (!m) throw new DiffluentError('VALIDATION_ERROR', `Invalid decimal: ${v}`);
  const frac = (m[3] ?? '').padEnd(SCALE, '0');
  const n = BigInt(m[2]!) * FACTOR + BigInt(frac);
  return m[1] === '-' ? -n : n;
}

function fromScaled(n: bigint): string {
  const neg = n < 0n;
  const a = neg ? -n : n;
  const whole = a / FACTOR;
  const frac = (a % FACTOR).toString().padStart(SCALE, '0').replace(/0+$/, '');
  return `${neg && a !== 0n ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

export function addDecimal(a: string, b: string): string {
  return fromScaled(toScaled(a) + toScaled(b));
}

export function subtractDecimal(a: string, b: string): string {
  return fromScaled(toScaled(a) - toScaled(b));
}

export function compareDecimal(a: string, b: string): number {
  const d = toScaled(a) - toScaled(b);
  return d === 0n ? 0 : d < 0n ? -1 : 1;
}

export function isPositiveDecimal(a: string): boolean {
  return toScaled(a) > 0n;
}
