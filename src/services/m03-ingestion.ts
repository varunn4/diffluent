import { hashContent } from '../domain/hash';
import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { rememberResult, replayOrNull, requestHash } from '../domain/idempotency';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result, ValidationIssue } from '../domain/types';
import { StoreWrite, TenantScopedStore } from '../repositories/interfaces';
import { parseCsv } from '../validation/csv';

export type ReportType =
  | 'D01_CASH'
  | 'D02_RECEIVABLES'
  | 'D03_PAYABLES'
  | 'D04_STOCK'
  | 'D05_OPEN_PO'
  | 'D06_SALES_DEMAND'
  | 'D07_BUDGET'
  | 'D08_DEMAND_HISTORY'
  | 'D09_FX_RATES'
  | 'MANUAL_CAPACITY'
  | 'MANUAL_RETURNS';

/** Report types that arrive as tabular rows (CSV upload, or rows captured in a form). */
export type TabularReportType = Exclude<ReportType, 'MANUAL_CAPACITY'>;

export const REPORT_HEADERS: Record<TabularReportType, readonly string[]> = {
  // Swetha 2026-12-18 (C): legal entity, earmarked, transferability and account minimums are optional columns.
  D01_CASH: ['accountId', 'asOf', 'currency', 'balanceMinor', 'restrictedMinor'],
  // Swetha 2026-12-18 (A): dueDate and expectedDate may be blank (unknown); both blank = timing incomplete.
  D02_RECEIVABLES: ['invoiceId', 'customerId', 'asOf', 'outstandingMinor', 'dueDate', 'expectedDate', 'currency'],
  // V0.3.1 C1: invoice amount and paid amount are required so PO reconciliation (partial
  // payments, uninvoiced commitments, over-invoicing) can be computed.
  D03_PAYABLES: ['invoiceId', 'supplierId', 'asOf', 'outstandingMinor', 'dueDate', 'expectedDate', 'currency', 'poId', 'invoiceAmountMinor', 'paidMinor'],
  D04_STOCK: ['sku', 'locationId', 'asOf', 'qty', 'unit', 'carryingValueMinor', 'currency', 'safetyStock', 'spacePerUnit'],
  D05_OPEN_PO: ['poId', 'lineId', 'supplierId', 'sku', 'locationId', 'pendingQty', 'unit', 'unitPriceMinor', 'receiptDate', 'paymentDate', 'outstandingMinor'],
  D06_SALES_DEMAND: ['orderId', 'lineId', 'customerId', 'sku', 'locationId', 'pendingQty', 'unit', 'priceMinor', 'deliveryDate', 'collectionDate'],
  D07_BUDGET: ['budgetId', 'departmentId', 'category', 'periodStart', 'periodEnd', 'limitMinor', 'actualMinor', 'commitmentMinor', 'currency'],
  // V0.3.1 C2: weekly SKU-location demand history. weekStart is the Monday of the ISO week.
  // source: UPLOAD (historical upload) or SYNTHETIC (clearly labelled demo history).
  D08_DEMAND_HISTORY: ['sku', 'locationId', 'weekStart', 'qty', 'unit', 'source'],
  // Swetha 2026-12-18 (D): validated, dated exchange rates. 1 baseCurrency = rate quoteCurrency.
  // rateType MARKET (latest validated rate) or CONTRACTED (applies where a contract fixes it).
  D09_FX_RATES: ['baseCurrency', 'quoteCurrency', 'rate', 'rateDate', 'rateType', 'source'],
  // Swetha 2026-12-18 (H): customer returns, captured by a maker and published by a checker.
  MANUAL_RETURNS: ['returnId', 'orderId', 'sku', 'locationId', 'qty', 'unit', 'condition', 'returnDate', 'currency', 'revenueReversalMinor', 'refundMinor', 'refundDate'],
};

/**
 * Optional columns, accepted after the required ones in any order. A blank optional cell means
 * UNKNOWN (never zero); an explicit "0" is a confirmed zero (V0.3.1 C7).
 */
export const OPTIONAL_HEADERS: Partial<Record<TabularReportType, readonly string[]>> = {
  // Swetha C: pooling is within a legal entity, over unrestricted, unearmarked, transferable cash.
  // minimumBalanceMinor: an account-specific liquidity constraint (blank = none recorded).
  D01_CASH: ['legalEntityId', 'earmarkedMinor', 'transferable', 'minimumBalanceMinor'],
  // Q5: optional line reference kept for future line-level matching (never allocated without evidence).
  // Swetha B: a validated revised payment schedule (date + reference) replaces the immediate requirement for overdue items.
  D03_PAYABLES: ['lineId', 'disputedMinor', 'revisedPaymentDate', 'revisedScheduleRef'],
  // C7: attributable freight, purchase discounts and non-recoverable acquisition taxes for the line.
  // Swetha J: original and amended PO values and cumulative invoiced amount are kept separately.
  D05_OPEN_PO: ['freightMinor', 'purchaseDiscountMinor', 'nonRecoverableTaxMinor', 'currency', 'originalPoValueMinor', 'amendedPoValueMinor', 'invoicedToDateMinor'],
  // C4: optional demand criticality. C7: expected returns. priceMinor is net of GST and discounts.
  // DEC-007 (decision 5): optional explicit confirmationStatus (CONFIRMED / UNCONFIRMED); blank = unknown.
  // Swetha 2026-12-18: orderStatus — CANCELLED and FULFILLED orders are never demand.
  // Workstream G: the price currency (blank = unstated; GP is then unavailable, never assumed).
  D06_SALES_DEMAND: ['criticality', 'expectedReturnsQty', 'confirmationStatus', 'orderStatus', 'currency', 'orderedQty', 'fulfilledQty', 'cancelledQty', 'holdReason'],
  D09_FX_RATES: ['contractRef'],
  // Swetha H: original recognised unit cost (blank = valuation flagged); assessed recoverable value for non-resaleable goods.
  MANUAL_RETURNS: ['lineId', 'customerId', 'originalUnitCostMinor', 'recoverableValueMinor'],
};

export const DEMAND_HISTORY_SOURCES = ['UPLOAD', 'SYNTHETIC'] as const;
export const ORDER_STATUSES = ['OPEN', 'PARTIALLY_FULFILLED', 'FULFILLED', 'CANCELLED', 'DRAFT', 'PENDING_CONFIRMATION', 'ON_HOLD', 'UNKNOWN'] as const;
export const FX_RATE_TYPES = ['MARKET', 'CONTRACTED'] as const;
export const RETURN_CONDITIONS = ['RESALEABLE', 'NON_RESALEABLE'] as const;
/** Report types the snapshot needs for complete coverage (D08, D09 and manual captures are conditional). */
export const REQUIRED_DAY1_TYPES: readonly ReportType[] = ['D01_CASH', 'D02_RECEIVABLES', 'D03_PAYABLES', 'D04_STOCK', 'D05_OPEN_PO', 'D06_SALES_DEMAND', 'D07_BUDGET'];

export interface SourceRecord {
  readonly rowNumber: number;
  readonly canonicalId: string;
  readonly fields: Record<string, string>;
}

/** Explicit checker acceptance of a batch that still has quarantined rows (M03: never implicit). */
export interface PartialAcceptance {
  readonly acceptedBy: string;
  readonly acceptedAt: string;
  readonly reason: string;
  readonly validRowCount: number;
  readonly quarantinedRowCount: number;
}

export interface ReportBatch extends RecordEnvelope {
  readonly reportType: ReportType;
  readonly asOf: string; // ISO YYYY-MM-DD
  /** Designated data source (e.g. an ERP feed); per-source settings (D05 meaning, D06 mapping) key on it. */
  readonly sourceId?: string;
  readonly contentHash: string;
  readonly status: 'STAGED' | 'QUARANTINED' | 'PUBLISHED' | 'SUPERSEDED';
  readonly validRows: readonly SourceRecord[];
  readonly quarantinedRows: readonly ValidationIssue[];
  /** Data rows received (valid + quarantined), header excluded. */
  readonly rowCount?: number;
  /** The maker who staged the batch (fixed; actorId changes on later writes). */
  readonly uploadedBy?: string;
  readonly isNoOpDuplicate?: boolean;
  readonly duplicateOfBatchId?: string;
  readonly publishedBy?: string;
  readonly publishedAt?: string;
  readonly partialAcceptance?: PartialAcceptance;
  readonly supersededBy?: string;
}

/** Provenance trail for a batch (append-only). */
export interface BatchHistoryEvent extends RecordEnvelope {
  readonly batchId: string;
  readonly event: 'STAGED' | 'QUARANTINED' | 'PUBLISHED' | 'PUBLISHED_PARTIAL' | 'SUPERSEDED';
  readonly byActorId: string;
  readonly at: string;
  readonly contentHash: string;
  readonly rowCount: number;
  readonly detail: string;
}

/** One published batch, as the strongly consistent publication index lists it. */
export interface PublishedBatchEntry {
  readonly batchId: string;
  readonly reportType: ReportType;
  readonly sourceId?: string;
  readonly asOf: string;
  readonly publishedAt: string;
  readonly seq: number;
  readonly partial: boolean;
}

/**
 * Index records (own namespace):
 *   `published-index`          the ordered list of published batches, read by key (strongly
 *                              consistent), updated atomically with each publication;
 *   `hash.<type>.<src>.<hash>` create-only content-hash marker (duplicate detection without a
 *                              listing, safe under concurrent identical uploads).
 */
export interface BatchIndexRecord extends RecordEnvelope {
  readonly recordKind: 'PUBLISHED_INDEX' | 'CONTENT_HASH';
  readonly entries?: readonly PublishedBatchEntry[];
  readonly batchId?: string;
}

export const PUBLISHED_INDEX_ID = 'published-index';
const MAX_INDEX_ENTRIES = 2000;

function isIsoDate(val: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const d = new Date(`${val}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(val);
}

/** Integer minor units, at most 15 digits (always a safe integer; never binary-float money). */
function isNonNegativeInt(val: string): boolean {
  return /^\d{1,15}$/.test(val);
}

/** Exact decimal quantity (string, never parsed as float here). */
function isNonNegativeDecimal(val: string): boolean {
  return /^\d{1,15}(\.\d{1,9})?$/.test(val);
}

function isPositiveDecimal(val: string): boolean {
  return isNonNegativeDecimal(val) && /[1-9]/.test(val);
}

function isIsoCurrency(val: string): boolean {
  return /^[A-Z]{3}$/.test(val);
}

const SOURCE_ID = /^[A-Za-z0-9.:_-]{1,64}$/;
const SHORT_ID = /^[A-Za-z0-9._\-/ ]{1,100}$/;

export interface StageInput {
  readonly batchId: string;
  readonly reportType: TabularReportType;
  readonly asOf: string;
  readonly csvContent: string;
  readonly sourceRef?: string;
  readonly sourceId?: string;
}

export class IngestionService {
  constructor(
    private readonly store: TenantScopedStore<ReportBatch>,
    private readonly index: TenantScopedStore<BatchIndexRecord>,
    private readonly history?: TenantScopedStore<BatchHistoryEvent>,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  async stageCsvUpload(authInput: Partial<TenantContext> | undefined, input: StageInput, idempotencyKey?: string): Promise<Result<ReportBatch>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'ADMIN']);

      const idemHash = requestHash('m03.stage', auth.actorAccountId, { input });
      const cached = await replayOrNull<Result<ReportBatch>>(this.store, auth.tenantId, idempotencyKey, idemHash);
      if (cached) return cached;

      const res = await this.stageRows(auth, input, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, idemHash, res);
      return res;
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  /**
   * Swetha H: customer returns captured in a form (rows of named fields). They pass the same
   * validation as an uploaded file and need an independent checker to publish.
   */
  async stageManualReturns(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly batchId: string; readonly asOf: string; readonly sourceId?: string; readonly rows: readonly Record<string, string>[] },
    idempotencyKey?: string,
  ): Promise<Result<ReportBatch>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'ADMIN']);
      if (!Array.isArray(input.rows) || input.rows.length === 0 || input.rows.length > 500) {
        return errResult('VALIDATION_ERROR', [{ field: 'rows', message: 'Between 1 and 500 return rows are required.' }], traceId);
      }
      const headers = [...REPORT_HEADERS.MANUAL_RETURNS, ...(OPTIONAL_HEADERS.MANUAL_RETURNS ?? [])];
      const quote = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const csv = [headers.join(','), ...input.rows.map((r) => headers.map((h) => quote(r?.[h])).join(','))].join('\n');
      const idemHash = requestHash('m03.returns', auth.actorAccountId, { input });
      const cached = await replayOrNull<Result<ReportBatch>>(this.store, auth.tenantId, idempotencyKey, idemHash);
      if (cached) return cached;
      const res = await this.stageRows(auth, { batchId: input.batchId, reportType: 'MANUAL_RETURNS', asOf: input.asOf, csvContent: csv, sourceId: input.sourceId, sourceRef: 'manual:returns' }, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, idemHash, res);
      return res;
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  private async stageRows(auth: TenantContext, input: StageInput, traceId: string): Promise<Result<ReportBatch>> {
    if (typeof input.batchId !== 'string' || !SOURCE_ID.test(input.batchId)) {
      return errResult('VALIDATION_ERROR', [{ field: 'batchId', message: 'batchId must be 1-64 letters, digits, dot, underscore or hyphen.' }], traceId);
    }
    if (!isIsoDate(input.asOf)) {
      return errResult('VALIDATION_ERROR', [{ field: 'asOf', message: 'asOf must be a valid ISO date YYYY-MM-DD.' }], traceId);
    }
    const sourceId = typeof input.sourceId === 'string' && input.sourceId.trim() ? input.sourceId.trim() : undefined;
    if (sourceId !== undefined && !SOURCE_ID.test(sourceId)) {
      return errResult('VALIDATION_ERROR', [{ field: 'sourceId', message: 'sourceId must be 1-64 letters, digits, dot, underscore, hyphen or colon.' }], traceId);
    }
    const requiredHeaders = REPORT_HEADERS[input.reportType];
    if (!requiredHeaders) {
      return errResult('VALIDATION_ERROR', [{ field: 'reportType', message: `Unknown report type: ${String(input.reportType)}` }], traceId);
    }
    if (typeof input.csvContent !== 'string') {
      return errResult('VALIDATION_ERROR', [{ field: 'csvContent', message: 'CSV content must be text.' }], traceId);
    }

    const parsed = parseCsv(input.csvContent);
    if (parsed.records.length === 0 && parsed.errors.every((e) => e.recordNumber <= 1)) {
      return errResult('VALIDATION_ERROR', [{ field: 'csvContent', message: parsed.errors[0]?.message ?? 'CSV content is empty.' }], traceId);
    }
    const headerRecord = parsed.records[0];
    if (!headerRecord || headerRecord.recordNumber !== 1) {
      return errResult('VALIDATION_ERROR', [{ field: 'headers', message: 'The header row could not be read.' }], traceId);
    }
    const optional = OPTIONAL_HEADERS[input.reportType] ?? [];
    const actualHeaders = headerRecord.fields.map((h) => h.trim());
    const extra = actualHeaders.slice(requiredHeaders.length);
    if (
      actualHeaders.length < requiredHeaders.length ||
      requiredHeaders.some((h, idx) => actualHeaders[idx] !== h) ||
      extra.some((h) => !optional.includes(h)) ||
      new Set(extra).size !== extra.length
    ) {
      return errResult(
        'VALIDATION_ERROR',
        [{ field: 'headers', message: `Header mismatch for ${input.reportType}. Expected: ${requiredHeaders.join(',')}${optional.length ? ` then optionally any of: ${optional.join(',')}` : ''}` }],
        traceId,
      );
    }

    // Duplicate content (T-M03-02): a create-only marker per type/source/hash, read by key.
    const contentHash = hashContent(input.csvContent.trim());
    const markerId = `hash.${input.reportType}.${sourceId ?? '-'}.${contentHash}`;
    const marker = await this.index.get(auth.tenantId, markerId);
    if (marker?.batchId) {
      const original = await this.store.get(auth.tenantId, marker.batchId);
      if (original) {
        const noOp: ReportBatch = { ...original, isNoOpDuplicate: true, duplicateOfBatchId: original.id };
        return original.quarantinedRows.length > 0 && original.status !== 'PUBLISHED'
          ? errResult<ReportBatch>('VALIDATION_ERROR', [{ field: 'duplicateOfBatchId', message: `Identical content was already staged as ${original.id} and quarantined.` }, ...original.quarantinedRows], traceId)
          : okResult(noOp, original.recordVersion, traceId);
      }
    }
    if (await this.store.get(auth.tenantId, input.batchId)) {
      return errResult('CONFLICT', [{ field: 'batchId', message: `Batch ${input.batchId} already exists.` }], traceId);
    }

    const validRows: SourceRecord[] = [];
    const seenCanonical = new Set<string>();
    const quarantinedRows: ValidationIssue[] = parsed.errors.map((e) => ({ field: `row:${e.recordNumber}`, message: `${e.message} (line ${e.line})` }));
    for (const rec of parsed.records.slice(1)) {
      const rowNum = rec.recordNumber;
      if (rec.fields.length !== actualHeaders.length) {
        quarantinedRows.push({ field: `row:${rowNum}`, message: `Expected ${actualHeaders.length} columns, got ${rec.fields.length}.` });
        continue;
      }
      const rowObj: Record<string, string> = {};
      actualHeaders.forEach((h, idx) => {
        rowObj[h] = rec.fields[idx] ?? '';
      });
      const rowIssues = validateRow(input.reportType, rowObj, rowNum);
      if (rowIssues.length > 0) {
        quarantinedRows.push(...rowIssues);
        continue;
      }
      const canonicalId = buildCanonicalId(input.reportType, rowObj);
      if (seenCanonical.has(canonicalId)) {
        // Deduplication (Q5 invoice IDs; C2 one observation per SKU-location-week; D09 one rate
        // per pair, date and type): a repeated key is quarantined, never merged or double counted.
        quarantinedRows.push({ field: `row:${rowNum}`, message: `Duplicate record ${canonicalId} in this file.` });
        continue;
      }
      seenCanonical.add(canonicalId);
      validRows.push({ rowNumber: rowNum, canonicalId, fields: rowObj });
    }
    quarantinedRows.sort((a, b) => rowOf(a.field) - rowOf(b.field));

    const at = this.now();
    const batch: ReportBatch = {
      tenantId: auth.tenantId,
      id: input.batchId,
      schemaVersion: 2,
      recordVersion: 1,
      createdAt: at,
      actorId: auth.actorAccountId,
      sourceRef: input.sourceRef ?? `csv:${input.reportType}`,
      reportType: input.reportType,
      asOf: input.asOf,
      ...(sourceId ? { sourceId } : {}),
      contentHash,
      status: quarantinedRows.length > 0 ? 'QUARANTINED' : 'STAGED',
      validRows,
      quarantinedRows,
      rowCount: parsed.records.length - 1 + parsed.errors.filter((e) => e.recordNumber > 1).length,
      uploadedBy: auth.actorAccountId,
    };
    const markerRec: BatchIndexRecord = { ...envelope(auth, markerId, at), recordKind: 'CONTENT_HASH', batchId: batch.id };
    await this.store.putAtomic(auth.tenantId, [
      { store: this.store, record: batch, expectedVersion: 0 },
      { store: this.index, record: markerRec, expectedVersion: 0 },
      ...this.historyWrite(auth, batch, quarantinedRows.length > 0 ? 'QUARANTINED' : 'STAGED', at, quarantinedRows.length > 0 ? `${quarantinedRows.length} row issue(s)` : `${validRows.length} valid row(s)`),
    ]);
    return quarantinedRows.length > 0 ? errResult<ReportBatch>('VALIDATION_ERROR', quarantinedRows, traceId) : okResult(batch, 1, traceId);
  }

  async stageManualCapacity(
    authInput: Partial<TenantContext> | undefined,
    input: {
      readonly batchId: string;
      readonly asOf: string;
      readonly resourceId: string;
      readonly locationId: string;
      readonly maxQty: string;
      readonly usedQty: string;
      readonly unit: string;
    },
  ): Promise<Result<ReportBatch>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'ADMIN']);

      if (!isIsoDate(input.asOf) || !isNonNegativeDecimal(input.maxQty) || !isNonNegativeDecimal(input.usedQty)) {
        return errResult('VALIDATION_ERROR', [{ field: 'manualCapacity', message: 'Invalid date or capacity quantities.' }], traceId);
      }
      if (!SHORT_ID.test(input.resourceId ?? '') || !SHORT_ID.test(input.locationId ?? '') || !SHORT_ID.test(input.unit ?? '')) {
        return errResult('VALIDATION_ERROR', [{ field: 'manualCapacity', message: 'resourceId, locationId and unit are required.' }], traceId);
      }
      if (await this.store.get(auth.tenantId, input.batchId)) {
        return errResult('CONFLICT', [{ field: 'batchId', message: `Batch ${input.batchId} already exists.` }], traceId);
      }
      const at = this.now();
      const batch: ReportBatch = {
        tenantId: auth.tenantId,
        id: input.batchId,
        schemaVersion: 2,
        recordVersion: 1,
        createdAt: at,
        actorId: auth.actorAccountId,
        sourceRef: 'manual:capacity',
        reportType: 'MANUAL_CAPACITY',
        asOf: input.asOf,
        contentHash: hashContent(JSON.stringify(input)),
        status: 'STAGED',
        validRows: [
          {
            rowNumber: 1,
            canonicalId: `CAP:${input.resourceId}:${input.locationId}`,
            fields: { resourceId: input.resourceId, locationId: input.locationId, maxQty: input.maxQty, usedQty: input.usedQty, unit: input.unit },
          },
        ],
        quarantinedRows: [],
        rowCount: 1,
        uploadedBy: auth.actorAccountId,
      };
      await this.store.putAtomic(auth.tenantId, [{ store: this.store, record: batch, expectedVersion: 0 }, ...this.historyWrite(auth, batch, 'STAGED', at, 'manual capacity')]);
      return okResult(batch, 1, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  /**
   * Independent checker publication. A batch with quarantined rows is published only when the
   * checker explicitly accepts the partial coverage with a reason (M03); the snapshot then
   * reports that report type as partially covered. Publishing supersedes the previous current
   * batch of the same type and source; batch, index and history are written atomically.
   */
  async publishBatch(
    authInput: Partial<TenantContext> | undefined,
    batchId: string,
    expectedVersion: number,
    options: { readonly acceptPartial?: { readonly reason: string } } = {},
    idempotencyKey?: string,
  ): Promise<Result<ReportBatch>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER']);
      const idemHash = requestHash('m03.publish', auth.actorAccountId, { batchId, expectedVersion, options });
      const cached = await replayOrNull<Result<ReportBatch>>(this.store, auth.tenantId, idempotencyKey, idemHash);
      if (cached) return cached;

      const batch = await this.store.get(auth.tenantId, batchId);
      if (!batch) {
        return errResult('NOT_FOUND', [{ field: 'batchId', message: `Batch ${batchId} not found.` }], traceId);
      }
      if ((batch.uploadedBy ?? batch.actorId) === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'Self-check blocked: independent checker required.' }], traceId);
      }
      if (batch.status === 'PUBLISHED' || batch.status === 'SUPERSEDED') {
        return errResult('CONFLICT', [{ field: 'status', message: 'Published batch is immutable.' }], traceId);
      }
      const reason = options.acceptPartial?.reason?.trim();
      if (batch.quarantinedRows.length > 0) {
        if (!options.acceptPartial) {
          return errResult('VALIDATION_ERROR', [{ field: 'status', message: 'Cannot publish batch with quarantined rows unless the checker explicitly accepts partial coverage with a reason.' }], traceId);
        }
        if (!reason || reason.length > 500) {
          return errResult('VALIDATION_ERROR', [{ field: 'acceptPartial.reason', message: 'A reason (1-500 characters) is required to accept partial coverage.' }], traceId);
        }
        if (batch.validRows.length === 0) {
          return errResult('VALIDATION_ERROR', [{ field: 'status', message: 'A batch with no valid rows cannot be published.' }], traceId);
        }
      } else if (options.acceptPartial) {
        return errResult('VALIDATION_ERROR', [{ field: 'acceptPartial', message: 'The batch has no quarantined rows; there is nothing partial to accept.' }], traceId);
      }
      if (batch.recordVersion !== expectedVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Batch is at version ${batch.recordVersion}.` }], traceId);
      }

      const at = this.now();
      const idx = await this.index.get(auth.tenantId, PUBLISHED_INDEX_ID);
      const entries = [...(idx?.entries ?? [])];
      if (entries.length >= MAX_INDEX_ENTRIES) {
        throw new DiffluentError('CONFLICT', `The publication index is full (${MAX_INDEX_ENTRIES} batches); archive older batches first.`);
      }
      const seq = (entries.at(-1)?.seq ?? 0) + 1;
      const partial = batch.quarantinedRows.length > 0;
      const published: ReportBatch = {
        ...batch,
        recordVersion: batch.recordVersion + 1,
        actorId: auth.actorAccountId,
        status: 'PUBLISHED',
        publishedBy: auth.actorAccountId,
        publishedAt: at,
        ...(partial
          ? { partialAcceptance: { acceptedBy: auth.actorAccountId, acceptedAt: at, reason: reason!, validRowCount: batch.validRows.length, quarantinedRowCount: batch.quarantinedRows.length } }
          : {}),
      };
      const entry: PublishedBatchEntry = { batchId, reportType: batch.reportType, ...(batch.sourceId ? { sourceId: batch.sourceId } : {}), asOf: batch.asOf, publishedAt: at, seq, partial };

      // Supersede the current batch of the same type and source whose as-of date is not later.
      const writes: StoreWrite[] = [];
      const current = currentFor(entries, batch.reportType, batch.sourceId, batch.asOf);
      if (current) {
        const prev = await this.store.get(auth.tenantId, current.batchId);
        if (prev && prev.status === 'PUBLISHED') {
          const superseded: ReportBatch = { ...prev, recordVersion: prev.recordVersion + 1, status: 'SUPERSEDED', supersededBy: batchId };
          writes.push({ store: this.store, record: superseded, expectedVersion: prev.recordVersion });
          writes.push(...this.historyWrite(auth, superseded, 'SUPERSEDED', at, `superseded by ${batchId}`));
        }
      }
      const nextIdx: BatchIndexRecord = { ...envelope(auth, PUBLISHED_INDEX_ID, at), recordVersion: (idx?.recordVersion ?? 0) + 1, recordKind: 'PUBLISHED_INDEX', entries: [...entries, entry] };
      await this.store.putAtomic(auth.tenantId, [
        { store: this.store, record: published, expectedVersion },
        { store: this.index, record: nextIdx, expectedVersion: idx?.recordVersion ?? 0 },
        ...writes,
        ...this.historyWrite(auth, published, partial ? 'PUBLISHED_PARTIAL' : 'PUBLISHED', at, partial ? `partial: ${reason}` : 'published'),
      ]);
      const res = okResult(published, published.recordVersion, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, idemHash, res);
      return res;
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  /**
   * Published batches (strongly consistent: the index is read by key, then each batch by key).
   * Includes superseded batches, so historical snapshots can be rebuilt as of an earlier date.
   */
  async listPublishedBatches(authInput: Partial<TenantContext> | undefined): Promise<Result<readonly ReportBatch[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const idx = await this.index.get(auth.tenantId, PUBLISHED_INDEX_ID);
      const out: ReportBatch[] = [];
      for (const e of idx?.entries ?? []) {
        const b = await this.store.get(auth.tenantId, e.batchId);
        if (!b || (b.status !== 'PUBLISHED' && b.status !== 'SUPERSEDED')) {
          throw new DiffluentError('INTERNAL_ERROR', `Published batch ${e.batchId} is missing or not published; the index and the store disagree.`);
        }
        out.push(b);
      }
      return okResult(out, idx?.recordVersion ?? 0, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  /** The publication index entries (for snapshot selection by as-of date). */
  async publishedIndex(tenantId: string): Promise<readonly PublishedBatchEntry[]> {
    return (await this.index.get(tenantId, PUBLISHED_INDEX_ID))?.entries ?? [];
  }

  async getBatchById(tenantId: string, batchId: string): Promise<ReportBatch | null> {
    return this.store.get(tenantId, batchId);
  }

  async getBatch(authInput: Partial<TenantContext> | undefined, batchId: string): Promise<Result<ReportBatch>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const b = await this.store.get(auth.tenantId, batchId);
      return b ? okResult(b, b.recordVersion, traceId) : errResult('NOT_FOUND', [{ field: 'batchId', message: `Batch ${batchId} not found.` }], traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  /** Staged and quarantined batches awaiting a checker (listing; eventually consistent on Forge). */
  async listBatches(authInput: Partial<TenantContext> | undefined): Promise<Result<readonly ReportBatch[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const all = await this.store.listByTenant(auth.tenantId);
      return okResult([...all].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)), 1, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async getBatchHistory(authInput: Partial<TenantContext> | undefined, batchId: string): Promise<Result<readonly BatchHistoryEvent[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      if (!this.history) return okResult([], 0, traceId);
      const out: BatchHistoryEvent[] = [];
      for (let n = 1; n <= 20; n++) {
        const ev = await this.history.get(auth.tenantId, `${batchId}.e${n}`);
        if (!ev) break;
        out.push(ev);
      }
      return okResult(out, out.length, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  private historyWrite(auth: TenantContext, batch: ReportBatch, event: BatchHistoryEvent['event'], at: string, detail: string): StoreWrite[] {
    if (!this.history) return [];
    const seq = batch.recordVersion;
    const ev: BatchHistoryEvent = {
      ...envelope(auth, `${batch.id}.e${seq}`, at),
      batchId: batch.id,
      event,
      byActorId: auth.actorAccountId,
      at,
      contentHash: batch.contentHash,
      rowCount: batch.rowCount ?? batch.validRows.length + batch.quarantinedRows.length,
      detail,
    };
    return [{ store: this.history, record: ev, expectedVersion: 0 }];
  }

  private mapError<T>(err: unknown, traceId: string): Result<T> {
    if (err instanceof DiffluentError) {
      return errResult(err.code, [{ field: 'service', message: err.message }], traceId);
    }
    return errResult('INTERNAL_ERROR', [{ field: 'service', message: String(err) }], traceId);
  }

  /**
   * Consolidated multi-file CSV staging: auto-generates batchIds when omitted and returns
   * item-wise validation results without bypassing row-level quarantine or schema checks.
   */
  async batchStageCsvUploads(
    authInput: Partial<TenantContext> | undefined,
    input: {
      readonly items: readonly {
        readonly batchId?: string;
        readonly reportType: ReportType;
        readonly asOf: string;
        readonly csvContent: string;
        readonly sourceId?: string;
      }[];
    },
  ): Promise<Result<{
    readonly items: readonly {
      readonly batchId: string;
      readonly reportType: ReportType;
      readonly outcome: 'STAGED' | 'FAILED';
      readonly recordVersion?: number;
      readonly validCount?: number;
      readonly quarantineCount?: number;
      readonly code?: string;
      readonly reason?: string;
    }[];
    readonly succeededCount: number;
    readonly failedCount: number;
  }>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'ADMIN']);
      if (!Array.isArray(input.items) || input.items.length === 0) {
        return errResult('VALIDATION_ERROR', [{ field: 'items', message: 'Provide at least one CSV report to stage.' }], traceId);
      }
      const ts = Date.now();
      const results: {
        readonly batchId: string;
        readonly reportType: ReportType;
        readonly outcome: 'STAGED' | 'FAILED';
        readonly recordVersion?: number;
        readonly validCount?: number;
        readonly quarantineCount?: number;
        readonly code?: string;
        readonly reason?: string;
      }[] = [];
      for (let i = 0; i < input.items.length; i++) {
        const it = input.items[i]!;
        const batchId = it.batchId?.trim() || `BATCH-${it.reportType}-${ts}-${i + 1}`;
        const res = await this.stageCsvUpload(authInput, {
          batchId,
          reportType: it.reportType,
          asOf: it.asOf,
          csvContent: it.csvContent,
          ...(it.sourceId ? { sourceId: it.sourceId } : {}),
        });
        if (res.ok) {
          results.push({
            batchId: res.data.id,
            reportType: res.data.reportType,
            outcome: 'STAGED',
            recordVersion: res.data.recordVersion,
            validCount: res.data.validRows.length,
            quarantineCount: res.data.quarantinedRows.length,
          });
        } else {
          results.push({
            batchId,
            reportType: it.reportType,
            outcome: 'FAILED',
            code: res.code,
            reason: res.issues[0]?.message ?? res.code,
          });
        }
      }
      return okResult(
        {
          items: results,
          succeededCount: results.filter((r) => r.outcome === 'STAGED').length,
          failedCount: results.filter((r) => r.outcome === 'FAILED').length,
        },
        1,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * Consolidated checker publication: publishes all eligible staged batches (or selected batchIds)
   * using their stored recordVersion, enforcing Checker != Maker on every batch.
   */
  async batchPublishBatches(
    authInput: Partial<TenantContext> | undefined,
    input?: { readonly batchIds?: readonly string[] },
  ): Promise<Result<{
    readonly items: readonly {
      readonly batchId: string;
      readonly reportType?: ReportType;
      readonly outcome: 'PUBLISHED' | 'SKIPPED' | 'FAILED';
      readonly recordVersion?: number;
      readonly code?: string;
      readonly reason?: string;
    }[];
    readonly succeededCount: number;
    readonly skippedCount: number;
    readonly failedCount: number;
  }>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'ADMIN']);
      const listRes = await this.listBatches(authInput);
      const all = listRes.ok ? listRes.data : [];
      const selected = input?.batchIds && input.batchIds.length > 0 ? new Set(input.batchIds) : null;
      const targets = selected ? all.filter((b) => selected.has(b.id)) : all.filter((b) => b.status === 'STAGED');
      const results: {
        readonly batchId: string;
        readonly reportType?: ReportType;
        readonly outcome: 'PUBLISHED' | 'SKIPPED' | 'FAILED';
        readonly recordVersion?: number;
        readonly code?: string;
        readonly reason?: string;
      }[] = [];
      for (const b of targets) {
        if (b.status === 'PUBLISHED') {
          results.push({ batchId: b.id, reportType: b.reportType, outcome: 'SKIPPED', recordVersion: b.recordVersion, reason: 'Already published.' });
          continue;
        }
        const res = await this.publishBatch(authInput, b.id, b.recordVersion);
        if (res.ok) {
          results.push({ batchId: b.id, reportType: b.reportType, outcome: 'PUBLISHED', recordVersion: res.data.recordVersion });
        } else {
          results.push({ batchId: b.id, reportType: b.reportType, outcome: 'FAILED', recordVersion: b.recordVersion, code: res.code, reason: res.issues[0]?.message ?? res.code });
        }
      }
      return okResult(
        {
          items: results,
          succeededCount: results.filter((r) => r.outcome === 'PUBLISHED').length,
          skippedCount: results.filter((r) => r.outcome === 'SKIPPED').length,
          failedCount: results.filter((r) => r.outcome === 'FAILED').length,
        },
        1,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}

export interface CsvSchemaSummary {
  readonly reportType: TabularReportType;
  readonly requiredHeaders: readonly string[];
  readonly optionalHeaders: readonly string[];
  readonly isDay1Required: boolean;
  readonly templateCsv: string;
}

export function getCsvSchemas(): readonly CsvSchemaSummary[] {
  return (Object.keys(REPORT_HEADERS) as TabularReportType[]).map((reportType) => {
    const req = REPORT_HEADERS[reportType];
    const opt = OPTIONAL_HEADERS[reportType] ?? [];
    const all = [...req, ...opt];
    return {
      reportType,
      requiredHeaders: req,
      optionalHeaders: opt,
      isDay1Required: REQUIRED_DAY1_TYPES.includes(reportType),
      templateCsv: `${all.join(',')}\n`,
    };
  });
}

function envelope(auth: TenantContext, id: string, at: string): RecordEnvelope {
  return { tenantId: auth.tenantId, id, schemaVersion: 1, recordVersion: 1, createdAt: at, actorId: auth.actorAccountId, sourceRef: 'm03:ingestion' };
}

function rowOf(field: string): number {
  const m = /^row:(\d+)/.exec(field);
  return m ? Number(m[1]) : 0;
}

/** The current published entry of a type and source with an as-of date not after `asOf`. */
export function currentFor(entries: readonly PublishedBatchEntry[], type: ReportType, sourceId: string | undefined, asOf: string): PublishedBatchEntry | undefined {
  let best: PublishedBatchEntry | undefined;
  for (const e of entries) {
    if (e.reportType !== type || (e.sourceId ?? undefined) !== (sourceId ?? undefined) || e.asOf > asOf) continue;
    if (!best || e.asOf > best.asOf || (e.asOf === best.asOf && e.seq > best.seq)) best = e;
  }
  return best;
}

export function validateRow(type: TabularReportType, r: Record<string, string>, rowNum: number): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const at = (f: string) => `row:${rowNum}.${f}`;
  const blank = (f: string) => r[f] === undefined || r[f] === '';
  const checkDate = (f: string) => {
    if (!isIsoDate(r[f] ?? '')) issues.push({ field: at(f), message: `Invalid ISO date: ${r[f]}` });
  };
  const optDate = (f: string) => {
    if (!blank(f)) checkDate(f);
  };
  const checkInt = (f: string) => {
    if (!isNonNegativeInt(r[f] ?? '')) issues.push({ field: at(f), message: `Must be non-negative integer minor units (at most 15 digits): ${r[f]}` });
  };
  const checkDec = (f: string) => {
    if (!isNonNegativeDecimal(r[f] ?? '')) issues.push({ field: at(f), message: `Must be a non-negative exact decimal: ${r[f]}` });
  };
  const checkCur = (f: string) => {
    if (!isIsoCurrency(r[f] ?? '')) issues.push({ field: at(f), message: `Invalid 3-letter currency: ${r[f]}` });
  };
  const checkId = (f: string) => {
    if (!SHORT_ID.test(r[f] ?? '')) issues.push({ field: at(f), message: `${f} is required (1-100 letters, digits, space, . _ - /).` });
  };
  const optInt = (f: string) => {
    if (!blank(f)) checkInt(f);
  };
  const optDec = (f: string) => {
    if (!blank(f)) checkDec(f);
  };
  const oneOf = (f: string, allowed: readonly string[], optional: boolean) => {
    if (optional && blank(f)) return;
    if (!allowed.includes(r[f] ?? '')) issues.push({ field: at(f), message: `${f} must be one of ${allowed.join(', ')}${optional ? ' or blank (unknown)' : ''}.` });
  };

  switch (type) {
    case 'D01_CASH': {
      checkId('accountId');
      checkDate('asOf');
      checkCur('currency');
      checkInt('balanceMinor');
      checkInt('restrictedMinor');
      optInt('earmarkedMinor');
      optInt('minimumBalanceMinor');
      oneOf('transferable', ['TRUE', 'FALSE'], true);
      if (!blank('legalEntityId') && !SOURCE_ID.test(r.legalEntityId!)) issues.push({ field: at('legalEntityId'), message: 'legalEntityId must be 1-64 letters, digits, dot, underscore or hyphen.' });
      if (issues.length === 0 && BigInt(r.restrictedMinor!) + BigInt(blank('earmarkedMinor') ? '0' : r.earmarkedMinor!) > BigInt(r.balanceMinor!)) {
        issues.push({ field: at('restrictedMinor'), message: 'Restricted plus earmarked cash exceeds the balance.' });
      }
      break;
    }
    case 'D02_RECEIVABLES':
      checkId('invoiceId');
      checkId('customerId');
      checkDate('asOf');
      optDate('dueDate');
      optDate('expectedDate');
      checkInt('outstandingMinor');
      checkCur('currency');
      break;
    case 'D03_PAYABLES':
      checkId('invoiceId');
      checkId('supplierId');
      checkDate('asOf');
      optDate('dueDate');
      optDate('expectedDate');
      checkInt('outstandingMinor');
      checkCur('currency');
      checkInt('invoiceAmountMinor');
      checkInt('paidMinor');
      optInt('disputedMinor');
      optDate('revisedPaymentDate');
      if (blank('revisedPaymentDate') !== blank('revisedScheduleRef')) {
        issues.push({ field: at('revisedScheduleRef'), message: 'A revised payment date needs its validated schedule reference, and the reference needs a date.' });
      }
      if (!blank('revisedScheduleRef') && !SHORT_ID.test(r.revisedScheduleRef!)) issues.push({ field: at('revisedScheduleRef'), message: 'Invalid schedule reference.' });
      break;
    case 'D04_STOCK':
      checkId('sku');
      checkId('locationId');
      checkDate('asOf');
      checkDec('qty');
      checkInt('carryingValueMinor');
      checkCur('currency');
      checkDec('safetyStock');
      checkDec('spacePerUnit');
      break;
    case 'D05_OPEN_PO':
      checkId('poId');
      checkId('supplierId');
      checkDec('pendingQty');
      checkInt('unitPriceMinor');
      checkDate('receiptDate');
      checkDate('paymentDate');
      checkInt('outstandingMinor');
      optInt('freightMinor');
      optInt('purchaseDiscountMinor');
      optInt('nonRecoverableTaxMinor');
      optInt('originalPoValueMinor');
      optInt('amendedPoValueMinor');
      optInt('invoicedToDateMinor');
      if (!blank('currency')) checkCur('currency');
      break;
    case 'D06_SALES_DEMAND':
      checkId('orderId');
      checkId('customerId');
      checkId('sku');
      checkId('locationId');
      checkDec('pendingQty');
      checkInt('priceMinor');
      checkDate('deliveryDate');
      checkDate('collectionDate');
      optDec('expectedReturnsQty');
      optDec('orderedQty');
      optDec('fulfilledQty');
      optDec('cancelledQty');
      if (!blank('criticality') && !/^[A-Za-z0-9 _-]{1,40}$/.test(r.criticality!)) {
        issues.push({ field: at('criticality'), message: 'Criticality must be a short label (letters, digits, space, _ or -).' });
      }
      if (!blank('confirmationStatus') && r.confirmationStatus !== 'CONFIRMED' && r.confirmationStatus !== 'UNCONFIRMED') {
        issues.push({ field: at('confirmationStatus'), message: 'confirmationStatus must be CONFIRMED, UNCONFIRMED or blank (unknown).' });
      }
      oneOf('orderStatus', ORDER_STATUSES, true);
      if (r.orderStatus === 'UNKNOWN') {
        issues.push({ field: at('orderStatus'), message: 'orderStatus is UNKNOWN and must be validated before publication.' });
      }
      if (!blank('orderedQty') && !blank('fulfilledQty') && !blank('cancelledQty')) {
        const sum = Number(r.fulfilledQty) + Number(r.cancelledQty) + Number(r.pendingQty);
        if (Math.abs(sum - Number(r.orderedQty)) > 1e-6) {
          issues.push({ field: at('orderedQty'), message: `orderedQty (${r.orderedQty}) does not reconcile with fulfilled + cancelled + pending (${sum}).` });
        }
      }
      if (!blank('currency')) checkCur('currency');
      break;
    case 'D08_DEMAND_HISTORY':
      checkDate('weekStart');
      if (isIsoDate(r.weekStart ?? '') && new Date(`${r.weekStart}T00:00:00.000Z`).getUTCDay() !== 1) {
        issues.push({ field: at('weekStart'), message: 'weekStart must be a Monday (start of the ISO week).' });
      }
      checkDec('qty');
      if (!(DEMAND_HISTORY_SOURCES as readonly string[]).includes(r.source ?? '')) {
        issues.push({ field: at('source'), message: `source must be one of ${DEMAND_HISTORY_SOURCES.join(', ')}.` });
      }
      if (!r.sku || !r.locationId) issues.push({ field: `row:${rowNum}`, message: 'sku and locationId are required.' });
      break;
    case 'D07_BUDGET':
      checkId('budgetId');
      checkId('departmentId');
      checkDate('periodStart');
      checkDate('periodEnd');
      checkInt('limitMinor');
      checkInt('actualMinor');
      checkInt('commitmentMinor');
      checkCur('currency');
      if (isIsoDate(r.periodStart ?? '') && isIsoDate(r.periodEnd ?? '') && r.periodEnd! < r.periodStart!) {
        issues.push({ field: at('periodEnd'), message: 'periodEnd is before periodStart.' });
      }
      break;
    case 'D09_FX_RATES':
      checkCur('baseCurrency');
      checkCur('quoteCurrency');
      if (r.baseCurrency && r.baseCurrency === r.quoteCurrency) issues.push({ field: at('quoteCurrency'), message: 'Base and quote currencies must differ.' });
      if (!/^\d{1,12}(\.\d{1,12})?$/.test(r.rate ?? '') || !/[1-9]/.test(r.rate ?? '')) {
        issues.push({ field: at('rate'), message: 'rate must be a positive exact decimal (at most 12 integer and 12 fractional digits).' });
      }
      checkDate('rateDate');
      oneOf('rateType', FX_RATE_TYPES, false);
      if (!r.source || r.source.length > 100) issues.push({ field: at('source'), message: 'The rate source is required (at most 100 characters).' });
      if (r.rateType === 'CONTRACTED' && blank('contractRef')) issues.push({ field: at('contractRef'), message: 'A contracted rate needs its contract reference.' });
      if (!blank('contractRef') && !SHORT_ID.test(r.contractRef!)) issues.push({ field: at('contractRef'), message: 'Invalid contract reference.' });
      break;
    case 'MANUAL_RETURNS':
      checkId('returnId');
      checkId('orderId');
      checkId('sku');
      checkId('locationId');
      if (!isPositiveDecimal(r.qty ?? '')) issues.push({ field: at('qty'), message: 'qty must be a positive exact decimal.' });
      checkId('unit');
      oneOf('condition', RETURN_CONDITIONS, false);
      checkDate('returnDate');
      checkCur('currency');
      checkInt('revenueReversalMinor');
      checkInt('refundMinor');
      checkDate('refundDate');
      optInt('originalUnitCostMinor');
      optInt('recoverableValueMinor');
      if (r.condition === 'RESALEABLE' && !blank('recoverableValueMinor')) {
        issues.push({ field: at('recoverableValueMinor'), message: 'A recoverable value applies to non-resaleable returns only.' });
      }
      break;
  }
  return issues;
}

export function buildCanonicalId(type: TabularReportType, r: Record<string, string>): string {
  switch (type) {
    case 'D01_CASH':
      return `CASH:${r.accountId}`;
    case 'D02_RECEIVABLES':
      return `AR:${r.invoiceId}`;
    case 'D03_PAYABLES':
      // Q5/C1: one invoice is one record; poId is the link used by PO reconciliation.
      return `AP:${r.invoiceId}`;
    case 'D04_STOCK':
      return `STOCK:${r.sku}:${r.locationId}`;
    case 'D05_OPEN_PO':
      return `OBL:${r.poId}:${r.lineId}`;
    case 'D06_SALES_DEMAND':
      return `DEMAND:${r.orderId}:${r.lineId}`;
    case 'D07_BUDGET':
      return `BUDGET:${r.budgetId}:${r.departmentId}`;
    case 'D08_DEMAND_HISTORY':
      return `HIST:${r.sku}:${r.locationId}:${r.weekStart}`;
    case 'D09_FX_RATES':
      return `FX:${r.baseCurrency}:${r.quoteCurrency}:${r.rateDate}:${r.rateType}:${r.contractRef ?? ''}`;
    case 'MANUAL_RETURNS':
      return `RET:${r.returnId}`;
  }
}
