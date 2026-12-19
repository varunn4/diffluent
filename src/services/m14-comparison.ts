import { errResult, newTraceId, okResult } from '../domain/result';
import { Result } from '../domain/types';
import { FinancialRunResult } from '../engines/finance/m07-financial-sim';
import { OperationalRunResult } from '../engines/operations/m08-operational-sim';

export interface ComparableScenario {
  readonly label: string;
  readonly snapshotId: string;
  readonly policyVersion: number;
  readonly feasible: boolean;
  readonly financial: FinancialRunResult;
  readonly operational: OperationalRunResult;
}

export interface ComparisonReport {
  readonly snapshotId: string;
  readonly policyVersion: number;
  readonly entries: readonly {
    readonly label: string;
    readonly feasible: boolean;
    readonly minCashMinor: number;
    readonly remainingBudgetMinor: number;
    readonly peakStock: number;
    readonly endingStock: number;
    readonly grossProfitMinor: number | null;
    readonly cashDeltaVsFirstMinor: number;
  }[];
}

/**
 * M14 — Decision & Scenario Comparison.
 * Rejects mixed-snapshot or mixed-policy comparisons (T-M14-01).
 */
export function compareScenarios(scenarios: readonly ComparableScenario[]): Result<ComparisonReport> {
  const traceId = newTraceId();
  if (scenarios.length < 2) {
    return errResult('VALIDATION_ERROR', [{ field: 'scenarios', message: 'At least 2 scenarios required for comparison.' }], traceId);
  }

  const baseSnap = scenarios[0]!.snapshotId;
  const basePol = scenarios[0]!.policyVersion;
  for (const s of scenarios) {
    if (s.snapshotId !== baseSnap || s.policyVersion !== basePol) {
      return errResult(
        'CONFLICT',
        [{ field: 'baseline', message: 'Cannot compare scenarios from different snapshotId or policyVersion.' }],
        traceId,
      );
    }
  }

  const firstMinCash = scenarios[0]!.financial.minCashMinor;
  return okResult(
    {
      snapshotId: baseSnap,
      policyVersion: basePol,
      entries: scenarios.map((s) => ({
        label: s.label,
        feasible: s.feasible,
        minCashMinor: s.financial.minCashMinor,
        remainingBudgetMinor: s.financial.remainingBudgetMinor,
        peakStock: s.operational.peakStock,
        endingStock: s.operational.endingStock,
        grossProfitMinor: s.financial.grossProfitMinor,
        cashDeltaVsFirstMinor: s.financial.minCashMinor - firstMinCash,
      })),
    },
    1,
    traceId,
  );
}

// ---------------------------------------------------------------------------------------------
// Workstream G: comparison of PERSISTED analyses (never re-computed for display). Runs must share
// the same snapshot version and policy epoch (T-M14-01); a missing figure stays null, never 0.
// ---------------------------------------------------------------------------------------------
export interface PersistedComparisonEntry {
  readonly label: string;
  readonly analysisId: string;
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly scenarioId: string | null;
  readonly status: string;
  readonly cashFeasibility: string | null;
  readonly expectedMinBalanceMinor: number | null;
  readonly committedMinBalanceMinor: number | null;
  readonly firstBreachDate: string | null;
  readonly stockClassification: string | null;
  readonly unmetRequiredUnits: number | null;
  readonly incrementalGrossProfitMinor: number | null;
  readonly collisionFeasible: boolean | null;
  /** Expected-path minimum balance minus the first entry's; null when either is unknown. */
  readonly minBalanceDeltaVsFirstMinor: number | null;
}

export interface PersistedComparisonReport {
  readonly snapshotId: string;
  readonly snapshotVersion: number;
  readonly policyEpoch: number;
  readonly entries: readonly PersistedComparisonEntry[];
}

interface ComparableAnalysis {
  readonly analysisId: string;
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly snapshotId: string;
  readonly snapshotVersion: number;
  readonly policyEpoch: number;
  readonly status: string;
  readonly steps: readonly { readonly step: string; readonly status: string; readonly output?: unknown }[];
}

export function compareAnalysisRecords(records: readonly ComparableAnalysis[], { includeScenarios = true } = {}): Result<PersistedComparisonReport> {
  const traceId = newTraceId();
  if (records.length === 0 || (records.length < 2 && !includeScenarios)) {
    return errResult('VALIDATION_ERROR', [{ field: 'analysisIds', message: 'At least 2 analyses (or 1 with scenarios) are required for comparison.' }], traceId);
  }
  const first = records[0]!;
  for (const r of records) {
    if (r.snapshotId !== first.snapshotId || r.snapshotVersion !== first.snapshotVersion || r.policyEpoch !== first.policyEpoch) {
      return errResult('CONFLICT', [{ field: 'baseline', message: 'Cannot compare analyses of different snapshot versions or policy epochs; re-run them on the same basis.' }], traceId);
    }
  }
  const out = (r: ComparableAnalysis, step: string) => {
    const s = r.steps.find((x) => x.step === step);
    return s && s.status === 'OK' ? (s.output as Record<string, any>) : undefined; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const entries: Omit<PersistedComparisonEntry, 'minBalanceDeltaVsFirstMinor'>[] = [];
  for (const r of records) {
    const cash = out(r, 'cash');
    const stock = out(r, 'stock-out');
    const gp = out(r, 'gross-profit');
    const col = out(r, 'collision');
    entries.push({
      label: `${r.decisionId} v${r.decisionVersion}`,
      analysisId: r.analysisId,
      decisionId: r.decisionId,
      decisionVersion: r.decisionVersion,
      scenarioId: null,
      status: r.status,
      cashFeasibility: cash?.feasibility ?? null,
      expectedMinBalanceMinor: cash?.expected?.minBalanceMinor ?? null,
      committedMinBalanceMinor: cash?.committedOnly?.minBalanceMinor ?? null,
      firstBreachDate: cash ? (cash.expected?.firstBreachDate ?? null) : null,
      stockClassification: stock?.classification ?? null,
      unmetRequiredUnits: stock?.withDecision?.unmetRequiredUnits ?? null,
      incrementalGrossProfitMinor: gp?.incrementalGrossProfitMinor ?? null,
      collisionFeasible: col ? Boolean(col.combinedFeasible) : null,
    });
    if (!includeScenarios) continue;
    for (const s of r.steps.filter((x) => x.step.startsWith('scenario.') && x.status === 'OK')) {
      const o = s.output as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      const scenarioId = s.step.slice('scenario.'.length);
      entries.push({
        label: `${r.decisionId} v${r.decisionVersion} / ${scenarioId}`,
        analysisId: r.analysisId,
        decisionId: r.decisionId,
        decisionVersion: r.decisionVersion,
        scenarioId,
        status: r.status,
        cashFeasibility: o.feasibility ?? (o.breached === undefined ? null : o.breached ? 'STRESS_BREACH' : 'STRESS_WITHSTOOD'),
        expectedMinBalanceMinor: o.expected?.minBalanceMinor ?? o.stressedRun?.minCashMinor ?? null,
        committedMinBalanceMinor: o.committedOnly?.minBalanceMinor ?? null,
        firstBreachDate: o.expected?.firstBreachDate ?? o.stressedRun?.firstBreachDate ?? null,
        stockClassification: null,
        unmetRequiredUnits: null,
        incrementalGrossProfitMinor: null,
        collisionFeasible: null,
      });
    }
  }
  if (entries.length < 2) return errResult('VALIDATION_ERROR', [{ field: 'analysisIds', message: 'Nothing to compare: one analysis without completed scenarios.' }], traceId);
  const base = entries[0]!.expectedMinBalanceMinor;
  return okResult(
    {
      snapshotId: first.snapshotId,
      snapshotVersion: first.snapshotVersion,
      policyEpoch: first.policyEpoch,
      entries: entries.map((e) => ({ ...e, minBalanceDeltaVsFirstMinor: base === null || e.expectedMinBalanceMinor === null ? null : e.expectedMinBalanceMinor - base })),
    },
    1,
    traceId,
  );
}
