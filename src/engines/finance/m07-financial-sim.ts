import { errResult, newTraceId, okResult } from '../../domain/result';
import { Result } from '../../domain/types';
import { ApprovedRulesMap, isRuleApproved } from '../registry';

export interface DatedCashEvent {
  readonly eventId: string;
  readonly date: string; // ISO YYYY-MM-DD
  readonly kind: 'INFLOW' | 'OUTFLOW';
  readonly amountMinor: number;
  readonly sourceRef: string;
}

export interface FinancialSimInput {
  readonly snapshotId: string;
  readonly decisionVersionId: string;
  readonly scenarioId: string;
  readonly policyVersion: number;
  readonly openingCashMinor: number;
  readonly cashBufferMinor: number;
  readonly budgetFreeMinor: number;
  readonly cashEvents: readonly DatedCashEvent[];
  readonly proposalBudgetChargeMinor: number;
  readonly revenueMinor?: number;
  readonly cogsMinor?: number;
  readonly approvedRules?: ApprovedRulesMap;
}

export interface FinancialRunResult {
  readonly engineVersion: 'm07-v0.1';
  readonly snapshotId: string;
  readonly decisionVersionId: string;
  readonly scenarioId: string;
  readonly policyVersion: number;
  readonly minCashMinor: number;
  readonly minHeadroomMinor: number;
  readonly endingCashMinor: number;
  readonly remainingBudgetMinor: number;
  readonly grossProfitMinor: number | null;
  readonly firstBreachDate: string | null;
}

/**
 * M07 — Deterministic Financial Simulation (BL01 gated).
 * Sorts events by date, processing OUTFLOW before INFLOW on same date (BL01 F01-F08).
 */
export function runFinancialSimulation(input: FinancialSimInput): Result<FinancialRunResult> {
  const traceId = newTraceId();
  if (!isRuleApproved(input.approvedRules, 'BL01')) {
    return errResult(
      'PENDING_BUSINESS_RULE',
      [{ field: 'BL01', message: 'M07 Financial Simulation requires Swetha approval of BL01.' }],
      traceId,
    );
  }

  // Sort by date ascending; on same date process OUTFLOW before INFLOW
  const sorted = [...input.cashEvents].sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    if (a.kind === b.kind) return a.eventId.localeCompare(b.eventId);
    return a.kind === 'OUTFLOW' ? -1 : 1;
  });

  let cash = input.openingCashMinor;
  let minCash = cash;
  let firstBreachDate: string | null = cash < input.cashBufferMinor ? 'OPENING' : null;

  for (const ev of sorted) {
    cash += ev.kind === 'INFLOW' ? ev.amountMinor : -ev.amountMinor;
    if (cash < minCash) minCash = cash;
    if (firstBreachDate === null && cash < input.cashBufferMinor) {
      firstBreachDate = ev.date;
    }
  }

  const remainingBudgetMinor = input.budgetFreeMinor - input.proposalBudgetChargeMinor;
  const grossProfitMinor =
    input.revenueMinor !== undefined && input.cogsMinor !== undefined
      ? input.revenueMinor - input.cogsMinor
      : null;

  return okResult(
    {
      engineVersion: 'm07-v0.1',
      snapshotId: input.snapshotId,
      decisionVersionId: input.decisionVersionId,
      scenarioId: input.scenarioId,
      policyVersion: input.policyVersion,
      minCashMinor: minCash,
      minHeadroomMinor: minCash - input.cashBufferMinor,
      endingCashMinor: cash,
      remainingBudgetMinor,
      grossProfitMinor,
      firstBreachDate,
    },
    1,
    traceId,
  );
}
