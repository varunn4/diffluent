import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { TenantScopedStore } from '../repositories/interfaces';
import { assertNonEmptyString } from '../validation/validators';
import { ReportType } from './m03-ingestion';

export type SourceConfirmationPolicy = 'CONFIRMED_ONLY' | 'ROW_LEVEL' | 'UNCONFIRMED';

export interface SourceApprovalEntry {
  readonly version: number;
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly confirmationPolicy: SourceConfirmationPolicy;
  readonly evidenceRef: string;
}

export interface DataSourceRecord extends RecordEnvelope {
  readonly sourceId: string;
  readonly name: string;
  readonly reportType: ReportType;
  readonly confirmationPolicy: SourceConfirmationPolicy;
  readonly status: 'DRAFT' | 'ACTIVE';
  readonly approvalHistory: readonly SourceApprovalEntry[];
}

/**
 * M03 — Designated Data Source Registry (Swetha 2026-12-19 #2).
 * Version-controlled source definitions with independent checker approval.
 */
export class SourceRegistryService {
  constructor(private readonly store: TenantScopedStore<DataSourceRecord>) {}

  async registerDraft(
    authInput: Partial<TenantContext> | undefined,
    input: {
      readonly sourceId: string;
      readonly name: string;
      readonly reportType: ReportType;
      readonly confirmationPolicy: SourceConfirmationPolicy;
    },
    expectedVersion?: number,
  ): Promise<Result<DataSourceRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'ADMIN']);

      const sourceId = assertNonEmptyString(input.sourceId, 'sourceId');
      const name = assertNonEmptyString(input.name, 'name');
      const existing = await this.store.get(auth.tenantId, sourceId);
      const baseVer = existing?.recordVersion ?? 0;
      if (expectedVersion !== undefined && expectedVersion !== baseVer) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Expected ${expectedVersion}, current ${baseVer}.` }], traceId);
      }

      const nextVer = baseVer + 1;
      const rec: DataSourceRecord = {
        tenantId: auth.tenantId,
        id: sourceId,
        schemaVersion: 1,
        recordVersion: nextVer,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: `source:${sourceId}`,
        sourceId,
        name,
        reportType: input.reportType,
        confirmationPolicy: input.confirmationPolicy,
        status: 'DRAFT',
        approvalHistory: existing?.approvalHistory ?? [],
      };
      await this.store.put(auth.tenantId, rec, baseVer);
      return okResult(rec, nextVer, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async approveSource(
    authInput: Partial<TenantContext> | undefined,
    sourceId: string,
    evidenceRef: string,
    expectedVersion: number,
  ): Promise<Result<DataSourceRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER', 'BUSINESS_RULE_OWNER']);

      const existing = await this.store.get(auth.tenantId, sourceId);
      if (!existing) return errResult('NOT_FOUND', [{ field: 'sourceId', message: `Source ${sourceId} not found.` }], traceId);
      if (existing.actorId === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'Independent reviewer required to approve source.' }], traceId);
      }

      const at = new Date().toISOString();
      const nextVer = existing.recordVersion + 1;
      const approved: DataSourceRecord = {
        ...existing,
        recordVersion: nextVer,
        createdAt: at,
        actorId: auth.actorAccountId,
        status: 'ACTIVE',
        approvalHistory: [
          ...existing.approvalHistory,
          {
            version: nextVer,
            approvedBy: auth.actorAccountId,
            approvedAt: at,
            confirmationPolicy: existing.confirmationPolicy,
            evidenceRef: assertNonEmptyString(evidenceRef, 'evidenceRef'),
          },
        ],
      };
      await this.store.put(auth.tenantId, approved, expectedVersion);
      return okResult(approved, nextVer, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async getSource(authInput: Partial<TenantContext> | undefined, sourceId: string): Promise<Result<DataSourceRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const rec = await this.store.get(auth.tenantId, sourceId);
      if (!rec) return errResult('NOT_FOUND', [{ field: 'sourceId', message: `Source ${sourceId} not found.` }], traceId);
      return okResult(rec, rec.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async listSources(authInput: Partial<TenantContext> | undefined): Promise<Result<readonly DataSourceRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const items = await this.store.listByTenant(auth.tenantId);
      return okResult(items, items.length, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}
