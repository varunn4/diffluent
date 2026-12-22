import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { errResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { TenantScopedStore } from '../repositories/interfaces';
import { InvoiceAmount, PoAmountBasis, PoReconciliationResult, PurchaseOrderAmount, reconcilePurchaseOrders } from '../engines/finance/po-reconciliation';
import { IngestionService, REQUIRED_DAY1_TYPES, ReportBatch, ReportType, currentFor } from './m03-ingestion';

/**
 * M02 — Business Twin (snapshot schema v2).
 *
 * A published snapshot is an immutable, dated picture of the business built only from PUBLISHED
 * batches (checker-published, M03). It keeps value layers apart: ACTUAL (balances, stock, actual
 * spend, returns), COMMITMENT (payables, open POs, budget commitments) and FORECAST (receivables,
 * demand). Reservations (M16), proposals (M05), scenarios and simulations are never stored here.
 * Missing data stays unknown (undefined), never zero, and is reported as a data-quality flag.
 */
export type ResourceKind = 'CASH' | 'RECEIVABLE' | 'PAYABLE' | 'STOCK' | 'OPEN_PO' | 'DEMAND' | 'BUDGET' | 'CAPACITY' | 'RETURN';
export type ValueLayer = 'ACTUAL' | 'COMMITMENT' | 'FORECAST';
export type TimingBasis = 'EXPECTED_DATE' | 'DUE_DATE' | 'REVISED_SCHEDULE' | 'UNKNOWN';

/** Swetha 2026-12-18 (A, B): which date a receivable or payable is projected on, and why. */
export interface CashTiming {
  /** The date used for projection; undefined when unknown. */
  readonly date?: string;
  readonly basis: TimingBasis;
  /** The contractual due date stands in for a missing expected date (an assumption, flagged). */
  readonly assumption: boolean;
  /** The chosen date is before the data date. */
  readonly overdue: boolean;
  readonly expectedAfterDue: boolean;
}

export interface ResourcePosition {
  readonly resourceKey: string;
  readonly kind: ResourceKind;
  readonly layer: ValueLayer;
  readonly canonicalObligationId: string;
  readonly sourceBatchId: string;
  /** Provenance: `<batchId>:<row number>`. */
  readonly sourceRowRef: string;
  readonly sourceId?: string;
  readonly departmentId?: string;
  readonly locationId?: string;
  readonly legalEntityId?: string;
  readonly counterpartyId?: string;
  readonly sku?: string;
  readonly currency?: string;
  readonly unit?: string;
  /** ACTUAL layer amount (cash balance, stock carrying value, budget actual spend). */
  readonly actualMinor?: number;
  readonly restrictedMinor?: number;
  /** COMMITMENT layer amount (unpaid payables, open-PO remaining amount as stated, budget commitments). */
  readonly committedMinor?: number;
  /** FORECAST layer amount (receivable outstanding). */
  readonly forecastMinor?: number;
  readonly actualQty?: string;
  // CASH (Swetha C)
  readonly earmarkedMinor?: number;
  /** Account-specific minimum balance; undefined = none recorded. */
  readonly minimumBalanceMinor?: number;
  /** Undefined = unknown (the account is not pooled until known). */
  readonly transferable?: boolean;
  // RECEIVABLE / PAYABLE
  readonly dueDate?: string;
  readonly expectedDate?: string;
  readonly revisedPaymentDate?: string;
  readonly revisedScheduleRef?: string;
  readonly timing?: CashTiming;
  readonly disputedMinor?: number;
  readonly poId?: string;
  // OPEN_PO
  readonly receiptDate?: string;
  readonly paymentDate?: string;
  /** D05 unit purchase price (minor units, PO currency). */
  readonly unitPriceMinor?: number;
  /** D05 landed-cost components (C7); undefined = unknown, 0 = confirmed zero. */
  readonly freightMinor?: number;
  readonly purchaseDiscountMinor?: number;
  readonly nonRecoverableTaxMinor?: number;
  /** D06 expected returns on the order line (C7); undefined = unknown. */
  readonly expectedReturnsQty?: string;
  readonly criticality?: string;
  // STOCK (D04)
  /** Safety stock in the SKU's unit, as stated by the source (exact decimal string). */
  readonly safetyStockQty?: string;
  /** Storage space one unit occupies, in the location's capacity unit (exact decimal string). */
  readonly spacePerUnit?: string;
  // DEMAND (DEC-007 decision 5; Swetha 2026-12-18)
  readonly demandConfirmation?: 'CONFIRMED' | 'UNCONFIRMED' | 'UNKNOWN';
  readonly demandConfirmationSource?: 'SOURCE' | 'APPROVED_MAPPING' | 'NONE';
  readonly orderStatus?: string;
  readonly deliveryDate?: string;
  readonly collectionDate?: string;
  readonly priceMinor?: number;
  // BUDGET (BUG-11: limit, actual spend, commitment and free budget are separate fields)
  readonly budgetLimitMinor?: number;
  readonly budgetFreeMinor?: number;
  readonly periodStart?: string;
  readonly periodEnd?: string;
  // RETURN (Swetha H)
  readonly returnCondition?: 'RESALEABLE' | 'NON_RESALEABLE';
  readonly returnDate?: string;
  readonly refundDate?: string;
  readonly refundMinor?: number;
  readonly revenueReversalMinor?: number;
  /** Original recognised unit cost; undefined = missing (valuation flagged, never zero). */
  readonly originalUnitCostMinor?: number;
  readonly recoverableValueMinor?: number;
  readonly orderId?: string;
  // CAPACITY
  readonly usedQty?: string;
}

export interface DataQualityFlag {
  readonly code: string;
  readonly resourceKey?: string;
  readonly message: string;
}

export interface CoverageReport {
  readonly presentReportTypes: readonly ReportType[];
  readonly missingReportTypes: readonly ReportType[];
  /** Report types published with checker-accepted partial coverage (quarantined rows excluded). */
  readonly partialReportTypes: readonly ReportType[];
  /** Report types whose data is older than the configured freshness threshold. */
  readonly staleReportTypes: readonly ReportType[];
  readonly freshnessConfigured: boolean;
  readonly isComplete: boolean;
}

/** D09 rate as published (rate kept as an exact decimal string). 1 base = rate quote. */
export interface FxRateRecord {
  readonly baseCurrency: string;
  readonly quoteCurrency: string;
  readonly rate: string;
  readonly rateDate: string;
  readonly rateType: 'MARKET' | 'CONTRACTED';
  readonly source: string;
  readonly contractRef?: string;
  readonly sourceRowRef: string;
}

export interface SourceSettingRecord<T> {
  readonly sourceId: string;
  readonly value: T;
  readonly settingRef: string;
}

export interface SourceBatchRef {
  readonly batchId: string;
  readonly reportType: ReportType;
  readonly sourceId?: string;
  readonly asOf: string;
  readonly contentHash: string;
  readonly partial: boolean;
}

export interface BusinessSnapshot extends RecordEnvelope {
  /** The data date. */
  readonly asOf: string;
  readonly sourceBatchIds: readonly string[];
  readonly sourceBatches?: readonly SourceBatchRef[];
  readonly positions: readonly ResourcePosition[];
  readonly coverage: CoverageReport;
  /**
   * V0.3.1 C1: PO ↔ invoice reconciliation derived from D05 and D03. Positions keep the raw
   * source values; consumers of obligations use these claims so PO and invoice amounts are never
   * double counted. Exceptions go to control review; they never reject the snapshot.
   */
  readonly poReconciliation?: PoReconciliationResult;
  /** The approved per-source D06 mappings applied (Swetha 2026-12-18), with setting versions. */
  readonly demandConfirmationMappings?: readonly SourceSettingRecord<DemandConfirmationMapping>[];
  /** The approved per-source D05 interpretations applied (Swetha J). */
  readonly d05Interpretations?: readonly SourceSettingRecord<D05Interpretation>[];
  readonly fxRates?: readonly FxRateRecord[];
  readonly dataQualityFlags?: readonly DataQualityFlag[];
  readonly status: 'PUBLISHED';
}

/**
 * M20 data head: the published snapshot with the greatest data date (a later publication for the
 * same data date wins). Revalidation compares approved decisions against it. One record per
 * tenant (id HEAD), moved by compare-and-set in the same atomic write as the snapshot.
 */
export interface SnapshotHeadRecord extends RecordEnvelope {
  readonly snapshotId: string;
  readonly asOf: string;
  readonly publishedAt: string;
  readonly previousSnapshotId?: string;
}

export const SNAPSHOT_HEAD_ID = 'HEAD';
const MAX_HEAD_ATTEMPTS = 3;

export type DemandConfirmationMapping = 'ROWS_ARE_CONFIRMED_ORDERS' | 'ROWS_ARE_UNCONFIRMED';
export type D05Interpretation = 'REMAINING_UNINVOICED_COMMITMENT' | 'TOTAL_PO_VALUE';

/** Approved per-source and freshness settings (M04). Every method returns undefined when unset. */
export interface TwinSettingsReader {
  demandMapping(tenantId: string, sourceId: string | undefined): Promise<{ readonly mapping: DemandConfirmationMapping; readonly settingRef: string } | undefined>;
  d05Interpretation?(tenantId: string, sourceId: string | undefined): Promise<{ readonly interpretation: D05Interpretation; readonly settingRef: string } | undefined>;
  freshnessCutoff?(tenantId: string, dataDate: string): Promise<{ readonly staleBefore: string; readonly settingRef: string } | undefined>;
}

const SNAPSHOT_ID = /^[A-Za-z0-9._-]{1,64}$/;
const EXCLUDED_ORDER_STATUSES: ReadonlySet<string> = new Set(['CANCELLED', 'FULFILLED']);

function num(v: string | undefined): number | undefined {
  return v === undefined || v === '' ? undefined : Number(v);
}
function str(v: string | undefined): string | undefined {
  return v === undefined || v === '' ? undefined : v;
}

/** Swetha A/B timing: revised schedule, else validated expected date, else due date (assumption). */
export function classifyTiming(dataDate: string, f: { dueDate?: string; expectedDate?: string; revisedPaymentDate?: string }): CashTiming {
  const due = str(f.dueDate);
  const expected = str(f.expectedDate);
  const revised = str(f.revisedPaymentDate);
  const expectedAfterDue = expected !== undefined && due !== undefined && expected > due;
  const pick = (date: string | undefined, basis: TimingBasis, assumption: boolean): CashTiming => ({
    ...(date ? { date } : {}),
    basis,
    assumption,
    overdue: date !== undefined && date < dataDate,
    expectedAfterDue,
  });
  if (revised) return pick(revised, 'REVISED_SCHEDULE', false);
  if (expected) return pick(expected, 'EXPECTED_DATE', false);
  if (due) return pick(due, 'DUE_DATE', true);
  return pick(undefined, 'UNKNOWN', false);
}

export class BusinessTwinService {
  constructor(
    private readonly snapshotStore: TenantScopedStore<BusinessSnapshot>,
    private readonly ingestionService: IngestionService,
    /** Optional: without it no per-source setting applies (rows stay UNKNOWN / PO basis unconfirmed). */
    private readonly settings?: TwinSettingsReader,
    private readonly now: () => string = () => new Date().toISOString(),
    /** M20 data head. Absent = no head is kept (data revalidation then cannot run). */
    private readonly heads?: TenantScopedStore<SnapshotHeadRecord>,
  ) {}

  async publishSnapshot(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly snapshotId: string; readonly asOf: string },
  ): Promise<Result<BusinessSnapshot>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER', 'ADMIN']);
      if (typeof input.snapshotId !== 'string' || !SNAPSHOT_ID.test(input.snapshotId)) {
        return errResult('VALIDATION_ERROR', [{ field: 'snapshotId', message: 'snapshotId must be 1-64 letters, digits, dot, underscore or hyphen.' }], traceId);
      }
      if (typeof input.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.asOf) || Number.isNaN(Date.parse(`${input.asOf}T00:00:00Z`))) {
        return errResult('VALIDATION_ERROR', [{ field: 'asOf', message: 'asOf must be an ISO date.' }], traceId);
      }
      if (await this.snapshotStore.get(auth.tenantId, input.snapshotId)) {
        return errResult('CONFLICT', [{ field: 'snapshotId', message: 'Published snapshots are immutable; use a new snapshotId.' }], traceId);
      }
      const dataDate = input.asOf;

      // Latest published batch per (report type, source) as of the data date (strongly consistent index).
      const index = await this.ingestionService.publishedIndex(auth.tenantId);
      const groups = new Map<string, { type: ReportType; sourceId?: string }>();
      for (const e of index) groups.set(`${e.reportType}|${e.sourceId ?? ''}`, { type: e.reportType, sourceId: e.sourceId });
      const batches: ReportBatch[] = [];
      for (const g of groups.values()) {
        const entry = currentFor(index, g.type, g.sourceId, dataDate);
        if (!entry) continue;
        const b = await this.ingestionService.getBatchById(auth.tenantId, entry.batchId);
        if (!b) throw new DiffluentError('INTERNAL_ERROR', `Published batch ${entry.batchId} is missing.`);
        batches.push(b);
      }
      batches.sort((a, b) => a.reportType.localeCompare(b.reportType) || (a.sourceId ?? '').localeCompare(b.sourceId ?? '') || a.id.localeCompare(b.id));

      const flags: DataQualityFlag[] = [];
      const positions: ResourcePosition[] = [];
      const pos: PurchaseOrderAmount[] = [];
      const invoices: InvoiceAmount[] = [];
      const fxRates: FxRateRecord[] = [];
      const mappings: SourceSettingRecord<DemandConfirmationMapping>[] = [];
      const interpretations: SourceSettingRecord<D05Interpretation>[] = [];

      for (const batch of batches) {
        // D08 demand history feeds forecasting (M10); it is not a resource position.
        if (batch.reportType === 'D08_DEMAND_HISTORY') continue;
        const src = batch.sourceId ?? batch.sourceRef;
        let mapping: { mapping: DemandConfirmationMapping; settingRef: string } | undefined;
        let d05: { interpretation: D05Interpretation; settingRef: string } | undefined;
        if (batch.reportType === 'D06_SALES_DEMAND' && this.settings) {
          mapping = await this.settings.demandMapping(auth.tenantId, src);
          if (mapping && src) mappings.push({ sourceId: src, value: mapping.mapping, settingRef: mapping.settingRef });
        }
        if (batch.reportType === 'D05_OPEN_PO' && this.settings?.d05Interpretation) {
          d05 = await this.settings.d05Interpretation(auth.tenantId, src);
          if (d05 && src) interpretations.push({ sourceId: src, value: d05.interpretation, settingRef: d05.settingRef });
        }
        if (batch.reportType === 'D05_OPEN_PO' && batch.validRows.length > 0 && !d05) {
          flags.push({ code: 'D05_INTERPRETATION_NOT_CONFIGURED', message: `D05 batch ${batch.id}${src ? ` (source ${src})` : ' (no source designated)'}: the meaning of outstandingMinor is not configured for this source; PO commitments may be unknown.` });
        }
        for (const row of batch.validRows) {
          const f = row.fields;
          const ref = `${batch.id}:${row.rowNumber}`;
          const base = { canonicalObligationId: row.canonicalId, sourceBatchId: batch.id, sourceRowRef: ref, ...(src ? { sourceId: src } : {}) };
          switch (batch.reportType) {
            case 'D01_CASH': {
              const p: ResourcePosition = {
                ...base,
                resourceKey: `CASH:${f.accountId}`,
                kind: 'CASH',
                layer: 'ACTUAL',
                currency: f.currency,
                actualMinor: Number(f.balanceMinor),
                restrictedMinor: Number(f.restrictedMinor),
                ...(str(f.legalEntityId) ? { legalEntityId: f.legalEntityId } : {}),
                ...(num(f.earmarkedMinor) !== undefined ? { earmarkedMinor: num(f.earmarkedMinor) } : {}),
                ...(num(f.minimumBalanceMinor) !== undefined ? { minimumBalanceMinor: num(f.minimumBalanceMinor) } : {}),
                ...(f.transferable === 'TRUE' ? { transferable: true } : f.transferable === 'FALSE' ? { transferable: false } : {}),
              };
              if (p.legalEntityId === undefined) flags.push({ code: 'CASH_LEGAL_ENTITY_UNKNOWN', resourceKey: p.resourceKey, message: `Account ${f.accountId}: legal entity not stated; it cannot be pooled.` });
              if (p.transferable === undefined) flags.push({ code: 'CASH_TRANSFERABILITY_UNKNOWN', resourceKey: p.resourceKey, message: `Account ${f.accountId}: transferability not stated; it cannot be pooled.` });
              if (p.earmarkedMinor === undefined) flags.push({ code: 'CASH_EARMARK_UNKNOWN', resourceKey: p.resourceKey, message: `Account ${f.accountId}: earmarked amount not stated.` });
              positions.push(p);
              break;
            }
            case 'D02_RECEIVABLES': {
              const timing = classifyTiming(dataDate, f);
              const p: ResourcePosition = {
                ...base,
                resourceKey: `AR:${f.invoiceId}`,
                kind: 'RECEIVABLE',
                layer: 'FORECAST',
                counterpartyId: `CUSTOMER.${f.customerId}`,
                currency: f.currency,
                forecastMinor: Number(f.outstandingMinor),
                ...(str(f.dueDate) ? { dueDate: f.dueDate } : {}),
                ...(str(f.expectedDate) ? { expectedDate: f.expectedDate } : {}),
                timing,
              };
              timingFlags(flags, p, 'AR');
              positions.push(p);
              break;
            }
            case 'D03_PAYABLES': {
              const timing = classifyTiming(dataDate, f);
              invoices.push({
                invoiceId: f.invoiceId!,
                poId: str(f.poId),
                supplierId: f.supplierId!,
                invoiceAmountMinor: Number(f.invoiceAmountMinor),
                paidMinor: Number(f.paidMinor),
                outstandingMinor: Number(f.outstandingMinor),
                disputedMinor: num(f.disputedMinor),
                currency: f.currency!,
                sourceRef: `${batch.id}:${row.canonicalId}`,
              });
              const p: ResourcePosition = {
                ...base,
                resourceKey: `AP:${f.invoiceId}`,
                kind: 'PAYABLE',
                layer: 'COMMITMENT',
                counterpartyId: `SUPPLIER.${f.supplierId}`,
                currency: f.currency,
                committedMinor: Number(f.outstandingMinor),
                ...(str(f.poId) ? { poId: f.poId } : {}),
                ...(num(f.disputedMinor) !== undefined ? { disputedMinor: num(f.disputedMinor) } : {}),
                ...(str(f.dueDate) ? { dueDate: f.dueDate } : {}),
                ...(str(f.expectedDate) ? { expectedDate: f.expectedDate } : {}),
                ...(str(f.revisedPaymentDate) ? { revisedPaymentDate: f.revisedPaymentDate, revisedScheduleRef: f.revisedScheduleRef } : {}),
                timing,
              };
              timingFlags(flags, p, 'AP');
              positions.push(p);
              break;
            }
            case 'D04_STOCK':
              positions.push({
                ...base,
                resourceKey: `STOCK:${f.sku}:${f.locationId}`,
                kind: 'STOCK',
                layer: 'ACTUAL',
                sku: f.sku,
                locationId: f.locationId,
                unit: f.unit,
                currency: f.currency,
                actualQty: f.qty,
                actualMinor: Number(f.carryingValueMinor),
                ...(str(f.safetyStock) ? { safetyStockQty: f.safetyStock } : {}),
                ...(str(f.spacePerUnit) ? { spacePerUnit: f.spacePerUnit } : {}),
              });
              break;
            case 'D05_OPEN_PO': {
              const basis: PoAmountBasis = d05?.interpretation === 'REMAINING_UNINVOICED_COMMITMENT' ? 'REMAINING_UNINVOICED' : d05?.interpretation === 'TOTAL_PO_VALUE' ? 'PO_VALUE' : 'UNCONFIRMED';
              pos.push({
                poId: f.poId!,
                amountMinor: Number(f.outstandingMinor),
                valueConfirmed: basis === 'PO_VALUE',
                basis,
                ...(num(f.originalPoValueMinor) !== undefined ? { originalPoValueMinor: num(f.originalPoValueMinor) } : {}),
                ...(num(f.amendedPoValueMinor) !== undefined ? { amendedPoValueMinor: num(f.amendedPoValueMinor) } : {}),
                ...(num(f.invoicedToDateMinor) !== undefined ? { invoicedToDateMinor: num(f.invoicedToDateMinor) } : {}),
                currency: str(f.currency),
                sourceRefs: [`${batch.id}:${row.canonicalId}`],
              });
              positions.push({
                ...base,
                resourceKey: `PO:${f.poId}:${f.lineId}`,
                kind: 'OPEN_PO',
                layer: 'COMMITMENT',
                poId: f.poId,
                counterpartyId: `SUPPLIER.${f.supplierId}`,
                sku: f.sku,
                locationId: f.locationId,
                unit: f.unit,
                ...(str(f.currency) ? { currency: f.currency } : {}),
                committedMinor: Number(f.outstandingMinor),
                actualQty: f.pendingQty,
                ...(num(f.unitPriceMinor) !== undefined ? { unitPriceMinor: num(f.unitPriceMinor) } : {}),
                ...(num(f.freightMinor) !== undefined ? { freightMinor: num(f.freightMinor) } : {}),
                ...(num(f.purchaseDiscountMinor) !== undefined ? { purchaseDiscountMinor: num(f.purchaseDiscountMinor) } : {}),
                ...(num(f.nonRecoverableTaxMinor) !== undefined ? { nonRecoverableTaxMinor: num(f.nonRecoverableTaxMinor) } : {}),
                receiptDate: f.receiptDate,
                paymentDate: f.paymentDate,
              });
              break;
            }
            case 'D06_SALES_DEMAND': {
              if (str(f.orderStatus) && EXCLUDED_ORDER_STATUSES.has(f.orderStatus!)) {
                flags.push({ code: 'DEMAND_EXCLUDED_STATUS', resourceKey: `DEMAND:${f.orderId}:${f.lineId}`, message: `Order ${f.orderId}/${f.lineId} is ${f.orderStatus}; it is not demand.` });
                break;
              }
              const explicit = f.confirmationStatus === 'CONFIRMED' || f.confirmationStatus === 'UNCONFIRMED' ? f.confirmationStatus : undefined;
              const m = mapping?.mapping;
              positions.push({
                ...base,
                resourceKey: `DEMAND:${f.orderId}:${f.lineId}`,
                kind: 'DEMAND',
                layer: 'FORECAST',
                counterpartyId: `CUSTOMER.${f.customerId}`,
                orderId: f.orderId,
                sku: f.sku,
                locationId: f.locationId,
                unit: f.unit,
                actualQty: f.pendingQty,
                priceMinor: Number(f.priceMinor),
                deliveryDate: f.deliveryDate,
                collectionDate: f.collectionDate,
                ...(str(f.orderStatus) ? { orderStatus: f.orderStatus } : {}),
                ...(str(f.currency) ? { currency: f.currency } : {}),
                ...(str(f.expectedReturnsQty) ? { expectedReturnsQty: f.expectedReturnsQty } : {}),
                ...(str(f.criticality) ? { criticality: f.criticality } : {}),
                demandConfirmation: explicit ?? (m === 'ROWS_ARE_CONFIRMED_ORDERS' ? 'CONFIRMED' : m === 'ROWS_ARE_UNCONFIRMED' ? 'UNCONFIRMED' : 'UNKNOWN'),
                demandConfirmationSource: explicit ? 'SOURCE' : m ? 'APPROVED_MAPPING' : 'NONE',
              });
              break;
            }
            case 'D07_BUDGET': {
              const limit = Number(f.limitMinor);
              const actual = Number(f.actualMinor);
              const commitment = Number(f.commitmentMinor);
              positions.push({
                ...base,
                resourceKey: `BUDGET:${f.budgetId}:${f.departmentId}`,
                kind: 'BUDGET',
                layer: 'ACTUAL',
                departmentId: f.departmentId,
                currency: f.currency,
                budgetLimitMinor: limit,
                actualMinor: actual,
                committedMinor: commitment,
                budgetFreeMinor: limit - actual - commitment,
                periodStart: f.periodStart,
                periodEnd: f.periodEnd,
              });
              if (limit - actual - commitment < 0) flags.push({ code: 'BUDGET_OVERSPENT', resourceKey: `BUDGET:${f.budgetId}:${f.departmentId}`, message: `Budget ${f.budgetId}/${f.departmentId} is already over its limit by ${actual + commitment - limit}.` });
              break;
            }
            case 'D09_FX_RATES':
              fxRates.push({
                baseCurrency: f.baseCurrency!,
                quoteCurrency: f.quoteCurrency!,
                rate: f.rate!,
                rateDate: f.rateDate!,
                rateType: f.rateType as 'MARKET' | 'CONTRACTED',
                source: f.source!,
                ...(str(f.contractRef) ? { contractRef: f.contractRef } : {}),
                sourceRowRef: ref,
              });
              if (f.rateDate! > dataDate) flags.push({ code: 'FX_RATE_AFTER_DATA_DATE', message: `Rate ${f.baseCurrency}/${f.quoteCurrency} dated ${f.rateDate} is after the data date; it is not used for the baseline.` });
              break;
            case 'MANUAL_RETURNS': {
              const p: ResourcePosition = {
                ...base,
                resourceKey: `RETURN:${f.returnId}`,
                kind: 'RETURN',
                layer: 'ACTUAL',
                orderId: f.orderId,
                ...(str(f.customerId) ? { counterpartyId: `CUSTOMER.${f.customerId}` } : {}),
                sku: f.sku,
                locationId: f.locationId,
                unit: f.unit,
                currency: f.currency,
                actualQty: f.qty,
                returnCondition: f.condition as 'RESALEABLE' | 'NON_RESALEABLE',
                returnDate: f.returnDate,
                refundDate: f.refundDate,
                refundMinor: Number(f.refundMinor),
                revenueReversalMinor: Number(f.revenueReversalMinor),
                ...(num(f.originalUnitCostMinor) !== undefined ? { originalUnitCostMinor: num(f.originalUnitCostMinor) } : {}),
                ...(num(f.recoverableValueMinor) !== undefined ? { recoverableValueMinor: num(f.recoverableValueMinor) } : {}),
              };
              if (p.originalUnitCostMinor === undefined) flags.push({ code: 'RETURN_ORIGINAL_COST_MISSING', resourceKey: p.resourceKey, message: `Return ${f.returnId}: original recognised cost is missing; its valuation is flagged.` });
              positions.push(p);
              break;
            }
            case 'MANUAL_CAPACITY':
              positions.push({
                ...base,
                resourceKey: `CAP:${f.resourceId}:${f.locationId}`,
                kind: 'CAPACITY',
                layer: 'ACTUAL',
                locationId: f.locationId,
                unit: f.unit,
                actualQty: f.maxQty,
                usedQty: f.usedQty,
              });
              break;
          }
        }
      }

      // Without D03 there is nothing to reconcile; absence stays visible through coverage.
      const present = new Set(batches.map((b) => b.reportType));
      const poReconciliation = present.has('D03_PAYABLES') ? reconcilePurchaseOrders(pos, invoices) : undefined;

      const missingTypes = REQUIRED_DAY1_TYPES.filter((t) => !present.has(t));
      const partialTypes = Array.from(new Set(batches.filter((b) => b.partialAcceptance).map((b) => b.reportType)));
      for (const b of batches.filter((x) => x.partialAcceptance)) {
        flags.push({ code: 'PARTIAL_BATCH', message: `${b.reportType} batch ${b.id}: ${b.partialAcceptance!.quarantinedRowCount} quarantined row(s) excluded (accepted by checker: ${b.partialAcceptance!.reason}).` });
      }
      const fresh = this.settings?.freshnessCutoff ? await this.settings.freshnessCutoff(auth.tenantId, dataDate) : undefined;
      const staleTypes = fresh ? Array.from(new Set(batches.filter((b) => b.asOf < fresh.staleBefore).map((b) => b.reportType))) : [];
      if (!fresh) flags.push({ code: 'FRESHNESS_NOT_CONFIGURED', message: 'No data-freshness threshold is configured; staleness cannot be assessed.' });

      const at = this.now();
      const snapshot: BusinessSnapshot = {
        tenantId: auth.tenantId,
        id: input.snapshotId,
        schemaVersion: 2,
        recordVersion: 1,
        createdAt: at,
        actorId: auth.actorAccountId,
        sourceRef: 'm02:twin-publish',
        asOf: dataDate,
        sourceBatchIds: batches.map((b) => b.id),
        sourceBatches: batches.map((b) => ({ batchId: b.id, reportType: b.reportType, ...((b.sourceId ?? b.sourceRef) ? { sourceId: b.sourceId ?? b.sourceRef } : {}), asOf: b.asOf, contentHash: b.contentHash, partial: !!b.partialAcceptance })),
        positions,
        coverage: {
          presentReportTypes: Array.from(present),
          missingReportTypes: missingTypes,
          partialReportTypes: partialTypes,
          staleReportTypes: staleTypes,
          freshnessConfigured: fresh !== undefined,
          isComplete: missingTypes.length === 0 && partialTypes.length === 0 && staleTypes.length === 0,
        },
        ...(poReconciliation ? { poReconciliation } : {}),
        ...(mappings.length ? { demandConfirmationMappings: mappings } : {}),
        ...(interpretations.length ? { d05Interpretations: interpretations } : {}),
        ...(fxRates.length ? { fxRates } : {}),
        dataQualityFlags: flags,
        status: 'PUBLISHED',
      };

      await this.storeWithHead(auth.tenantId, snapshot, at);
      return okResult(snapshot, 1, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  /**
   * Creates the snapshot and, when its data date is not older than the head's, moves the head to
   * it in the same atomic write (a concurrent publish fails the head's version check and is
   * retried against the new head). An older, back-dated publication is stored without moving it.
   */
  /**
   * M20 data head. Every publication commits through a version-conditioned update of the single
   * head row, with the snapshot as a dependent create in the same transaction, so publications
   * are serialised even on Forge, where a transaction cannot require a row to be absent:
   *  - the row is claimed once, create-only, as an empty genesis head that readers treat as none;
   *  - the snapshot id is checked AFTER the head is read: a racing publication of the same id has
   *    either committed before that read (and is seen) or moves the head first (and our commit
   *    fails), so a published snapshot is never overwritten;
   *  - the head names the snapshot with the greatest data date (a later publication wins on the
   *    same date); an earlier-dated publication is stored and only bumps the row's version.
   */
  private async storeWithHead(tenantId: string, snapshot: BusinessSnapshot, at: string): Promise<void> {
    if (!this.heads) {
      await this.snapshotStore.put(tenantId, snapshot, 0);
      return;
    }
    await this.claimHeadRow(tenantId, snapshot.actorId, at);
    for (let attempt = 1; ; attempt++) {
      const head = await this.heads.get(tenantId, SNAPSHOT_HEAD_ID);
      if (!head) throw new DiffluentError('STORAGE_ERROR', 'The snapshot head cannot be read; nothing was published.');
      if (await this.snapshotStore.get(tenantId, snapshot.id)) {
        throw new DiffluentError('CONFLICT', 'Published snapshots are immutable; use a new snapshotId.');
      }
      const moves = !head.snapshotId || snapshot.asOf >= head.asOf;
      const next: SnapshotHeadRecord = moves
        ? {
            tenantId,
            id: SNAPSHOT_HEAD_ID,
            schemaVersion: 1,
            recordVersion: head.recordVersion + 1,
            createdAt: at,
            actorId: snapshot.actorId,
            sourceRef: 'm02:snapshot-head',
            snapshotId: snapshot.id,
            asOf: snapshot.asOf,
            publishedAt: at,
            ...(head.snapshotId ? { previousSnapshotId: head.snapshotId } : {}),
          }
        : { ...head, recordVersion: head.recordVersion + 1, createdAt: at, actorId: snapshot.actorId };
      try {
        await this.snapshotStore.putAtomic(tenantId, [
          { store: this.heads, record: next, expectedVersion: head.recordVersion },
          { store: this.snapshotStore, record: snapshot, expectedVersion: 0 },
        ]);
        return;
      } catch (err) {
        const raced = err instanceof DiffluentError && (err.code === 'STALE_VERSION' || err.code === 'CONFLICT');
        if (!raced || attempt >= MAX_HEAD_ATTEMPTS) throw err;
      }
    }
  }

  /** Claims the head row once (create-only). Losing the claim to a concurrent publication is fine. */
  private async claimHeadRow(tenantId: string, actorId: string, at: string): Promise<void> {
    if (!this.heads || (await this.heads.get(tenantId, SNAPSHOT_HEAD_ID))) return;
    const genesis: SnapshotHeadRecord = { tenantId, id: SNAPSHOT_HEAD_ID, schemaVersion: 1, recordVersion: 1, createdAt: at, actorId, sourceRef: 'm02:snapshot-head', snapshotId: '', asOf: '', publishedAt: at };
    try {
      await this.heads.put(tenantId, genesis, 0);
    } catch (err) {
      if (!(err instanceof DiffluentError && (err.code === 'STALE_VERSION' || err.code === 'CONFLICT'))) throw err;
    }
  }

  /** M20: the current data head (null = none kept or nothing published). */
  async getHead(tenantId: string): Promise<SnapshotHeadRecord | null> {
    const head = this.heads ? await this.heads.get(tenantId, SNAPSHOT_HEAD_ID) : null;
    return head && head.snapshotId ? head : null; // the genesis row names no snapshot yet
  }

  async getSnapshotHead(authInput: Partial<TenantContext> | undefined): Promise<Result<SnapshotHeadRecord | null>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const head = await this.getHead(auth.tenantId);
      return okResult(head, head?.recordVersion ?? 0, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  /** Trusted internal read for the analysis pipeline (tenant from the server-side context). */
  async loadSnapshot(tenantId: string, snapshotId: string): Promise<BusinessSnapshot | null> {
    return this.snapshotStore.get(tenantId, snapshotId);
  }

  async listSnapshots(authInput: Partial<TenantContext> | undefined): Promise<Result<readonly { id: string; asOf: string; createdAt: string; isComplete: boolean; schemaVersion: number }[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const all = await this.snapshotStore.listByTenant(auth.tenantId);
      return okResult(
        [...all].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((s) => ({ id: s.id, asOf: s.asOf, createdAt: s.createdAt, isComplete: s.coverage.isComplete, schemaVersion: s.schemaVersion })),
        1,
        traceId,
      );
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async getSnapshot(
    authInput: Partial<TenantContext> | undefined,
    snapshotId: string,
    filter?: { readonly locationId?: string; readonly departmentId?: string },
  ): Promise<Result<BusinessSnapshot>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES); // F-12
      const snap = await this.snapshotStore.get(auth.tenantId, snapshotId);
      if (!snap) {
        return errResult('NOT_FOUND', [{ field: 'snapshotId', message: `Snapshot ${snapshotId} not found.` }], traceId);
      }
      if (filter?.locationId || filter?.departmentId) {
        const filtered: BusinessSnapshot = {
          ...snap,
          positions: snap.positions.filter((p) => {
            if (filter.locationId && p.locationId !== filter.locationId) return false;
            if (filter.departmentId && p.departmentId !== filter.departmentId) return false;
            return true;
          }),
        };
        return okResult(filtered, snap.recordVersion, traceId);
      }
      return okResult(snap, snap.recordVersion, traceId);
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

function timingFlags(flags: DataQualityFlag[], p: ResourcePosition, side: 'AR' | 'AP'): void {
  const t = p.timing!;
  if (t.basis === 'UNKNOWN') flags.push({ code: `${side}_TIMING_UNKNOWN`, resourceKey: p.resourceKey, message: `${p.resourceKey}: neither an expected nor a due date; cash timing is incomplete.` });
  if (t.assumption) flags.push({ code: `${side}_DUE_DATE_ASSUMED`, resourceKey: p.resourceKey, message: `${p.resourceKey}: no validated expected date; the contractual due date is used (assumption).` });
  if (t.expectedAfterDue) flags.push({ code: `${side}_EXPECTED_AFTER_DUE`, resourceKey: p.resourceKey, message: `${p.resourceKey}: expected date ${p.expectedDate} is after the due date ${p.dueDate}.` });
  if (t.overdue) {
    flags.push(
      side === 'AP'
        ? { code: 'AP_OVERDUE_IMMEDIATE', resourceKey: p.resourceKey, message: `${p.resourceKey}: overdue and unpaid; treated as an immediate requirement on the data date (${t.basis === 'REVISED_SCHEDULE' ? 'the revised payment date has also passed' : 'no validated revised schedule'}).` }
        : { code: 'AR_PAST_EXPECTED_EXCLUDED', resourceKey: p.resourceKey, message: `${p.resourceKey}: the collection date has passed; excluded from baseline inflows until revised (balance retained).` },
    );
  }
}
