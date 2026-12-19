import { BusinessCalendar, CONSERVATIVE_ALL_DAYS, businessDaysBetween } from '../../domain/calendar';
import { DiffluentError } from '../../domain/errors';

/**
 * Exchange-rate selection and exact conversion for CASH PROJECTION (Swetha 2026-12-18, D).
 *
 *  - Baseline: the latest validated MARKET rate dated on or before the data date, no older than
 *    the configured maximum age (approved default 3 business days). Older = STALE; none = MISSING.
 *    Without a configured business-day calendar every day counts (never lenient), and the result
 *    says so.
 *  - Contracted rates apply where an event carries the contract reference.
 *  - Scenario / stress rates are scenario assumptions (never policy, never the baseline).
 *  - Every conversion keeps the original currency and amount, the rate, its date, type and source.
 *  - These are cash-projection conversions only; accounting valuations are a separate concern and
 *    nothing here writes back to the Business Twin.
 *  - Arithmetic is exact (BigInt rationals); the single rounding step is conservative: inflows
 *    round down, outflows round up, so conversion never flatters the cash position.
 */

/** ISO 4217 minor-unit exponents for supported currencies. Unknown currencies cannot be converted. */
export const CURRENCY_MINOR_UNITS: Readonly<Record<string, number>> = Object.freeze({
  INR: 2, USD: 2, EUR: 2, GBP: 2, AED: 2, SGD: 2, AUD: 2, CAD: 2, CHF: 2, CNY: 2, HKD: 2, SAR: 2, ZAR: 2, NZD: 2,
  SEK: 2, NOK: 2, DKK: 2, MYR: 2, THB: 2, IDR: 2, PHP: 2, QAR: 2, LKR: 2, BDT: 2, NPR: 2,
  JPY: 0, KRW: 0, VND: 0,
  KWD: 3, BHD: 3, OMR: 3, JOD: 3,
});

export interface FxRateInput {
  readonly baseCurrency: string;
  readonly quoteCurrency: string;
  /** Exact positive decimal string: 1 baseCurrency = rate quoteCurrency. */
  readonly rate: string;
  readonly rateDate: string;
  readonly rateType: 'MARKET' | 'CONTRACTED';
  readonly source: string;
  readonly contractRef?: string;
  readonly sourceRowRef?: string;
}

export interface FxPolicy {
  readonly maxAgeBusinessDays: number;
  /** Undefined = no calendar configured (every day counts as a business day). */
  readonly calendar?: BusinessCalendar;
  /** Scenario-only rates, e.g. { pair: 'USD/INR', rate: '85.10' }. */
  readonly scenarioRates?: readonly { readonly pair: string; readonly rate: string }[];
}

export type RateBasis = 'MARKET' | 'CONTRACTED' | 'SCENARIO' | 'IDENTITY';

export interface SelectedRate {
  readonly from: string;
  readonly to: string;
  /** Rate as stated (decimal string) and whether it is applied inverted (stated as to→from). */
  readonly rate: string;
  readonly inverted: boolean;
  readonly basis: RateBasis;
  readonly rateDate?: string;
  readonly source?: string;
  readonly contractRef?: string;
  readonly sourceRowRef?: string;
  readonly ageBusinessDays?: number;
  readonly calendarConfigured: boolean;
}

export type RateSelection =
  | { readonly ok: true; readonly rate: SelectedRate }
  | { readonly ok: false; readonly reason: 'MISSING' | 'STALE' | 'UNSUPPORTED_CURRENCY'; readonly message: string; readonly stale?: SelectedRate };

const DECIMAL = /^(\d{1,12})(?:\.(\d{1,12}))?$/;

/** Parses an exact positive decimal into numerator/denominator (BigInt). */
export function parseDecimal(value: string): { readonly num: bigint; readonly den: bigint } {
  const m = DECIMAL.exec(value);
  if (!m || !/[1-9]/.test(value)) throw new DiffluentError('VALIDATION_ERROR', `Invalid rate: ${value}`);
  const frac = m[2] ?? '';
  return { num: BigInt(m[1]! + frac), den: 10n ** BigInt(frac.length) };
}

function pairOf(from: string, to: string): string {
  return `${from}/${to}`;
}

/**
 * Chooses the rate to convert `from` → `to` for an event on or after `dataDate`.
 * Order: identity; scenario rate (if given); contracted rate for `contractRef`; latest MARKET rate.
 */
export function selectRate(
  rates: readonly FxRateInput[],
  from: string,
  to: string,
  dataDate: string,
  policy: FxPolicy,
  opts: { readonly contractRef?: string } = {},
): RateSelection {
  const calendarConfigured = policy.calendar !== undefined;
  if (from === to) return { ok: true, rate: { from, to, rate: '1', inverted: false, basis: 'IDENTITY', calendarConfigured } };
  if (CURRENCY_MINOR_UNITS[from] === undefined || CURRENCY_MINOR_UNITS[to] === undefined) {
    return { ok: false, reason: 'UNSUPPORTED_CURRENCY', message: `No minor-unit definition for ${CURRENCY_MINOR_UNITS[from] === undefined ? from : to}.` };
  }
  for (const s of policy.scenarioRates ?? []) {
    if (s.pair === pairOf(from, to) || s.pair === pairOf(to, from)) {
      parseDecimal(s.rate);
      return { ok: true, rate: { from, to, rate: s.rate, inverted: s.pair !== pairOf(from, to), basis: 'SCENARIO', source: 'scenario assumption', calendarConfigured } };
    }
  }
  const matches = (r: FxRateInput) => (r.baseCurrency === from && r.quoteCurrency === to) || (r.baseCurrency === to && r.quoteCurrency === from);
  const pick = (r: FxRateInput, age?: number): SelectedRate => ({
    from,
    to,
    rate: r.rate,
    inverted: r.baseCurrency !== from,
    basis: r.rateType,
    rateDate: r.rateDate,
    source: r.source,
    ...(r.contractRef ? { contractRef: r.contractRef } : {}),
    ...(r.sourceRowRef ? { sourceRowRef: r.sourceRowRef } : {}),
    ...(age !== undefined ? { ageBusinessDays: age } : {}),
    calendarConfigured,
  });
  if (opts.contractRef) {
    const contracted = rates.filter((r) => r.rateType === 'CONTRACTED' && r.contractRef === opts.contractRef && matches(r) && r.rateDate <= dataDate);
    contracted.sort((a, b) => b.rateDate.localeCompare(a.rateDate));
    if (contracted[0]) return { ok: true, rate: pick(contracted[0]) };
  }
  const market = rates.filter((r) => r.rateType === 'MARKET' && matches(r) && r.rateDate <= dataDate);
  // Latest date wins; on the same date a direct quote is preferred to an inverse one.
  market.sort((a, b) => b.rateDate.localeCompare(a.rateDate) || Number(a.baseCurrency !== from) - Number(b.baseCurrency !== from));
  const latest = market[0];
  if (!latest) return { ok: false, reason: 'MISSING', message: `No validated ${from}/${to} rate dated on or before ${dataDate}.` };
  const age = businessDaysBetween(latest.rateDate, dataDate, policy.calendar ?? CONSERVATIVE_ALL_DAYS);
  if (age > policy.maxAgeBusinessDays) {
    return {
      ok: false,
      reason: 'STALE',
      message: `The latest ${from}/${to} rate (${latest.rateDate}) is ${age} business day(s) old; the maximum is ${policy.maxAgeBusinessDays}${calendarConfigured ? '' : ' (no business-day calendar configured: every day counted)'}.`,
      stale: pick(latest, age),
    };
  }
  return { ok: true, rate: pick(latest, age) };
}

/**
 * Converts integer minor units exactly, rounding once and conservatively:
 * INFLOW rounds toward zero (down), OUTFLOW away from zero (up).
 */
export function convertMinor(amountMinor: number, rate: SelectedRate, direction: 'INFLOW' | 'OUTFLOW'): number {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new DiffluentError('VALIDATION_ERROR', 'amountMinor must be a non-negative safe integer.');
  if (rate.basis === 'IDENTITY') return amountMinor;
  const eFrom = CURRENCY_MINOR_UNITS[rate.from];
  const eTo = CURRENCY_MINOR_UNITS[rate.to];
  if (eFrom === undefined || eTo === undefined) throw new DiffluentError('VALIDATION_ERROR', `Unsupported currency ${rate.from} or ${rate.to}.`);
  const { num, den } = parseDecimal(rate.rate);
  // target = amount / 10^eFrom * (num/den or den/num) * 10^eTo
  let n = BigInt(amountMinor) * 10n ** BigInt(eTo);
  let d = 10n ** BigInt(eFrom);
  if (rate.inverted) {
    n *= den;
    d *= num;
  } else {
    n *= num;
    d *= den;
  }
  const q = n / d;
  const exact = q * d === n;
  const out = direction === 'OUTFLOW' && !exact ? q + 1n : q;
  if (out > BigInt(Number.MAX_SAFE_INTEGER)) throw new DiffluentError('VALIDATION_ERROR', 'Converted amount exceeds the safe integer range.');
  return Number(out);
}
