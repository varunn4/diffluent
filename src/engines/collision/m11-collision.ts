import { errResult, newTraceId, okResult } from '../../domain/result';
import { Result } from '../../domain/types';
import { DatedCashEvent, runFinancialSimulation } from '../finance/m07-financial-sim';
import { runOperationalSimulation, StockEvent } from '../operations/m08-operational-sim';
import { ApprovedRulesMap, isRuleApproved } from '../registry';

export interface ProposalBundleItem {
  readonly decisionId: string;
  readonly quantity: number;
  readonly budgetChargeMinor: number;
  readonly cashEvents: readonly DatedCashEvent[];
  readonly stockEvents: readonly StockEvent[];
}

export interface MarginalRelief {
  readonly decisionId: string;
  readonly cashReliefMinor: number;
  readonly budgetReliefMinor: number;
}

export interface CollisionReport {
  readonly snapshotId: string;
  readonly baselineCashGapMinor: number;
  readonly baselineBudgetGapMinor: number;
  readonly individualResults: readonly {
    readonly decisionId: string;
    readonly feasible: boolean;
    readonly cashGapMinor: number;
    readonly budgetGapMinor: number;
    readonly capacityBreached: boolean;
  }[];
  readonly combinedFeasible: boolean;
  readonly combinedCashGapMinor: number;
  readonly combinedBudgetGapMinor: number;
  readonly combinedPeakStock: number;
  readonly combinedCapacityBreached: boolean;
  readonly capacityStatus?: 'VERIFIED' | 'UNVERIFIED';
  /** V0.3.1: demand and headroom figures used by M12 ranking (no new rule; read from M07/M08). */
  readonly combinedDemandUnits: number;
  readonly combinedUnmetDemandUnits: number;
  readonly combinedMinHeadroomMinor: number;
  readonly combinedRemainingBudgetMinor: number;
  readonly marginalRelief: readonly MarginalRelief[];
}

/**
 * M11 — Collective Collision Detection & Leave-One-Out Attribution (BL02 + BL01 gated).
 */
export function detectCollisions(input: {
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
  readonly proposals: readonly ProposalBundleItem[];
  readonly approvedRules?: ApprovedRulesMap;
}): Result<CollisionReport> {
  const traceId = newTraceId();
  if (!isRuleApproved(input.approvedRules, 'BL02') || !isRuleApproved(input.approvedRules, 'BL01')) {
    return errResult(
      'PENDING_BUSINESS_RULE',
      [{ field: 'BL02', message: 'M11 Collision Detection requires Swetha approval of BL01 and BL02.' }],
      traceId,
    );
  }

  const evalSet = (items: readonly ProposalBundleItem[], label: string) => {
    const fin = runFinancialSimulation({
      snapshotId: input.snapshotId,
      decisionVersionId: label,
      scenarioId: label,
      policyVersion: input.policyVersion,
      openingCashMinor: input.openingCashMinor,
      cashBufferMinor: input.cashBufferMinor,
      budgetFreeMinor: input.budgetFreeMinor,
      cashEvents: [...input.baselineCashEvents, ...items.flatMap((i) => i.cashEvents)],
      proposalBudgetChargeMinor: items.reduce((s, i) => s + i.budgetChargeMinor, 0),
      approvedRules: input.approvedRules,
    });
    const ops = runOperationalSimulation({
      snapshotId: input.snapshotId,
      decisionVersionId: label,
      scenarioId: label,
      openingStock: input.openingStock,
      warehouseCapacity: input.warehouseCapacity,
      safetyStock: input.safetyStock,
      events: [...input.baselineStockEvents, ...items.flatMap((i) => i.stockEvents)],
      approvedRules: input.approvedRules,
    });
    if (!fin.ok) throw new Error(fin.issues[0]?.message ?? 'fin error');
    if (!ops.ok) throw new Error(ops.issues[0]?.message ?? 'ops error');

    const cashGap = Math.max(0, -fin.data.minHeadroomMinor);
    const budgetGap = Math.max(0, -fin.data.remainingBudgetMinor);
    return {
      cashGap,
      budgetGap,
      minHeadroom: fin.data.minHeadroomMinor,
      remainingBudget: fin.data.remainingBudgetMinor,
      demandUnits: [...input.baselineStockEvents, ...items.flatMap((i) => i.stockEvents)].filter((e) => e.kind === 'DEMAND').reduce((s, e) => s + e.qty, 0),
      unmetDemand: ops.data.unmetDemandUnits,
      peakStock: ops.data.peakStock,
      capacityBreached: ops.data.capacityBreached,
      feasible: cashGap === 0 && budgetGap === 0 && !ops.data.capacityBreached,
    };
  };

  const base = evalSet([], 'baseline');
  const individualResults = input.proposals.map((p) => {
    const r = evalSet([p], p.decisionId);
    return {
      decisionId: p.decisionId,
      feasible: r.feasible,
      cashGapMinor: r.cashGap,
      budgetGapMinor: r.budgetGap,
      capacityBreached: r.capacityBreached,
    };
  });

  const combined = evalSet(input.proposals, 'combined');

  // Leave-one-out marginal relief (BL02 C02)
  const marginalRelief: MarginalRelief[] = input.proposals.map((p) => {
    const withoutP = evalSet(
      input.proposals.filter((x) => x.decisionId !== p.decisionId),
      `without-${p.decisionId}`,
    );
    return {
      decisionId: p.decisionId,
      cashReliefMinor: Math.max(0, combined.cashGap - withoutP.cashGap),
      budgetReliefMinor: Math.max(0, combined.budgetGap - withoutP.budgetGap),
    };
  });

  return okResult(
    {
      snapshotId: input.snapshotId,
      baselineCashGapMinor: base.cashGap,
      baselineBudgetGapMinor: base.budgetGap,
      individualResults,
      combinedFeasible: combined.feasible,
      combinedCashGapMinor: combined.cashGap,
      combinedBudgetGapMinor: combined.budgetGap,
      combinedPeakStock: combined.peakStock,
      combinedCapacityBreached: combined.capacityBreached,
      capacityStatus: input.warehouseCapacity !== undefined ? 'VERIFIED' : 'UNVERIFIED',
      combinedDemandUnits: combined.demandUnits,
      combinedUnmetDemandUnits: combined.unmetDemand,
      combinedMinHeadroomMinor: combined.minHeadroom,
      combinedRemainingBudgetMinor: combined.remainingBudget,
      marginalRelief,
    },
    1,
    traceId,
  );
}
