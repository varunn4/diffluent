import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { addCalendarDays } from '../domain/calendar';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { TenantScopedStore } from '../repositories/interfaces';
import { assertNonEmptyString } from '../validation/validators';

/**
 * M03 / M02 — Other Cash Obligations & Commitments (Swetha 2026-12-19 #5, #6, #7).
 * Note: Swetha provisionally named this "D08 — Other Cash Obligations & Commitments";
 * because `D08_DEMAND_HISTORY` is already registered in V0.3.1 C2, we expose it as
 * `D10_CASH_OBLIGATIONS` in the shared obligation register to avoid breaking D08 demand history.
 */
export type ObligationCategory =
  | 'PAYROLL'
  | 'STATUTORY'
  | 'LOAN_PRINCIPAL'
  | 'LOAN_INTEREST'
  | 'RENT'
  | 'UTILITIES'
  | 'CONTRACTUAL'
  | 'REFUND';

export type ObligationRecurrence = 'NONE' | 'WEEKLY' | 'MONTHLY' | 'QUARTERLY';

export interface CashObligationRecord extends RecordEnvelope {
  readonly obligationId: string;
  readonly category: ObligationCategory;
  readonly description: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly dueDate?: string;
  readonly expectedDate?: string;
  readonly confirmedPaymentDate?: string;
  readonly authorisationDate?: string;
  readonly paidMinor: number;
  readonly outstandingMinor: number;
  readonly paymentStatus: 'UNPAID' | 'PARTIAL' | 'PAID';
  readonly recurrence: ObligationRecurrence;
  readonly evidenceIds: readonly string[];
  readonly relatedObligationIds: readonly string[];
  readonly creditNoteId?: string;
  readonly linkedSupplierInvoiceId?: string;
}

export interface ExpandedCashMovement {
  readonly obligationId: string;
  readonly category: ObligationCategory;
  readonly date: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly affectsProfitability: boolean; // LOAN_PRINCIPAL does not; LOAN_INTEREST and operating items do
  readonly timingBasis: 'CONFIRMED' | 'EXPECTED' | 'DUE' | 'REFUND_DEFAULT' | 'OVERDUE_IMMEDIATE' | 'UNKNOWN_IMMEDIATE';
  readonly assumptionNote?: string;
}

export interface NoAdditionalObligationsRecord extends RecordEnvelope {
  readonly asOf: string;
  readonly confirmedBy: string;
  readonly note: string;
}

export interface PaymentScheduleRevisionRecord extends RecordEnvelope {
  readonly revisionId: string;
  readonly invoiceOrObligationId: string;
  readonly originalDueDate: string;
  readonly previousDate: string;
  readonly revisedDate: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly reason: string;
  readonly evidenceIds: readonly string[];
  readonly supplierAgreed: boolean;
  readonly effectiveDate: string;
  readonly validatorId?: string;
  readonly status: 'PROPOSED' | 'VALIDATED' | 'REJECTED';
  readonly postponementCount: number;
  readonly triggersRevalidation: boolean;
}

/**
 * Expands a cash obligation (including recurrence and Swetha #6 refund timing) into dated movements.
 * Never double-counts obligations already paid, linked to credit notes, or linked to AP invoices.
 */
export function expandObligationMovements(
  ob: CashObligationRecord,
  asOf: string,
  horizonEnd: string,
  defaultRefundDays = 7,
): readonly ExpandedCashMovement[] {
  if (ob.paymentStatus === 'PAID' || ob.outstandingMinor <= 0) return [];
  if (ob.creditNoteId || ob.linkedSupplierInvoiceId) return [];

  const affectsProfitability = ob.category !== 'LOAN_PRINCIPAL';

  // Determine effective first payment date
  let date: string;
  let timingBasis: ExpandedCashMovement['timingBasis'];
  let assumptionNote: string | undefined;

  if (ob.confirmedPaymentDate) {
    date = ob.confirmedPaymentDate;
    timingBasis = 'CONFIRMED';
  } else if (ob.expectedDate) {
    date = ob.expectedDate;
    timingBasis = 'EXPECTED';
  } else if (ob.dueDate) {
    if (ob.dueDate < asOf) {
      date = asOf;
      timingBasis = 'OVERDUE_IMMEDIATE';
      assumptionNote = `Overdue obligation (due ${ob.dueDate}) placed at data date ${asOf}.`;
    } else {
      date = ob.dueDate;
      timingBasis = 'DUE';
    }
  } else if (ob.category === 'REFUND' && ob.authorisationDate) {
    date = addCalendarDays(ob.authorisationDate, defaultRefundDays);
    if (date < asOf) {
      date = asOf;
      timingBasis = 'OVERDUE_IMMEDIATE';
    } else {
      timingBasis = 'REFUND_DEFAULT';
    }
    assumptionNote = `Default refund timing (${defaultRefundDays} calendar days from ${ob.authorisationDate}).`;
  } else {
    date = asOf;
    timingBasis = 'UNKNOWN_IMMEDIATE';
    assumptionNote = 'Unknown payment timing conservatively treated as immediate exposure.';
  }

  const out: ExpandedCashMovement[] = [];
  let cursor = date;
  let guard = 0;
  while (cursor <= horizonEnd && guard < 120) {
    guard++;
    out.push({
      obligationId: ob.obligationId,
      category: ob.category,
      date: cursor,
      amountMinor: ob.outstandingMinor,
      currency: ob.currency,
      affectsProfitability,
      timingBasis,
      ...(assumptionNote ? { assumptionNote } : {}),
    });
    if (ob.recurrence === 'NONE') break;
    const stepDays = ob.recurrence === 'WEEKLY' ? 7 : ob.recurrence === 'MONTHLY' ? 30 : 90;
    cursor = addCalendarDays(cursor, stepDays);
  }
  return out;
}

export class CashObligationService {
  constructor(
    private readonly obligationStore: TenantScopedStore<CashObligationRecord>,
    private readonly confirmationStore: TenantScopedStore<NoAdditionalObligationsRecord>,
    private readonly revisionStore: TenantScopedStore<PaymentScheduleRevisionRecord>,
  ) {}

  async recordObligation(
    authInput: Partial<TenantContext> | undefined,
    input: Omit<CashObligationRecord, keyof RecordEnvelope>,
  ): Promise<Result<CashObligationRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'ADMIN']);

      const id = assertNonEmptyString(input.obligationId, 'obligationId');
      if (!Number.isInteger(input.amountMinor) || input.amountMinor < 0 || !Number.isInteger(input.outstandingMinor) || input.outstandingMinor < 0) {
        return errResult('VALIDATION_ERROR', [{ field: 'amountMinor', message: 'Amounts must be non-negative integer minor units.' }], traceId);
      }

      const rec: CashObligationRecord = {
        tenantId: auth.tenantId,
        id,
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: 'm03:obligations',
        ...input,
        obligationId: id,
      };
      await this.obligationStore.put(auth.tenantId, rec, 0);
      return okResult(rec, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async confirmNoAdditionalObligations(
    authInput: Partial<TenantContext> | undefined,
    asOf: string,
    note: string,
  ): Promise<Result<NoAdditionalObligationsRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER', 'ADMIN']);
      const rec: NoAdditionalObligationsRecord = {
        tenantId: auth.tenantId,
        id: `NO-ADD-OBL.${asOf}`,
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: 'm03:no-additional-obligations',
        asOf,
        confirmedBy: auth.actorAccountId,
        note: assertNonEmptyString(note, 'note'),
      };
      await this.confirmationStore.put(auth.tenantId, rec, 0);
      return okResult(rec, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async proposePaymentRevision(
    authInput: Partial<TenantContext> | undefined,
    input: {
      readonly revisionId: string;
      readonly invoiceOrObligationId: string;
      readonly originalDueDate: string;
      readonly previousDate: string;
      readonly revisedDate: string;
      readonly amountMinor: number;
      readonly currency: string;
      readonly reason: string;
      readonly evidenceIds: readonly string[];
      readonly supplierAgreed: boolean;
      readonly effectiveDate: string;
    },
  ): Promise<Result<PaymentScheduleRevisionRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'ADMIN']);

      const existingForInvoice = (await this.revisionStore.listByTenant(auth.tenantId)).filter(
        (r) => r.invoiceOrObligationId === input.invoiceOrObligationId,
      );
      const postponementCount = existingForInvoice.length + 1;
      const rec: PaymentScheduleRevisionRecord = {
        tenantId: auth.tenantId,
        id: assertNonEmptyString(input.revisionId, 'revisionId'),
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: 'm03:payment-revision',
        ...input,
        status: 'PROPOSED',
        postponementCount,
        triggersRevalidation: input.supplierAgreed || postponementCount > 1,
      };
      await this.revisionStore.put(auth.tenantId, rec, 0);
      return okResult(rec, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async validatePaymentRevision(
    authInput: Partial<TenantContext> | undefined,
    revisionId: string,
    expectedVersion: number,
  ): Promise<Result<PaymentScheduleRevisionRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER']);

      const existing = await this.revisionStore.get(auth.tenantId, revisionId);
      if (!existing) return errResult('NOT_FOUND', [{ field: 'revisionId', message: 'Revision not found.' }], traceId);
      if (existing.actorId === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'Independent checker required to validate payment revision.' }], traceId);
      }

      const nextVer = existing.recordVersion + 1;
      const validated: PaymentScheduleRevisionRecord = {
        ...existing,
        recordVersion: nextVer,
        validatorId: auth.actorAccountId,
        status: 'VALIDATED',
      };
      await this.revisionStore.put(auth.tenantId, validated, expectedVersion);
      return okResult(validated, nextVer, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async listObligations(authInput: Partial<TenantContext> | undefined): Promise<Result<readonly CashObligationRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const items = await this.obligationStore.listByTenant(auth.tenantId);
      return okResult(items, items.length, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async listPaymentRevisions(authInput: Partial<TenantContext> | undefined): Promise<Result<readonly PaymentScheduleRevisionRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const items = await this.revisionStore.listByTenant(auth.tenantId);
      return okResult(items, items.length, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async getNoAdditionalObligations(
    authInput: Partial<TenantContext> | undefined,
    asOf: string,
  ): Promise<Result<NoAdditionalObligationsRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const rec = await this.confirmationStore.get(auth.tenantId, `NO-ADD-OBL.${assertNonEmptyString(asOf, 'asOf')}`);
      if (!rec) return errResult('NOT_FOUND', [{ field: 'asOf', message: `No confirmation recorded for ${asOf}.` }], traceId);
      return okResult(rec, rec.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}
