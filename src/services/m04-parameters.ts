import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { RANKING_CRITERIA } from '../engines/repair/m12-repair';
import { FORECAST_FLOOR_WEEKS, FORECAST_MIN_TEST_WEEKS, FORECAST_MIN_TRAINING_WEEKS } from '../engines/forecast/m10-forecasting';
import { StoreWrite, TenantScopedStore } from '../repositories/interfaces';
import { assertNonEmptyString } from '../validation/validators';

/**
 * M04 — Configurable parameter registry (V0.3.1, item 10: "instead of hardcoding it should be dynamic").
 *
 * Part of M04 (Policy Editor). It holds the configurable PARAMETERS that the engines read:
 * time windows, policy modes and ranking preferences. It does not duplicate M04 thresholds
 * (PolicyService: cash buffer, stock floor, …) or M15 approval limits (AuthorityLimitService),
 * which are already configurable, versioned and dual-controlled in their own modules.
 *
 * Rules:
 *  - Defaults are the APPROVED values only (with the decision they come from). A parameter with
 *    no approved value has NO default; resolving it returns NOT_CONFIGURED, and an engine that
 *    needs it reports it as missing instead of assuming a number.
 *  - Bounds are methodological minimums or technical safeguards; each is labelled with its source.
 *  - A change is proposed by a BUSINESS_RULE_OWNER and approved by a different BUSINESS_RULE_OWNER.
 *    Every change is versioned with an immutable history event.
 *  - Values are scoped: organisation, location, SKU, or location + SKU. The most specific
 *    active setting wins.
 *  - Scenario assumptions (M06) are separate: `resolveForScenario` applies them to one analysis
 *    only, flagged as scenario assumptions, and validated against the same bounds. They never
 *    change policy.
 *  - On approval, the change is recorded in the Decision Passport of every unexecuted decision,
 *    and each one is reported as needing revalidation.
 */

/** BUSINESS_DAYS needs the configured business-day calendar (`calendar.businessDays`) to be used. */
export type DurationUnit = 'DAYS' | 'WEEKS' | 'MONTHS' | 'BUSINESS_DAYS';
export interface Duration {
  readonly amount: number;
  readonly unit: DurationUnit;
}

export type ParameterValue =
  | { readonly kind: 'DURATION'; readonly duration: Duration }
  | { readonly kind: 'ENUM'; readonly value: string }
  | { readonly kind: 'ORDERED_LIST'; readonly values: readonly string[] }
  /** Integer minor units as a decimal string (no binary float), with an explicit ISO 4217 currency. */
  | { readonly kind: 'MONEY'; readonly amountMinor: string; readonly currency: string }
  /** Business-day calendar: weekday numbers that are not business days (0 = Sunday) and holiday dates. */
  | { readonly kind: 'CALENDAR'; readonly weekendDays: readonly number[]; readonly holidays: readonly string[] };

export type ParameterKind = ParameterValue['kind'];
/**
 * SOURCE: one data source (a batch's `sourceId`), e.g. a D05 or D06 feed.
 * COUNTERPARTY: one supplier or customer, written `SUPPLIER.<id>` or `CUSTOMER.<id>`.
 */
export type ParameterScopeLevel =
  | 'ORG'
  | 'LOCATION'
  | 'SKU'
  | 'LOCATION_SKU'
  | 'SOURCE'
  | 'COUNTERPARTY'
  | 'CURRENCY'
  | 'JURISDICTION';

export interface ParameterScope {
  readonly locationId?: string;
  readonly sku?: string;
  readonly sourceId?: string;
  readonly counterpartyId?: string;
  readonly currency?: string;
  readonly jurisdiction?: string;
}

export type BoundSource = 'APPROVED_MINIMUM' | 'TECHNICAL_SAFEGUARD';

export interface DurationBound {
  readonly days: number;
  readonly source: BoundSource;
  readonly note: string;
}

export interface ParameterDefinition {
  readonly key: string;
  readonly label: string;
  readonly kind: ParameterKind;
  readonly modules: readonly string[];
  readonly scopeLevels: readonly ParameterScopeLevel[];
  /** The approved default, or undefined when no value has been approved. */
  readonly approvedDefault?: ParameterValue;
  /** Where the default comes from (decision reference), or why there is none. */
  readonly defaultSource: string;
  /** What an engine does when the parameter is unset and has no default. */
  readonly whenUnset: 'NOT_CONFIGURED' | 'ALL_ELIGIBLE_HISTORY';
  readonly allowedUnits?: readonly DurationUnit[];
  readonly minimum?: DurationBound;
  readonly maximum?: DurationBound;
  readonly enumValues?: readonly string[];
  /** ORDERED_LIST: the value must be a permutation of these items. */
  readonly listItems?: readonly string[];
  /**
   * Whether an approved change requires revalidation of the unexecuted decisions it affects
   * (Swetha 2026-12-18: "affected" decisions, matched on the setting's scope), or of none
   * (settings that do not change any decision's analysis, such as governance mode).
   */
  readonly revalidation: 'SCOPE_MATCH' | 'NONE';
}

const weeks = (n: number): ParameterValue => ({ kind: 'DURATION', duration: { amount: n, unit: 'WEEKS' } });


/**
 * The parameter catalogue. Adding a parameter here makes it configurable; nothing here approves
 * a business value that Swetha has not approved.
 */
export const PARAMETER_CATALOGUE: readonly ParameterDefinition[] = Object.freeze([
  {
    key: 'cash.horizon',
    label: 'Cash projection horizon',
    kind: 'DURATION',
    modules: ['M02', 'M07'],
    scopeLevels: ['ORG'],
    approvedDefault: { kind: 'DURATION', duration: { amount: 90, unit: 'DAYS' } },
    defaultSource: 'V0.3 Q1 (90 days from the data date)',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    allowedUnits: ['DAYS', 'WEEKS', 'MONTHS'],
    minimum: { days: 1, source: 'TECHNICAL_SAFEGUARD', note: 'A horizon must cover at least one day.' },
  },
  {
    key: 'forecast.minimumHistory',
    label: 'Minimum usable weekly history for a statistical forecast',
    kind: 'DURATION',
    modules: ['M10'],
    scopeLevels: ['ORG', 'LOCATION', 'SKU', 'LOCATION_SKU'],
    approvedDefault: weeks(FORECAST_FLOOR_WEEKS),
    defaultSource: 'V0.3 Q6 and V0.3.1 C3 (26-week minimum kept)',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    allowedUnits: ['WEEKS'],
    minimum: { days: FORECAST_FLOOR_WEEKS * 7, source: 'APPROVED_MINIMUM', note: 'Approved 26-week floor; it may be raised, never lowered.' },
  },
  {
    key: 'forecast.testWindow',
    label: 'Forecast test window (most recent weeks held out)',
    kind: 'DURATION',
    modules: ['M10'],
    scopeLevels: ['ORG', 'LOCATION', 'SKU', 'LOCATION_SKU'],
    approvedDefault: weeks(6),
    defaultSource: 'V0.3.1 C3 (most recent 6 weeks)',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    allowedUnits: ['WEEKS'],
    minimum: { days: FORECAST_MIN_TEST_WEEKS * 7, source: 'TECHNICAL_SAFEGUARD', note: 'Statistical safeguard accepted by the technical owner (DEC-007): at least 4 out-of-sample weeks.' },
  },
  {
    key: 'forecast.trainingWindow',
    label: 'Forecast training window (weeks before the test window)',
    kind: 'DURATION',
    modules: ['M10'],
    scopeLevels: ['ORG', 'LOCATION', 'SKU', 'LOCATION_SKU'],
    defaultSource: 'V0.3.1 C3: when unset, all eligible history before the test window is used',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'ALL_ELIGIBLE_HISTORY',
    allowedUnits: ['WEEKS'],
    minimum: { days: FORECAST_MIN_TRAINING_WEEKS * 7, source: 'TECHNICAL_SAFEGUARD', note: 'Statistical safeguard accepted by the technical owner (DEC-007): 26-week floor minus the 6-week test window.' },
  },
  {
    key: 'stock.planningHorizon',
    label: 'Planning horizon for required customer demand',
    kind: 'DURATION',
    modules: ['M08', 'M11', 'M12'],
    scopeLevels: ['ORG', 'LOCATION', 'SKU', 'LOCATION_SKU'],
    defaultSource: 'No approved value (V0.3.1 C4 makes it configurable without a default)',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    allowedUnits: ['DAYS', 'WEEKS', 'MONTHS'],
    minimum: { days: 1, source: 'TECHNICAL_SAFEGUARD', note: 'A horizon must cover at least one day.' },
  },
  {
    key: 'stock.safetyStockPolicy',
    label: 'Safety-stock breach treatment',
    kind: 'ENUM',
    modules: ['M08', 'M11', 'M13'],
    scopeLevels: ['ORG', 'LOCATION', 'SKU', 'LOCATION_SKU'],
    // DEC-007 (decision 6): no universal default. Each organisation configures its own policy
    // (C5: SOFT was approved for the demo organisation only, which configures it explicitly).
    defaultSource: 'No default: organisation-specific configuration required (V0.3.1 C5, DEC-007)',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    enumValues: ['HARD', 'SOFT'],
  },
  {
    key: 'demand.d06ConfirmationMapping',
    label: 'How D06 sales-demand rows without an explicit confirmationStatus are classified',
    kind: 'ENUM',
    modules: ['M03', 'M08', 'M11'],
    // Swetha 2026-12-18: confirmation is established per source by an approved source-level rule.
    scopeLevels: ['SOURCE'],
    // DEC-007 (decision 5): rows are never assumed to be confirmed orders. Without an approved
    // mapping, a row without explicit confirmation is UNKNOWN (uncertain demand).
    defaultSource: 'No default: an approved data-mapping rule is required (DEC-007)',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    enumValues: ['ROWS_ARE_CONFIRMED_ORDERS', 'ROWS_ARE_UNCONFIRMED'],
  },
  {
    key: 'repair.rankingOrder',
    label: 'Repair ranking order (after mandatory feasibility; ID tie-break is always last)',
    kind: 'ORDERED_LIST',
    modules: ['M12'],
    scopeLevels: ['ORG'],
    approvedDefault: { kind: 'ORDERED_LIST', values: [...RANKING_CRITERIA] },
    defaultSource: 'V0.3.1 C6',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    listItems: [...RANKING_CRITERIA],
  },
  {
    key: 'reservation.validity',
    label: 'Reservation validity period',
    kind: 'DURATION',
    modules: ['M16'],
    scopeLevels: ['ORG'],
    defaultSource: 'No approved value',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    allowedUnits: ['DAYS', 'WEEKS', 'MONTHS'],
    minimum: { days: 1, source: 'TECHNICAL_SAFEGUARD', note: 'At least one day.' },
  },
  {
    key: 'data.freshnessThreshold',
    label: 'Maximum age of source data before it is stale',
    kind: 'DURATION',
    modules: ['M02', 'M03'],
    scopeLevels: ['ORG'],
    defaultSource: 'No approved value',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    allowedUnits: ['DAYS', 'WEEKS', 'MONTHS'],
    minimum: { days: 1, source: 'TECHNICAL_SAFEGUARD', note: 'At least one day.' },
  },
  {
    key: 'cash.minimumBuffer',
    label: 'Minimum cash buffer, tested at every cash event (base currency)',
    kind: 'MONEY',
    modules: ['M02', 'M07', 'M13'],
    scopeLevels: ['ORG'],
    // V0.3 Q1 approves the per-event buffer test, not an amount: until one is configured, cash
    // feasibility cannot be established (INCOMPLETE), never tested against zero.
    defaultSource: 'No approved value: configured by the business (V0.3 Q1 buffer test)',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
  },
  {
    key: 'fx.maxRateAge',
    label: 'Maximum age of an exchange rate used for cash projection',
    kind: 'DURATION',
    modules: ['M02', 'M07', 'M09'],
    scopeLevels: ['ORG'],
    approvedDefault: { kind: 'DURATION', duration: { amount: 3, unit: 'BUSINESS_DAYS' } },
    defaultSource: 'Swetha 2026-12-18 (D): three business days by default, configurable by policy',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    allowedUnits: ['BUSINESS_DAYS'],
    minimum: { days: 1, source: 'TECHNICAL_SAFEGUARD', note: 'At least one business day.' },
  },
  {
    key: 'calendar.businessDays',
    label: 'Business-day calendar (non-working weekdays and holidays)',
    kind: 'CALENDAR',
    modules: ['M02', 'M07'],
    scopeLevels: ['ORG', 'CURRENCY', 'JURISDICTION'],
    defaultSource: 'No approved value: configurable by org, currency, or jurisdiction (Swetha 2026-12-19 #1)',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
  },
  {
    key: 'refunds.defaultPayDays',
    label: 'Default calendar days from refund authorisation to payment when no specific date exists',
    kind: 'DURATION',
    modules: ['M02', 'M07'],
    scopeLevels: ['ORG'],
    approvedDefault: { kind: 'DURATION', duration: { amount: 7, unit: 'DAYS' } },
    defaultSource: 'Swetha 2026-12-19 #6 (7 calendar days demo default)',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    allowedUnits: ['DAYS'],
    minimum: { days: 0, source: 'TECHNICAL_SAFEGUARD', note: 'Refund delay cannot be negative.' },
  },
  {
    key: 'counterparty.warningThresholdPct',
    label: 'Counterparty exposure warning threshold (% of limit)',
    kind: 'ENUM',
    modules: ['M13', 'M15'],
    scopeLevels: ['ORG', 'COUNTERPARTY'],
    approvedDefault: { kind: 'ENUM', value: '80' },
    defaultSource: 'Swetha 2026-12-19 #9 (80% demo default)',
    revalidation: 'NONE',
    whenUnset: 'NOT_CONFIGURED',
    enumValues: ['50', '60', '70', '75', '80', '85', '90', '95'],
  },
  {
    key: 'd05.outstandingMeaning',
    label: 'Meaning of the D05 outstandingMinor amount for a data source',
    kind: 'ENUM',
    modules: ['M02', 'M07'],
    scopeLevels: ['SOURCE'],
    // Swetha 2026-12-18 (J): remaining uninvoiced commitment for the demo dataset. It is recorded
    // per source by an authorised business setting; until then the interpretation stays pending.
    defaultSource: 'No default: recorded per source by an authorised business setting (Swetha, J)',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    enumValues: ['REMAINING_UNINVOICED_COMMITMENT', 'TOTAL_PO_VALUE'],
  },
  {
    key: 'd05.receiptConfirmation',
    label: 'Whether open-PO receipts from a data source count as confirmed replenishment',
    kind: 'ENUM',
    modules: ['M08', 'M11'],
    scopeLevels: ['SOURCE'],
    // Workstream G: stock feasibility never relies on unconfirmed replenishment (V0.3 Q2). Whether a
    // source's open POs are confirmed is a business setting per source; until one is approved the
    // receipts are treated as unconfirmed (disclosed, never relied on).
    defaultSource: 'No default: recorded per source by an authorised business setting',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    enumValues: ['CONFIRMED_REPLENISHMENT', 'UNCONFIRMED_REPLENISHMENT'],
  },
  {
    key: 'returns.recoverableValueMethod',
    label: 'How the recoverable value of non-resaleable returns is established',
    kind: 'ENUM',
    modules: ['M07'],
    scopeLevels: ['ORG'],
    // Swetha 2026-12-18 (H): write down or write off based on recoverable value; the method is a
    // business setting. ASSESSED_RECOVERABLE_VALUE uses a value recorded on each return.
    defaultSource: 'No default: an approved method is required (Swetha, H)',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
    enumValues: ['ASSESSED_RECOVERABLE_VALUE', 'FULL_WRITE_OFF'],
  },
  {
    key: 'counterparty.decisionExposureLimit',
    label: 'Maximum exposure of one decision (with its related decisions) to a single counterparty',
    kind: 'MONEY',
    modules: ['M13', 'M15'],
    scopeLevels: ['ORG', 'COUNTERPARTY'],
    defaultSource: 'No approved value: configured by the business where required (Swetha, J)',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
  },
  {
    key: 'counterparty.cumulativeExposureLimit',
    label: 'Maximum cumulative exposure to a single counterparty (open obligations and active decisions)',
    kind: 'MONEY',
    modules: ['M13', 'M15'],
    scopeLevels: ['ORG', 'COUNTERPARTY'],
    defaultSource: 'No approved value: configured by the business where required (Swetha, J)',
    revalidation: 'SCOPE_MATCH',
    whenUnset: 'NOT_CONFIGURED',
  },
  {
    key: 'revalidation.headroomTolerance',
    label: 'Revalidation tolerance: how far the expected-path minimum cash headroom of an approved decision may fall on new data before fresh approval is needed',
    kind: 'MONEY',
    modules: ['M20'],
    scopeLevels: ['ORG'],
    // CFG-M20-01 / BL05 V02: "no arbitrary percentage until approved". Unset = only hard breaches
    // and feasibility-verdict changes are material; any deterioration is disclosed, never judged.
    defaultSource: 'No approved value: configured by the business (CFG-M20-01, BL05 V02)',
    revalidation: 'NONE',
    whenUnset: 'NOT_CONFIGURED',
  },
  {
    key: 'governance.ruleActivationMode',
    label: 'Business-rule activation governance (standard two-person or enhanced three-person)',
    kind: 'ENUM',
    modules: ['A2'],
    scopeLevels: ['ORG'],
    // Swetha 2026-12-18: both modes must be supported; no mode is chosen in code. Until a mode is
    // approved, no rule can be activated.
    defaultSource: 'No default: activation stays disabled until a mode is approved (Swetha 2026-12-18)',
    revalidation: 'NONE',
    whenUnset: 'NOT_CONFIGURED',
    enumValues: ['STANDARD_TWO_PERSON', 'ENHANCED_THREE_PERSON'],
  },
] satisfies readonly ParameterDefinition[]);

export function parameterDefinition(key: string): ParameterDefinition | undefined {
  return PARAMETER_CATALOGUE.find((d) => d.key === key);
}

// ---------------------------------------------------------------------------------------------
// Duration arithmetic. Months are calendar months; bounds are checked conservatively.
// ---------------------------------------------------------------------------------------------

/** Adds a duration to an ISO date (YYYY-MM-DD); months are calendar months, clamped to month end. */
export function addDuration(isoDate: string, d: Duration): string {
  const base = new Date(`${isoDate}T00:00:00.000Z`);
  if (Number.isNaN(base.getTime())) throw new DiffluentError('VALIDATION_ERROR', `Invalid date: ${isoDate}`);
  if (d.unit === 'MONTHS') {
    const y = base.getUTCFullYear();
    const m = base.getUTCMonth() + d.amount;
    const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    return new Date(Date.UTC(y, m, Math.min(base.getUTCDate(), lastDay))).toISOString().slice(0, 10);
  }
  if (d.unit === 'BUSINESS_DAYS') {
    throw new DiffluentError('VALIDATION_ERROR', 'A business-day duration needs the business-day calendar (use addBusinessDays).');
  }
  const days = d.unit === 'WEEKS' ? d.amount * 7 : d.amount;
  return new Date(base.getTime() + days * 86_400_000).toISOString().slice(0, 10);
}

/** Whole weeks for a WEEKS duration; anything else is rejected (weekly series need weeks). */
export function durationInWeeks(d: Duration): number {
  if (d.unit !== 'WEEKS') throw new DiffluentError('VALIDATION_ERROR', `Expected a duration in weeks, got ${d.unit}.`);
  return d.amount;
}

function minDays(d: Duration): number {
  // A business day is at least one calendar day.
  return d.unit === 'MONTHS' ? d.amount * 28 : d.unit === 'WEEKS' ? d.amount * 7 : d.amount;
}
function maxDays(d: Duration): number {
  return d.unit === 'MONTHS' ? d.amount * 31 : d.unit === 'WEEKS' ? d.amount * 7 : d.amount;
}

/** Validates a value against its definition. Returns a list of problems (empty = valid). */
/** A real calendar date in YYYY-MM-DD form (no roll-over: 2026-02-30 is rejected). */
function isRealIsoDate(h: unknown): boolean {
  if (typeof h !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(h)) return false;
  const t = Date.parse(`${h}T00:00:00.000Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === h;
}

export function validateParameterValue(def: ParameterDefinition, value: unknown): string[] {
  const v = value as Partial<ParameterValue> | null;
  if (!v || typeof v !== 'object' || v.kind !== def.kind) return [`${def.key} expects a ${def.kind} value.`];
  if (v.kind === 'DURATION') {
    const d = (v as { duration?: Partial<Duration> }).duration;
    if (!d || !Number.isSafeInteger(d.amount) || (d.amount as number) <= 0) return [`${def.key}: amount must be a positive whole number.`];
    if (!d.unit || !(def.allowedUnits ?? []).includes(d.unit)) return [`${def.key}: unit must be one of ${(def.allowedUnits ?? []).join(', ')}.`];
    const dur = d as Duration;
    const problems: string[] = [];
    if (def.minimum && minDays(dur) < def.minimum.days) problems.push(`${def.key}: below the minimum of ${def.minimum.days} days (${def.minimum.source}: ${def.minimum.note})`);
    if (def.maximum && maxDays(dur) > def.maximum.days) problems.push(`${def.key}: above the maximum of ${def.maximum.days} days (${def.maximum.source}).`);
    return problems;
  }
  if (v.kind === 'ENUM') {
    const s = (v as { value?: unknown }).value;
    return typeof s === 'string' && (def.enumValues ?? []).includes(s) ? [] : [`${def.key}: value must be one of ${(def.enumValues ?? []).join(', ')}.`];
  }
  if (v.kind === 'MONEY') {
    const m = v as { amountMinor?: unknown; currency?: unknown };
    const problems: string[] = [];
    if (typeof m.amountMinor !== 'string' || !/^\d{1,18}$/.test(m.amountMinor)) problems.push(`${def.key}: amountMinor must be a non-negative whole number of minor units, written as digits.`);
    if (typeof m.currency !== 'string' || !/^[A-Z]{3}$/.test(m.currency)) problems.push(`${def.key}: currency must be an ISO 4217 code.`);
    return problems;
  }
  if (v.kind === 'CALENDAR') {
    const c = v as { weekendDays?: unknown; holidays?: unknown };
    const problems: string[] = [];
    const wd = c.weekendDays;
    if (!Array.isArray(wd) || wd.some((d) => !Number.isInteger(d) || d < 0 || d > 6) || new Set(wd).size !== wd.length || wd.length > 6) {
      problems.push(`${def.key}: weekendDays must list distinct weekday numbers 0-6 (0 = Sunday), leaving at least one business day.`);
    }
    const hol = c.holidays;
    if (!Array.isArray(hol) || hol.length > 1000 || hol.some((h) => !isRealIsoDate(h)) || new Set(hol).size !== hol.length) {
      problems.push(`${def.key}: holidays must be distinct ISO dates (at most 1000).`);
    }
    return problems;
  }
  const list = (v as { values?: unknown }).values;
  const items = def.listItems ?? [];
  if (!Array.isArray(list) || list.length !== items.length || new Set(list).size !== list.length || !list.every((x) => items.includes(x))) {
    return [`${def.key}: must order exactly these items once each: ${items.join(', ')}.`];
  }
  return [];
}

/** Normalises a scope to the definition's allowed levels and returns its storage key. */
export function scopeKey(def: ParameterDefinition, scope: ParameterScope | undefined): { level: ParameterScopeLevel; key: string } {
  const loc = scope?.locationId?.trim() || undefined;
  const sku = scope?.sku?.trim() || undefined;
  const src = scope?.sourceId?.trim() || undefined;
  const cp = scope?.counterpartyId?.trim() || undefined;
  const cur = scope?.currency?.trim() || undefined;
  const jur = scope?.jurisdiction?.trim() || undefined;
  for (const part of [loc, sku, cp, cur, jur]) {
    if (part !== undefined && !/^[A-Za-z0-9._-]{1,100}$/.test(part)) {
      throw new DiffluentError('VALIDATION_ERROR', 'Scope identifiers may contain letters, digits, ".", "_" and "-" only.');
    }
  }
  if (src !== undefined && !/^[A-Za-z0-9.:_-]{1,100}$/.test(src)) {
    throw new DiffluentError('VALIDATION_ERROR', 'Source scope identifiers may contain letters, digits, ".", "_", "-" and ":" only.');
  }
  if (cur || jur) {
    if (loc || sku || src || cp || (cur && jur)) {
      throw new DiffluentError('VALIDATION_ERROR', 'CURRENCY and JURISDICTION scopes cannot be combined with other scopes.');
    }
    const level: ParameterScopeLevel = jur ? 'JURISDICTION' : 'CURRENCY';
    if (!def.scopeLevels.includes(level)) {
      throw new DiffluentError('VALIDATION_ERROR', `${def.key} cannot be set at ${level} level (allowed: ${def.scopeLevels.join(', ')}).`);
    }
    return { level, key: jur ? `JUR.${jur}` : `CUR.${cur}` };
  }
  if ((src || cp) && (loc || sku || (src && cp))) {
    throw new DiffluentError('VALIDATION_ERROR', 'A source or counterparty scope cannot be combined with another scope.');
  }
  if (cp && !/^(SUPPLIER|CUSTOMER)\.[A-Za-z0-9_-]+$/.test(cp)) {
    throw new DiffluentError('VALIDATION_ERROR', 'counterpartyId must be SUPPLIER.<id> or CUSTOMER.<id>.');
  }
  if (src || cp) {
    const level: ParameterScopeLevel = src ? 'SOURCE' : 'COUNTERPARTY';
    if (!def.scopeLevels.includes(level)) {
      throw new DiffluentError('VALIDATION_ERROR', `${def.key} cannot be set at ${level} level (allowed: ${def.scopeLevels.join(', ')}).`);
    }
    return { level, key: src ? `SRC.${src}` : `CP.${cp}` };
  }
  const level: ParameterScopeLevel = loc && sku ? 'LOCATION_SKU' : loc ? 'LOCATION' : sku ? 'SKU' : 'ORG';
  if (!def.scopeLevels.includes(level)) {
    throw new DiffluentError('VALIDATION_ERROR', `${def.key} cannot be set at ${level} level (allowed: ${def.scopeLevels.join(', ')}).`);
  }
  const key = level === 'ORG' ? 'ORG' : level === 'LOCATION' ? `LOC.${loc}` : level === 'SKU' ? `SKU.${sku}` : `LOC.${loc}.SKU.${sku}`;
  return { level, key };
}

// ---------------------------------------------------------------------------------------------
// Persisted settings
// ---------------------------------------------------------------------------------------------

export interface ParameterProposal {
  readonly value: ParameterValue;
  readonly proposedBy: string;
  readonly proposedAt: string;
  readonly reason: string;
  readonly evidenceRef: string;
}

export interface ParameterSettingRecord extends RecordEnvelope {
  readonly key: string;
  readonly scopeLevel: ParameterScopeLevel;
  readonly scopeKey: string;
  readonly scope: ParameterScope;
  /** Increments each time an approved value takes effect. 0 = never set (approved default applies). */
  readonly policyVersion: number;
  readonly active?: ParameterProposal & { readonly approvedBy: string; readonly approvedAt: string };
  readonly pending?: ParameterProposal;
}

export interface ParameterChangeEvent extends RecordEnvelope {
  readonly key: string;
  readonly scopeKey: string;
  readonly action: 'PROPOSED' | 'APPROVED' | 'REJECTED';
  readonly byActorId: string;
  readonly at: string;
  readonly value: ParameterValue;
  readonly previousValue?: ParameterValue;
  readonly policyVersion: number;
  readonly reason: string;
  readonly evidenceRef: string;
}

export interface ResolvedParameter {
  readonly key: string;
  readonly value: ParameterValue;
  readonly source: 'SETTING' | 'APPROVED_DEFAULT' | 'SCENARIO_ASSUMPTION';
  readonly scopeLevel?: ParameterScopeLevel;
  readonly policyVersion: number;
  /** True only for a scenario assumption; such a value never becomes policy. */
  readonly scenarioOnly: boolean;
}

export type ParameterResolution =
  | { readonly configured: true; readonly parameter: ResolvedParameter }
  | { readonly configured: false; readonly key: string; readonly whenUnset: ParameterDefinition['whenUnset']; readonly reason: string };

/**
 * DEC-007 (decision 3 / K): the tenant's policy epoch. It increments in the SAME atomic write as
 * every approved parameter change. M17 compares a decision's validated epoch with it: an
 * unexecuted decision validated under an older epoch is NEEDS_REVALIDATION and cannot reserve or
 * execute until an independent checker revalidates it. One record per tenant.
 */
export interface PolicyChangeSummary {
  readonly settingId: string;
  readonly key: string;
  readonly scopeLevel: ParameterScopeLevel;
  readonly scope: ParameterScope;
  readonly policyVersion: number;
  readonly approvedBy: string;
  readonly at: string;
  readonly revalidation: ParameterDefinition['revalidation'];
}

/**
 * The epoch HEAD (id `policy-epoch`) holds the current epoch; one ENTRY per epoch (id
 * `entry-<n>`) records which setting changed, with its scope, so revalidation can be limited to
 * the decisions the change affects. Head and entry are written atomically with the setting.
 */
export interface PolicyEpochRecord extends RecordEnvelope {
  readonly recordKind?: 'HEAD' | 'ENTRY';
  readonly epoch: number;
  readonly lastChange: { readonly settingId: string; readonly policyVersion: number; readonly approvedBy: string; readonly at: string };
  /** ENTRY only. */
  readonly change?: PolicyChangeSummary;
}

export const POLICY_EPOCH_ID = 'policy-epoch';
export const policyEpochEntryId = (epoch: number): string => `entry-${epoch}`;

/** The decision attributes a policy change is matched against. */
export interface DecisionScopeView {
  readonly decisionId: string;
  readonly sku?: string;
  readonly supplierId?: string;
  readonly locationId?: string;
  readonly customerIds?: readonly string[];
}

/**
 * Whether an approved change affects a decision (Swetha 2026-12-18: revalidate *affected*
 * decisions). Unknown attributes are treated as affected (conservative).
 */
export function policyChangeAffects(change: PolicyChangeSummary, d: DecisionScopeView): boolean {
  if (change.revalidation === 'NONE') return false;
  switch (change.scopeLevel) {
    case 'ORG':
    case 'SOURCE':
    case 'CURRENCY':
    case 'JURISDICTION':
      return true;
    case 'LOCATION':
      return d.locationId === undefined || d.locationId === change.scope.locationId;
    case 'SKU':
      return d.sku === undefined || d.sku === change.scope.sku;
    case 'LOCATION_SKU':
      return (d.locationId === undefined || d.locationId === change.scope.locationId) && (d.sku === undefined || d.sku === change.scope.sku);
    case 'COUNTERPARTY': {
      const cp = change.scope.counterpartyId ?? '';
      if (cp.startsWith('SUPPLIER.')) return d.supplierId === undefined || d.supplierId === cp.slice('SUPPLIER.'.length);
      if (cp.startsWith('CUSTOMER.')) return d.customerIds === undefined || d.customerIds.includes(cp.slice('CUSTOMER.'.length));
      return true;
    }
  }
}

/** Read side used by M17 and M16; epoch 0 when no parameter change has ever been approved. */
export class StorePolicyEpochReader {
  constructor(private readonly store: TenantScopedStore<PolicyEpochRecord>) {}
  async currentEpoch(tenantId: string): Promise<number> {
    return (await this.store.get(tenantId, POLICY_EPOCH_ID))?.epoch ?? 0;
  }
  /**
   * The current epoch plus a check-only write that fails the caller's atomic group if an approval
   * moves the epoch before the group commits. Before the first approval there is no head record;
   * Forge cannot assert absence inside a transaction, so the check is null (documented residual:
   * a gated move racing the tenant's very first approved change).
   */
  async headCheck(tenantId: string): Promise<{ readonly epoch: number; readonly check: StoreWrite | null }> {
    const head = await this.store.get(tenantId, POLICY_EPOCH_ID);
    if (!head) return { epoch: 0, check: null };
    return { epoch: head.epoch, check: { store: this.store, record: head, expectedVersion: head.recordVersion, checkOnly: true } };
  }
  /**
   * Changes approved after `afterEpoch` up to and including `upToEpoch`, read by key (strongly
   * consistent). A missing entry (records written before entries existed) is returned as an
   * ORG-wide change, so it is never silently skipped.
   */
  async changesBetween(tenantId: string, afterEpoch: number, upToEpoch: number): Promise<readonly PolicyChangeSummary[]> {
    const out: PolicyChangeSummary[] = [];
    for (let e = afterEpoch + 1; e <= upToEpoch; e++) {
      const rec = await this.store.get(tenantId, policyEpochEntryId(e));
      out.push(
        rec?.change ?? { settingId: `unknown-epoch-${e}`, key: 'unknown', scopeLevel: 'ORG', scope: {}, policyVersion: 0, approvedBy: 'unknown', at: '', revalidation: 'SCOPE_MATCH' },
      );
    }
    return out;
  }
}

function normaliseScope(scope: ParameterScope | undefined): ParameterScope {
  const out: { locationId?: string; sku?: string; sourceId?: string; counterpartyId?: string; currency?: string; jurisdiction?: string } = {};
  for (const k of ['locationId', 'sku', 'sourceId', 'counterpartyId', 'currency', 'jurisdiction'] as const) {
    const v = scope?.[k]?.trim();
    if (v) out[k] = v;
  }
  return out;
}

/** Unexecuted decisions affected by a policy change (they need revalidation). */
export interface RevalidationTargets {
  /** Decisions not yet fully executed (including the unexecuted remainder of partially executed ones). */
  listUnexecutedDecisions(tenantId: string): Promise<readonly (DecisionScopeView & { readonly decisionVersion: number })[]>;
}

/** Narrow Passport writer (M23), so M04 does not depend on the whole Passport service. */
export interface PassportWriter {
  appendEvent(
    auth: TenantContext,
    input: {
      readonly eventId: string;
      readonly decisionId: string;
      readonly decisionVersion: number;
      readonly eventType: string;
      readonly beforeRef?: string;
      readonly afterRef?: string;
      readonly correlationId: string;
      readonly summary: string;
    },
  ): Promise<Result<unknown>>;
}

export interface ParameterChangeOutcome {
  readonly setting: ParameterSettingRecord;
  /** Unexecuted decisions recorded in the Passport as needing revalidation. */
  readonly revalidationRequired: readonly { readonly decisionId: string; readonly decisionVersion: number }[];
  /** Passport writes that failed; surfaced, never swallowed. */
  readonly passportFailures: readonly { readonly decisionId: string; readonly message: string }[];
}

/** Parses an M06 scenario override such as "12 WEEKS", "HARD" or "DEMAND_FULFILMENT,ECONOMIC_BENEFIT,…". */
export function parseParameterOverride(def: ParameterDefinition, raw: string): ParameterValue {
  const text = raw.trim();
  if (def.kind === 'DURATION') {
    const m = /^(\d+)\s*(DAYS|WEEKS|MONTHS|BUSINESS_DAYS)$/i.exec(text);
    if (!m) throw new DiffluentError('VALIDATION_ERROR', `${def.key}: override must look like "12 WEEKS".`);
    return { kind: 'DURATION', duration: { amount: Number(m[1]), unit: m[2]!.toUpperCase() as DurationUnit } };
  }
  if (def.kind === 'ENUM') return { kind: 'ENUM', value: text.toUpperCase() };
  if (def.kind === 'MONEY') {
    const m = /^(\d{1,18})\s+([A-Z]{3})$/.exec(text);
    if (!m) throw new DiffluentError('VALIDATION_ERROR', `${def.key}: override must look like "500000000 INR" (minor units).`);
    return { kind: 'MONEY', amountMinor: m[1]!, currency: m[2]! };
  }
  if (def.kind === 'CALENDAR') throw new DiffluentError('VALIDATION_ERROR', `${def.key} cannot be overridden in a scenario.`);
  return { kind: 'ORDERED_LIST', values: text.split(',').map((x) => x.trim()) };
}

const SCENARIO_PREFIX = 'param:';

export class ParameterRegistryService {
  constructor(
    private readonly store: TenantScopedStore<ParameterSettingRecord>,
    private readonly history: TenantScopedStore<ParameterChangeEvent>,
    private readonly revalidation: RevalidationTargets,
    private readonly passport: PassportWriter,
    private readonly epochs: TenantScopedStore<PolicyEpochRecord>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Lists the catalogue with this tenant's settings (read-only, any role). */
  async listParameters(authInput: Partial<TenantContext> | undefined): Promise<Result<readonly { definition: ParameterDefinition; settings: readonly ParameterSettingRecord[] }[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const all = await this.store.listByTenant(auth.tenantId);
      return okResult(
        PARAMETER_CATALOGUE.map((definition) => ({ definition, settings: all.filter((s) => s.key === definition.key) })),
        1,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async proposeChange(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly key: string; readonly scope?: ParameterScope; readonly value: ParameterValue; readonly reason: string; readonly evidenceRef: string },
    expectedVersion: number,
  ): Promise<Result<ParameterSettingRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER']);
      const def = parameterDefinition(input.key);
      if (!def) return errResult('VALIDATION_ERROR', [{ field: 'key', message: `Unknown parameter: ${String(input.key)}` }], traceId);
      const problems = validateParameterValue(def, input.value);
      if (problems.length > 0) return errResult('VALIDATION_ERROR', problems.map((message) => ({ field: 'value', message })), traceId);
      const reason = assertNonEmptyString(input.reason, 'reason');
      const evidenceRef = assertNonEmptyString(input.evidenceRef, 'evidenceRef');
      const scope = scopeKey(def, input.scope);
      const id = `${def.key}:${scope.key}`;
      const existing = await this.store.get(auth.tenantId, id);
      if ((existing?.recordVersion ?? 0) !== expectedVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Setting is at version ${existing?.recordVersion ?? 0}.` }], traceId);
      }
      if (existing?.pending) {
        return errResult('CONFLICT', [{ field: 'key', message: 'A change is already awaiting approval for this parameter and scope.' }], traceId);
      }
      const at = this.now().toISOString();
      const record: ParameterSettingRecord = {
        tenantId: auth.tenantId,
        id,
        schemaVersion: 1,
        recordVersion: expectedVersion + 1,
        createdAt: at,
        actorId: auth.actorAccountId,
        sourceRef: 'm04:parameters',
        key: def.key,
        scopeLevel: scope.level,
        scopeKey: scope.key,
        scope: normaliseScope(input.scope),
        policyVersion: existing?.policyVersion ?? 0,
        active: existing?.active,
        pending: { value: input.value, proposedBy: auth.actorAccountId, proposedAt: at, reason, evidenceRef },
      };
      await this.save(auth, record, expectedVersion, 'PROPOSED', input.value, existing?.active?.value, reason, evidenceRef);
      return okResult(record, record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Independent approval: a different BUSINESS_RULE_OWNER from the proposer. */
  async approveChange(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly key: string; readonly scope?: ParameterScope },
    expectedVersion: number,
  ): Promise<Result<ParameterChangeOutcome>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER']);
      const { def, existing } = await this.loadPending(auth, input);
      if (existing.pending.proposedBy === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'A parameter change must be approved by someone other than its proposer.' }], traceId);
      }
      if (existing.recordVersion !== expectedVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Setting is at version ${existing.recordVersion}.` }], traceId);
      }
      // Re-validate at approval time (the catalogue bounds may have changed since the proposal).
      const problems = validateParameterValue(def, existing.pending.value);
      if (problems.length > 0) return errResult('VALIDATION_ERROR', problems.map((message) => ({ field: 'value', message })), traceId);
      const at = this.now().toISOString();
      const record: ParameterSettingRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: at,
        actorId: auth.actorAccountId,
        policyVersion: existing.policyVersion + 1,
        active: { ...existing.pending, approvedBy: auth.actorAccountId, approvedAt: at },
        pending: undefined,
      };
      const prevEpoch = await this.epochs.get(auth.tenantId, POLICY_EPOCH_ID);
      const nextEpoch = (prevEpoch?.epoch ?? 0) + 1;
      const lastChange = { settingId: record.id, policyVersion: record.policyVersion, approvedBy: auth.actorAccountId, at };
      const change: PolicyChangeSummary = {
        settingId: record.id,
        key: def.key,
        scopeLevel: record.scopeLevel,
        scope: record.scope,
        policyVersion: record.policyVersion,
        approvedBy: auth.actorAccountId,
        at,
        revalidation: def.revalidation,
      };
      const envelope = { tenantId: auth.tenantId, schemaVersion: 1, createdAt: at, actorId: auth.actorAccountId, sourceRef: 'm04:policy-epoch' };
      const head: PolicyEpochRecord = { ...envelope, id: POLICY_EPOCH_ID, recordVersion: (prevEpoch?.recordVersion ?? 0) + 1, recordKind: 'HEAD', epoch: nextEpoch, lastChange };
      const entry: PolicyEpochRecord = { ...envelope, id: policyEpochEntryId(nextEpoch), recordVersion: 1, recordKind: 'ENTRY', epoch: nextEpoch, lastChange, change };
      // DEC-007: the setting, its history event, the epoch head and the epoch entry are one atomic write.
      await this.save(auth, record, expectedVersion, 'APPROVED', existing.pending.value, existing.active?.value, existing.pending.reason, existing.pending.evidenceRef, [
        { store: this.epochs, record: head, expectedVersion: prevEpoch?.recordVersion ?? 0 },
        { store: this.epochs, record: entry, expectedVersion: 0 },
      ]);

      // Passport + revalidation for every unexecuted decision.
      // Approvals and Passport history are kept; M17 blocks reservation and execution until an
      // independent checker revalidates (DEC-007).

      const targets = (await this.revalidation.listUnexecutedDecisions(auth.tenantId))
        .filter((d) => policyChangeAffects(change, d))
        .map((d) => ({ decisionId: d.decisionId, decisionVersion: d.decisionVersion }));
      const failures: { decisionId: string; message: string }[] = [];
      for (const t of targets) {
        const res = await this.passport.appendEvent(auth, {
          eventId: `param.${record.id}.v${record.policyVersion}.${t.decisionId}.v${t.decisionVersion}`,
          decisionId: t.decisionId,
          decisionVersion: t.decisionVersion,
          eventType: 'POLICY_PARAMETER_CHANGED_REVALIDATION_REQUIRED',
          beforeRef: existing.active ? `${record.id}@policy-v${existing.policyVersion}` : `${record.id}@approved-default`,
          afterRef: `${record.id}@policy-v${record.policyVersion}`,
          correlationId: traceId,
          summary: `${def.label} (${record.scopeKey}) changed by independent approval; this decision is affected and must be revalidated before further reservation or execution. Reason: ${existing.pending.reason}`,
        });
        if (!res.ok) failures.push({ decisionId: t.decisionId, message: JSON.stringify(res) });
      }
      return okResult({ setting: record, revalidationRequired: targets, passportFailures: failures }, record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async rejectChange(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly key: string; readonly scope?: ParameterScope; readonly reason: string },
    expectedVersion: number,
  ): Promise<Result<ParameterSettingRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER']);
      const reason = assertNonEmptyString(input.reason, 'reason');
      const { existing } = await this.loadPending(auth, input);
      if (existing.recordVersion !== expectedVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Setting is at version ${existing.recordVersion}.` }], traceId);
      }
      const at = this.now().toISOString();
      const record: ParameterSettingRecord = { ...existing, recordVersion: existing.recordVersion + 1, createdAt: at, actorId: auth.actorAccountId, pending: undefined };
      await this.save(auth, record, expectedVersion, 'REJECTED', existing.pending.value, existing.active?.value, reason, existing.pending.evidenceRef);
      return okResult(record, record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * Trusted internal read used by engines' callers. Most specific active setting wins:
   * LOCATION_SKU > SKU > LOCATION > ORG > approved default. Otherwise NOT_CONFIGURED.
   */
  async resolve(tenantId: string, key: string, scope?: ParameterScope): Promise<ParameterResolution> {
    const def = parameterDefinition(key);
    if (!def) throw new DiffluentError('VALIDATION_ERROR', `Unknown parameter: ${key}`);
    const loc = scope?.locationId?.trim();
    const sku = scope?.sku?.trim();
    const src = scope?.sourceId?.trim();
    const cp = scope?.counterpartyId?.trim();
    const jur = scope?.jurisdiction?.trim();
    const cur = scope?.currency?.trim();
    const candidates: ParameterScope[] = [];
    if (jur) candidates.push({ jurisdiction: jur });
    if (cur) candidates.push({ currency: cur });
    if (src) candidates.push({ sourceId: src });
    if (cp) candidates.push({ counterpartyId: cp });
    if (loc && sku) candidates.push({ locationId: loc, sku });
    if (sku) candidates.push({ sku });
    if (loc) candidates.push({ locationId: loc });
    candidates.push({});
    for (const c of candidates) {
      let k: { level: ParameterScopeLevel; key: string };
      try {
        k = scopeKey(def, c);
      } catch {
        continue; // level not allowed for this parameter
      }
      const rec = await this.store.get(tenantId, `${def.key}:${k.key}`);
      if (rec?.active) {
        return { configured: true, parameter: { key, value: rec.active.value, source: 'SETTING', scopeLevel: k.level, policyVersion: rec.policyVersion, scenarioOnly: false } };
      }
    }
    if (def.approvedDefault) {
      return { configured: true, parameter: { key, value: def.approvedDefault, source: 'APPROVED_DEFAULT', policyVersion: 0, scenarioOnly: false } };
    }
    return { configured: false, key, whenUnset: def.whenUnset, reason: `${def.label} is not configured (${def.defaultSource}).` };
  }

  /**
   * Scenario view (M06): an override named `param:<key>` replaces the policy value for this
   * analysis only. It is validated against the same bounds and flagged as a scenario assumption.
   */
  async resolveForScenario(
    tenantId: string,
    key: string,
    scope: ParameterScope | undefined,
    overrides: readonly { readonly variable: string; readonly value: string }[],
  ): Promise<ParameterResolution> {
    const def = parameterDefinition(key);
    if (!def) throw new DiffluentError('VALIDATION_ERROR', `Unknown parameter: ${key}`);
    const override = overrides.find((o) => o.variable === `${SCENARIO_PREFIX}${key}`);
    if (!override) return this.resolve(tenantId, key, scope);
    const value = parseParameterOverride(def, override.value);
    const problems = validateParameterValue(def, value);
    if (problems.length > 0) throw new DiffluentError('VALIDATION_ERROR', problems.join(' '));
    return { configured: true, parameter: { key, value, source: 'SCENARIO_ASSUMPTION', policyVersion: 0, scenarioOnly: true } };
  }

  async getHistory(authInput: Partial<TenantContext> | undefined, key: string, scope?: ParameterScope): Promise<Result<readonly ParameterChangeEvent[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const def = parameterDefinition(key);
      if (!def) return errResult('VALIDATION_ERROR', [{ field: 'key', message: `Unknown parameter: ${key}` }], traceId);
      const id = `${def.key}:${scopeKey(def, scope).key}`;
      const current = await this.store.get(auth.tenantId, id);
      const events: ParameterChangeEvent[] = [];
      for (let v = 1; v <= (current?.recordVersion ?? 0); v++) {
        const ev = await this.history.get(auth.tenantId, `${id}.v${v}`);
        if (ev) events.push(ev);
      }
      return okResult(events, current?.recordVersion ?? 0, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  private async loadPending(
    auth: TenantContext,
    input: { readonly key: string; readonly scope?: ParameterScope },
  ): Promise<{ def: ParameterDefinition; existing: ParameterSettingRecord & { pending: ParameterProposal } }> {
    const def = parameterDefinition(input.key);
    if (!def) throw new DiffluentError('VALIDATION_ERROR', `Unknown parameter: ${String(input.key)}`);
    const existing = await this.store.get(auth.tenantId, `${def.key}:${scopeKey(def, input.scope).key}`);
    if (!existing?.pending) throw new DiffluentError('CONFLICT', 'No change is awaiting approval for this parameter and scope.');
    return { def, existing: existing as ParameterSettingRecord & { pending: ParameterProposal } };
  }

  /** Setting and history event in one atomic store operation. */
  private async save(
    auth: TenantContext,
    record: ParameterSettingRecord,
    expectedVersion: number,
    action: ParameterChangeEvent['action'],
    value: ParameterValue,
    previousValue: ParameterValue | undefined,
    reason: string,
    evidenceRef: string,
    extra: readonly { readonly store: TenantScopedStore<PolicyEpochRecord>; readonly record: PolicyEpochRecord; readonly expectedVersion: number }[] = [],
  ): Promise<void> {
    const event: ParameterChangeEvent = {
      tenantId: auth.tenantId,
      id: `${record.id}.v${record.recordVersion}`,
      schemaVersion: 1,
      recordVersion: 1,
      createdAt: record.createdAt,
      actorId: auth.actorAccountId,
      sourceRef: 'm04:parameter-history',
      key: record.key,
      scopeKey: record.scopeKey,
      action,
      byActorId: auth.actorAccountId,
      at: record.createdAt,
      value,
      previousValue,
      policyVersion: record.policyVersion,
      reason,
      evidenceRef,
    };
    await this.store.putAtomic(auth.tenantId, [
      { store: this.store, record, expectedVersion },
      { store: this.history, record: event, expectedVersion: 0 },
      ...extra,
    ]);
  }

  /**
   * Consolidated configuration: propose multiple parameters in one request, automatically
   * looking up current recordVersion and previous active value while preserving audit trails.
   */
  async batchPropose(
    authInput: Partial<TenantContext> | undefined,
    items: readonly {
      readonly key: string;
      readonly scope?: ParameterScope;
      readonly value: ParameterValue;
      readonly reason: string;
      readonly evidenceRef: string;
    }[],
  ): Promise<Result<{
    readonly items: readonly {
      readonly key: string;
      readonly scopeKey: string;
      readonly outcome: 'PROPOSED' | 'FAILED';
      readonly recordVersion?: number;
      readonly previousValue?: ParameterValue;
      readonly proposedValue: ParameterValue;
      readonly code?: string;
      readonly reason?: string;
    }[];
    readonly succeededCount: number;
    readonly failedCount: number;
  }>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER']);
      if (!Array.isArray(items) || items.length === 0) {
        return errResult('VALIDATION_ERROR', [{ field: 'items', message: 'Provide at least one parameter change to propose.' }], traceId);
      }
      const results: {
        readonly key: string;
        readonly scopeKey: string;
        readonly outcome: 'PROPOSED' | 'FAILED';
        readonly recordVersion?: number;
        readonly previousValue?: ParameterValue;
        readonly proposedValue: ParameterValue;
        readonly code?: string;
        readonly reason?: string;
      }[] = [];
      for (const item of items) {
        const def = parameterDefinition(item.key);
        if (!def) {
          results.push({ key: item.key, scopeKey: 'UNKNOWN', outcome: 'FAILED', proposedValue: item.value, code: 'VALIDATION_ERROR', reason: `Unknown parameter: ${item.key}` });
          continue;
        }
        let sKey = 'ORG';
        try {
          sKey = scopeKey(def, item.scope).key;
        } catch (err) {
          results.push({ key: item.key, scopeKey: 'INVALID', outcome: 'FAILED', proposedValue: item.value, code: 'VALIDATION_ERROR', reason: err instanceof Error ? err.message : String(err) });
          continue;
        }
        const existing = await this.store.get(auth.tenantId, `${def.key}:${sKey}`);
        const res = await this.proposeChange(authInput, item, existing?.recordVersion ?? 0);
        if (res.ok) {
          results.push({
            key: item.key,
            scopeKey: sKey,
            outcome: 'PROPOSED',
            recordVersion: res.data.recordVersion,
            previousValue: existing?.active?.value,
            proposedValue: item.value,
          });
        } else {
          results.push({
            key: item.key,
            scopeKey: sKey,
            outcome: 'FAILED',
            previousValue: existing?.active?.value,
            proposedValue: item.value,
            code: res.code,
            reason: res.issues[0]?.message ?? res.code,
          });
        }
      }
      return okResult(
        {
          items: results,
          succeededCount: results.filter((r) => r.outcome === 'PROPOSED').length,
          failedCount: results.filter((r) => r.outcome === 'FAILED').length,
        },
        1,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * Consolidated independent approval: approves all (or selected) pending parameter proposals
   * using their stored recordVersion, preserving proposer != approver and policy epoch bumps.
   */
  async batchApprove(
    authInput: Partial<TenantContext> | undefined,
    items?: readonly { readonly key: string; readonly scope?: ParameterScope }[],
  ): Promise<Result<{
    readonly items: readonly {
      readonly key: string;
      readonly scopeKey: string;
      readonly outcome: 'APPROVED' | 'SKIPPED' | 'FAILED';
      readonly recordVersion?: number;
      readonly previousValue?: ParameterValue;
      readonly proposedValue?: ParameterValue;
      readonly code?: string;
      readonly reason?: string;
    }[];
    readonly succeededCount: number;
    readonly skippedCount: number;
    readonly failedCount: number;
  }>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER']);
      const targets: { key: string; scope?: ParameterScope; scopeKey: string; existing?: ParameterSettingRecord }[] = [];
      if (items && items.length > 0) {
        for (const it of items) {
          const def = parameterDefinition(it.key);
          if (!def) {
            targets.push({ key: it.key, scope: it.scope, scopeKey: 'UNKNOWN' });
            continue;
          }
          const sk = scopeKey(def, it.scope).key;
          const existing = await this.store.get(auth.tenantId, `${def.key}:${sk}`);
          targets.push({ key: it.key, scope: it.scope, scopeKey: sk, existing: existing ?? undefined });
        }
      } else {
        const all = await this.store.listByTenant(auth.tenantId);
        for (const rec of all) {
          if (rec.pending) targets.push({ key: rec.key, scope: rec.scope, scopeKey: rec.scopeKey, existing: rec });
        }
      }

      const results: {
        readonly key: string;
        readonly scopeKey: string;
        readonly outcome: 'APPROVED' | 'SKIPPED' | 'FAILED';
        readonly recordVersion?: number;
        readonly previousValue?: ParameterValue;
        readonly proposedValue?: ParameterValue;
        readonly code?: string;
        readonly reason?: string;
      }[] = [];

      for (const t of targets) {
        if (!t.existing?.pending) {
          results.push({ key: t.key, scopeKey: t.scopeKey, outcome: 'SKIPPED', reason: 'No pending change awaiting approval.' });
          continue;
        }
        const res = await this.approveChange(authInput, { key: t.key, scope: t.scope }, t.existing.recordVersion);
        if (res.ok) {
          results.push({
            key: t.key,
            scopeKey: t.scopeKey,
            outcome: 'APPROVED',
            recordVersion: res.data.setting.recordVersion,
            previousValue: t.existing.active?.value,
            proposedValue: t.existing.pending.value,
          });
        } else {
          results.push({
            key: t.key,
            scopeKey: t.scopeKey,
            outcome: 'FAILED',
            previousValue: t.existing.active?.value,
            proposedValue: t.existing.pending.value,
            code: res.code,
            reason: res.issues[0]?.message ?? res.code,
          });
        }
      }

      return okResult(
        {
          items: results,
          succeededCount: results.filter((r) => r.outcome === 'APPROVED').length,
          skippedCount: results.filter((r) => r.outcome === 'SKIPPED').length,
          failedCount: results.filter((r) => r.outcome === 'FAILED').length,
        },
        1,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Engine inputs from configured parameters (policy, or a scenario assumption when overridden).
// Each helper returns the values AND the resolved parameters, so the analysis can record exactly
// which policy versions or scenario assumptions it used.
// ---------------------------------------------------------------------------------------------

type Overrides = readonly { readonly variable: string; readonly value: string }[];

async function configured(reg: ParameterRegistryService, tenantId: string, key: string, scope: ParameterScope | undefined, overrides: Overrides): Promise<ResolvedParameter | null> {
  const r = await reg.resolveForScenario(tenantId, key, scope, overrides);
  return r.configured ? r.parameter : null;
}

function durationOf(p: ResolvedParameter): Duration {
  if (p.value.kind !== 'DURATION') throw new DiffluentError('INTERNAL_ERROR', `${p.key} is not a duration.`);
  return p.value.duration;
}

/** M10 settings: 26-week floor, test window and (optional) training window, in weeks. */
export async function resolveForecastSettings(
  reg: ParameterRegistryService,
  tenantId: string,
  scope?: ParameterScope,
  overrides: Overrides = [],
): Promise<{ readonly settings: { minimumHistoryWeeks: number; testWeeks: number; trainingWeeks?: number }; readonly used: readonly ResolvedParameter[] }> {
  const min = await configured(reg, tenantId, 'forecast.minimumHistory', scope, overrides);
  const test = await configured(reg, tenantId, 'forecast.testWindow', scope, overrides);
  const train = await configured(reg, tenantId, 'forecast.trainingWindow', scope, overrides);
  if (!min || !test) throw new DiffluentError('INCOMPLETE', 'Forecast windows are not configured.');
  return {
    settings: {
      minimumHistoryWeeks: durationInWeeks(durationOf(min)),
      testWeeks: durationInWeeks(durationOf(test)),
      ...(train ? { trainingWeeks: durationInWeeks(durationOf(train)) } : {}),
    },
    used: [min, test, ...(train ? [train] : [])],
  };
}

/** M08/M11: planning-horizon end date from the data date; undefined when not configured. */
export async function resolvePlanningHorizonEnd(
  reg: ParameterRegistryService,
  tenantId: string,
  dataDate: string,
  scope?: ParameterScope,
  overrides: Overrides = [],
): Promise<{ readonly horizonEnd?: string; readonly used: readonly ResolvedParameter[] }> {
  const p = await configured(reg, tenantId, 'stock.planningHorizon', scope, overrides);
  return p ? { horizonEnd: addDuration(dataDate, durationOf(p)), used: [p] } : { used: [] };
}

/**
 * M08: HARD or SOFT safety-stock treatment for this organisation / location / SKU.
 * `mode` is undefined when nothing is configured (DEC-007): the caller reports it; it is never
 * read as SOFT or as "no safety stock".
 */
export async function resolveSafetyStockPolicy(
  reg: ParameterRegistryService,
  tenantId: string,
  scope?: ParameterScope,
  overrides: Overrides = [],
): Promise<{ readonly mode?: 'HARD' | 'SOFT'; readonly used: readonly ResolvedParameter[] }> {
  const p = await configured(reg, tenantId, 'stock.safetyStockPolicy', scope, overrides);
  if (!p) return { used: [] };
  if (p.value.kind !== 'ENUM') throw new DiffluentError('INTERNAL_ERROR', 'Safety-stock policy is not an enum.');
  return { mode: p.value.value as 'HARD' | 'SOFT', used: [p] };
}

export type DemandConfirmation = 'CONFIRMED' | 'UNCONFIRMED' | 'UNKNOWN';

/**
 * DEC-007 (decision 5): a D06 row is CONFIRMED only when the source says so explicitly
 * (`confirmationStatus`) or an approved mapping rule says so. Otherwise it is UNKNOWN.
 */
export function classifyDemandConfirmation(explicit: string | undefined, mapping: 'ROWS_ARE_CONFIRMED_ORDERS' | 'ROWS_ARE_UNCONFIRMED' | undefined): DemandConfirmation {
  if (explicit === 'CONFIRMED' || explicit === 'UNCONFIRMED') return explicit;
  if (mapping === 'ROWS_ARE_CONFIRMED_ORDERS') return 'CONFIRMED';
  if (mapping === 'ROWS_ARE_UNCONFIRMED') return 'UNCONFIRMED';
  return 'UNKNOWN';
}

/** The approved D06 confirmation mapping, or undefined when none is configured. */
export async function resolveDemandConfirmationMapping(
  reg: ParameterRegistryService,
  tenantId: string,
  sourceId: string | undefined,
): Promise<{ readonly mapping?: 'ROWS_ARE_CONFIRMED_ORDERS' | 'ROWS_ARE_UNCONFIRMED'; readonly used: readonly ResolvedParameter[] }> {
  // Swetha 2026-12-18: mappings are per designated source; a batch with no source has none.
  if (!sourceId) return { used: [] };
  const p = await configured(reg, tenantId, 'demand.d06ConfirmationMapping', { sourceId }, []);
  if (!p || p.value.kind !== 'ENUM') return { used: [] };
  return { mapping: p.value.value as 'ROWS_ARE_CONFIRMED_ORDERS' | 'ROWS_ARE_UNCONFIRMED', used: [p] };
}

/**
 * Adapter for M02's TwinSettingsReader. `reg` is a thunk so the twin can be wired before the
 * registry. Every method returns undefined when no approved setting exists for the source.
 */
export function twinSettingsReader(reg: () => ParameterRegistryService) {
  return {
    async demandMapping(tenantId: string, sourceId: string | undefined) {
      const r = await resolveDemandConfirmationMapping(reg(), tenantId, sourceId);
      return r.mapping === undefined ? undefined : { mapping: r.mapping, settingRef: settingRefOf(r.used[0]!) };
    },
    async d05Interpretation(tenantId: string, sourceId: string | undefined) {
      const r = await resolveD05Interpretation(reg(), tenantId, sourceId);
      return r.interpretation === undefined ? undefined : { interpretation: r.interpretation, settingRef: settingRefOf(r.used[0]!) };
    },
    async freshnessCutoff(tenantId: string, dataDate: string) {
      const r = await resolveFreshnessCutoff(reg(), tenantId, dataDate);
      return r.staleBefore === undefined ? undefined : { staleBefore: r.staleBefore, settingRef: settingRefOf(r.used[0]!) };
    },
  };
}

/** Stable reference to the exact setting version an output used (recorded on snapshots/analyses). */
export function settingRefOf(p: ResolvedParameter): string {
  return `${p.key}@${p.source}:${p.scopeLevel ?? 'ORG'}:policyVersion:${p.policyVersion}`;
}

/** M12: the configured repair-ranking order. */
export async function resolveRankingOrder(
  reg: ParameterRegistryService,
  tenantId: string,
  overrides: Overrides = [],
): Promise<{ readonly order: readonly string[]; readonly used: readonly ResolvedParameter[] }> {
  const p = await configured(reg, tenantId, 'repair.rankingOrder', undefined, overrides);
  if (!p || p.value.kind !== 'ORDERED_LIST') throw new DiffluentError('INCOMPLETE', 'Repair ranking order is not configured.');
  return { order: p.value.values, used: [p] };
}

// ---------------------------------------------------------------------------------------------
// Swetha 2026-12-18 settings. None of these choose a business value: an unset setting is reported
// (INCOMPLETE / undefined), never silently replaced.
// ---------------------------------------------------------------------------------------------

export type RuleActivationMode = 'STANDARD_TWO_PERSON' | 'ENHANCED_THREE_PERSON';

/** Business-rule activation governance; undefined until a mode is approved (activation disabled). */
export async function resolveActivationMode(
  reg: ParameterRegistryService,
  tenantId: string,
): Promise<{ readonly mode?: RuleActivationMode; readonly used: readonly ResolvedParameter[] }> {
  const p = await configured(reg, tenantId, 'governance.ruleActivationMode', undefined, []);
  if (!p || p.value.kind !== 'ENUM') return { used: [] };
  return { mode: p.value.value as RuleActivationMode, used: [p] };
}

/** Adapter for the business-rule registry (`reg` is a thunk: the registry is wired first). */
export function activationModeReader(reg: () => ParameterRegistryService) {
  return {
    async resolveActivationMode(tenantId: string): Promise<{ readonly mode: RuleActivationMode; readonly settingRef: string } | null> {
      const r = await resolveActivationMode(reg(), tenantId);
      return r.mode ? { mode: r.mode, settingRef: settingRefOf(r.used[0]!) } : null;
    },
  };
}

/** The approved business-day calendar, or undefined when not configured. */
export async function resolveBusinessCalendar(
  reg: ParameterRegistryService,
  tenantId: string,
  scope?: { readonly currency?: string; readonly jurisdiction?: string },
): Promise<{ readonly calendar?: { readonly weekendDays: readonly number[]; readonly holidays: readonly string[] }; readonly used: readonly ResolvedParameter[] }> {
  const candidates: ParameterScope[] = [];
  if (scope?.jurisdiction) candidates.push({ jurisdiction: scope.jurisdiction });
  if (scope?.currency) candidates.push({ currency: scope.currency });
  for (const sc of candidates) {
    const p = await configured(reg, tenantId, 'calendar.businessDays', sc, []);
    if (p && p.value.kind === 'CALENDAR') return { calendar: { weekendDays: p.value.weekendDays, holidays: p.value.holidays }, used: [p] };
  }
  const orgP = await configured(reg, tenantId, 'calendar.businessDays', undefined, []);
  if (!orgP || orgP.value.kind !== 'CALENDAR') return { used: [] };
  return { calendar: { weekendDays: orgP.value.weekendDays, holidays: orgP.value.holidays }, used: [orgP] };
}

export async function resolveRefundDefaultDays(reg: ParameterRegistryService, tenantId: string): Promise<{ readonly days: number; readonly used: readonly ResolvedParameter[] }> {
  const p = await configured(reg, tenantId, 'refunds.defaultPayDays', undefined, []);
  const days = p?.value.kind === 'DURATION' ? p.value.duration.amount : 7;
  return { days, used: p ? [p] : [] };
}

export async function resolveCounterpartyWarningPct(
  reg: ParameterRegistryService,
  tenantId: string,
  counterpartyId?: string,
): Promise<{ readonly pct: number; readonly used: readonly ResolvedParameter[] }> {
  const p = await configured(reg, tenantId, 'counterparty.warningThresholdPct', counterpartyId ? { counterpartyId } : undefined, []);
  const pct = p?.value.kind === 'ENUM' ? Number(p.value.value) : 80;
  return { pct, used: p ? [p] : [] };
}

/** FX: maximum rate age in business days (approved default 3, Swetha D); scenario-overridable. */
export async function resolveFxMaxRateAge(
  reg: ParameterRegistryService,
  tenantId: string,
  overrides: Overrides = [],
): Promise<{ readonly businessDays: number; readonly used: readonly ResolvedParameter[] }> {
  const p = await configured(reg, tenantId, 'fx.maxRateAge', undefined, overrides);
  if (!p) throw new DiffluentError('INCOMPLETE', 'The maximum FX rate age is not configured.');
  const d = durationOf(p);
  if (d.unit !== 'BUSINESS_DAYS') throw new DiffluentError('INTERNAL_ERROR', 'fx.maxRateAge must be in business days.');
  return { businessDays: d.amount, used: [p] };
}

/** Cash projection horizon end (inclusive) from the data date (approved default 90 days, V0.3 Q1). */
export async function resolveCashHorizonEnd(
  reg: ParameterRegistryService,
  tenantId: string,
  dataDate: string,
  overrides: Overrides = [],
): Promise<{ readonly horizonEnd: string; readonly used: readonly ResolvedParameter[] }> {
  const p = await configured(reg, tenantId, 'cash.horizon', undefined, overrides);
  if (!p) throw new DiffluentError('INCOMPLETE', 'The cash projection horizon is not configured.');
  return { horizonEnd: addDuration(dataDate, durationOf(p)), used: [p] };
}

export type D05Interpretation = 'REMAINING_UNINVOICED_COMMITMENT' | 'TOTAL_PO_VALUE';

/** What D05 outstandingMinor means for one source; undefined when the source has no approved setting. */
export async function resolveD05Interpretation(
  reg: ParameterRegistryService,
  tenantId: string,
  sourceId: string | undefined,
): Promise<{ readonly interpretation?: D05Interpretation; readonly used: readonly ResolvedParameter[] }> {
  if (!sourceId) return { used: [] };
  const p = await configured(reg, tenantId, 'd05.outstandingMeaning', { sourceId }, []);
  if (!p || p.value.kind !== 'ENUM') return { used: [] };
  return { interpretation: p.value.value as D05Interpretation, used: [p] };
}

/** Whether a source's open-PO receipts are confirmed replenishment; undefined when not configured. */
export async function resolveD05ReceiptConfirmation(
  reg: ParameterRegistryService,
  tenantId: string,
  sourceId: string | undefined,
): Promise<{ readonly confirmed?: boolean; readonly used: readonly ResolvedParameter[] }> {
  if (!sourceId) return { used: [] };
  const p = await configured(reg, tenantId, 'd05.receiptConfirmation', { sourceId }, []);
  if (!p || p.value.kind !== 'ENUM') return { used: [] };
  return { confirmed: p.value.value === 'CONFIRMED_REPLENISHMENT', used: [p] };
}

export type RecoverableValueMethod = 'ASSESSED_RECOVERABLE_VALUE' | 'FULL_WRITE_OFF';

export async function resolveRecoverableValueMethod(
  reg: ParameterRegistryService,
  tenantId: string,
): Promise<{ readonly method?: RecoverableValueMethod; readonly used: readonly ResolvedParameter[] }> {
  const p = await configured(reg, tenantId, 'returns.recoverableValueMethod', undefined, []);
  if (!p || p.value.kind !== 'ENUM') return { used: [] };
  return { method: p.value.value as RecoverableValueMethod, used: [p] };
}

export interface MoneyLimit {
  readonly amountMinor: string;
  readonly currency: string;
}

/**
 * Counterparty exposure limits (Swetha J): the counterparty-specific setting wins over the ORG
 * setting; absent limits are undefined (no control configured), never zero or unlimited.
 */
export async function resolveCounterpartyLimits(
  reg: ParameterRegistryService,
  tenantId: string,
  counterpartyId: string,
): Promise<{ readonly decisionLimit?: MoneyLimit; readonly cumulativeLimit?: MoneyLimit; readonly used: readonly ResolvedParameter[] }> {
  const money = (p: ResolvedParameter | null): MoneyLimit | undefined =>
    p && p.value.kind === 'MONEY' ? { amountMinor: p.value.amountMinor, currency: p.value.currency } : undefined;
  const d = await configured(reg, tenantId, 'counterparty.decisionExposureLimit', { counterpartyId }, []);
  const c = await configured(reg, tenantId, 'counterparty.cumulativeExposureLimit', { counterpartyId }, []);
  return {
    ...(money(d) ? { decisionLimit: money(d) } : {}),
    ...(money(c) ? { cumulativeLimit: money(c) } : {}),
    used: [...(d ? [d] : []), ...(c ? [c] : [])],
  };
}

/** Reservation validity end from the reservation date; undefined when not configured. */
export async function resolveReservationValidityEnd(
  reg: ParameterRegistryService,
  tenantId: string,
  fromDate: string,
): Promise<{ readonly validUntil?: string; readonly used: readonly ResolvedParameter[] }> {
  const p = await configured(reg, tenantId, 'reservation.validity', undefined, []);
  return p ? { validUntil: addDuration(fromDate, durationOf(p)), used: [p] } : { used: [] };
}

/** Data-freshness threshold: data dated before the returned date is stale; undefined when not configured. */
export async function resolveFreshnessCutoff(
  reg: ParameterRegistryService,
  tenantId: string,
  today: string,
): Promise<{ readonly staleBefore?: string; readonly used: readonly ResolvedParameter[] }> {
  const p = await configured(reg, tenantId, 'data.freshnessThreshold', undefined, []);
  if (!p) return { used: [] };
  const d = durationOf(p);
  const days = d.unit === 'WEEKS' ? d.amount * 7 : d.unit === 'DAYS' ? d.amount : null;
  const staleBefore = days === null ? addDuration(today, { amount: -d.amount, unit: 'MONTHS' }) : addDuration(today, { amount: -days, unit: 'DAYS' });
  return { staleBefore, used: [p] };
}

/** CFG-M20-01: the revalidation headroom tolerance; undefined when not configured. */
export async function resolveRevalidationTolerance(
  reg: ParameterRegistryService,
  tenantId: string,
): Promise<{ readonly tolerance?: MoneyLimit; readonly used: readonly ResolvedParameter[] }> {
  const p = await configured(reg, tenantId, 'revalidation.headroomTolerance', undefined, []);
  if (!p || p.value.kind !== 'MONEY') return { used: [] };
  return { tolerance: { amountMinor: p.value.amountMinor, currency: p.value.currency }, used: [p] };
}

/** V0.3 Q1: the minimum cash buffer; undefined when not configured (feasibility INCOMPLETE). */
export async function resolveCashBuffer(
  reg: ParameterRegistryService,
  tenantId: string,
  overrides: Overrides = [],
): Promise<{ readonly buffer?: MoneyLimit; readonly used: readonly ResolvedParameter[] }> {
  const p = await configured(reg, tenantId, 'cash.minimumBuffer', undefined, overrides);
  if (!p || p.value.kind !== 'MONEY') return { used: [] };
  return { buffer: { amountMinor: p.value.amountMinor, currency: p.value.currency }, used: [p] };
}
