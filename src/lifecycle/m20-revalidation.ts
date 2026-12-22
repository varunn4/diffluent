import type { AnalysisRecord } from '../analysis/analysis-record';
import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { TenantContext, ALL_ROLES } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import type { StockOutResult } from '../engines/operations/m08-stockout';
import type { CollisionReport } from '../engines/collision/m11-collision';
import { TenantScopedStore } from '../repositories/interfaces';
import type { BusinessSnapshot, SnapshotHeadRecord } from '../services/m02-business-twin';
import type { CashProjection } from '../services/m02-cash-projection';
import { DecisionVersionRecord, decisionMakerIds } from '../services/m05-decision-intake';
import type { DecisionLifecycleRecord, LifecycleStage } from './m17-lifecycle';

/**
 * M20 — Continuous Revalidation (BL05 V01–V02; M20-R01..R04).
 *
 * Trigger: a newer published snapshot (the M02 data head). An independent checker revalidates an
 * approved, unfinished decision version: the pipeline re-runs its REMAINING scope on the head
 * (what the data already holds is not counted twice), the new run becomes the version's latest
 * (so reservation and execution gates use it), and the new run is compared with the run the
 * decision was cleared on. One RevalidationRun is persisted per (decision version, head snapshot):
 * a repeated trigger returns it (T-M20-03).
 *
 * Materiality (BL05 V02; nothing arbitrary until approved):
 *  - a hard constraint now fails or is unknown (cash NOT_FEASIBLE, stock BLOCKED or unavailable,
 *    collective collision, or the new run is not COMPLETE) → STALE;
 *  - the feasibility verdict the approval relied on worsens (cash FEASIBLE → CONDITIONALLY_FEASIBLE,
 *    a new or larger residual shortage) → STALE;
 *  - the expected-path minimum headroom falls by more than the approved
 *    `revalidation.headroomTolerance` (CFG-M20-01) → STALE; with no tolerance approved the fall is
 *    disclosed, never judged;
 *  - otherwise the approval is RETAINED (UNAFFECTED when no material figure changed).
 * STALE moves the lifecycle to STALE (holds are retained, never released automatically); until a
 * non-STALE run exists for the head, the M17/M16 data gate blocks reservation, execution and new
 * binding of this version even if no one ran the revalidation (pre-execution check, M20-R04).
 */
export type RevalidationOutcome = 'UNAFFECTED' | 'RETAINED' | 'STALE';

export const DATA_REVALIDATION_STAGES: readonly LifecycleStage[] = ['APPROVED_PENDING_RESERVE', 'RESERVED', 'EXECUTING', 'PARTIALLY_EXECUTED'];
const MAX_BATCH = 10;

export interface RevalidationRunRecord extends RecordEnvelope {
  readonly runId: string;
  readonly triggerEventId: string;
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly affectedDecisionVersionId: string;
  readonly stageAtRun: LifecycleStage;
  readonly approvedSnapshotId: string;
  readonly snapshotId: string;
  readonly snapshotAsOf: string;
  /** The run the decision was cleared on (its latest before revalidation); null = none persisted. */
  readonly oldRunId: string | null;
  readonly newRunId: string;
  readonly outcome: RevalidationOutcome;
  readonly staleReasons: readonly string[];
  readonly notes: readonly string[];
  readonly toleranceRef?: string;
  readonly byActorId: string;
}

export const revalidationRunId = (decisionId: string, decisionVersion: number, snapshotId: string): string => `RVR.${decisionId}.v${decisionVersion}.${snapshotId}`;

// ---------------------------------------------------------------------------------------------
// Materiality (pure)
// ---------------------------------------------------------------------------------------------
export interface MaterialView {
  readonly status: string;
  readonly cashFeasibility?: string;
  readonly baseCurrency?: string;
  readonly committedMinHeadroomMinor?: number | null;
  readonly expectedMinHeadroomMinor?: number | null;
  readonly expectedFirstBreachDate?: string | null;
  readonly stockClassification?: string;
  readonly residualShortageUnits?: number;
  readonly collisionFeasible?: boolean;
  readonly combinedCashGapMinor?: number;
  readonly combinedBudgetGapMinor?: number;
  readonly combinedCapacityBreached?: boolean;
}

function output<T>(rec: AnalysisRecord, step: string): T | undefined {
  const s = rec.steps.find((x) => x.step === step);
  return s && s.status === 'OK' ? (s.output as T) : undefined;
}

export function materialViewOf(rec: AnalysisRecord): MaterialView {
  const cash = output<CashProjection>(rec, 'cash');
  const stock = output<StockOutResult>(rec, 'stock-out');
  const col = output<CollisionReport>(rec, 'collision');
  return {
    status: rec.status,
    ...(cash
      ? {
          cashFeasibility: cash.feasibility,
          baseCurrency: cash.baseCurrency,
          committedMinHeadroomMinor: cash.committedOnly.minHeadroomMinor,
          expectedMinHeadroomMinor: cash.expected.minHeadroomMinor,
          expectedFirstBreachDate: cash.expected.firstBreachDate,
        }
      : {}),
    ...(stock ? { stockClassification: stock.classification, residualShortageUnits: stock.residualShortageUnits } : {}),
    ...(col ? { collisionFeasible: col.combinedFeasible, combinedCashGapMinor: col.combinedCashGapMinor, combinedBudgetGapMinor: col.combinedBudgetGapMinor, combinedCapacityBreached: col.combinedCapacityBreached } : {}),
  };
}

const CASH_RANK: Readonly<Record<string, number>> = { FEASIBLE: 0, CONDITIONALLY_FEASIBLE: 1, NOT_FEASIBLE: 2, INCOMPLETE: 3 };
const STOCK_RANK: Readonly<Record<string, number>> = { FEASIBLE: 0, FEASIBLE_WITH_PRE_EXISTING_SHORTAGE: 0, QUALIFIED_FEASIBLE: 1, CONDITIONAL_IMPROVEMENT: 1, BLOCKED: 2, FEASIBILITY_UNAVAILABLE: 2 };

export function assessMateriality(
  oldRec: AnalysisRecord | null,
  newRec: AnalysisRecord,
  tolerance?: { readonly amountMinor: string; readonly currency: string },
): { readonly outcome: RevalidationOutcome; readonly staleReasons: readonly string[]; readonly notes: readonly string[] } {
  const reasons: string[] = [];
  const notes: string[] = [];
  const n = materialViewOf(newRec);
  if (n.status !== 'COMPLETE') {
    const open = newRec.steps.filter((s) => ['cash', 'stock-out', 'collision'].includes(s.step) && s.status !== 'OK').map((s) => `${s.step} ${s.status}`);
    reasons.push(`NEW_RUN_${n.status}: a hard constraint cannot be established on the new data (${open.join(', ') || 'see the run'}).`);
  } else {
    if (n.cashFeasibility === 'NOT_FEASIBLE') reasons.push(`CASH_HARD_BREACH: the expected path breaches the buffer on ${n.expectedFirstBreachDate} (minimum headroom ${n.expectedMinHeadroomMinor}).`);
    if (n.stockClassification === 'BLOCKED' || n.stockClassification === 'FEASIBILITY_UNAVAILABLE') reasons.push(`STOCK_${n.stockClassification}: the stock-out constraint fails on the new data.`);
    if (n.collisionFeasible === false) reasons.push(`COLLISION: with the other active decisions the combined cash gap is ${n.combinedCashGapMinor}, budget gap ${n.combinedBudgetGapMinor}${n.combinedCapacityBreached ? ', capacity breached' : ''}.`);
  }
  const o = oldRec ? materialViewOf(oldRec) : null;
  if (!o || o.status !== 'COMPLETE') {
    notes.push(`NO_COMPARABLE_RUN: ${oldRec ? `${oldRec.analysisId} is ${oldRec.status}` : 'no earlier persisted run'}; only the new run's hard constraints were assessed.`);
  } else if (reasons.length === 0) {
    if ((CASH_RANK[n.cashFeasibility ?? 'INCOMPLETE'] ?? 3) > (CASH_RANK[o.cashFeasibility ?? 'INCOMPLETE'] ?? 3)) {
      reasons.push(`CASH_VERDICT_WORSENED: ${o.cashFeasibility} → ${n.cashFeasibility}; the approval relied on the earlier verdict.`);
    }
    if ((STOCK_RANK[n.stockClassification ?? 'BLOCKED'] ?? 2) > (STOCK_RANK[o.stockClassification ?? 'BLOCKED'] ?? 2)) {
      reasons.push(`STOCK_VERDICT_WORSENED: ${o.stockClassification} → ${n.stockClassification}.`);
    } else if (n.stockClassification === 'CONDITIONAL_IMPROVEMENT' && (n.residualShortageUnits ?? 0) > (o.residualShortageUnits ?? 0)) {
      reasons.push(`RESIDUAL_SHORTAGE_INCREASED: ${o.residualShortageUnits} → ${n.residualShortageUnits} units; the assigned residual no longer covers it.`);
    }
    const oh = o.expectedMinHeadroomMinor;
    const nh = n.expectedMinHeadroomMinor;
    if (typeof oh === 'number' && typeof nh === 'number' && nh < oh) {
      const fall = oh - nh;
      if (!tolerance) notes.push(`DETERIORATION_NOT_ASSESSED: the expected-path minimum headroom fell by ${fall}; no revalidation tolerance is approved (revalidation.headroomTolerance), so only hard breaches and verdict changes are material.`);
      else if (tolerance.currency !== n.baseCurrency) reasons.push(`TOLERANCE_UNUSABLE: the approved tolerance is in ${tolerance.currency}, the projection in ${n.baseCurrency}; the fall of ${fall} cannot be judged.`);
      else if (BigInt(fall) > BigInt(tolerance.amountMinor)) reasons.push(`HEADROOM_DETERIORATION: the expected-path minimum headroom fell by ${fall}, beyond the approved tolerance of ${tolerance.amountMinor} ${tolerance.currency}.`);
      else notes.push(`HEADROOM_WITHIN_TOLERANCE: fell by ${fall}, within ${tolerance.amountMinor} ${tolerance.currency}.`);
    }
  }
  if (reasons.length === 0 && n.cashFeasibility === 'CONDITIONALLY_FEASIBLE') notes.push('RECEIPT_REVALIDATION: execution needs an independent receipt confirmation for the new run (Swetha F).');
  if (reasons.length === 0 && n.stockClassification === 'CONDITIONAL_IMPROVEMENT') notes.push('RESIDUAL_ASSIGNMENT: the residual shortage must be assigned again for the new run before reservation or execution.');
  const unchanged = o !== null && o.status === 'COMPLETE' && JSON.stringify(o) === JSON.stringify(n);
  return { outcome: reasons.length > 0 ? 'STALE' : unchanged ? 'UNAFFECTED' : 'RETAINED', staleReasons: reasons, notes };
}

// ---------------------------------------------------------------------------------------------
// Data gate (M17 / M16): the single place deciding whether a version may proceed on current data
// ---------------------------------------------------------------------------------------------
export interface DataRevalidationGate {
  /** Null = the version may proceed on the current data head; otherwise why it may not. */
  outstanding(tenantId: string, decisionId: string, decisionVersion: number, pinnedSnapshotId: string): Promise<string | null>;
}

export class StoreDataRevalidationGate implements DataRevalidationGate {
  constructor(
    private readonly runs: TenantScopedStore<RevalidationRunRecord>,
    private readonly heads: { getHead(tenantId: string): Promise<SnapshotHeadRecord | null> },
  ) {}

  async outstanding(tenantId: string, decisionId: string, decisionVersion: number, pinnedSnapshotId: string): Promise<string | null> {
    const head = await this.heads.getHead(tenantId);
    if (!head || head.snapshotId === pinnedSnapshotId) return null;
    const run = await this.runs.get(tenantId, revalidationRunId(decisionId, decisionVersion, head.snapshotId));
    if (!run) {
      return `DATA_REVALIDATION_REQUIRED: snapshot ${head.snapshotId} (data date ${head.asOf}) is newer than ${pinnedSnapshotId}, which this version was approved on; an independent checker must revalidate it (M20) first.`;
    }
    if (run.outcome === 'STALE') return `DATA_REVALIDATION_STALE: ${run.runId} — ${run.staleReasons.join(' ')} Recovery and fresh approval are required (M21).`;
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------------------------
export interface RevalidationDeps {
  readonly runs: TenantScopedStore<RevalidationRunRecord>;
  readonly lifecycle: TenantScopedStore<DecisionLifecycleRecord>;
  readonly twin: {
    getHead(tenantId: string): Promise<SnapshotHeadRecord | null>;
    loadSnapshot(tenantId: string, snapshotId: string): Promise<BusinessSnapshot | null>;
  };
  readonly decisions: { getDecision(tenantId: string, decisionId: string): Promise<DecisionVersionRecord | null> };
  readonly analyses: {
    latest(tenantId: string, decisionId: string, decisionVersion: number): Promise<AnalysisRecord | null>;
    runOnSnapshot(auth: TenantContext, decision: DecisionVersionRecord, snapshot: BusinessSnapshot): Promise<Result<AnalysisRecord>>;
  };
  /** M17: the only writer of the lifecycle (STALE is entered through its guarded transition). */
  readonly transitions: {
    transition(
      auth: Partial<TenantContext> | undefined,
      input: { readonly decisionId: string; readonly decisionVersion: number; readonly targetStage: LifecycleStage; readonly reason?: string },
      expectedVersion: number,
    ): Promise<Result<DecisionLifecycleRecord>>;
  };
  /** CFG-M20-01 (M04): the approved tolerance; none = deterioration is disclosed, not judged. */
  readonly tolerance?: (tenantId: string) => Promise<{ readonly tolerance?: { readonly amountMinor: string; readonly currency: string }; readonly ref?: string }>;
  readonly now?: () => string;
}

export interface RevalidationResult {
  readonly run: RevalidationRunRecord;
  /** The lifecycle stage after this call (STALE once the transition has been recorded). */
  readonly stage: LifecycleStage;
  /** Set when the run is STALE but the lifecycle could not be moved yet (retry the call). */
  readonly transitionError?: string;
}

export class ContinuousRevalidationService {
  private readonly now: () => string;

  constructor(private readonly deps: RevalidationDeps) {
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  async revalidateDecision(authInput: Partial<TenantContext> | undefined, input: { readonly decisionId: string }): Promise<Result<RevalidationResult>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER']);
      const t = auth.tenantId;
      const decisionId = typeof input.decisionId === 'string' ? input.decisionId.trim() : '';
      if (!decisionId) return errResult('VALIDATION_ERROR', [{ field: 'decisionId', message: 'decisionId is required.' }], traceId);
      const lc = await this.deps.lifecycle.get(t, decisionId);
      if (!lc) return errResult('NOT_FOUND', [{ field: 'decisionId', message: 'No lifecycle record; the decision is in DRAFT.' }], traceId);
      const decision = await this.deps.decisions.getDecision(t, decisionId);
      if (!decision) return errResult('NOT_FOUND', [{ field: 'decisionId', message: `Decision ${decisionId} not found.` }], traceId);
      if (lc.makerActorIds.includes(auth.actorAccountId) || decisionMakerIds(decision).includes(auth.actorAccountId)) {
        return errResult('FORBIDDEN', [{ field: 'actor', message: 'Revalidation must be performed by someone independent of every maker of the decision.' }], traceId);
      }
      const head = await this.deps.twin.getHead(t);
      if (!head) return errResult('INCOMPLETE', [{ field: 'snapshot', message: 'No published snapshot head exists to revalidate against.' }], traceId);
      if (decision.recordVersion !== lc.decisionVersion) {
        return errResult('STALE_VERSION', [{ field: 'decisionVersion', message: `The lifecycle tracks v${lc.decisionVersion}; M05 is at v${decision.recordVersion}.` }], traceId);
      }

      const runId = revalidationRunId(decisionId, lc.decisionVersion, head.snapshotId);
      const existing = await this.deps.runs.get(t, runId);
      if (existing) return okResult(await this.settle(auth, lc, existing), existing.recordVersion, traceId); // T-M20-03

      if (!DATA_REVALIDATION_STAGES.includes(lc.stage)) {
        return errResult('CONFLICT', [{ field: 'stage', message: `A decision at ${lc.stage} is not revalidated against new data (only approved, unfinished decisions are).` }], traceId);
      }
      if (decision.snapshotId === head.snapshotId) {
        return errResult('CONFLICT', [{ field: 'snapshotId', message: `The decision is pinned to the current data head ${head.snapshotId}; there is nothing to revalidate.` }], traceId);
      }
      const snapshot = await this.deps.twin.loadSnapshot(t, head.snapshotId);
      if (!snapshot) throw new DiffluentError('STORAGE_ERROR', `The head snapshot ${head.snapshotId} cannot be read.`);

      const old = await this.deps.analyses.latest(t, decisionId, lc.decisionVersion);
      const fresh = await this.deps.analyses.runOnSnapshot(auth, decision, snapshot);
      if (!fresh.ok) return fresh;
      const tol = this.deps.tolerance ? await this.deps.tolerance(t) : {};
      const assessed = assessMateriality(old, fresh.data, tol.tolerance);
      const record: RevalidationRunRecord = {
        tenantId: t,
        id: runId,
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: this.now(),
        actorId: auth.actorAccountId,
        sourceRef: 'm20:revalidation',
        runId,
        triggerEventId: `SNAPSHOT_PUBLISHED:${head.snapshotId}`,
        decisionId,
        decisionVersion: lc.decisionVersion,
        affectedDecisionVersionId: `${decisionId}.v${lc.decisionVersion}`,
        stageAtRun: lc.stage,
        approvedSnapshotId: decision.snapshotId,
        snapshotId: head.snapshotId,
        snapshotAsOf: head.asOf,
        oldRunId: old?.analysisId ?? null,
        newRunId: fresh.data.analysisId,
        outcome: assessed.outcome,
        staleReasons: assessed.staleReasons,
        notes: assessed.notes,
        ...(tol.ref ? { toleranceRef: tol.ref } : {}),
        byActorId: auth.actorAccountId,
      };
      try {
        await this.deps.runs.put(t, record, 0);
      } catch (err) {
        const winner = err instanceof DiffluentError && (err.code === 'STALE_VERSION' || err.code === 'CONFLICT') ? await this.deps.runs.get(t, runId) : null;
        if (!winner) throw err;
        return okResult(await this.settle(auth, lc, winner), winner.recordVersion, traceId);
      }
      return okResult(await this.settle(auth, lc, record), record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** STALE runs move the lifecycle to STALE (retried on every repeat until recorded). */
  private async settle(auth: TenantContext, lc: DecisionLifecycleRecord, run: RevalidationRunRecord): Promise<RevalidationResult> {
    if (run.outcome !== 'STALE' || lc.decisionVersion !== run.decisionVersion || !DATA_REVALIDATION_STAGES.includes(lc.stage)) {
      return { run, stage: lc.stage };
    }
    const moved = await this.deps.transitions.transition(
      auth,
      { decisionId: run.decisionId, decisionVersion: run.decisionVersion, targetStage: 'STALE', reason: `M20 ${run.runId}: ${run.staleReasons.join(' ')}` },
      lc.recordVersion,
    );
    return moved.ok ? { run, stage: moved.data.stage } : { run, stage: lc.stage, transitionError: `${moved.code}: ${moved.issues.map((i) => i.message).join(' ')}` };
  }

  /** Revalidates a bounded batch of approved, unfinished decisions not yet revalidated on the head. */
  async revalidateActiveDecisions(authInput: Partial<TenantContext> | undefined): Promise<
    Result<{
      readonly headSnapshotId: string;
      readonly processed: readonly { readonly decisionId: string; readonly outcome?: RevalidationOutcome; readonly stage?: LifecycleStage; readonly error?: string }[];
      readonly skipped: readonly { readonly decisionId: string; readonly reason: string }[];
      readonly remaining: number;
      readonly note: string;
    }>
  > {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER']);
      const t = auth.tenantId;
      const head = await this.deps.twin.getHead(t);
      if (!head) return errResult('INCOMPLETE', [{ field: 'snapshot', message: 'No published snapshot head exists to revalidate against.' }], traceId);
      const candidates = (await this.deps.lifecycle.listByTenant(t)).filter((r) => DATA_REVALIDATION_STAGES.includes(r.stage)).sort((a, b) => a.decisionId.localeCompare(b.decisionId));
      const processed: { decisionId: string; outcome?: RevalidationOutcome; stage?: LifecycleStage; error?: string }[] = [];
      const skipped: { decisionId: string; reason: string }[] = [];
      let remaining = 0;
      for (const lc of candidates) {
        const d = await this.deps.decisions.getDecision(t, lc.decisionId);
        if (!d || d.snapshotId === head.snapshotId) continue;
        const done = await this.deps.runs.get(t, revalidationRunId(lc.decisionId, lc.decisionVersion, head.snapshotId));
        if (done && done.outcome !== 'STALE') continue;
        if (lc.makerActorIds.includes(auth.actorAccountId) || decisionMakerIds(d).includes(auth.actorAccountId)) {
          skipped.push({ decisionId: lc.decisionId, reason: 'INDEPENDENCE: you made this decision; another checker must revalidate it.' });
          continue;
        }
        if (processed.length >= MAX_BATCH) {
          remaining += 1;
          continue;
        }
        const r = await this.revalidateDecision(auth, { decisionId: lc.decisionId });
        processed.push(r.ok ? { decisionId: lc.decisionId, outcome: r.data.run.outcome, stage: r.data.stage, ...(r.data.transitionError ? { error: r.data.transitionError } : {}) } : { decisionId: lc.decisionId, error: `${r.code}: ${r.issues.map((i) => i.message).join(' ')}` });
      }
      return okResult(
        { headSnapshotId: head.snapshotId, processed, skipped, remaining, note: 'Decisions are listed from M17 (eventually consistent on Forge); run again until nothing remains. Execution is gated per version regardless (M17/M16 data gate).' },
        1,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async getDataRevalidationStatus(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<
    Result<{
      readonly decisionId: string;
      readonly decisionVersion: number;
      readonly stage: LifecycleStage;
      readonly pinnedSnapshotId: string;
      readonly headSnapshotId: string | null;
      readonly status: 'NOT_APPLICABLE' | 'CURRENT' | 'REVALIDATION_REQUIRED' | 'RETAINED' | 'STALE';
      readonly run?: RevalidationRunRecord;
    }>
  > {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const lc = await this.deps.lifecycle.get(auth.tenantId, decisionId);
      const d = lc ? await this.deps.decisions.getDecision(auth.tenantId, decisionId) : null;
      if (!lc || !d) return errResult('NOT_FOUND', [{ field: 'decisionId', message: 'No lifecycle record for this decision.' }], traceId);
      const head = await this.deps.twin.getHead(auth.tenantId);
      const run = head ? await this.deps.runs.get(auth.tenantId, revalidationRunId(decisionId, lc.decisionVersion, head.snapshotId)) : null;
      const status = !DATA_REVALIDATION_STAGES.includes(lc.stage) && lc.stage !== 'STALE'
        ? 'NOT_APPLICABLE'
        : run
          ? run.outcome === 'STALE' ? 'STALE' : 'RETAINED'
          : !head || head.snapshotId === d.snapshotId ? 'CURRENT' : 'REVALIDATION_REQUIRED';
      return okResult({ decisionId, decisionVersion: lc.decisionVersion, stage: lc.stage, pinnedSnapshotId: d.snapshotId, headSnapshotId: head?.snapshotId ?? null, status, ...(run ? { run } : {}) }, lc.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Every revalidation run of a decision, oldest first (listing is eventually consistent on Forge). */
  async listRevalidationRuns(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<readonly RevalidationRunRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const runs = (await this.deps.runs.listByTenant(auth.tenantId)).filter((r) => r.decisionId === decisionId).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.runId.localeCompare(b.runId));
      return okResult(runs, runs.length, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}
