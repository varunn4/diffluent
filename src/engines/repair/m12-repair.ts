import { errResult, newTraceId, okResult } from '../../domain/result';
import { Result } from '../../domain/types';
import { DatedCashEvent } from '../finance/m07-financial-sim';
import { StockEvent } from '../operations/m08-operational-sim';
import { detectCollisions, ProposalBundleItem } from '../collision/m11-collision';
import { ApprovedRulesMap, isRuleApproved } from '../registry';

/**
 * Repair-ranking criteria the business-rule owner may reorder (V0.3.1 C6). Mandatory
 * feasibility is always first and the deterministic ID tie-break always last; neither is configurable.
 */
export const RANKING_CRITERIA = ['DEMAND_FULFILMENT', 'ECONOMIC_BENEFIT', 'FINANCIAL_RESILIENCE', 'MINIMUM_DISRUPTION'] as const;
export type RankingCriterion = (typeof RANKING_CRITERIA)[number];
/** The approved default order (V0.3.1 C6). */
export const APPROVED_RANKING_ORDER: readonly RankingCriterion[] = [...RANKING_CRITERIA];

export interface RepairCandidate {
  readonly candidateId: string;
  readonly targetDecisionId: string;
  readonly newQuantity: number;
  readonly newBudgetChargeMinor: number;
  readonly feasible: boolean;
  readonly cashGapMinor: number;
  readonly budgetGapMinor: number;
  readonly requiredDemandUnits: number;
  readonly unmetDemandUnits: number;
  /** % of required demand fulfilled, in basis points; null when there is no required demand. */
  readonly demandFulfilmentBp: number | null;
  /** Scenario GP − baseline GP, when both are supplied (M07); otherwise null. */
  readonly incrementalGrossProfitMinor: number | null;
  /** Relevant total cost of the candidate (used when GP is unavailable). */
  readonly relevantCostMinor: number;
  readonly minCashHeadroomMinor: number;
  readonly remainingBudgetMinor: number;
  readonly deviationFromTargetQty: number;
}

export interface RankingRationale {
  readonly candidateId: string;
  readonly rank: number;
  /** The criterion that placed this candidate below the one ranked just above it. */
  readonly decidedBy: RankingCriterion | 'ID_TIE_BREAK' | 'TOP_RANKED';
  readonly detail: string;
}

export interface RepairSearchResult {
  readonly evaluatedCount: number;
  readonly truncated: boolean;
  readonly rankingOrder: readonly RankingCriterion[];
  readonly rankedFeasible: readonly RepairCandidate[];
  readonly rationale: readonly RankingRationale[];
  readonly rejectedCandidates: readonly RepairCandidate[];
  /** Ranking states the best candidate found, never a global optimum. */
  readonly optimalityClaimed: false;
}

type Comparison = { readonly cmp: number; readonly detail: string };

function compareBy(c: RankingCriterion, a: RepairCandidate, b: RepairCandidate): Comparison {
  switch (c) {
    case 'DEMAND_FULFILMENT': {
      const av = a.demandFulfilmentBp ?? 10000;
      const bv = b.demandFulfilmentBp ?? 10000;
      return { cmp: bv - av, detail: `demand fulfilled ${av / 100}% vs ${bv / 100}%` };
    }
    case 'ECONOMIC_BENEFIT':
      if (a.incrementalGrossProfitMinor !== null && b.incrementalGrossProfitMinor !== null) {
        return { cmp: b.incrementalGrossProfitMinor - a.incrementalGrossProfitMinor, detail: `incremental GP ${a.incrementalGrossProfitMinor} vs ${b.incrementalGrossProfitMinor} (minor units)` };
      }
      return { cmp: a.relevantCostMinor - b.relevantCostMinor, detail: `GP unavailable; relevant cost ${a.relevantCostMinor} vs ${b.relevantCostMinor} (minor units)` };
    case 'FINANCIAL_RESILIENCE': {
      const cash = b.minCashHeadroomMinor - a.minCashHeadroomMinor;
      if (cash !== 0) return { cmp: cash, detail: `minimum cash headroom ${a.minCashHeadroomMinor} vs ${b.minCashHeadroomMinor}` };
      return { cmp: b.remainingBudgetMinor - a.remainingBudgetMinor, detail: `budget headroom ${a.remainingBudgetMinor} vs ${b.remainingBudgetMinor}` };
    }
    case 'MINIMUM_DISRUPTION':
      return { cmp: a.deviationFromTargetQty - b.deviationFromTargetQty, detail: `deviation from proposal ${a.deviationFromTargetQty} vs ${b.deviationFromTargetQty} units` };
  }
}

export function validateRankingOrder(order: unknown): order is readonly RankingCriterion[] {
  return (
    Array.isArray(order) &&
    order.length === RANKING_CRITERIA.length &&
    new Set(order).size === order.length &&
    order.every((c) => (RANKING_CRITERIA as readonly string[]).includes(c))
  );
}

/**
 * M12 — Bounded Quantitative Repair & Lexicographic Ranking (BL03 + BL02 + BL01 gated).
 *
 * V0.3.1 C6 ranking: mandatory feasibility → % of required demand fulfilled → incremental GP
 * (relevant total cost when GP is unavailable for the compared candidates) → financial resilience
 * → minimum disruption → deterministic ID tie-break. The middle four are reorderable through the
 * M04 parameter `repair.rankingOrder` (independently approved, versioned, audited). Each ranked
 * candidate carries the criterion that decided its position. No optimality is claimed.
 */
export function generateRepairCandidates(input: {
  readonly snapshotId: string;
  readonly policyVersion: number;
  readonly openingCashMinor: number;
  readonly cashBufferMinor: number;
  readonly budgetFreeMinor: number;
  readonly openingStock: number;
  readonly warehouseCapacity?: number;
  readonly safetyStock: number;
  readonly baselineCashEvents: readonly DatedCashEvent[];
  readonly baselineStockEvents: readonly StockEvent[];
  readonly fixedProposals: readonly ProposalBundleItem[];
  readonly targetProposal: ProposalBundleItem;
  readonly unitPriceMinor: number;
  readonly candidateQuantities: readonly number[];
  readonly paymentDate: string;
  readonly receiptDate: string;
  readonly maxEvaluations?: number;
  /** Resolved from M04 `repair.rankingOrder`; defaults to the approved order. */
  readonly rankingOrder?: readonly RankingCriterion[];
  /** GP per candidate quantity (from the M07 GP engine) and the baseline GP; null/absent = unavailable. */
  readonly grossProfitByQuantity?: Readonly<Record<string, number | null>>;
  readonly baselineGrossProfitMinor?: number | null;
  readonly approvedRules?: ApprovedRulesMap;
}): Result<RepairSearchResult> {
  const traceId = newTraceId();
  if (
    !isRuleApproved(input.approvedRules, 'BL03') ||
    !isRuleApproved(input.approvedRules, 'BL02') ||
    !isRuleApproved(input.approvedRules, 'BL01')
  ) {
    return errResult(
      'PENDING_BUSINESS_RULE',
      [{ field: 'BL03', message: 'M12 Decision Repair requires Swetha approval of BL01, BL02, and BL03.' }],
      traceId,
    );
  }

  const rankingOrder = input.rankingOrder ?? APPROVED_RANKING_ORDER;
  if (!validateRankingOrder(rankingOrder)) {
    return errResult('VALIDATION_ERROR', [{ field: 'rankingOrder', message: `Ranking order must list each of ${RANKING_CRITERIA.join(', ')} once.` }], traceId);
  }

  const maxEval = Math.min(input.maxEvaluations ?? 500, 500);
  const uniqueQtys = Array.from(new Set(input.candidateQuantities)).filter((q) => q >= 0);
  const truncated = uniqueQtys.length > maxEval;
  const toEval = uniqueQtys.slice(0, maxEval);

  const feasible: RepairCandidate[] = [];
  const rejected: RepairCandidate[] = [];

  for (const qty of toEval) {
    const costMinor = qty * input.unitPriceMinor;
    const candidateProposal: ProposalBundleItem = {
      decisionId: input.targetProposal.decisionId,
      quantity: qty,
      budgetChargeMinor: costMinor,
      cashEvents:
        qty > 0
          ? [{ eventId: `rep-pay-${qty}`, date: input.paymentDate, kind: 'OUTFLOW', amountMinor: costMinor, sourceRef: `repair:${qty}` }]
          : [],
      stockEvents:
        qty > 0
          ? [{ eventId: `rep-rec-${qty}`, date: input.receiptDate, kind: 'RECEIPT', qty }]
          : [],
    };

    const col = detectCollisions({
      snapshotId: input.snapshotId,
      policyVersion: input.policyVersion,
      openingCashMinor: input.openingCashMinor,
      cashBufferMinor: input.cashBufferMinor,
      budgetFreeMinor: input.budgetFreeMinor,
      openingStock: input.openingStock,
      warehouseCapacity: input.warehouseCapacity,
      safetyStock: input.safetyStock,
      baselineCashEvents: input.baselineCashEvents,
      baselineStockEvents: input.baselineStockEvents,
      proposals: [...input.fixedProposals, candidateProposal],
      approvedRules: input.approvedRules,
    });

    if (!col.ok) return errResult(col.code, col.issues, traceId);

    const demand = col.data.combinedDemandUnits;
    const unmet = col.data.combinedUnmetDemandUnits;
    const gp = input.grossProfitByQuantity?.[String(qty)];
    const baseGp = input.baselineGrossProfitMinor;
    const cand: RepairCandidate = {
      candidateId: `${input.targetProposal.decisionId}-qty-${qty}`,
      targetDecisionId: input.targetProposal.decisionId,
      newQuantity: qty,
      newBudgetChargeMinor: costMinor,
      feasible: col.data.combinedFeasible,
      cashGapMinor: col.data.combinedCashGapMinor,
      budgetGapMinor: col.data.combinedBudgetGapMinor,
      requiredDemandUnits: demand,
      unmetDemandUnits: unmet,
      demandFulfilmentBp: demand === 0 ? null : Math.floor(((demand - unmet) * 10000) / demand),
      incrementalGrossProfitMinor: typeof gp === 'number' && typeof baseGp === 'number' ? gp - baseGp : null,
      relevantCostMinor: costMinor,
      minCashHeadroomMinor: col.data.combinedMinHeadroomMinor,
      remainingBudgetMinor: col.data.combinedRemainingBudgetMinor,
      deviationFromTargetQty: Math.abs(input.targetProposal.quantity - qty),
    };

    if (cand.feasible) feasible.push(cand);
    else rejected.push(cand);
  }

  // Mandatory feasibility has already split feasible from rejected. Then the configured order,
  // then the deterministic ID tie-break.
  const decide = (a: RepairCandidate, b: RepairCandidate): { cmp: number; by: RankingCriterion | 'ID_TIE_BREAK'; detail: string } => {
    for (const c of rankingOrder) {
      const r = compareBy(c, a, b);
      if (r.cmp !== 0) return { cmp: r.cmp, by: c, detail: r.detail };
    }
    return { cmp: a.candidateId.localeCompare(b.candidateId), by: 'ID_TIE_BREAK', detail: `${a.candidateId} vs ${b.candidateId}` };
  };
  feasible.sort((a, b) => decide(a, b).cmp);
  const rationale: RankingRationale[] = feasible.map((c, i) => {
    if (i === 0) return { candidateId: c.candidateId, rank: 1, decidedBy: 'TOP_RANKED', detail: 'Best feasible candidate found (not claimed globally optimal).' };
    const d = decide(feasible[i - 1]!, c);
    return { candidateId: c.candidateId, rank: i + 1, decidedBy: d.by, detail: `Below ${feasible[i - 1]!.candidateId}: ${d.detail}.` };
  });

  return okResult(
    {
      evaluatedCount: toEval.length,
      truncated,
      rankingOrder: [...rankingOrder],
      rankedFeasible: feasible,
      rationale,
      rejectedCandidates: rejected,
      optimalityClaimed: false,
    },
    1,
    traceId,
  );
}
