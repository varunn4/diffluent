import { addDecimal, compareDecimal, subtractDecimal } from '../domain/decimal';
import type { ReservationLine } from '../governance/m16-reservation';
import type { BusinessSnapshot } from '../services/m02-business-twin';
import { HoldView, snapshotObligationIds } from '../services/m02-cash-projection';
import type { DecisionVersionRecord, PaymentScheduleItem } from '../services/m05-decision-intake';
import type { ActualEventRecord } from '../services/m19-execution';

/**
 * Remaining scope of a decision version against a snapshot (M20 / M21, BL05 V01: "recompute
 * remaining unbound scope plus binding/actual events; no change to executed facts").
 *
 * The analysis of a version that has started execution must not count twice what the snapshot
 * already holds. From the decision's own M16 reservation lines and its evidenced M19 actuals:
 *
 *  cash   The amount the snapshot already represents is the larger of (a) the bound amounts whose
 *         obligation (payable invoice or PO) is in the snapshot and (b) the evidenced payments in
 *         the decision currency dated on or before the data date. Each is a lower bound of what the
 *         data holds, so the larger one never removes more than the data contains (conservative:
 *         anything not proven to be in the data stays a planned outflow). It is taken off the
 *         EARLIEST scheduled payments; released (cancelled) unbound amounts come off the LATEST.
 *  stock  Evidenced receipts dated on or before the data date (in the decision's unit) and the
 *         pending D05 quantity of the decision's own bound POs are already in the data; the rest
 *         is still to be delivered. Anything that cannot be established makes the remaining
 *         quantity unknown (the stock step is then INCOMPLETE), never zero.
 *  holds  Bound obligations of EARLIER versions of the same decision are carried (their unbound
 *         holds are replaceable by this version, M21-R02); they count once, as committed outflows,
 *         unless their obligation is already in the snapshot.
 *
 * Engineering interpretation, pending business-owner confirmation (DEC-008): reservation amounts
 * are read in the decision currency, as M15/M16 compare them with the approved amount.
 */
export interface RemainingScopeAdjustments {
  readonly representedCashMinor: number;
  readonly representedBasis: 'NONE' | 'BOUND_OBLIGATIONS_IN_SNAPSHOT' | 'PAYMENTS_BY_DATA_DATE';
  readonly releasedCashMinor: number;
  readonly receivedQty: string;
  readonly pendingPoQty: string;
  readonly boundInSnapshot: readonly string[];
  readonly boundNotInSnapshot: readonly string[];
  readonly carriedReservationIds: readonly string[];
}

export interface RemainingScope {
  /** False = nothing executed, bound, released or carried: the version is analysed as entered. */
  readonly adjusted: boolean;
  readonly payments: readonly PaymentScheduleItem[];
  /** Remaining quantity (exact decimal text); undefined = cannot be established (quantityIssues). */
  readonly quantity?: string;
  readonly carriedHolds: readonly HoldView[];
  readonly adjustments: RemainingScopeAdjustments;
  readonly quantityIssues: readonly string[];
  readonly notes: readonly string[];
}

export function remainingScopeOf(input: {
  readonly decision: DecisionVersionRecord;
  readonly snapshot: BusinessSnapshot;
  readonly lines: readonly ReservationLine[];
  readonly actuals: readonly ActualEventRecord[];
  /** M21 plan: the remainder is measured even when its delivery date has passed (it is being re-planned). */
  readonly forRecoveryPlan?: boolean;
}): RemainingScope {
  const d = input.decision;
  const asOf = input.snapshot.asOf;
  const notes: string[] = [];
  const quantityIssues: string[] = [];
  const mineLines = input.lines.filter((l) => l.decisionId === d.decisionId);
  const own = mineLines.filter((l) => l.decisionVersion === d.recordVersion);
  const carried = mineLines.filter((l) => l.decisionVersion < d.recordVersion && l.convertedBoundMinor > 0);
  const carriedHolds: HoldView[] = carried.map((l) => ({
    decisionId: l.decisionId,
    reservationId: l.reservationId,
    resourceKey: l.resourceKey,
    heldUnboundMinor: 0,
    convertedBoundMinor: l.convertedBoundMinor,
    ...(l.obligationId ? { obligationId: l.obligationId } : {}),
    ...(l.requiredDate ? { requiredDate: l.requiredDate } : {}),
  }));

  // ---- cash ----------------------------------------------------------------------------------
  const obligations = snapshotObligationIds(input.snapshot);
  const cashLines = own.filter((l) => l.resourceKey.startsWith('CASH:'));
  const boundIds = Array.from(new Set(own.filter((l) => l.obligationId && l.convertedBoundMinor > 0).map((l) => l.obligationId!))).sort();
  const boundInSnapshot = boundIds.filter((id) => obligations.has(id));
  const boundNotInSnapshot = boundIds.filter((id) => !obligations.has(id));
  const boundPresent = cashLines.filter((l) => l.obligationId && obligations.has(l.obligationId)).reduce((s, l) => s + l.convertedBoundMinor, 0);
  const evidenced = input.actuals.filter((e) => e.decisionId === d.decisionId && e.decisionVersion === d.recordVersion && e.verifiedFinancialExecution && e.effectiveDate <= asOf);
  let paid = 0;
  for (const e of evidenced.filter((x) => x.eventType === 'PAYMENT')) {
    const amount = e.amountMinor === undefined ? NaN : Number(e.amountMinor);
    if (e.currency !== d.currency || !Number.isSafeInteger(amount)) {
      notes.push(`PAYMENT_NOT_COUNTED: ${e.eventId} (${e.currency ?? 'no currency'}) is not in ${d.currency}; it stays a planned outflow (conservative).`);
      continue;
    }
    paid += amount;
  }
  const total = d.payments.reduce((s, p) => s + p.amountMinor, 0);
  const represented = Math.min(total, Math.max(boundPresent, paid));
  const representedBasis: RemainingScopeAdjustments['representedBasis'] = represented === 0 ? 'NONE' : boundPresent >= paid ? 'BOUND_OBLIGATIONS_IN_SNAPSHOT' : 'PAYMENTS_BY_DATA_DATE';
  const released = Math.min(total - represented, cashLines.reduce((s, l) => s + l.releasedMinor, 0));
  const ordered = d.payments.map((p, i) => ({ p, i, left: p.amountMinor })).sort((a, b) => a.p.date.localeCompare(b.p.date) || a.i - b.i);
  let r = represented;
  for (const x of ordered) {
    const take = Math.min(r, x.left);
    x.left -= take;
    r -= take;
  }
  let rel = released;
  for (const x of [...ordered].reverse()) {
    const take = Math.min(rel, x.left);
    x.left -= take;
    rel -= take;
  }
  const payments = ordered.filter((x) => x.left > 0).sort((a, b) => a.i - b.i).map((x) => ({ ...x.p, amountMinor: x.left }));
  if (boundNotInSnapshot.length > 0) notes.push(`BOUND_NOT_IN_SNAPSHOT: ${boundNotInSnapshot.join(', ')} stay planned outflows on the scheduled dates (conservative).`);

  // ---- stock ---------------------------------------------------------------------------------
  let received = '0';
  for (const e of evidenced.filter((x) => x.eventType === 'RECEIPT')) {
    if (e.qty === undefined) continue;
    if (e.unit !== d.unit) {
      quantityIssues.push(`RECEIPT_UNIT: receipt ${e.eventId} is recorded in ${e.unit ?? 'no unit'}, not ${d.unit}; the remaining quantity cannot be established.`);
      continue;
    }
    received = addDecimal(received, e.qty);
  }
  let pending = '0';
  for (const p of input.snapshot.positions) {
    if (p.kind !== 'OPEN_PO' || !p.poId || !boundIds.includes(p.poId) || p.sku !== d.sku || (d.locationId && p.locationId !== d.locationId)) continue;
    if (p.actualQty === undefined || (p.unit !== undefined && p.unit !== d.unit)) {
      quantityIssues.push(`BOUND_PO_QTY: ${p.resourceKey} has no pending quantity in ${d.unit}; the remaining quantity cannot be established.`);
      continue;
    }
    pending = addDecimal(pending, p.actualQty);
  }
  let quantity: string | undefined;
  if (quantityIssues.length === 0) {
    const rest = subtractDecimal(subtractDecimal(d.quantity, received), pending);
    if (compareDecimal(rest, '0') < 0) notes.push(`DELIVERED_BEYOND_QUANTITY: ${received} received and ${pending} pending on bound POs exceed the ${d.quantity} ${d.unit} decided.`);
    quantity = compareDecimal(rest, '0') < 0 ? '0' : rest;
    // On newer data, an undelivered remainder that was due before the data date has no valid date.
    if (!input.forRecoveryPlan && input.snapshot.id !== d.snapshotId && compareDecimal(quantity, '0') > 0 && d.deliveryDate && d.deliveryDate < asOf) {
      quantityIssues.push(`DELIVERY_OVERDUE: ${quantity} ${d.unit} were due on ${d.deliveryDate}, before the data date ${asOf}; a revised delivery date is needed (recovery).`);
      quantity = undefined;
    }
  }

  const adjusted =
    represented > 0 || released > 0 || compareDecimal(received, '0') !== 0 || compareDecimal(pending, '0') !== 0 || carriedHolds.length > 0 || quantityIssues.length > 0 || notes.length > 0;
  return {
    adjusted,
    payments: adjusted ? payments : d.payments,
    ...(adjusted ? (quantity !== undefined ? { quantity } : {}) : { quantity: d.quantity }),
    carriedHolds,
    adjustments: {
      representedCashMinor: represented,
      representedBasis,
      releasedCashMinor: released,
      receivedQty: received,
      pendingPoQty: pending,
      boundInSnapshot,
      boundNotInSnapshot,
      carriedReservationIds: carried.map((l) => l.reservationId),
    },
    quantityIssues,
    notes,
  };
}
