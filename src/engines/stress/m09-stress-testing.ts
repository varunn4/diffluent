import { errResult, newTraceId, okResult } from '../../domain/result';
import { Result } from '../../domain/types';
import { FinancialRunResult, FinancialSimInput, runFinancialSimulation } from '../finance/m07-financial-sim';
import { ApprovedRulesMap, isRuleApproved } from '../registry';

export interface StressShock {
  readonly name: string;
  readonly collectionDelayDays?: number;
  readonly extraOutflowMinor?: number;
  readonly required: boolean;
}

export interface StressRunResult {
  readonly baseRun: FinancialRunResult;
  readonly stressedRun: FinancialRunResult;
  readonly headroomDeltaMinor: number;
  readonly breached: boolean;
  readonly required: boolean;
}

function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * M09 — Stress Testing (BL06 + BL01 gated).
 * Applies shocks over shared M07 projector without mutating base inputs.
 */
export function runStressTest(
  baseInput: FinancialSimInput,
  shock: StressShock,
  approvedRules?: ApprovedRulesMap,
): Result<StressRunResult> {
  const traceId = newTraceId();
  if (!isRuleApproved(approvedRules, 'BL06') || !isRuleApproved(approvedRules, 'BL01')) {
    return errResult(
      'PENDING_BUSINESS_RULE',
      [{ field: 'BL06', message: 'M09 Stress Testing requires Swetha approval of BL01 and BL06.' }],
      traceId,
    );
  }

  const baseRes = runFinancialSimulation({ ...baseInput, approvedRules });
  if (!baseRes.ok) return errResult(baseRes.code, baseRes.issues, traceId);

  const shockedEvents = baseInput.cashEvents.map((ev) => {
    if (ev.kind === 'INFLOW' && shock.collectionDelayDays) {
      return { ...ev, date: addDaysIso(ev.date, shock.collectionDelayDays) };
    }
    return ev;
  });

  if (shock.extraOutflowMinor && shock.extraOutflowMinor > 0) {
    const firstDate = shockedEvents[0]?.date ?? '2026-12-15';
    shockedEvents.push({
      eventId: `shock-${shock.name}`,
      date: firstDate,
      kind: 'OUTFLOW',
      amountMinor: shock.extraOutflowMinor,
      sourceRef: `stress:${shock.name}`,
    });
  }

  const stressedRes = runFinancialSimulation({
    ...baseInput,
    scenarioId: `${baseInput.scenarioId}-stress-${shock.name}`,
    cashEvents: shockedEvents,
    approvedRules,
  });
  if (!stressedRes.ok) return errResult(stressedRes.code, stressedRes.issues, traceId);

  return okResult(
    {
      baseRun: baseRes.data,
      stressedRun: stressedRes.data,
      headroomDeltaMinor: stressedRes.data.minHeadroomMinor - baseRes.data.minHeadroomMinor,
      breached: stressedRes.data.minHeadroomMinor < 0 || stressedRes.data.remainingBudgetMinor < 0,
      required: shock.required,
    },
    1,
    traceId,
  );
}
