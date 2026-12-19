import { requireAuthenticatedContext } from '../auth/authorization';
import { TenantContext } from '../domain/entities';
import { errResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { TenantScopedStore } from '../repositories/interfaces';

export interface PassportAuditEvent extends RecordEnvelope {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly eventType: string;
  readonly beforeRef?: string;
  readonly afterRef?: string;
  readonly correlationId: string;
  readonly summary: string;
}

/**
 * M23 — Decision Passport (Append-Only Chronological Audit History).
 */
export class DecisionPassportService {
  constructor(private readonly store: TenantScopedStore<PassportAuditEvent>) {}

  async appendEvent(
    authInput: Partial<TenantContext> | undefined,
    input: {
      readonly eventId: string;
      readonly decisionId: string;
      readonly decisionVersion: number;
      readonly eventType: string;
      readonly beforeRef?: string;
      readonly afterRef?: string;
      readonly correlationId: string;
      readonly summary: string;
    },
  ): Promise<Result<PassportAuditEvent>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      const ev: PassportAuditEvent = {
        tenantId: auth.tenantId,
        id: input.eventId,
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: 'm23:passport',
        decisionId: input.decisionId,
        decisionVersion: input.decisionVersion,
        eventType: input.eventType,
        beforeRef: input.beforeRef,
        afterRef: input.afterRef,
        correlationId: input.correlationId,
        summary: input.summary,
      };
      await this.store.put(auth.tenantId, ev, 0);
      return okResult(ev, 1, traceId);
    } catch (err) {
      return errResult('STORAGE_ERROR', [{ field: 'passport', message: String(err) }], traceId);
    }
  }

  async getTimeline(
    authInput: Partial<TenantContext> | undefined,
    decisionId: string,
  ): Promise<Result<readonly PassportAuditEvent[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      const all = await this.store.listByTenant(auth.tenantId);
      const filtered = all
        .filter((e) => e.decisionId === decisionId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return okResult(filtered, 1, traceId);
    } catch (err) {
      return errResult('INTERNAL_ERROR', [{ field: 'passport', message: String(err) }], traceId);
    }
  }
}
