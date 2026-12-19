import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { toDecimalQty } from '../domain/decimal';
import { DiffluentError } from '../domain/errors';
import { rememberResult, replayOrNull, requestHash } from '../domain/idempotency';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { LifecycleReader } from '../lifecycle/lifecycle-reader';
import { LifecycleStage } from '../lifecycle/m17-lifecycle';
import { TenantScopedStore } from '../repositories/interfaces';

const EXECUTION_STAGES: ReadonlySet<LifecycleStage> = new Set<LifecycleStage>(['RESERVED', 'EXECUTING', 'PARTIALLY_EXECUTED', 'COMPLETED']);

export type ActualEventType = 'RECEIPT' | 'INVOICE' | 'PAYMENT' | 'JIRA_DONE';
const EVENT_TYPES: readonly ActualEventType[] = ['RECEIPT', 'INVOICE', 'PAYMENT', 'JIRA_DONE'];

export interface ActualEventRecord extends RecordEnvelope {
  readonly eventId: string;
  readonly decisionId: string;
  /** The decision version the lifecycle was tracking when the event was recorded (from M17). */
  readonly decisionVersion: number;
  readonly taskId: string;
  readonly eventType: ActualEventType;
  readonly effectiveDate: string;
  /** Integer minor units, as text (money is never a binary float). */
  readonly amountMinor?: string;
  readonly currency?: string;
  /** Exact decimal quantity, as text. */
  readonly qty?: string;
  readonly unit?: string;
  readonly evidenceIds: readonly string[];
  readonly verifiedFinancialExecution: boolean;
  /**
   * The event happened while an affecting policy change awaited revalidation. Real-world actuals
   * are always captured (never dropped); the flag makes the out-of-policy timing visible.
   */
  readonly recordedWhileRevalidationOutstanding?: boolean;
}

export interface RecordActualInput {
  readonly eventId: string;
  readonly decisionId: string;
  readonly taskId: string;
  readonly eventType: ActualEventType;
  readonly effectiveDate: string;
  readonly amountMinor?: number | string;
  readonly currency?: string;
  readonly qty?: number | string;
  readonly unit?: string;
  readonly evidenceIds: readonly string[];
}

function isIsoDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
}

function amountOf(v: unknown): string {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return String(v);
  if (typeof v === 'string' && /^\d{1,18}$/.test(v)) return BigInt(v).toString();
  throw new DiffluentError('VALIDATION_ERROR', 'amountMinor must be a non-negative integer in minor units.');
}

/**
 * M19 — Execution Monitoring.
 * Records real-world actuals against a cleared decision. Jira Done alone never proves financial
 * execution (T-M19-05); the stage comes from M17 and a STALE decision accepts no actuals
 * (T-M19-03). Quantities are exact decimals and amounts integer minor units with a currency.
 */
export class ExecutionMonitoringService {
  constructor(
    private readonly store: TenantScopedStore<ActualEventRecord>,
    private readonly lifecycle: LifecycleReader,
  ) {}

  async recordEvent(authInput: Partial<TenantContext> | undefined, input: RecordActualInput, idempotencyKey?: string): Promise<Result<ActualEventRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'ADMIN', 'APPROVER']);

      const idemHash = requestHash('m19.record', auth.actorAccountId, { input });
      const cached = await replayOrNull<Result<ActualEventRecord>>(this.store, auth.tenantId, idempotencyKey, idemHash);
      if (cached) return cached;

      // F-16: the stage comes from M17, never from the caller. Only cleared execution stages
      // accept actuals; STALE (and every other stage) blocks new app-authorised execution.
      const pos = await this.lifecycle.getPosition(auth.tenantId, input.decisionId);
      if (!pos || !EXECUTION_STAGES.has(pos.stage)) {
        return errResult('CONFLICT', [{ field: 'stage', message: `Execution events require a cleared execution stage; lifecycle stage is ${pos?.stage ?? 'DRAFT'}.` }], traceId);
      }

      if (!(EVENT_TYPES as readonly string[]).includes(input.eventType)) {
        return errResult('VALIDATION_ERROR', [{ field: 'eventType', message: `eventType must be one of ${EVENT_TYPES.join(', ')}.` }], traceId);
      }
      if (!isIsoDate(input.effectiveDate)) return errResult('VALIDATION_ERROR', [{ field: 'effectiveDate', message: 'effectiveDate must be YYYY-MM-DD.' }], traceId);
      if (!input.taskId?.trim()) return errResult('VALIDATION_ERROR', [{ field: 'taskId', message: 'taskId is required.' }], traceId);
      const evidenceIds = (input.evidenceIds ?? []).map((e) => String(e).trim());
      if (evidenceIds.some((e) => !e)) return errResult('VALIDATION_ERROR', [{ field: 'evidenceIds', message: 'Evidence ids must be non-empty.' }], traceId);

      const qty = input.qty === undefined ? undefined : toDecimalQty(input.qty, 'qty');
      const amountMinor = input.amountMinor === undefined ? undefined : amountOf(input.amountMinor);
      const currency = input.currency?.trim();
      if (amountMinor !== undefined && !/^[A-Z]{3}$/.test(currency ?? '')) {
        return errResult('VALIDATION_ERROR', [{ field: 'currency', message: 'An amount needs its ISO currency.' }], traceId);
      }
      if (input.eventType === 'RECEIPT' && qty === undefined) {
        return errResult('VALIDATION_ERROR', [{ field: 'qty', message: 'A receipt needs the received quantity (unknown is not 0).' }], traceId);
      }
      if ((input.eventType === 'INVOICE' || input.eventType === 'PAYMENT') && amountMinor === undefined) {
        return errResult('VALIDATION_ERROR', [{ field: 'amountMinor', message: `A ${input.eventType.toLowerCase()} needs its amount (unknown is not 0).` }], traceId);
      }

      const verifiedFinancialExecution = input.eventType !== 'JIRA_DONE' && evidenceIds.length > 0;
      const revalidationOutstanding = await this.lifecycle.revalidationOutstanding(auth.tenantId, input.decisionId);

      const record: ActualEventRecord = {
        tenantId: auth.tenantId,
        id: input.eventId,
        schemaVersion: 2,
        recordVersion: 1,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: `m19:${input.taskId}`,
        eventId: input.eventId,
        decisionId: input.decisionId,
        decisionVersion: pos.decisionVersion,
        taskId: input.taskId.trim(),
        eventType: input.eventType,
        effectiveDate: input.effectiveDate,
        ...(amountMinor !== undefined ? { amountMinor, currency } : {}),
        ...(qty !== undefined ? { qty } : {}),
        ...(input.unit?.trim() ? { unit: input.unit.trim() } : {}),
        evidenceIds,
        verifiedFinancialExecution,
        ...(revalidationOutstanding ? { recordedWhileRevalidationOutstanding: true } : {}),
      };
      await this.store.put(auth.tenantId, record, 0);
      const res = okResult(record, 1, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, idemHash, res);
      return res;
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Actuals for a decision (optionally one version), in effective-date order. */
  async eventsFor(tenantId: string, decisionId: string, decisionVersion?: number): Promise<readonly ActualEventRecord[]> {
    return (await this.store.listByTenant(tenantId))
      .filter((e) => e.decisionId === decisionId && (decisionVersion === undefined || e.decisionVersion === decisionVersion))
      .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate) || a.eventId.localeCompare(b.eventId));
  }

  async listEvents(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<readonly ActualEventRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      return okResult(await this.eventsFor(auth.tenantId, decisionId), 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}
