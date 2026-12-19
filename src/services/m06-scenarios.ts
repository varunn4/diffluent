import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { rememberResult, replayOrNull, requestHash } from '../domain/idempotency';
import { errResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { TenantScopedStore } from '../repositories/interfaces';
import { assertNonEmptyString } from '../validation/validators';
import { BusinessTwinService } from './m02-business-twin';

export type ScenarioType = 'BASELINE' | 'PROPOSED' | 'CUSTOM' | 'STRESS' | 'REPAIRED';

export interface AssumptionOverride {
  readonly variable: string;
  readonly value: string;
  readonly unit?: string;
  readonly reason: string;
}

export interface ScenarioRecord extends RecordEnvelope {
  readonly scenarioId: string;
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly baseSnapshotId: string;
  readonly type: ScenarioType;
  readonly overrides: readonly AssumptionOverride[];
  readonly status: 'ACTIVE' | 'ARCHIVED';
}

export class ScenarioService {
  constructor(
    private readonly store: TenantScopedStore<ScenarioRecord>,
    private readonly twinService: BusinessTwinService,
  ) {}

  async saveScenario(
    authInput: Partial<TenantContext> | undefined,
    input: {
      readonly scenarioId: string;
      readonly decisionId: string;
      readonly decisionVersion: number;
      readonly baseSnapshotId: string;
      readonly type: ScenarioType;
      readonly overrides: readonly AssumptionOverride[];
      readonly sourceRef?: string;
    },
    expectedVersion?: number,
    idempotencyKey?: string,
  ): Promise<Result<ScenarioRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'ADMIN', 'CHECKER']);

      const idemHash = requestHash('m06.save', auth.actorAccountId, { input, expectedVersion });
      const cached = await replayOrNull<Result<ScenarioRecord>>(this.store, auth.tenantId, idempotencyKey, idemHash);
      if (cached) return cached;

      const scenarioId = assertNonEmptyString(input.scenarioId, 'scenarioId');
      const decisionId = assertNonEmptyString(input.decisionId, 'decisionId');
      const baseSnapshotId = assertNonEmptyString(input.baseSnapshotId, 'baseSnapshotId');

      // Verify pinned published snapshot exists (T-M06-02: never mutates actuals)
      const snapRes = await this.twinService.getSnapshot(auth, baseSnapshotId);
      if (!snapRes.ok) {
        return errResult('NOT_FOUND', [{ field: 'baseSnapshotId', message: `Pinned snapshot ${baseSnapshotId} not found.` }], traceId);
      }

      for (const ov of input.overrides) {
        if (!ov.variable.trim() || !ov.value.trim() || !ov.reason.trim()) {
          return errResult('VALIDATION_ERROR', [{ field: 'overrides', message: 'Override requires variable, value, and reason.' }], traceId);
        }
      }

      const existing = await this.store.get(auth.tenantId, scenarioId);
      const nextVersion = (existing?.recordVersion ?? 0) + 1;
      const scenario: ScenarioRecord = {
        tenantId: auth.tenantId,
        id: scenarioId,
        schemaVersion: 1,
        recordVersion: nextVersion,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: input.sourceRef ?? 'ui:m06',
        scenarioId,
        decisionId,
        decisionVersion: input.decisionVersion,
        baseSnapshotId,
        type: input.type,
        overrides: input.overrides,
        status: 'ACTIVE',
      };

      await this.store.put(auth.tenantId, scenario, expectedVersion ?? (existing?.recordVersion ?? 0));
      const res = okResult(scenario, nextVersion, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, idemHash, res);
      return res;
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async listScenarios(authInput: Partial<TenantContext> | undefined, decisionId?: string): Promise<Result<readonly ScenarioRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const all = await this.store.listByTenant(auth.tenantId);
      return okResult([...all].filter((r) => decisionId === undefined || r.decisionId === decisionId).sort((a, b) => a.id.localeCompare(b.id)), 1, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async getScenario(authInput: Partial<TenantContext> | undefined, scenarioId: string): Promise<Result<ScenarioRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      // F-12: reads require a Diffluent role.
      requireAnyRole(auth, ALL_ROLES);
      const s = await this.store.get(auth.tenantId, scenarioId);
      if (!s) {
        return errResult('NOT_FOUND', [{ field: 'scenarioId', message: `Scenario ${scenarioId} not found.` }], traceId);
      }
      return okResult(s, s.recordVersion, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  private mapError<T>(err: unknown, traceId: string): Result<T> {
    if (err instanceof DiffluentError) {
      return errResult(err.code, [{ field: 'service', message: err.message }], traceId);
    }
    return errResult('INTERNAL_ERROR', [{ field: 'service', message: String(err) }], traceId);
  }
}
