import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { addDecimal, subtractDecimal } from '../domain/decimal';
import { DiffluentError } from '../domain/errors';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { LifecycleReader } from '../lifecycle/lifecycle-reader';
import { TenantScopedStore } from '../repositories/interfaces';
import { decisionMakerIds, DecisionVersionRecord } from './m05-decision-intake';
import { ActualEventRecord } from './m19-execution';

export interface VerifiedOutcomeRecord extends RecordEnvelope {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly sku: string;
  readonly locationId?: string;
  readonly unit: string;
  readonly currency: string;
  /** Planned = the approved decision version (M05); never caller-supplied. */
  readonly plannedQty: string;
  readonly plannedCostMinor: string;
  /** Actual = evidenced M19 receipts and invoices for this version; never caller-supplied. */
  readonly actualQty: string;
  readonly actualCostMinor: string;
  readonly qtyVariance: string;
  readonly costVarianceMinor: string;
  /** Latest evidenced receipt date (the week the outcome belongs to). */
  readonly lastReceiptDate: string;
  readonly actualEventIds: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly notes?: string;
  readonly verifierId: string;
  readonly decisionMakerIds: readonly string[];
  readonly status: 'VERIFIED';
}

export interface OutcomeDecisionReader {
  getDecision(tenantId: string, decisionId: string): Promise<DecisionVersionRecord | null>;
  getVersion?(tenantId: string, decisionId: string, version: number): Promise<DecisionVersionRecord | null>;
}

export interface ActualsReader {
  eventsFor(tenantId: string, decisionId: string, decisionVersion?: number): Promise<readonly ActualEventRecord[]>;
}

export function outcomeIdOf(decisionId: string, decisionVersion: number): string {
  return `OUT#${decisionId}#v${decisionVersion}`;
}

/**
 * M22 — Independent Outcome Verification.
 * The verifier is independent of everyone who made the decision (owner and contributors, read from
 * M05 — never from the request). Planned figures come from the decision version, actuals from
 * evidenced M19 events of that version; anything missing makes the outcome INCOMPLETE rather than
 * zero. One verified outcome per decision version (create-only). Lifecycle must be COMPLETED.
 */
export class OutcomeVerificationService {
  constructor(
    private readonly store: TenantScopedStore<VerifiedOutcomeRecord>,
    private readonly decisions: OutcomeDecisionReader,
    private readonly actuals: ActualsReader,
    private readonly lifecycle: LifecycleReader,
  ) {}

  async verifyOutcome(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly decisionVersion: number; readonly evidenceIds: readonly string[]; readonly notes?: string },
  ): Promise<Result<VerifiedOutcomeRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER', 'ADMIN']);

      const current = await this.decisions.getDecision(auth.tenantId, input.decisionId);
      const dec = current && current.recordVersion === input.decisionVersion
        ? current
        : (await this.decisions.getVersion?.(auth.tenantId, input.decisionId, input.decisionVersion)) ?? null;
      if (!dec) return errResult('NOT_FOUND', [{ field: 'decisionId', message: `Decision ${input.decisionId} v${input.decisionVersion} not found.` }], traceId);
      const makers = decisionMakerIds(dec);
      if (makers.includes(auth.actorAccountId)) {
        return errResult('FORBIDDEN', [{ field: 'verifierId', message: 'Outcome verifier must be independent of the decision owner and contributors.' }], traceId);
      }
      const pos = await this.lifecycle.getPosition(auth.tenantId, input.decisionId);
      if (!pos || pos.decisionVersion !== input.decisionVersion || pos.stage !== 'COMPLETED') {
        return errResult('CONFLICT', [{ field: 'stage', message: `Outcomes are verified once execution is COMPLETED for this version (lifecycle is ${pos?.stage ?? 'DRAFT'}${pos ? ` v${pos.decisionVersion}` : ''}).` }], traceId);
      }
      const evidenceIds = (input.evidenceIds ?? []).map((e) => String(e).trim()).filter(Boolean);
      if (evidenceIds.length === 0) {
        return errResult('INCOMPLETE', [{ field: 'evidenceIds', message: 'Evidence required to verify outcome.' }], traceId);
      }

      const events = (await this.actuals.eventsFor(auth.tenantId, input.decisionId, input.decisionVersion)).filter((e) => e.verifiedFinancialExecution);
      const receipts = events.filter((e) => e.eventType === 'RECEIPT' && e.qty !== undefined);
      const invoices = events.filter((e) => e.eventType === 'INVOICE' && e.amountMinor !== undefined);
      const issues: { field: string; message: string }[] = [];
      if (receipts.length === 0) issues.push({ field: 'actuals.receipts', message: 'No evidenced receipt is recorded for this version: the actual quantity is unknown.' });
      if (invoices.length === 0) issues.push({ field: 'actuals.invoices', message: 'No evidenced invoice is recorded for this version: the actual cost is unknown.' });
      for (const r of receipts) {
        if (r.unit && r.unit !== dec.unit) issues.push({ field: `actuals.${r.eventId}`, message: `Receipt unit ${r.unit} differs from the decision unit ${dec.unit}; no conversion is configured.` });
      }
      for (const i of invoices) {
        if (i.currency !== dec.currency) issues.push({ field: `actuals.${i.eventId}`, message: `Invoice currency ${i.currency} differs from the decision currency ${dec.currency}; not converted.` });
      }
      if (issues.length > 0) return errResult('INCOMPLETE', issues, traceId);

      const actualQty = receipts.reduce((acc, r) => addDecimal(acc, r.qty!), '0');
      const actualCost = invoices.reduce((acc, i) => acc + BigInt(i.amountMinor!), 0n);
      const plannedCost = BigInt(dec.quantity) * BigInt(dec.unitPriceMinor);
      const record: VerifiedOutcomeRecord = {
        tenantId: auth.tenantId,
        id: outcomeIdOf(input.decisionId, input.decisionVersion),
        schemaVersion: 2,
        recordVersion: 1,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: 'm22:outcome-verify',
        decisionId: input.decisionId,
        decisionVersion: input.decisionVersion,
        sku: dec.sku,
        ...(dec.locationId ? { locationId: dec.locationId } : {}),
        unit: dec.unit,
        currency: dec.currency,
        plannedQty: dec.quantity,
        plannedCostMinor: plannedCost.toString(),
        actualQty,
        actualCostMinor: actualCost.toString(),
        qtyVariance: subtractDecimal(actualQty, dec.quantity),
        costVarianceMinor: (actualCost - plannedCost).toString(),
        lastReceiptDate: receipts[receipts.length - 1]!.effectiveDate,
        actualEventIds: [...receipts, ...invoices].map((e) => e.eventId),
        evidenceIds,
        ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
        verifierId: auth.actorAccountId,
        decisionMakerIds: makers,
        status: 'VERIFIED',
      };
      try {
        await this.store.put(auth.tenantId, record, 0);
      } catch (err) {
        if (err instanceof DiffluentError && err.code === 'STALE_VERSION') {
          return errResult('CONFLICT', [{ field: 'decisionVersion', message: 'This decision version already has a verified outcome.' }], traceId);
        }
        throw err;
      }
      return okResult(record, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** M17 port: VERIFIED requires a verified outcome of exactly this version. */
  async hasVerifiedOutcome(tenantId: string, decisionId: string, decisionVersion: number): Promise<boolean> {
    const o = await this.store.get(tenantId, outcomeIdOf(decisionId, decisionVersion));
    return o !== null && o.status === 'VERIFIED';
  }

  /** M24 port: read by id from the store (learning never accepts caller-supplied outcomes). */
  async getOutcomeById(tenantId: string, outcomeId: string): Promise<VerifiedOutcomeRecord | null> {
    return this.store.get(tenantId, outcomeId);
  }

  async getOutcome(authInput: Partial<TenantContext> | undefined, decisionId: string, decisionVersion: number): Promise<Result<VerifiedOutcomeRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const o = await this.store.get(auth.tenantId, outcomeIdOf(decisionId, decisionVersion));
      return o ? okResult(o, o.recordVersion, traceId) : errResult('NOT_FOUND', [{ field: 'decisionId', message: `No verified outcome for ${decisionId} v${decisionVersion}.` }], traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}
