import { addCalendarDays, calendarDaysBetween, parseIsoDate } from '../domain/calendar';
import { DiffluentError } from '../domain/errors';
import { FxPolicy, FxRateInput, SelectedRate, convertMinor, selectRate } from '../engines/finance/fx';
import { BusinessSnapshot, ResourcePosition } from './m02-business-twin';

/**
 * M02 — dated cash projection and feasibility (V0.3 Q1 / BL01; Swetha 2026-12-18 A, B, C, D, F, H).
 *
 * Owned by M02: the single place cash events are derived from a published snapshot. Engines and
 * the analysis pipeline consume its output; nothing else re-derives cash events.
 *
 *  - Pool: unrestricted, unearmarked, transferable cash of ONE legal entity, net of each
 *    account's recorded minimum balance. Restricted, earmarked and non-transferable balances are
 *    reported separately. Unknown transferability, legal entity or earmark = incomplete.
 *  - Receivables: validated expected date, else due date (assumption); past dates are excluded
 *    from inflows until revised (Q1); no date = incomplete. Expected-case path only.
 *  - Payables: revised schedule, else expected date, else due date; overdue = immediate on the
 *    data date (Swetha B); no date = incomplete. Both paths.
 *  - Open POs: the reconciled uninvoiced commitment (never netted twice) on the earliest line
 *    payment date; unknown commitment = incomplete.
 *  - Customer refunds on returns (Swetha H): outflows on the refund date. Both paths.
 *  - Holds (M16) of OTHER decisions on pooled accounts: unbound holds on their required date (data
 *    date when none); bound holds whose obligation is already in the data are not counted again.
 *    The decision under analysis contributes its proposed payments, not its own hold (holds once).
 *  - Daily buckets from the data date to the horizon end; outflows before inflows on each day;
 *    every day's low point is tested against the buffer. Events beyond the horizon are retained
 *    and disclosed.
 *  - Feasibility (Swetha F): FEASIBLE when both the committed-only and expected-case paths stay
 *    at or above the buffer; CONDITIONALLY_FEASIBLE when only the expected case does (with the
 *    receipts it depends on and the date by which they must be revalidated); NOT_FEASIBLE when
 *    the expected case fails; INCOMPLETE when material information is missing.
 */

export type CashFeasibility = 'FEASIBLE' | 'CONDITIONALLY_FEASIBLE' | 'NOT_FEASIBLE' | 'INCOMPLETE';
export type CashEventKind = 'AR_RECEIPT' | 'AP_PAYMENT' | 'PO_COMMITMENT' | 'RETURN_REFUND' | 'HOLD' | 'PROPOSED_PAYMENT' | 'PROPOSED_RECEIPT';
export type DateBasis =
  | 'EXPECTED_DATE'
  | 'DUE_DATE'
  | 'REVISED_SCHEDULE'
  | 'OVERDUE_IMMEDIATE'
  | 'PAYMENT_DATE'
  | 'REFUND_DATE'
  | 'REQUIRED_DATE'
  | 'DATA_DATE_CONSERVATIVE'
  | 'SCHEDULED';

export interface ProjectedCashEvent {
  readonly eventId: string;
  readonly kind: CashEventKind;
  readonly direction: 'INFLOW' | 'OUTFLOW';
  readonly date: string;
  /** Base-currency minor units. */
  readonly amountMinor: number;
  readonly layer: 'FORECAST' | 'COMMITMENT' | 'RESERVATION' | 'PROPOSED' | 'ACTUAL';
  /** Included in the committed-only path. */
  readonly committed: boolean;
  readonly dateBasis: DateBasis;
  readonly original: { readonly currency: string; readonly amountMinor: number };
  readonly fx?: SelectedRate;
  readonly sourceRef: string;
}

export interface CashDay {
  readonly date: string;
  readonly openingMinor: number;
  readonly outflowMinor: number;
  readonly inflowMinor: number;
  /** After the day's outflows, before its inflows (the tested point). */
  readonly lowMinor: number;
  readonly closingMinor: number;
}

export interface CashPathResult {
  readonly path: 'COMMITTED_ONLY' | 'EXPECTED';
  readonly openingMinor: number;
  readonly days: readonly CashDay[];
  readonly minBalanceMinor: number;
  readonly minBalanceDate: string;
  readonly closingMinor: number;
  /** min balance − buffer; null when no buffer is configured. */
  readonly minHeadroomMinor: number | null;
  readonly firstBreachDate: string | null;
  readonly lastBreachDate: string | null;
  /** Outflows on or before the first breach, largest first (at most 10). */
  readonly breachContributors: readonly { readonly eventId: string; readonly kind: CashEventKind; readonly date: string; readonly amountMinor: number; readonly sourceRef: string }[];
}

export interface PoolAccount {
  readonly resourceKey: string;
  readonly legalEntityId?: string;
  readonly currency?: string;
  readonly balanceMinor: number;
  readonly restrictedMinor: number;
  readonly earmarkedMinor?: number;
  readonly minimumBalanceMinor?: number;
  readonly transferable?: boolean;
  readonly included: boolean;
  /** Base-currency amount the account contributes to the pool (may be negative: below its minimum). */
  readonly pooledMinor?: number;
  readonly reason?: 'OTHER_ENTITY' | 'NON_TRANSFERABLE' | 'ENTITY_UNKNOWN' | 'TRANSFERABILITY_UNKNOWN' | 'EARMARK_UNKNOWN' | 'FX_UNAVAILABLE';
  readonly fx?: SelectedRate;
}

export interface IncompleteReason {
  readonly code: string;
  readonly message: string;
  readonly resourceKey?: string;
}

export interface HoldView {
  readonly decisionId: string;
  readonly reservationId: string;
  readonly resourceKey: string;
  readonly heldUnboundMinor: number;
  readonly convertedBoundMinor: number;
  readonly obligationId?: string;
  readonly requiredDate?: string;
}

export interface CashProposal {
  readonly decisionId: string;
  readonly currency: string;
  readonly fxContractRef?: string;
  readonly payments: readonly { readonly date: string; readonly amountMinor: number }[];
  readonly receipts?: readonly { readonly date: string; readonly amountMinor: number; readonly committed: boolean; readonly sourceRef: string }[];
}

export interface CashProjectionInput {
  readonly snapshot: BusinessSnapshot;
  readonly baseCurrency: string;
  readonly horizonEnd: string;
  /** M04 cash.minimumBuffer; undefined = not configured (INCOMPLETE). */
  readonly buffer?: { readonly amountMinor: string; readonly currency: string };
  readonly fx: FxPolicy;
  /** The paying legal entity; optional when the data has exactly one. */
  readonly legalEntityId?: string;
  readonly otherHolds: readonly HoldView[];
  /**
   * M21: bound obligations of earlier versions of the proposal's own decision that the version
   * under analysis carries forward (their unbound holds are replaced, so only the bound part
   * counts, once, unless the obligation is already in the snapshot).
   */
  readonly carriedHolds?: readonly HoldView[];
  readonly proposal?: CashProposal;
}

/**
 * Obligation ids the snapshot already holds: payable invoices (and their POs) and reconciled open
 * POs. A reservation bound to one of these is in the data, so it is never counted a second time.
 */
export function snapshotObligationIds(snap: BusinessSnapshot): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const p of snap.positions) {
    if (p.kind === 'PAYABLE') {
      ids.add(p.canonicalObligationId.replace(/^AP:/, ''));
      if (p.poId) ids.add(p.poId);
    }
  }
  for (const line of snap.poReconciliation?.lines ?? []) ids.add(line.poId);
  return ids;
}

export interface CashProjection {
  readonly engineVersion: 'm02-cash-v1';
  readonly snapshotId: string;
  readonly dataDate: string;
  readonly horizonEnd: string;
  readonly baseCurrency: string;
  readonly legalEntityId?: string;
  readonly bufferMinor: number | null;
  readonly openingPoolMinor: number;
  readonly accounts: readonly PoolAccount[];
  readonly events: readonly ProjectedCashEvent[];
  readonly outsideHorizon: readonly ProjectedCashEvent[];
  readonly excludedReceipts: readonly { readonly resourceKey: string; readonly amountMinor: number; readonly reason: string }[];
  readonly holdsCountedOnce: readonly { readonly reservationId: string; readonly obligationId: string }[];
  readonly committedOnly: CashPathResult;
  readonly expected: CashPathResult;
  readonly feasibility: CashFeasibility;
  readonly incompleteReasons: readonly IncompleteReason[];
  readonly receiptDependencies: readonly { readonly eventId: string; readonly date: string; readonly amountMinor: number; readonly sourceRef: string }[];
  /** CONDITIONALLY_FEASIBLE: the receipts must be revalidated before this date (first committed-only breach). */
  readonly revalidateBefore?: string;
}

const MAX_HORIZON_DAYS = 731;
const CASH_TYPES = ['D01_CASH', 'D02_RECEIVABLES', 'D03_PAYABLES', 'D05_OPEN_PO'] as const;

export function projectCash(input: CashProjectionInput): CashProjection {
  const snap = input.snapshot;
  const dataDate = snap.asOf;
  parseIsoDate(dataDate, 'dataDate');
  parseIsoDate(input.horizonEnd, 'horizonEnd');
  const span = calendarDaysBetween(dataDate, input.horizonEnd);
  if (span < 0) throw new DiffluentError('VALIDATION_ERROR', 'The horizon ends before the data date.');
  if (span > MAX_HORIZON_DAYS) throw new DiffluentError('VALIDATION_ERROR', `The cash horizon exceeds ${MAX_HORIZON_DAYS} days.`);
  if (!/^[A-Z]{3}$/.test(input.baseCurrency)) throw new DiffluentError('VALIDATION_ERROR', 'baseCurrency must be an ISO 4217 code.');

  const reasons: IncompleteReason[] = [];
  const rates: readonly FxRateInput[] = snap.fxRates ?? [];
  if ((snap.schemaVersion ?? 1) < 2) {
    reasons.push({ code: 'SNAPSHOT_SCHEMA_V1', message: 'The snapshot predates dated positions (schema v2); republish it from the source batches.' });
  }
  for (const t of CASH_TYPES) {
    if (snap.coverage.missingReportTypes.includes(t)) reasons.push({ code: 'COVERAGE_MISSING', message: `${t} is missing from the snapshot.` });
    if ((snap.coverage.partialReportTypes ?? []).includes(t)) reasons.push({ code: 'COVERAGE_PARTIAL', message: `${t} was published with quarantined rows excluded.` });
    if ((snap.coverage.staleReportTypes ?? []).includes(t)) reasons.push({ code: 'COVERAGE_STALE', message: `${t} is older than the data-freshness threshold.` });
  }

  // ---- buffer ----------------------------------------------------------------------------
  let bufferMinor: number | null = null;
  if (!input.buffer) {
    reasons.push({ code: 'CASH_BUFFER_NOT_CONFIGURED', message: 'No minimum cash buffer is configured (cash.minimumBuffer); feasibility cannot be established.' });
  } else if (input.buffer.currency !== input.baseCurrency) {
    reasons.push({ code: 'CASH_BUFFER_CURRENCY', message: `The buffer is in ${input.buffer.currency}, not the base currency ${input.baseCurrency}.` });
  } else {
    bufferMinor = Number(input.buffer.amountMinor);
    if (!Number.isSafeInteger(bufferMinor)) throw new DiffluentError('VALIDATION_ERROR', 'Buffer amount is out of range.');
  }

  const convert = (amount: number, currency: string | undefined, direction: 'INFLOW' | 'OUTFLOW', key: string, contractRef?: string): { amount: number; fx?: SelectedRate } | null => {
    if (!currency) {
      reasons.push({ code: 'CURRENCY_UNKNOWN', resourceKey: key, message: `${key}: currency not stated.` });
      return null;
    }
    const sel = selectRate(rates, currency, input.baseCurrency, dataDate, input.fx, contractRef ? { contractRef } : {});
    if (!sel.ok) {
      reasons.push({ code: sel.reason === 'STALE' ? 'FX_RATE_STALE' : sel.reason === 'MISSING' ? 'FX_RATE_MISSING' : 'FX_UNSUPPORTED_CURRENCY', resourceKey: key, message: `${key}: ${sel.message}` });
      return null;
    }
    return { amount: convertMinor(amount, sel.rate, direction), ...(sel.rate.basis === 'IDENTITY' ? {} : { fx: sel.rate }) };
  };

  // ---- legal entity and pool --------------------------------------------------------------
  const cash = snap.positions.filter((p) => p.kind === 'CASH');
  const entities = Array.from(new Set(cash.map((p) => p.legalEntityId).filter((e): e is string => e !== undefined))).sort();
  let entity = input.legalEntityId;
  if (!entity) {
    if (entities.length === 1 && cash.every((p) => p.legalEntityId !== undefined)) entity = entities[0];
    else if (entities.length > 1) reasons.push({ code: 'LEGAL_ENTITY_AMBIGUOUS', message: `The data has ${entities.length} legal entities; the decision must name its paying entity.` });
  } else if (!entities.includes(entity)) {
    reasons.push({ code: 'LEGAL_ENTITY_NO_CASH', message: `No cash account is recorded for legal entity ${entity}.` });
  }
  if (entities.length > 1) {
    reasons.push({ code: 'OBLIGATION_ENTITY_UNKNOWN', message: 'Receivables and payables do not state a legal entity, so they cannot be attributed when several entities exist.' });
  }

  const accounts: PoolAccount[] = [];
  let opening = 0;
  for (const p of cash) {
    const baseAcct = {
      resourceKey: p.resourceKey,
      ...(p.legalEntityId ? { legalEntityId: p.legalEntityId } : {}),
      ...(p.currency ? { currency: p.currency } : {}),
      balanceMinor: p.actualMinor ?? 0,
      restrictedMinor: p.restrictedMinor ?? 0,
      ...(p.earmarkedMinor !== undefined ? { earmarkedMinor: p.earmarkedMinor } : {}),
      ...(p.minimumBalanceMinor !== undefined ? { minimumBalanceMinor: p.minimumBalanceMinor } : {}),
      ...(p.transferable !== undefined ? { transferable: p.transferable } : {}),
    };
    const free = (p.actualMinor ?? 0) - (p.restrictedMinor ?? 0);
    if (p.legalEntityId === undefined) {
      accounts.push({ ...baseAcct, included: false, reason: 'ENTITY_UNKNOWN' });
      if (free > 0) reasons.push({ code: 'CASH_LEGAL_ENTITY_UNKNOWN', resourceKey: p.resourceKey, message: `${p.resourceKey}: legal entity unknown; it cannot be pooled.` });
      continue;
    }
    if (entity !== undefined && p.legalEntityId !== entity) {
      accounts.push({ ...baseAcct, included: false, reason: 'OTHER_ENTITY' });
      continue;
    }
    if (p.transferable === false) {
      accounts.push({ ...baseAcct, included: false, reason: 'NON_TRANSFERABLE' });
      continue;
    }
    if (p.transferable === undefined) {
      accounts.push({ ...baseAcct, included: false, reason: 'TRANSFERABILITY_UNKNOWN' });
      if (free > 0) reasons.push({ code: 'CASH_TRANSFERABILITY_UNKNOWN', resourceKey: p.resourceKey, message: `${p.resourceKey}: transferability unknown; it cannot be pooled.` });
      continue;
    }
    if (p.earmarkedMinor === undefined) {
      accounts.push({ ...baseAcct, included: false, reason: 'EARMARK_UNKNOWN' });
      if (free > 0) reasons.push({ code: 'CASH_EARMARK_UNKNOWN', resourceKey: p.resourceKey, message: `${p.resourceKey}: earmarked amount unknown.` });
      continue;
    }
    // May be negative: an account below its own recorded minimum must be topped up from the pool.
    const local = free - p.earmarkedMinor - (p.minimumBalanceMinor ?? 0);
    const conv = convert(Math.abs(local), p.currency, local >= 0 ? 'INFLOW' : 'OUTFLOW', p.resourceKey);
    if (!conv) {
      accounts.push({ ...baseAcct, included: false, reason: 'FX_UNAVAILABLE' });
      continue;
    }
    const pooled = local >= 0 ? conv.amount : -conv.amount;
    opening += pooled;
    accounts.push({ ...baseAcct, included: true, pooledMinor: pooled, ...(conv.fx ? { fx: conv.fx } : {}) });
  }
  const pooledKeys = new Set(accounts.filter((a) => a.included).map((a) => a.resourceKey));

  // ---- events -----------------------------------------------------------------------------
  const all: ProjectedCashEvent[] = [];
  const excludedReceipts: { resourceKey: string; amountMinor: number; reason: string }[] = [];
  const push = (e: Omit<ProjectedCashEvent, 'amountMinor' | 'fx'> & { origAmount: number; currency?: string; contractRef?: string }) => {
    if (e.origAmount <= 0) return;
    const conv = convert(e.origAmount, e.currency, e.direction, e.sourceRef, e.contractRef);
    if (!conv) return;
    const { origAmount: _o, currency: _c, contractRef: _r, ...rest } = e;
    all.push({ ...rest, amountMinor: conv.amount, ...(conv.fx ? { fx: conv.fx } : {}) });
  };
  const onOrAfterDataDate = (d: string) => (d < dataDate ? dataDate : d);

  for (const p of snap.positions) {
    if (p.kind === 'RECEIVABLE') {
      const amount = p.forecastMinor ?? 0;
      if (amount <= 0) continue;
      const t = p.timing;
      if (!t || t.basis === 'UNKNOWN' || !t.date) {
        reasons.push({ code: 'AR_TIMING_UNKNOWN', resourceKey: p.resourceKey, message: `${p.resourceKey}: no expected or due date.` });
        continue;
      }
      if (t.overdue) {
        excludedReceipts.push({ resourceKey: p.resourceKey, amountMinor: amount, reason: `collection date ${t.date} has passed; excluded until revised` });
        continue;
      }
      push({ eventId: `AR:${p.canonicalObligationId}`, kind: 'AR_RECEIPT', direction: 'INFLOW', date: t.date, layer: 'FORECAST', committed: false, dateBasis: t.basis === 'DUE_DATE' ? 'DUE_DATE' : 'EXPECTED_DATE', original: { currency: p.currency ?? '?', amountMinor: amount }, sourceRef: p.sourceRowRef, origAmount: amount, currency: p.currency });
    } else if (p.kind === 'PAYABLE') {
      const amount = p.committedMinor ?? 0;
      if (amount <= 0) continue;
      const t = p.timing;
      if (!t || t.basis === 'UNKNOWN' || !t.date) {
        reasons.push({ code: 'AP_TIMING_UNKNOWN', resourceKey: p.resourceKey, message: `${p.resourceKey}: no payment, expected or due date.` });
        continue;
      }
      const basis: DateBasis = t.overdue ? 'OVERDUE_IMMEDIATE' : t.basis === 'REVISED_SCHEDULE' ? 'REVISED_SCHEDULE' : t.basis === 'DUE_DATE' ? 'DUE_DATE' : 'EXPECTED_DATE';
      push({ eventId: `AP:${p.canonicalObligationId}`, kind: 'AP_PAYMENT', direction: 'OUTFLOW', date: onOrAfterDataDate(t.date), layer: 'COMMITMENT', committed: true, dateBasis: basis, original: { currency: p.currency ?? '?', amountMinor: amount }, sourceRef: p.sourceRowRef, origAmount: amount, currency: p.currency });
    } else if (p.kind === 'RETURN') {
      const amount = p.refundMinor ?? 0;
      if (amount <= 0 || !p.refundDate) continue;
      push({ eventId: `REFUND:${p.canonicalObligationId}`, kind: 'RETURN_REFUND', direction: 'OUTFLOW', date: onOrAfterDataDate(p.refundDate), layer: 'COMMITMENT', committed: true, dateBasis: p.refundDate < dataDate ? 'OVERDUE_IMMEDIATE' : 'REFUND_DATE', original: { currency: p.currency ?? '?', amountMinor: amount }, sourceRef: p.sourceRowRef, origAmount: amount, currency: p.currency });
    }
  }

  // Open POs: the reconciled uninvoiced commitment, on the earliest line payment date.
  const poLines = snap.positions.filter((p) => p.kind === 'OPEN_PO');
  const obligationIds = snapshotObligationIds(snap);
  if (poLines.length > 0 && !snap.poReconciliation) {
    reasons.push({ code: 'PO_RECONCILIATION_UNAVAILABLE', message: 'Open POs exist but there is no payables data to reconcile them against.' });
  }
  for (const line of snap.poReconciliation?.lines ?? []) {
    if (line.uninvoicedMinor === null) {
      reasons.push({ code: 'PO_COMMITMENT_UNKNOWN', resourceKey: `PO:${line.poId}`, message: `PO ${line.poId}: the uninvoiced commitment is unknown (D05 meaning not configured for its source, with invoices matched).` });
      continue;
    }
    const dates = poLines.filter((p) => p.poId === line.poId && p.paymentDate).map((p) => p.paymentDate!).sort();
    if (line.uninvoicedMinor > 0 && dates.length === 0) {
      reasons.push({ code: 'PO_PAYMENT_DATE_UNKNOWN', resourceKey: `PO:${line.poId}`, message: `PO ${line.poId}: no payment date.` });
      continue;
    }
    const first = dates[0];
    if (!first) continue;
    push({ eventId: `PO:${line.poId}`, kind: 'PO_COMMITMENT', direction: 'OUTFLOW', date: onOrAfterDataDate(first), layer: 'COMMITMENT', committed: true, dateBasis: first < dataDate ? 'OVERDUE_IMMEDIATE' : 'PAYMENT_DATE', original: { currency: line.currency ?? '?', amountMinor: line.uninvoicedMinor }, sourceRef: line.sourceRefs.join('|'), origAmount: line.uninvoicedMinor, currency: line.currency });
  }

  // Holds of other decisions on pooled accounts (holds once), then the bound obligations the
  // proposal's own decision carries from earlier versions (their unbound holds are replaced).
  const holdsCountedOnce: { reservationId: string; obligationId: string }[] = [];
  const holds = [
    ...input.otherHolds.filter((h) => !(input.proposal && h.decisionId === input.proposal.decisionId)).map((h) => ({ h, unbound: true })),
    ...(input.carriedHolds ?? []).map((h) => ({ h, unbound: false })),
  ];
  for (const { h, unbound } of holds) {
    if (!h.resourceKey.startsWith('CASH:') || !pooledKeys.has(h.resourceKey)) continue;
    const acct = cash.find((p) => p.resourceKey === h.resourceKey);
    const date = h.requiredDate ? onOrAfterDataDate(h.requiredDate) : dataDate;
    const basis: DateBasis = h.requiredDate ? (h.requiredDate < dataDate ? 'OVERDUE_IMMEDIATE' : 'REQUIRED_DATE') : 'DATA_DATE_CONSERVATIVE';
    if (unbound) push({ eventId: `HOLD:${h.reservationId}:unbound`, kind: 'HOLD', direction: 'OUTFLOW', date, layer: 'RESERVATION', committed: true, dateBasis: basis, original: { currency: acct?.currency ?? '?', amountMinor: h.heldUnboundMinor }, sourceRef: `m16:${h.reservationId}`, origAmount: h.heldUnboundMinor, currency: acct?.currency });
    if (h.convertedBoundMinor > 0) {
      if (h.obligationId && obligationIds.has(h.obligationId)) {
        holdsCountedOnce.push({ reservationId: h.reservationId, obligationId: h.obligationId });
      } else {
        push({ eventId: `HOLD:${h.reservationId}:bound`, kind: 'HOLD', direction: 'OUTFLOW', date, layer: 'RESERVATION', committed: true, dateBasis: basis, original: { currency: acct?.currency ?? '?', amountMinor: h.convertedBoundMinor }, sourceRef: `m16:${h.reservationId}`, origAmount: h.convertedBoundMinor, currency: acct?.currency });
      }
    }
  }

  // The decision under analysis.
  if (input.proposal) {
    const pr = input.proposal;
    pr.payments.forEach((pay, i) => {
      parseIsoDate(pay.date, 'payment date');
      push({ eventId: `PROPOSED:${pr.decisionId}:pay${i + 1}`, kind: 'PROPOSED_PAYMENT', direction: 'OUTFLOW', date: onOrAfterDataDate(pay.date), layer: 'PROPOSED', committed: true, dateBasis: pay.date < dataDate ? 'OVERDUE_IMMEDIATE' : 'SCHEDULED', original: { currency: pr.currency, amountMinor: pay.amountMinor }, sourceRef: `m05:${pr.decisionId}`, origAmount: pay.amountMinor, currency: pr.currency, contractRef: pr.fxContractRef });
    });
    (pr.receipts ?? []).forEach((r, i) => {
      parseIsoDate(r.date, 'receipt date');
      if (r.date < dataDate) return;
      push({ eventId: `PROPOSED:${pr.decisionId}:rcpt${i + 1}`, kind: 'PROPOSED_RECEIPT', direction: 'INFLOW', date: r.date, layer: 'PROPOSED', committed: r.committed, dateBasis: 'SCHEDULED', original: { currency: pr.currency, amountMinor: r.amountMinor }, sourceRef: r.sourceRef, origAmount: r.amountMinor, currency: pr.currency, contractRef: pr.fxContractRef });
    });
  }

  all.sort((a, b) => a.date.localeCompare(b.date) || (a.direction === b.direction ? 0 : a.direction === 'OUTFLOW' ? -1 : 1) || a.eventId.localeCompare(b.eventId));
  const events = all.filter((e) => e.date <= input.horizonEnd);
  const outsideHorizon = all.filter((e) => e.date > input.horizonEnd);

  const committedOnly = runPath('COMMITTED_ONLY', opening, events.filter((e) => e.committed), dataDate, span, bufferMinor);
  const expected = runPath('EXPECTED', opening, events, dataDate, span, bufferMinor);

  let feasibility: CashFeasibility;
  let receiptDependencies: CashProjection['receiptDependencies'] = [];
  let revalidateBefore: string | undefined;
  if (reasons.length > 0 || bufferMinor === null) feasibility = 'INCOMPLETE';
  else if (expected.firstBreachDate !== null) feasibility = 'NOT_FEASIBLE';
  else if (committedOnly.firstBreachDate !== null) {
    feasibility = 'CONDITIONALLY_FEASIBLE';
    receiptDependencies = events
      .filter((e) => !e.committed && e.direction === 'INFLOW' && e.date <= committedOnly.lastBreachDate!)
      .map((e) => ({ eventId: e.eventId, date: e.date, amountMinor: e.amountMinor, sourceRef: e.sourceRef }));
    revalidateBefore = committedOnly.firstBreachDate;
  } else feasibility = 'FEASIBLE';

  return {
    engineVersion: 'm02-cash-v1',
    snapshotId: snap.id,
    dataDate,
    horizonEnd: input.horizonEnd,
    baseCurrency: input.baseCurrency,
    ...(entity ? { legalEntityId: entity } : {}),
    bufferMinor,
    openingPoolMinor: opening,
    accounts,
    events,
    outsideHorizon,
    excludedReceipts,
    holdsCountedOnce,
    committedOnly,
    expected,
    feasibility,
    incompleteReasons: dedupeReasons(reasons),
    receiptDependencies,
    ...(revalidateBefore ? { revalidateBefore } : {}),
  };
}

function runPath(path: CashPathResult['path'], opening: number, events: readonly ProjectedCashEvent[], dataDate: string, span: number, buffer: number | null): CashPathResult {
  const byDate = new Map<string, { out: number; in: number }>();
  for (const e of events) {
    const b = byDate.get(e.date) ?? { out: 0, in: 0 };
    if (e.direction === 'OUTFLOW') b.out += e.amountMinor;
    else b.in += e.amountMinor;
    byDate.set(e.date, b);
  }
  const days: CashDay[] = [];
  let bal = opening;
  let minBal = opening;
  let minDate = dataDate;
  let firstBreach: string | null = null;
  let lastBreach: string | null = null;
  for (let i = 0; i <= span; i++) {
    const date = addCalendarDays(dataDate, i);
    const b = byDate.get(date) ?? { out: 0, in: 0 };
    const low = bal - b.out;
    const close = low + b.in;
    if (!Number.isSafeInteger(low) || !Number.isSafeInteger(close)) throw new DiffluentError('VALIDATION_ERROR', 'Cash projection exceeds the safe integer range.');
    days.push({ date, openingMinor: bal, outflowMinor: b.out, inflowMinor: b.in, lowMinor: low, closingMinor: close });
    if (low < minBal) {
      minBal = low;
      minDate = date;
    }
    if (buffer !== null && low < buffer) {
      firstBreach ??= date;
      lastBreach = date;
    }
    bal = close;
  }
  const breachContributors = firstBreach
    ? events
        .filter((e) => e.direction === 'OUTFLOW' && e.date <= firstBreach!)
        .sort((a, b) => b.amountMinor - a.amountMinor || a.eventId.localeCompare(b.eventId))
        .slice(0, 10)
        .map((e) => ({ eventId: e.eventId, kind: e.kind, date: e.date, amountMinor: e.amountMinor, sourceRef: e.sourceRef }))
    : [];
  return {
    path,
    openingMinor: opening,
    days,
    minBalanceMinor: minBal,
    minBalanceDate: minDate,
    closingMinor: bal,
    minHeadroomMinor: buffer === null ? null : minBal - buffer,
    firstBreachDate: firstBreach,
    lastBreachDate: lastBreach,
    breachContributors,
  };
}

function dedupeReasons(reasons: readonly IncompleteReason[]): IncompleteReason[] {
  const seen = new Set<string>();
  const out: IncompleteReason[] = [];
  for (const r of reasons) {
    const k = `${r.code}|${r.resourceKey ?? ''}|${r.message}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

/** Convenience for the analysis pipeline: the positions of one kind (typed). */
export function positionsOf(snapshot: BusinessSnapshot, kind: ResourcePosition['kind']): readonly ResourcePosition[] {
  return snapshot.positions.filter((p) => p.kind === kind);
}
