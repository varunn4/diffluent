import { errResult, newTraceId, okResult } from '../../domain/result';
import { Result } from '../../domain/types';
import { ApprovedRulesMap, isRuleApproved } from '../registry';

/**
 * M08 — Stock-out classification (BL02; V0.3 Q2, V0.3.1 C4/C5).
 *
 * Required demand = every CONFIRMED outstanding customer order due on or before the planning
 * horizon end, INCLUDING overdue orders (treated as due on the data date). Unconfirmed orders are
 * not required demand; they are reported. Criticality is carried through when supplied.
 *
 * DEC-007 (decision 5): an order is CONFIRMED only from explicit source confirmation or an approved
 * data-mapping rule. UNKNOWN confirmation is uncertain demand: it is never required demand, never
 * merged with confirmed demand, and is reported separately with a warning so FEASIBLE is not
 * presented as covering it.
 * DEC-007 (decision 6): there is no default safety-stock policy. When none is configured and the
 * decision creates or worsens a safety-stock breach, feasibility is UNAVAILABLE
 * (SAFETY_POLICY_NOT_CONFIGURED); otherwise the missing configuration is reported as a warning.
 *
 * The decision is compared with the baseline (the same position without the decision), using
 * confirmed receipts only:
 *   - stock missing or unverified                → FEASIBILITY_UNAVAILABLE
 *   - a mandatory, non-waivable policy is breached → BLOCKED
 *   - the decision creates or worsens a shortage   → BLOCKED
 *   - HARD safety-stock policy breached or worsened by the decision → BLOCKED (SOFT → warning;
 *     not configured → FEASIBILITY_UNAVAILABLE)
 *   - no unmet required demand                     → FEASIBLE (zero stock → warning)
 *   - shortage reduced but not removed             → CONDITIONAL_IMPROVEMENT: conditional approval
 *     and execution are allowed only once the residual shortage is assigned to an owner and tracked
 *   - shortage unchanged (pre-existing, unrelated) → FEASIBLE_WITH_PRE_EXISTING_SHORTAGE: reported
 *     separately; the decision is not rejected for it, and full feasibility is not certified.
 * A result that relies on unconfirmed replenishment is flagged as conditional.
 */

export type OrderConfirmation = 'CONFIRMED' | 'UNCONFIRMED' | 'UNKNOWN';

export interface CustomerOrder {
  readonly orderId: string;
  readonly dueDate: string;
  readonly qty: number;
  /** DEC-007: CONFIRMED only from explicit source confirmation or an approved mapping rule. */
  readonly confirmation: OrderConfirmation;
  /** Optional (C4). */
  readonly criticality?: string;
}

export interface StockMovement {
  readonly eventId: string;
  readonly date: string;
  readonly kind: 'RECEIPT' | 'DEMAND';
  readonly qty: number;
  /** Unconfirmed replenishment never establishes feasibility on its own. */
  readonly confirmed: boolean;
}

export type SafetyStockPolicyMode = 'HARD' | 'SOFT';

export interface StockOutInput {
  readonly dataDate: string;
  /** Resolved from the M04 parameter `stock.planningHorizon`; undefined = not configured. */
  readonly planningHorizonEnd?: string;
  /** Undefined or unverified = feasibility unavailable. */
  readonly openingStock?: { readonly qty: number; readonly verified: boolean };
  readonly orders: readonly CustomerOrder[];
  readonly baselineMovements: readonly StockMovement[];
  readonly decisionId: string;
  readonly decisionMovements: readonly StockMovement[];
  readonly safetyStock: number;
  /** Resolved from the M04 parameter `stock.safetyStockPolicy`; undefined = not configured (no default, DEC-007). */
  readonly safetyStockPolicy?: SafetyStockPolicyMode;
  /** Non-waivable policy breaches reported by M13; any entry blocks. */
  readonly mandatoryPolicyBreaches?: readonly string[];
  readonly approvedRules?: ApprovedRulesMap;
}

export type StockOutClassification =
  | 'FEASIBLE'
  | 'QUALIFIED_FEASIBLE'
  | 'FEASIBLE_WITH_PRE_EXISTING_SHORTAGE'
  | 'CONDITIONAL_IMPROVEMENT'
  | 'BLOCKED'
  | 'FEASIBILITY_UNAVAILABLE';

export type StockOutReason =
  | 'STOCK_UNVERIFIED'
  | 'MANDATORY_POLICY'
  | 'CREATES_OR_WORSENS_SHORTAGE'
  | 'HARD_SAFETY_STOCK'
  | 'SAFETY_POLICY_NOT_CONFIGURED'
  | 'RESIDUAL_SHORTAGE'
  | 'UNKNOWN_CONFIRMATION_DEMAND_EXCLUDED';

export type StockOutWarning =
  | 'ZERO_STOCK'
  | 'SAFETY_STOCK_SOFT_BREACH'
  | 'PRE_EXISTING_SAFETY_STOCK_BREACH'
  | 'DEPENDS_ON_UNCONFIRMED_REPLENISHMENT'
  | 'SAFETY_POLICY_NOT_CONFIGURED'
  | 'UNKNOWN_CONFIRMATION_DEMAND_EXCLUDED';

export interface ScenarioStockPosition {
  readonly unmetRequiredUnits: number;
  readonly minStock: number;
  readonly endingStock: number;
  readonly safetyStockBreached: boolean;
  readonly unmetOrders: readonly { readonly orderId: string; readonly unmetUnits: number; readonly criticality?: string }[];
}

export interface StockOutResult {
  readonly engineVersion: 'm08-stockout-v0.3.1';
  readonly classification: StockOutClassification;
  readonly reasons: readonly StockOutReason[];
  readonly warnings: readonly StockOutWarning[];
  readonly requiredDemandUnits: number;
  readonly overdueOrderIds: readonly string[];
  readonly unconfirmedOrderIdsExcluded: readonly string[];
  /** DEC-007: orders whose confirmation is UNKNOWN (uncertain demand), kept apart from required demand. */
  readonly unknownConfirmationOrderIdsExcluded: readonly string[];
  readonly uncertainDemandUnits: number;
  readonly baseline: ScenarioStockPosition;
  readonly withDecision: ScenarioStockPosition;
  /** withDecision including unconfirmed replenishment (disclosure only). */
  readonly withUnconfirmedReplenishment: ScenarioStockPosition;
  /** Units of required demand still unmet with the decision (the residual to assign and track). */
  readonly residualShortageUnits: number;
  readonly requiresResidualAssignment: boolean;
}

const isDate = (s: string | undefined): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const isQty = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function simulate(
  opening: number,
  requiredOrders: readonly CustomerOrder[],
  dataDate: string,
  horizonEnd: string,
  movements: readonly StockMovement[],
  safetyStock: number,
): ScenarioStockPosition {
  type Ev = { date: string; kind: 'RECEIPT' | 'DEMAND' | 'ORDER'; qty: number; id: string; criticality?: string };
  const events: Ev[] = [
    ...requiredOrders.map((o) => ({ date: o.dueDate < dataDate ? dataDate : o.dueDate, kind: 'ORDER' as const, qty: o.qty, id: o.orderId, criticality: o.criticality })),
    ...movements.filter((m) => m.date <= horizonEnd).map((m) => ({ date: m.date < dataDate ? dataDate : m.date, kind: m.kind, qty: m.qty, id: m.eventId })),
  ];
  // Same day: receipts first (M08 convention), then demand, deterministic by id.
  events.sort((a, b) => (a.date !== b.date ? a.date.localeCompare(b.date) : a.kind === b.kind ? a.id.localeCompare(b.id) : a.kind === 'RECEIPT' ? -1 : b.kind === 'RECEIPT' ? 1 : a.id.localeCompare(b.id)));
  let stock = opening;
  let minStock = stock;
  let unmet = 0;
  const unmetOrders: { orderId: string; unmetUnits: number; criticality?: string }[] = [];
  for (const e of events) {
    if (e.kind === 'RECEIPT') {
      stock += e.qty;
      continue;
    }
    const filled = Math.min(stock, e.qty);
    stock -= filled;
    if (stock < minStock) minStock = stock;
    if (e.kind === 'ORDER' && filled < e.qty) {
      unmet += e.qty - filled;
      unmetOrders.push({ orderId: e.id, unmetUnits: e.qty - filled, ...(e.criticality ? { criticality: e.criticality } : {}) });
    }
  }
  return { unmetRequiredUnits: unmet, minStock, endingStock: stock, safetyStockBreached: minStock < safetyStock, unmetOrders };
}

export function classifyStockOut(input: StockOutInput): Result<StockOutResult> {
  const traceId = newTraceId();
  if (!isRuleApproved(input.approvedRules, 'BL02')) {
    return errResult('PENDING_BUSINESS_RULE', [{ field: 'BL02', message: 'Stock-out classification requires the active stock-out rule (BL02).' }], traceId);
  }
  if (!isDate(input.dataDate)) return errResult('VALIDATION_ERROR', [{ field: 'dataDate', message: 'dataDate must be YYYY-MM-DD.' }], traceId);
  if (input.planningHorizonEnd === undefined) {
    return errResult('INCOMPLETE', [{ field: 'stock.planningHorizon', message: 'The planning horizon is not configured; required demand cannot be established.' }], traceId);
  }
  if (!isDate(input.planningHorizonEnd) || input.planningHorizonEnd < input.dataDate) {
    return errResult('VALIDATION_ERROR', [{ field: 'planningHorizonEnd', message: 'The planning horizon must end on or after the data date.' }], traceId);
  }
  if (input.safetyStockPolicy !== undefined && input.safetyStockPolicy !== 'HARD' && input.safetyStockPolicy !== 'SOFT') {
    return errResult('VALIDATION_ERROR', [{ field: 'safetyStockPolicy', message: 'Safety-stock policy must be HARD or SOFT.' }], traceId);
  }
  if (!isQty(input.safetyStock)) return errResult('VALIDATION_ERROR', [{ field: 'safetyStock', message: 'Safety stock must be a non-negative whole number.' }], traceId);
  for (const o of input.orders) {
    if (o.confirmation !== 'CONFIRMED' && o.confirmation !== 'UNCONFIRMED' && o.confirmation !== 'UNKNOWN') {
      return errResult('VALIDATION_ERROR', [{ field: o.orderId, message: 'Order confirmation must be CONFIRMED, UNCONFIRMED or UNKNOWN.' }], traceId);
    }
    if (!isDate(o.dueDate) || !isQty(o.qty)) return errResult('VALIDATION_ERROR', [{ field: o.orderId, message: 'Orders need a due date and a whole-unit quantity.' }], traceId);
  }
  for (const m of [...input.baselineMovements, ...input.decisionMovements]) {
    if (!isDate(m.date) || !isQty(m.qty)) return errResult('VALIDATION_ERROR', [{ field: m.eventId, message: 'Movements need a date and a whole-unit quantity.' }], traceId);
  }

  const horizonEnd = input.planningHorizonEnd;
  const required = input.orders.filter((o) => o.confirmation === 'CONFIRMED' && o.dueDate <= horizonEnd);
  const requiredDemandUnits = required.reduce((s, o) => s + o.qty, 0);
  const overdueOrderIds = required.filter((o) => o.dueDate < input.dataDate).map((o) => o.orderId).sort();
  const unconfirmedOrderIdsExcluded = input.orders.filter((o) => o.confirmation === 'UNCONFIRMED' && o.dueDate <= horizonEnd).map((o) => o.orderId).sort();
  const unknownInHorizon = input.orders.filter((o) => o.confirmation === 'UNKNOWN' && o.dueDate <= horizonEnd);
  const unknownConfirmationOrderIdsExcluded = unknownInHorizon.map((o) => o.orderId).sort();
  const uncertainDemandUnits = unknownInHorizon.reduce((s, o) => s + o.qty, 0);

  const opening = input.openingStock;
  const confirmedOnly = (ms: readonly StockMovement[]) => ms.filter((m) => m.confirmed);
  const run = (ms: readonly StockMovement[]) => simulate(opening && isQty(opening.qty) ? opening.qty : 0, required, input.dataDate, horizonEnd, ms, input.safetyStock);
  const baseline = run(confirmedOnly(input.baselineMovements));
  const withDecision = run(confirmedOnly([...input.baselineMovements, ...input.decisionMovements]));
  const withUnconfirmedReplenishment = run([...input.baselineMovements, ...input.decisionMovements]);

  const reasons: StockOutReason[] = [];
  const warnings: StockOutWarning[] = [];
  let classification: StockOutClassification;

  if (!opening || !opening.verified || !isQty(opening.qty)) {
    classification = 'FEASIBILITY_UNAVAILABLE';
    reasons.push('STOCK_UNVERIFIED');
  } else {
    if ((input.mandatoryPolicyBreaches ?? []).length > 0) reasons.push('MANDATORY_POLICY');
    if (withDecision.unmetRequiredUnits > baseline.unmetRequiredUnits) reasons.push('CREATES_OR_WORSENS_SHORTAGE');
    const decisionWorsensSafety = withDecision.safetyStockBreached && (!baseline.safetyStockBreached || withDecision.minStock < baseline.minStock);
    if (decisionWorsensSafety && input.safetyStockPolicy === 'HARD') reasons.push('HARD_SAFETY_STOCK');
    if (decisionWorsensSafety && input.safetyStockPolicy === 'SOFT') warnings.push('SAFETY_STOCK_SOFT_BREACH');
    if (input.safetyStockPolicy === undefined) warnings.push('SAFETY_POLICY_NOT_CONFIGURED');
    if (withDecision.safetyStockBreached && !decisionWorsensSafety) warnings.push('PRE_EXISTING_SAFETY_STOCK_BREACH');
    if (withDecision.minStock === 0) warnings.push('ZERO_STOCK');
    if (unknownConfirmationOrderIdsExcluded.length > 0) warnings.push('UNKNOWN_CONFIRMATION_DEMAND_EXCLUDED');

    if (reasons.length > 0) {
      classification = 'BLOCKED';
    } else if (decisionWorsensSafety && input.safetyStockPolicy === undefined) {
      // DEC-007: never read a missing policy as SOFT (warning) or as "no safety stock".
      classification = 'FEASIBILITY_UNAVAILABLE';
      reasons.push('SAFETY_POLICY_NOT_CONFIGURED');
    } else if (withDecision.unmetRequiredUnits === 0) {
      if (unknownConfirmationOrderIdsExcluded.length > 0) {
        classification = 'QUALIFIED_FEASIBLE';
        reasons.push('UNKNOWN_CONFIRMATION_DEMAND_EXCLUDED');
      } else {
        classification = 'FEASIBLE';
      }
    } else if (withDecision.unmetRequiredUnits < baseline.unmetRequiredUnits) {
      classification = 'CONDITIONAL_IMPROVEMENT';
      reasons.push('RESIDUAL_SHORTAGE');
    } else {
      classification = 'FEASIBLE_WITH_PRE_EXISTING_SHORTAGE';
    }
    if (withUnconfirmedReplenishment.unmetRequiredUnits < withDecision.unmetRequiredUnits) warnings.push('DEPENDS_ON_UNCONFIRMED_REPLENISHMENT');
  }

  return okResult(
    {
      engineVersion: 'm08-stockout-v0.3.1',
      classification,
      reasons,
      warnings,
      requiredDemandUnits,
      overdueOrderIds,
      unconfirmedOrderIdsExcluded,
      unknownConfirmationOrderIdsExcluded,
      uncertainDemandUnits,
      baseline,
      withDecision,
      withUnconfirmedReplenishment,
      residualShortageUnits: classification === 'FEASIBILITY_UNAVAILABLE' ? 0 : withDecision.unmetRequiredUnits,
      requiresResidualAssignment: classification === 'CONDITIONAL_IMPROVEMENT',
    },
    1,
    traceId,
  );
}

export interface ResidualShortageAssignment {
  readonly ownerId: string;
  readonly trackingRef: string;
  readonly residualUnits: number;
}

/**
 * C4 gate for conditional approval and execution. BLOCKED and UNAVAILABLE never pass. A
 * CONDITIONAL_IMPROVEMENT passes only when the residual shortage is assigned to an owner, tracked,
 * and the assignment covers the full residual.
 */
export function stockOutAllowsProceeding(
  result: StockOutResult,
  assignment?: ResidualShortageAssignment,
): { readonly allowed: boolean; readonly conditional: boolean; readonly message: string } {
  switch (result.classification) {
    case 'BLOCKED':
      return { allowed: false, conditional: false, message: `Blocked: ${result.reasons.join(', ')}.` };
    case 'FEASIBILITY_UNAVAILABLE':
      return {
        allowed: false,
        conditional: false,
        message: result.reasons.includes('SAFETY_POLICY_NOT_CONFIGURED')
          ? 'Stock feasibility cannot be established: the safety-stock policy is not configured for this organisation.'
          : 'Stock feasibility cannot be established.',
      };
    case 'CONDITIONAL_IMPROVEMENT': {
      const ok =
        !!assignment &&
        typeof assignment.ownerId === 'string' &&
        assignment.ownerId.trim() !== '' &&
        typeof assignment.trackingRef === 'string' &&
        assignment.trackingRef.trim() !== '' &&
        assignment.residualUnits === result.residualShortageUnits;
      return ok
        ? { allowed: true, conditional: true, message: `Conditional: residual shortage of ${result.residualShortageUnits} units is assigned and tracked.` }
        : { allowed: false, conditional: true, message: `The residual shortage of ${result.residualShortageUnits} units must be disclosed, assigned to an owner and tracked first.` };
    }
    case 'FEASIBLE_WITH_PRE_EXISTING_SHORTAGE':
      return { allowed: true, conditional: false, message: 'Not rejected; a pre-existing shortage is reported separately and full feasibility is not certified.' };
    case 'QUALIFIED_FEASIBLE':
      return {
        allowed: true,
        conditional: true,
        message: `Qualified: confirmed demand is met, but ${result.uncertainDemandUnits} unit(s) of uncertain-confirmation demand (${result.unknownConfirmationOrderIdsExcluded.join(', ')}) were excluded.`,
      };
    case 'FEASIBLE':
      return { allowed: true, conditional: false, message: 'Required demand is met.' };
  }
}
