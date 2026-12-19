import type { AnalysisRecord } from '../analysis/analysis-record';
import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { TenantContext } from '../domain/entities';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { StockOutResult, stockOutAllowsProceeding } from '../engines/operations/m08-stockout';
import { TenantScopedStore } from '../repositories/interfaces';
import { DecisionVersionRecord, decisionMakerIds } from '../services/m05-decision-intake';
import type { CashProjection } from '../services/m02-cash-projection';

/**
 * Feasibility gate (Workstream G; V0.3.1 C4; Swetha 2026-12-18 F).
 *
 * Reservation (M16) and execution (M17 EXECUTING) proceed only on the LATEST persisted analysis of
 * the exact decision version, and only when it is COMPLETE and:
 *  - cash: FEASIBLE; or CONDITIONALLY_FEASIBLE — allowed to reserve, but before execution an
 *    independent checker must record that the receipt dependencies of THAT analysis have been
 *    revalidated (Swetha F). NOT_FEASIBLE never passes.
 *  - stock-out: stockOutAllowsProceeding (C4). BLOCKED and FEASIBILITY_UNAVAILABLE never pass; a
 *    CONDITIONAL_IMPROVEMENT passes only once the full residual shortage of THAT analysis is
 *    assigned to an owner and tracked.
 * Evidence is recorded by someone independent of every maker of the decision, refers to the
 * analysis it was given for, and stops counting as soon as a newer analysis is run.
 */
export type GatePoint = 'RESERVE' | 'EXECUTE';

export type GateDecision =
  | { readonly allowed: true; readonly conditional: boolean; readonly analysisId: string; readonly notes: readonly string[] }
  | { readonly allowed: false; readonly code: 'CONFLICT' | 'INCOMPLETE'; readonly message: string };

export interface FeasibilityGate {
  check(tenantId: string, decisionId: string, decisionVersion: number, point: GatePoint): Promise<GateDecision>;
}

export interface GateEvidenceRecord extends RecordEnvelope {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly residualAssignment?: {
    readonly analysisId: string;
    readonly ownerId: string;
    readonly trackingRef: string;
    readonly residualUnits: number;
    readonly recordedBy: string;
    readonly recordedAt: string;
  };
  readonly receiptConfirmation?: {
    readonly analysisId: string;
    readonly evidenceRef: string;
    readonly receipts: readonly string[];
    readonly recordedBy: string;
    readonly recordedAt: string;
  };
}

export interface LatestAnalysisReader {
  latest(tenantId: string, decisionId: string, decisionVersion: number): Promise<AnalysisRecord | null>;
}

const evidenceId = (decisionId: string, decisionVersion: number) => `${decisionId}.v${decisionVersion}`;

function stepOutput<T>(rec: AnalysisRecord, step: string): T | undefined {
  const s = rec.steps.find((x) => x.step === step);
  return s && s.status === 'OK' ? (s.output as T) : undefined;
}

export class FeasibilityGateService implements FeasibilityGate {
  constructor(
    private readonly store: TenantScopedStore<GateEvidenceRecord>,
    private readonly analyses: LatestAnalysisReader,
    private readonly decisions: { getDecision(tenantId: string, decisionId: string): Promise<DecisionVersionRecord | null> },
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  async check(tenantId: string, decisionId: string, decisionVersion: number, point: GatePoint): Promise<GateDecision> {
    const rec = await this.analyses.latest(tenantId, decisionId, decisionVersion);
    if (!rec) return { allowed: false, code: 'INCOMPLETE', message: 'FEASIBILITY_NOT_ANALYSED: no persisted analysis exists for this decision version.' };
    if (rec.status !== 'COMPLETE') return { allowed: false, code: 'INCOMPLETE', message: `FEASIBILITY_NOT_ESTABLISHED: the latest analysis (${rec.analysisId}) is ${rec.status}.` };
    const cash = stepOutput<CashProjection>(rec, 'cash');
    const stock = stepOutput<StockOutResult>(rec, 'stock-out');
    if (!cash || !stock) return { allowed: false, code: 'INCOMPLETE', message: `FEASIBILITY_NOT_ESTABLISHED: ${rec.analysisId} has no cash or stock-out result.` };
    const ev = await this.store.get(tenantId, evidenceId(decisionId, decisionVersion));
    const notes: string[] = [];
    let conditional = false;

    if (cash.feasibility === 'NOT_FEASIBLE') return { allowed: false, code: 'CONFLICT', message: `CASH_NOT_FEASIBLE: ${rec.analysisId} breaches the buffer on ${cash.expected.firstBreachDate}.` };
    if (cash.feasibility !== 'FEASIBLE' && cash.feasibility !== 'CONDITIONALLY_FEASIBLE') return { allowed: false, code: 'INCOMPLETE', message: `CASH_FEASIBILITY_${cash.feasibility}` };
    if (cash.feasibility === 'CONDITIONALLY_FEASIBLE') {
      conditional = true;
      const receipts = cash.receiptDependencies.map((r) => `${r.eventId} ${r.amountMinor} on ${r.date}`).join('; ');
      if (point === 'EXECUTE' && ev?.receiptConfirmation?.analysisId !== rec.analysisId) {
        return { allowed: false, code: 'CONFLICT', message: `RECEIPT_REVALIDATION_REQUIRED: cash is only conditionally feasible (${receipts}); an independent checker must revalidate these receipts before execution (by ${cash.revalidateBefore}).` };
      }
      notes.push(`CONDITIONALLY_FEASIBLE: depends on ${receipts}; revalidate before ${cash.revalidateBefore}.`);
    }

    const assignment = ev?.residualAssignment?.analysisId === rec.analysisId ? ev.residualAssignment : undefined;
    const gate = stockOutAllowsProceeding(stock, assignment);
    if (!gate.allowed) return { allowed: false, code: stock.classification === 'FEASIBILITY_UNAVAILABLE' ? 'INCOMPLETE' : 'CONFLICT', message: `STOCK_OUT: ${gate.message}` };
    if (gate.conditional) conditional = true;
    notes.push(`STOCK_OUT ${stock.classification}: ${gate.message}`);
    return { allowed: true, conditional, analysisId: rec.analysisId, notes };
  }

  /** C4: the residual shortage of the latest analysis is assigned to an owner and tracked. */
  async assignResidualShortage(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly decisionVersion: number; readonly ownerId: string; readonly trackingRef: string; readonly residualUnits: number },
    expectedVersion: number,
  ): Promise<Result<GateEvidenceRecord>> {
    return this.record(authInput, input.decisionId, input.decisionVersion, expectedVersion, async (auth, rec) => {
      const stock = stepOutput<StockOutResult>(rec, 'stock-out');
      if (!stock || !stock.requiresResidualAssignment) return 'The latest analysis has no residual shortage to assign.';
      if (input.residualUnits !== stock.residualShortageUnits) return `The assignment must cover the full residual of ${stock.residualShortageUnits} units.`;
      const ownerId = typeof input.ownerId === 'string' ? input.ownerId.trim() : '';
      const trackingRef = typeof input.trackingRef === 'string' ? input.trackingRef.trim() : '';
      if (!ownerId || ownerId.length > 128 || !trackingRef || trackingRef.length > 200) return 'An owner and a tracking reference are required.';
      return { residualAssignment: { analysisId: rec.analysisId, ownerId, trackingRef, residualUnits: input.residualUnits, recordedBy: auth.actorAccountId, recordedAt: this.now() } };
    });
  }

  /** Swetha F: the receipts a conditionally feasible decision depends on have been revalidated. */
  async confirmReceiptDependencies(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly decisionVersion: number; readonly evidenceRef: string },
    expectedVersion: number,
  ): Promise<Result<GateEvidenceRecord>> {
    return this.record(authInput, input.decisionId, input.decisionVersion, expectedVersion, async (auth, rec) => {
      const cash = stepOutput<CashProjection>(rec, 'cash');
      if (!cash || cash.feasibility !== 'CONDITIONALLY_FEASIBLE') return 'The latest analysis is not conditionally feasible; there are no receipt dependencies to revalidate.';
      const evidenceRef = typeof input.evidenceRef === 'string' ? input.evidenceRef.trim() : '';
      if (!evidenceRef || evidenceRef.length > 200) return 'An evidence reference is required.';
      return { receiptConfirmation: { analysisId: rec.analysisId, evidenceRef, receipts: cash.receiptDependencies.map((r) => r.eventId), recordedBy: auth.actorAccountId, recordedAt: this.now() } };
    });
  }

  async getEvidence(authInput: Partial<TenantContext> | undefined, decisionId: string, decisionVersion: number): Promise<Result<GateEvidenceRecord | null>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      const ev = await this.store.get(auth.tenantId, evidenceId(decisionId, decisionVersion));
      return okResult(ev, ev?.recordVersion ?? 0, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  private async record(
    authInput: Partial<TenantContext> | undefined,
    decisionId: string,
    decisionVersion: number,
    expectedVersion: number,
    build: (auth: TenantContext, rec: AnalysisRecord) => Promise<string | Partial<GateEvidenceRecord>>,
  ): Promise<Result<GateEvidenceRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER']);
      const decision = await this.decisions.getDecision(auth.tenantId, decisionId);
      if (!decision) return errResult('NOT_FOUND', [{ field: 'decisionId', message: `Decision ${decisionId} not found.` }], traceId);
      if (decision.recordVersion !== decisionVersion) return errResult('STALE_VERSION', [{ field: 'decisionVersion', message: `Decision is at version ${decision.recordVersion}.` }], traceId);
      if (decisionMakerIds(decision).includes(auth.actorAccountId)) return errResult('FORBIDDEN', [{ field: 'actor', message: 'Gate evidence must be recorded by someone independent of every maker of the decision.' }], traceId);
      const rec = await this.analyses.latest(auth.tenantId, decisionId, decisionVersion);
      if (!rec) return errResult('NOT_FOUND', [{ field: 'analysis', message: 'No persisted analysis exists for this decision version.' }], traceId);
      if (rec.status !== 'COMPLETE') return errResult('INCOMPLETE', [{ field: 'analysis', message: `The latest analysis is ${rec.status}.` }], traceId);
      const built = await build(auth, rec);
      if (typeof built === 'string') return errResult('VALIDATION_ERROR', [{ field: 'evidence', message: built }], traceId);
      const id = evidenceId(decisionId, decisionVersion);
      const existing = await this.store.get(auth.tenantId, id);
      if ((existing?.recordVersion ?? 0) !== expectedVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Gate evidence is at version ${existing?.recordVersion ?? 0}.` }], traceId);
      }
      const next: GateEvidenceRecord = {
        ...(existing ?? {}),
        ...built,
        tenantId: auth.tenantId,
        id,
        schemaVersion: 1,
        recordVersion: expectedVersion + 1,
        createdAt: this.now(),
        actorId: auth.actorAccountId,
        sourceRef: 'feasibility-gate',
        decisionId,
        decisionVersion,
      };
      await this.store.put(auth.tenantId, next, expectedVersion);
      return okResult(next, next.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}
