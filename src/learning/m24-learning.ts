import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { compareDecimal } from '../domain/decimal';
import { DiffluentError } from '../domain/errors';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { evaluateForecastModel, ForecastEvaluationResult, ForecastSettings, WeeklyDemandObservation } from '../engines/forecast/m10-forecasting';
import { ApprovedRulesMap } from '../engines/registry';
import { TenantScopedStore } from '../repositories/interfaces';
import { VerifiedOutcomeRecord } from '../services/m22-outcomes';

export interface ModelCandidateRecord extends RecordEnvelope {
  readonly modelId: string;
  readonly sku: string;
  readonly locationId: string;
  readonly evaluation: ForecastEvaluationResult;
  /** Every observation and the persisted record that backs it. */
  readonly evidence: readonly { readonly weekStart: string; readonly source: string; readonly ref: string }[];
  readonly settings: ForecastSettings;
  readonly status: 'CANDIDATE' | 'PROMOTED' | 'REJECTED';
  readonly reviewerId?: string;
}

export interface DemandHistoryRow {
  readonly qty: string;
  readonly source: 'UPLOAD' | 'SYNTHETIC';
  readonly ref: string;
}

/** Server-side evidence for learning. Nothing here is taken from the request. */
export interface LearningEvidence {
  /** Published D08 rows for the SKU and location, keyed by weekStart. */
  demandHistory(tenantId: string, sku: string, locationId: string): Promise<ReadonlyMap<string, DemandHistoryRow>>;
  /** M22 verified outcome by id. */
  outcome(tenantId: string, outcomeId: string): Promise<VerifiedOutcomeRecord | null>;
  /** Approved M04 forecast windows for the scope. */
  forecastSettings(tenantId: string, sku: string, locationId: string): Promise<ForecastSettings>;
  /** Approved business-rule snapshot from the registry. */
  rules(tenantId: string): Promise<ApprovedRulesMap>;
}

/** Monday of the ISO week containing `iso` (YYYY-MM-DD). */
export function isoWeekStart(iso: string): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - dow * 86_400_000).toISOString().slice(0, 10);
}

function qtyText(q: number): string | null {
  if (!Number.isFinite(q) || q < 0) return null;
  const s = String(q);
  return /^\d{1,15}(\.\d{1,6})?$/.test(s) ? s : null;
}

/**
 * M24 — Controlled Adaptive Learning.
 * Learns only from evidence: every observation must be backed by a persisted record — a published
 * D08 row (UPLOAD/SYNTHETIC, same week, quantity and source) or an M22 verified outcome (same SKU,
 * the week of its last receipt, same actual quantity). Forecast windows come from approved M04
 * parameters and rules from the registry; the engine refuses to lower the 26-week floor. An
 * independent reviewer promotes.
 */
export class AdaptiveLearningService {
  constructor(
    private readonly store: TenantScopedStore<ModelCandidateRecord>,
    private readonly evidence?: LearningEvidence,
  ) {}

  async trainCandidateFromVerifiedOutcomes(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly modelId: string; readonly sku: string; readonly locationId: string; readonly history: readonly WeeklyDemandObservation[] },
  ): Promise<Result<ModelCandidateRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'ADMIN']);
      if (!this.evidence) throw new DiffluentError('UNAVAILABLE', 'Learning evidence is not configured.');
      if (!input.sku?.trim() || !input.locationId?.trim()) return errResult('VALIDATION_ERROR', [{ field: 'sku', message: 'sku and locationId are required.' }], traceId);

      const d08 = await this.evidence.demandHistory(auth.tenantId, input.sku, input.locationId);
      const backing: { weekStart: string; source: string; ref: string }[] = [];
      for (const obs of input.history ?? []) {
        const q = qtyText(obs.qty);
        if (q === null) return errResult('VALIDATION_ERROR', [{ field: 'history', message: `Week ${obs.weekStart}: quantity must be a non-negative exact value.` }], traceId);
        if (obs.source === 'VERIFIED_OUTCOME') {
          const out = obs.ref ? await this.evidence.outcome(auth.tenantId, obs.ref) : null;
          if (
            !out ||
            out.status !== 'VERIFIED' ||
            out.sku !== input.sku ||
            (out.locationId !== undefined && out.locationId !== input.locationId) ||
            isoWeekStart(out.lastReceiptDate) !== obs.weekStart ||
            compareDecimal(out.actualQty, q) !== 0
          ) {
            return errResult('VALIDATION_ERROR', [{ field: 'history', message: `Week ${obs.weekStart}: a VERIFIED_OUTCOME observation must reference a verified outcome for this SKU and location, in the week of its last receipt, with the same actual quantity.` }], traceId);
          }
          backing.push({ weekStart: obs.weekStart, source: obs.source, ref: out.id });
        } else {
          const row = d08.get(obs.weekStart);
          if (!row || row.source !== obs.source || compareDecimal(row.qty, q) !== 0) {
            return errResult('VALIDATION_ERROR', [{ field: 'history', message: `Week ${obs.weekStart}: no published D08 row with source ${obs.source} and quantity ${q} for ${input.sku} at ${input.locationId}.` }], traceId);
          }
          backing.push({ weekStart: obs.weekStart, source: obs.source, ref: row.ref });
        }
      }

      let settings: ForecastSettings;
      try {
        settings = await this.evidence.forecastSettings(auth.tenantId, input.sku, input.locationId);
      } catch (err) {
        if (err instanceof DiffluentError && err.code === 'INCOMPLETE') return errResult('INCOMPLETE', [{ field: 'settings', message: err.message }], traceId);
        throw err;
      }
      const approvedRules = await this.evidence.rules(auth.tenantId);
      const evalRes = evaluateForecastModel({ observations: input.history, settings, approvedRules });
      if (!evalRes.ok) return errResult(evalRes.code, evalRes.issues, traceId);

      const rec: ModelCandidateRecord = {
        tenantId: auth.tenantId,
        id: input.modelId,
        schemaVersion: 2,
        recordVersion: 1,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: 'm24:learning',
        modelId: input.modelId,
        sku: input.sku,
        locationId: input.locationId,
        evaluation: evalRes.data,
        evidence: backing,
        settings,
        status: 'CANDIDATE',
      };
      await this.store.put(auth.tenantId, rec, 0);
      return okResult(rec, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async promoteCandidate(authInput: Partial<TenantContext> | undefined, modelId: string, expectedVersion: number): Promise<Result<ModelCandidateRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER']);

      const existing = await this.store.get(auth.tenantId, modelId);
      if (!existing) return errResult('NOT_FOUND', [{ field: 'modelId', message: 'Model candidate not found.' }], traceId);
      if (existing.actorId === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'reviewerId', message: 'Independent reviewer required for model promotion.' }], traceId);
      }
      if (existing.status !== 'CANDIDATE') return errResult('CONFLICT', [{ field: 'status', message: `Candidate is ${existing.status}.` }], traceId);
      if (!existing.evaluation.beatsNaive) {
        return errResult('CONFLICT', [{ field: 'evaluation', message: 'Candidate does not beat the naive baseline out of sample.' }], traceId);
      }

      const nextVersion = existing.recordVersion + 1;
      const promoted: ModelCandidateRecord = { ...existing, recordVersion: nextVersion, status: 'PROMOTED', reviewerId: auth.actorAccountId };
      await this.store.put(auth.tenantId, promoted, expectedVersion);
      return okResult(promoted, nextVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async listCandidates(authInput: Partial<TenantContext> | undefined): Promise<Result<readonly ModelCandidateRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      return okResult([...(await this.store.listByTenant(auth.tenantId))].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}

/** The slice of M03 the D08 reader needs (tenant-level ports; callers authorise). */
export interface PublishedBatchSource {
  publishedIndex(tenantId: string): Promise<readonly { readonly batchId: string; readonly reportType: string; readonly seq: number }[]>;
  getBatchById(tenantId: string, batchId: string): Promise<{ readonly id: string; readonly status: string; readonly validRows: readonly { readonly canonicalId: string; readonly fields: Record<string, string> }[] } | null>;
}

/**
 * D08 demand history from currently PUBLISHED batches (superseded ones excluded). When two
 * published batches carry the same week, the later publication (higher seq) wins.
 */
export async function publishedDemandHistory(src: PublishedBatchSource, tenantId: string, sku: string, locationId: string): Promise<ReadonlyMap<string, DemandHistoryRow>> {
  const entries = [...(await src.publishedIndex(tenantId))].filter((e) => e.reportType === 'D08_DEMAND_HISTORY').sort((a, b) => a.seq - b.seq);
  const out = new Map<string, DemandHistoryRow>();
  for (const e of entries) {
    const b = await src.getBatchById(tenantId, e.batchId);
    if (!b || b.status !== 'PUBLISHED') continue;
    for (const r of b.validRows) {
      const f = r.fields;
      if (f.sku !== sku || f.locationId !== locationId || !f.weekStart || !f.qty) continue;
      if (f.source !== 'UPLOAD' && f.source !== 'SYNTHETIC') continue;
      out.set(f.weekStart, { qty: f.qty, source: f.source, ref: `${b.id}:${r.canonicalId}` });
    }
  }
  return out;
}
