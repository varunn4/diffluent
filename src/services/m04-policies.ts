import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { rememberResult, replayOrNull, requestHash } from '../domain/idempotency';
import { errResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { TenantScopedStore } from '../repositories/interfaces';
import { assertNonEmptyString } from '../validation/validators';

export type PolicyOperator = '>=' | '<=' | '>' | '<' | '==';
export type PolicySeverity = 'HARD' | 'SOFT' | 'CONDITIONAL' | 'ADVISORY';

export const SUPPORTED_POLICY_METRICS = new Set<string>([
  'cash_buffer',
  'stock_floor',
  'warehouse_capacity',
  'delegated_limit',
  'budget_limit',
  'maker_checker_independence',
  'tenant_isolation',
]);

export interface PolicyVersionRecord extends RecordEnvelope {
  readonly policyId: string;
  readonly name: string;
  readonly metricKey: string;
  readonly operator: PolicyOperator;
  readonly threshold: string; // Exact decimal string or integer minor units
  readonly unit: string;
  readonly severity: PolicySeverity;
  readonly validFrom: string; // ISO date YYYY-MM-DD
  readonly evidenceId: string;
  readonly scope: string;
  readonly nonOverridable: boolean;
  readonly status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  readonly history: readonly Omit<PolicyVersionRecord, 'history'>[];
}

export interface CreatePolicyInput {
  readonly policyId: string;
  readonly name: string;
  readonly metricKey: string;
  readonly operator: PolicyOperator;
  readonly threshold: string;
  readonly unit: string;
  readonly severity: PolicySeverity;
  readonly validFrom: string;
  readonly evidenceId: string;
  readonly scope: string;
  readonly nonOverridable?: boolean;
  readonly sourceRef?: string;
}

const VALID_OPERATORS = new Set<PolicyOperator>(['>=', '<=', '>', '<', '==']);
const VALID_SEVERITIES = new Set<PolicySeverity>(['HARD', 'SOFT', 'CONDITIONAL', 'ADVISORY']);

function isValidIsoCalendarDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const parsed = new Date(`${dateStr}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(dateStr);
}

export class PolicyService {
  constructor(private readonly store: TenantScopedStore<PolicyVersionRecord>) {}

  async createDraft(
    authInput: Partial<TenantContext> | undefined,
    input: CreatePolicyInput,
    expectedVersion?: number,
    idempotencyKey?: string,
  ): Promise<Result<PolicyVersionRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'ADMIN']);

      const idemHash = requestHash('m04.createDraft', auth.actorAccountId, { input, expectedVersion });
      const cached = await replayOrNull<Result<PolicyVersionRecord>>(this.store, auth.tenantId, idempotencyKey, idemHash);
      if (cached) return cached;

      const policyId = assertNonEmptyString(input.policyId, 'policyId');
      const name = assertNonEmptyString(input.name, 'name');
      const metricKey = assertNonEmptyString(input.metricKey, 'metricKey');
      if (!SUPPORTED_POLICY_METRICS.has(metricKey)) {
        return errResult('VALIDATION_ERROR', [{ field: 'metricKey', message: `Unsupported metricKey: ${metricKey}` }], traceId);
      }
      if (!VALID_OPERATORS.has(input.operator)) {
        return errResult('VALIDATION_ERROR', [{ field: 'operator', message: `Invalid operator: ${input.operator}` }], traceId);
      }
      if (!VALID_SEVERITIES.has(input.severity)) {
        return errResult('VALIDATION_ERROR', [{ field: 'severity', message: `Invalid severity: ${input.severity}` }], traceId);
      }
      if (!/^-?\d+(\.\d+)?$/.test(input.threshold)) {
        return errResult('VALIDATION_ERROR', [{ field: 'threshold', message: 'Threshold must be an exact decimal string.' }], traceId);
      }
      if (!isValidIsoCalendarDate(input.validFrom)) {
        return errResult('VALIDATION_ERROR', [{ field: 'validFrom', message: 'validFrom must be a valid ISO calendar date YYYY-MM-DD.' }], traceId);
      }
      const unit = assertNonEmptyString(input.unit, 'unit');
      const evidenceId = assertNonEmptyString(input.evidenceId, 'evidenceId');
      const scope = assertNonEmptyString(input.scope, 'scope');

      const existing = await this.store.get(auth.tenantId, policyId);
      const nextVersion = (existing?.recordVersion ?? 0) + 1;
      const priorHistory = existing
        ? [...existing.history, this.stripHistory(existing)]
        : [];

      const record: PolicyVersionRecord = {
        tenantId: auth.tenantId,
        id: policyId,
        schemaVersion: 1,
        recordVersion: nextVersion,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: input.sourceRef ?? 'ui:m04',
        policyId,
        name,
        metricKey,
        operator: input.operator,
        threshold: input.threshold,
        unit,
        severity: input.severity,
        validFrom: input.validFrom,
        evidenceId,
        scope,
        nonOverridable: input.nonOverridable ?? false,
        status: 'DRAFT',
        history: priorHistory,
      };

      await this.store.put(auth.tenantId, record, expectedVersion ?? (existing?.recordVersion ?? 0));
      const res = okResult(record, nextVersion, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, idemHash, res);
      return res;
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async publishPolicy(
    authInput: Partial<TenantContext> | undefined,
    policyId: string,
    expectedVersion: number,
    idempotencyKey?: string,
  ): Promise<Result<PolicyVersionRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER']);

      const idemHash = requestHash('m04.publish', auth.actorAccountId, { policyId, expectedVersion });
      const cached = await replayOrNull<Result<PolicyVersionRecord>>(this.store, auth.tenantId, idempotencyKey, idemHash);
      if (cached) return cached;

      const existing = await this.store.get(auth.tenantId, policyId);
      if (!existing) {
        return errResult('NOT_FOUND', [{ field: 'policyId', message: `Policy ${policyId} not found.` }], traceId);
      }
      if (existing.actorId === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'Self-check blocked: independent reviewer required.' }], traceId);
      }

      const nextVersion = existing.recordVersion + 1;
      const published: PolicyVersionRecord = {
        ...existing,
        recordVersion: nextVersion,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        status: 'ACTIVE',
        history: [...existing.history, this.stripHistory(existing)],
      };

      await this.store.put(auth.tenantId, published, expectedVersion);
      const res = okResult(published, nextVersion, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, idemHash, res);
      return res;
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async archivePolicy(
    authInput: Partial<TenantContext> | undefined,
    policyId: string,
    expectedVersion: number,
  ): Promise<Result<PolicyVersionRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['APPROVER']);

      const existing = await this.store.get(auth.tenantId, policyId);
      if (!existing) {
        return errResult('NOT_FOUND', [{ field: 'policyId', message: `Policy ${policyId} not found.` }], traceId);
      }
      if (existing.nonOverridable) {
        return errResult(
          'FORBIDDEN',
          [{ field: 'nonOverridable', message: 'Security and independence safeguards cannot be disabled.' }],
          traceId,
        );
      }

      const nextVersion = existing.recordVersion + 1;
      const archived: PolicyVersionRecord = {
        ...existing,
        recordVersion: nextVersion,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        status: 'ARCHIVED',
        history: [...existing.history, this.stripHistory(existing)],
      };
      await this.store.put(auth.tenantId, archived, expectedVersion);
      return okResult(archived, nextVersion, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async rollbackPolicy(
    authInput: Partial<TenantContext> | undefined,
    policyId: string,
    targetRecordVersion: number,
    idempotencyKey?: string,
  ): Promise<Result<PolicyVersionRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['APPROVER', 'CHECKER']);

      const idemHash = requestHash('m04.rollback', auth.actorAccountId, { policyId, targetRecordVersion });
      const cached = await replayOrNull<Result<PolicyVersionRecord>>(this.store, auth.tenantId, idempotencyKey, idemHash);
      if (cached) return cached;

      const existing = await this.store.get(auth.tenantId, policyId);
      if (!existing) {
        return errResult('NOT_FOUND', [{ field: 'policyId', message: `Policy ${policyId} not found.` }], traceId);
      }
      const target = existing.history.find((h) => h.recordVersion === targetRecordVersion);
      if (!target) {
        return errResult('NOT_FOUND', [{ field: 'targetRecordVersion', message: `Version ${targetRecordVersion} not found in history.` }], traceId);
      }

      // T-M04-05: Rollback creates a NEW policy version, never mutating historical versions
      const nextVersion = existing.recordVersion + 1;
      const rolledBack: PolicyVersionRecord = {
        ...target,
        nonOverridable: existing.nonOverridable || target.nonOverridable,
        recordVersion: nextVersion,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        status: 'ACTIVE',
        history: [...existing.history, this.stripHistory(existing)],
      };

      await this.store.put(auth.tenantId, rolledBack, existing.recordVersion);
      const res = okResult(rolledBack, nextVersion, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, idemHash, res);
      return res;
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async listPolicies(authInput: Partial<TenantContext> | undefined): Promise<Result<readonly PolicyVersionRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const all = await this.store.listByTenant(auth.tenantId);
      return okResult([...all].sort((a, b) => a.id.localeCompare(b.id)), 1, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async getPolicy(authInput: Partial<TenantContext> | undefined, policyId: string): Promise<Result<PolicyVersionRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      // F-12: reads require a Diffluent role.
      requireAnyRole(auth, ALL_ROLES);
      const policy = await this.store.get(auth.tenantId, policyId);
      if (!policy) {
        return errResult('NOT_FOUND', [{ field: 'policyId', message: `Policy ${policyId} not found.` }], traceId);
      }
      return okResult(policy, policy.recordVersion, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  private stripHistory(record: PolicyVersionRecord): Omit<PolicyVersionRecord, 'history'> {
    const { history: _h, ...rest } = record;
    return rest;
  }

  private mapError<T>(err: unknown, traceId: string): Result<T> {
    if (err instanceof DiffluentError) {
      return errResult(err.code, [{ field: 'service', message: err.message }], traceId);
    }
    return errResult('INTERNAL_ERROR', [{ field: 'service', message: String(err) }], traceId);
  }
}
