// Workstream B — data and Business Twin: RFC 4180 parsing, D01–D09 columns, quarantine and
// explicit partial acceptance, publication index and supersession, provenance, layer separation,
// missing ≠ zero, Swetha 2026-12-18 timing (A, B), pooling attributes (C), D05 basis (J), returns (H).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv } from '../dist/src/validation/csv.js';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { BusinessTwinService, classifyTiming } from '../dist/src/services/m02-business-twin.js';
import { reconcilePurchaseOrders } from '../dist/src/engines/finance/po-reconciliation.js';
import { ParameterRegistryService, twinSettingsReader } from '../dist/src/services/m04-parameters.js';
import { DecisionPassportService } from '../dist/src/services/m23-passport.js';
import {
  SYNTHETIC_AS_OF, SYNTHETIC_CSV_D01_CASH, SYNTHETIC_CSV_D02_RECEIVABLES, SYNTHETIC_CSV_D03_PAYABLES_WITH_PO, SYNTHETIC_CSV_D04_STOCK, SYNTHETIC_CSV_D05_OPEN_PO,
  SYNTHETIC_CSV_D06_SALES_DEMAND, SYNTHETIC_CSV_D07_BUDGET, SYNTHETIC_CSV_D09_FX_RATES, SYNTHETIC_D05_SOURCE_ID, SYNTHETIC_D06_SOURCE_ID,
} from '../dist/fixtures/day1-inr-paise.js';

const T = 't-b';
const maker = { tenantId: T, actorAccountId: 'u-maker', roles: ['MAKER'] };
const checker = { tenantId: T, actorAccountId: 'u-checker', roles: ['CHECKER'] };
const ro1 = { tenantId: T, actorAccountId: 'u-ro1', roles: ['BUSINESS_RULE_OWNER'] };
const ro2 = { tenantId: T, actorAccountId: 'u-ro2', roles: ['BUSINESS_RULE_OWNER'] };

function harness() {
  const batches = new InMemoryTenantStore('batches');
  const index = new InMemoryTenantStore('batch-index');
  const history = new InMemoryTenantStore('batch-history');
  const ing = new IngestionService(batches, index, history);
  const params = new ParameterRegistryService(new InMemoryTenantStore('p'), new InMemoryTenantStore('ph'), { listUnexecutedDecisions: async () => [] }, new DecisionPassportService(new InMemoryTenantStore('pp')), new InMemoryTenantStore('pe'));
  const twin = new BusinessTwinService(new InMemoryTenantStore('snaps'), ing, twinSettingsReader(() => params));
  return { batches, index, history, ing, params, twin };
}

async function stagePublish(h, batchId, reportType, csvContent, extra = {}) {
  const st = await h.ing.stageCsvUpload(maker, { batchId, reportType, asOf: extra.asOf ?? SYNTHETIC_AS_OF, csvContent, ...(extra.sourceId ? { sourceId: extra.sourceId } : {}) });
  assert.equal(st.ok, true, JSON.stringify(st));
  const pb = await h.ing.publishBatch(checker, batchId, 1);
  assert.equal(pb.ok, true, JSON.stringify(pb));
  return pb.data;
}

async function approveSetting(h, key, value, scope) {
  const p = await h.params.proposeChange(ro1, { key, value, scope, reason: 'TEST-FIXTURE', evidenceRef: 'TEST-FIXTURE' }, 0);
  assert.equal(p.ok, true, JSON.stringify(p));
  const a = await h.params.approveChange(ro2, { key, scope }, p.data.recordVersion);
  assert.equal(a.ok, true, JSON.stringify(a));
}

// ------------------------------------------------------------------------------------------
// RFC 4180 parser
// ------------------------------------------------------------------------------------------
test('CSV: quoted commas, escaped quotes, embedded newlines, CRLF, BOM and trailing newline', () => {
  const text = '\uFEFFa,b,c\r\n"ACME, Inc.","say ""hi""","line1\nline2"\r\nx , y ,z\r\n\r\n';
  const r = parseCsv(text);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.records.map((x) => x.fields), [['a', 'b', 'c'], ['ACME, Inc.', 'say "hi"', 'line1\nline2'], ['x', 'y', 'z']]);
  assert.deepEqual(r.records.map((x) => [x.recordNumber, x.line]), [[1, 1], [2, 2], [3, 4]]);
  assert.deepEqual(parseCsv('a,b\n1,').records[1].fields, ['1', '']);
  assert.deepEqual(parseCsv('a\r1\r2').records.map((x) => x.fields[0]), ['a', '1', '2']); // bare CR
});

test('CSV: unterminated quotes, text after a closing quote and stray quotes are record-level errors', () => {
  assert.match(parseCsv('a,b\n"open,1').errors[0].message, /Unterminated/);
  const r = parseCsv('a,b\n"x"y,1\n2,3');
  assert.deepEqual(r.errors.map((e) => e.recordNumber), [2]);
  assert.deepEqual(r.records.map((x) => x.fields), [['a', 'b'], ['2', '3']]);
  assert.match(parseCsv('a,b\nab"c,1').errors[0].message, /quote/);
});

test('M03: a quoted field with a comma is one value (previous split(\',\') would quarantine it)', async () => {
  const h = harness();
  const csv = 'invoiceId,customerId,asOf,outstandingMinor,dueDate,expectedDate,currency\n"INV-1","ACME, Inc",2026-12-14,100,2026-12-20,,INR';
  const st = await h.ing.stageCsvUpload(maker, { batchId: 'q1', reportType: 'D02_RECEIVABLES', asOf: SYNTHETIC_AS_OF, csvContent: csv });
  assert.equal(st.ok, false); // customerId with a comma fails the id pattern — but as ONE field, not a column-count error
  assert.deepEqual(st.issues.map((i) => i.field), ['row:2.customerId']);
  const ok = await h.ing.stageCsvUpload(maker, { batchId: 'q2', reportType: 'D02_RECEIVABLES', asOf: SYNTHETIC_AS_OF, csvContent: csv.replace('"ACME, Inc"', '"ACME Inc"') });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.data.validRows[0].fields.expectedDate, ''); // blank = unknown
});

// ------------------------------------------------------------------------------------------
// Validation: money digits, D01 consistency, D03 revised schedule, D06 status, D09, returns
// ------------------------------------------------------------------------------------------
test('M03: money is ≤ 15 digits of integer minor units; restricted + earmarked may not exceed the balance', async () => {
  const h = harness();
  const head = 'accountId,asOf,currency,balanceMinor,restrictedMinor,legalEntityId,earmarkedMinor,transferable,minimumBalanceMinor';
  const st = await h.ing.stageCsvUpload(maker, {
    batchId: 'c1', reportType: 'D01_CASH', asOf: SYNTHETIC_AS_OF,
    csvContent: `${head}\nB1,2026-12-14,INR,1234567890123456,0,LE,0,TRUE,\nB2,2026-12-14,INR,100,60,LE,50,TRUE,\nB3,2026-12-14,INR,100,0,LE,0,MAYBE,\nB4,2026-12-14,INR,100,0,LE,0,TRUE,10.5`,
  });
  assert.deepEqual(st.issues.map((i) => i.field), ['row:2.balanceMinor', 'row:3.restrictedMinor', 'row:4.transferable', 'row:5.minimumBalanceMinor']);
});

test('M03: D03 revised schedule needs both date and reference; D06 orderStatus; D09 rates; returns', async () => {
  const h = harness();
  const ap = 'invoiceId,supplierId,asOf,outstandingMinor,dueDate,expectedDate,currency,poId,invoiceAmountMinor,paidMinor,revisedPaymentDate,revisedScheduleRef';
  const r1 = await h.ing.stageCsvUpload(maker, { batchId: 'ap', reportType: 'D03_PAYABLES', asOf: SYNTHETIC_AS_OF, csvContent: `${ap}\nI1,S,2026-12-14,5,2026-12-01,,INR,,5,0,2027-01-05,\nI2,S,2026-12-14,5,,,INR,,5,0,,`});
  assert.deepEqual(r1.issues.map((i) => i.field), ['row:2.revisedScheduleRef']);

  const so = 'orderId,lineId,customerId,sku,locationId,pendingQty,unit,priceMinor,deliveryDate,collectionDate,orderStatus';
  const r2 = await h.ing.stageCsvUpload(maker, { batchId: 'so', reportType: 'D06_SALES_DEMAND', asOf: SYNTHETIC_AS_OF, csvContent: `${so}\nSO,1,C,RM,WH,1,EA,1,2026-12-20,2026-12-30,SHIPPED` });
  assert.deepEqual(r2.issues.map((i) => i.field), ['row:2.orderStatus']);

  const fx = 'baseCurrency,quoteCurrency,rate,rateDate,rateType,source,contractRef';
  const r3 = await h.ing.stageCsvUpload(maker, {
    batchId: 'fx', reportType: 'D09_FX_RATES', asOf: SYNTHETIC_AS_OF,
    csvContent: `${fx}\nUSD,INR,0,2026-12-11,MARKET,S,\nUSD,USD,1,2026-12-11,MARKET,S,\nUSD,INR,84.25,2026-12-11,MARKET,,\nUSD,INR,83.9,2026-12-01,CONTRACTED,S,\nUSD,INR,1e2,2026-12-11,MARKET,S,\nEUR,INR,90.1,2026-12-11,MARKET,S,\nEUR,INR,90.2,2026-12-11,MARKET,S2,`,
  });
  assert.deepEqual(r3.issues.map((i) => i.field), ['row:2.rate', 'row:3.quoteCurrency', 'row:4.source', 'row:5.contractRef', 'row:6.rate', 'row:8']); // duplicate pair/date/type

  const ret = await h.ing.stageManualReturns(maker, {
    batchId: 'ret', asOf: SYNTHETIC_AS_OF,
    rows: [
      { returnId: 'R1', orderId: 'SO-1', sku: 'RM-001', locationId: 'WH1', qty: '5', unit: 'EA', condition: 'RESALEABLE', returnDate: '2026-12-13', currency: 'INR', revenueReversalMinor: '7000000', refundMinor: '7000000', refundDate: '2026-12-20', originalUnitCostMinor: '1000000' },
      { returnId: 'R2', orderId: 'SO-1', sku: 'RM-001', locationId: 'WH1', qty: '0', unit: 'EA', condition: 'BROKEN', returnDate: '2026-12-13', currency: 'INR', revenueReversalMinor: '1', refundMinor: '1', refundDate: '2026-12-20', recoverableValueMinor: '5' },
    ],
  });
  assert.deepEqual(ret.issues.map((i) => i.field), ['row:3.qty', 'row:3.condition']);
});

// ------------------------------------------------------------------------------------------
// Publication: independent checker, explicit partial acceptance, supersession, history
// ------------------------------------------------------------------------------------------
test('M03: quarantined rows block publication unless the checker explicitly accepts partial coverage with a reason', async () => {
  const h = harness();
  const csv = `${SYNTHETIC_CSV_D04_STOCK}\nRM-002,WH1,2026-12-14,-5,EA,1,INR,0,1`;
  const st = await h.ing.stageCsvUpload(maker, { batchId: 'p1', reportType: 'D04_STOCK', asOf: SYNTHETIC_AS_OF, csvContent: csv });
  assert.equal(st.code, 'VALIDATION_ERROR');
  assert.equal((await h.ing.publishBatch(checker, 'p1', 1)).code, 'VALIDATION_ERROR');
  assert.equal((await h.ing.publishBatch(checker, 'p1', 1, { acceptPartial: { reason: '  ' } })).code, 'VALIDATION_ERROR');
  assert.equal((await h.ing.publishBatch({ ...maker, roles: ['MAKER', 'CHECKER'] }, 'p1', 1, { acceptPartial: { reason: 'r' } })).code, 'FORBIDDEN');
  const pub = await h.ing.publishBatch(checker, 'p1', 1, { acceptPartial: { reason: 'RM-002 count disputed; RM-001 verified' } });
  assert.equal(pub.ok, true, JSON.stringify(pub));
  assert.deepEqual([pub.data.partialAcceptance.validRowCount, pub.data.partialAcceptance.quarantinedRowCount, pub.data.partialAcceptance.acceptedBy], [1, 1, 'u-checker']);
  const snap = await h.twin.publishSnapshot(checker, { snapshotId: 's1', asOf: SYNTHETIC_AS_OF });
  assert.deepEqual(snap.data.coverage.partialReportTypes, ['D04_STOCK']);
  assert.equal(snap.data.coverage.isComplete, false);
  assert.ok(snap.data.dataQualityFlags.some((f) => f.code === 'PARTIAL_BATCH'));
  // a clean batch cannot be "accepted as partial"
  await h.ing.stageCsvUpload(maker, { batchId: 'p2', reportType: 'D07_BUDGET', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D07_BUDGET });
  assert.equal((await h.ing.publishBatch(checker, 'p2', 1, { acceptPartial: { reason: 'x' } })).code, 'VALIDATION_ERROR');
});

test('M03: publishing supersedes the current batch of the same type and source; historical snapshots use the batch current at their date', async () => {
  const h = harness();
  const cash = (bal) => `accountId,asOf,currency,balanceMinor,restrictedMinor\nBANK1,2026-12-10,INR,${bal},0`;
  await stagePublish(h, 'c-10', 'D01_CASH', cash(100), { asOf: '2026-12-10' });
  await stagePublish(h, 'c-14', 'D01_CASH', cash(200), { asOf: '2026-12-14' });
  assert.equal((await h.batches.get(T, 'c-10')).status, 'SUPERSEDED');
  assert.equal((await h.batches.get(T, 'c-10')).supersededBy, 'c-14');
  assert.equal((await h.ing.publishBatch(checker, 'c-10', 3)).code, 'CONFLICT'); // superseded is immutable
  const s12 = await h.twin.publishSnapshot(checker, { snapshotId: 's12', asOf: '2026-12-12' });
  const s14 = await h.twin.publishSnapshot(checker, { snapshotId: 's14', asOf: '2026-12-14' });
  assert.deepEqual([s12.data.positions[0].actualMinor, s14.data.positions[0].actualMinor], [100, 200]);
  assert.deepEqual([s12.data.sourceBatchIds, s14.data.sourceBatchIds], [['c-10'], ['c-14']]);
  // a different source of the same type is independent
  await stagePublish(h, 'c-other', 'D01_CASH', cash(300).replace('BANK1', 'BANK2'), { sourceId: 'BANK-FEED-2' });
  const s = await h.twin.publishSnapshot(checker, { snapshotId: 's-both', asOf: '2026-12-14' });
  assert.deepEqual(s.data.positions.map((p) => p.actualMinor).sort(), [200, 300]);
  assert.equal((await h.batches.get(T, 'c-14')).status, 'PUBLISHED');
  // history is append-only and complete
  const hist = await h.ing.getBatchHistory(checker, 'c-10');
  assert.deepEqual(hist.data.map((e) => e.event), ['STAGED', 'PUBLISHED', 'SUPERSEDED']);
  assert.deepEqual(hist.data.map((e) => e.byActorId), ['u-maker', 'u-checker', 'u-checker']);
});

test('M03: duplicate content is a no-op (marker read by key); concurrent publications of one batch: exactly one wins', async () => {
  const h = harness();
  await h.ing.stageCsvUpload(maker, { batchId: 'd1', reportType: 'D02_RECEIVABLES', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D02_RECEIVABLES });
  const dup = await h.ing.stageCsvUpload(maker, { batchId: 'd2', reportType: 'D02_RECEIVABLES', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D02_RECEIVABLES });
  assert.deepEqual([dup.ok, dup.data.isNoOpDuplicate, dup.data.duplicateOfBatchId], [true, true, 'd1']);
  assert.equal(await h.batches.get(T, 'd2'), null);
  // the same content from a different designated source is a different batch
  assert.equal((await h.ing.stageCsvUpload(maker, { batchId: 'd3', reportType: 'D02_RECEIVABLES', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D02_RECEIVABLES, sourceId: 'AR-2' })).data.isNoOpDuplicate, undefined);
  const checker2 = { ...checker, actorAccountId: 'u-checker2' };
  const [a, b] = await Promise.all([h.ing.publishBatch(checker, 'd1', 1), h.ing.publishBatch(checker2, 'd1', 1)]);
  assert.equal([a, b].filter((r) => r.ok).length, 1);
  assert.equal((await h.ing.publishedIndex(T)).filter((e) => e.batchId === 'd1').length, 1);
  // idempotent publish replay with the same key
  await h.ing.stageCsvUpload(maker, { batchId: 'd4', reportType: 'D07_BUDGET', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D07_BUDGET });
  const p1 = await h.ing.publishBatch(checker, 'd4', 1, {}, 'idem-pub-1');
  const p2 = await h.ing.publishBatch(checker, 'd4', 1, {}, 'idem-pub-1');
  assert.deepEqual(p2, p1);
  assert.equal((await h.ing.publishBatch(checker, 'd4', 1, { acceptPartial: { reason: 'x' } }, 'idem-pub-1')).code, 'CONFLICT');
});

test('M03: tenants are isolated; unknown or unauthorised callers are refused', async () => {
  const h = harness();
  await stagePublish(h, 'iso', 'D07_BUDGET', SYNTHETIC_CSV_D07_BUDGET);
  const other = { tenantId: 't-other', actorAccountId: 'u-x', roles: ['CHECKER'] };
  assert.equal((await h.ing.getBatch(other, 'iso')).code, 'NOT_FOUND');
  assert.deepEqual((await h.ing.listPublishedBatches(other)).data, []);
  assert.equal((await h.ing.stageCsvUpload(undefined, { batchId: 'x', reportType: 'D07_BUDGET', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D07_BUDGET })).code, 'UNAUTHORIZED');
  assert.equal((await h.ing.stageCsvUpload(checker, { batchId: 'x', reportType: 'D07_BUDGET', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D07_BUDGET })).code, 'FORBIDDEN');
});

// ------------------------------------------------------------------------------------------
// M02 v2: timing, pooling attributes, BUG-11, layers, per-source D05, FX, returns
// ------------------------------------------------------------------------------------------
test('Swetha A/B timing: expected date first, due date as a flagged assumption, revised schedule for payables, none = unknown', () => {
  const D = '2026-12-14';
  assert.deepEqual(classifyTiming(D, { dueDate: '2026-12-20', expectedDate: '2026-12-22' }), { date: '2026-12-22', basis: 'EXPECTED_DATE', assumption: false, overdue: false, expectedAfterDue: true });
  assert.deepEqual(classifyTiming(D, { dueDate: '2026-12-20', expectedDate: '' }), { date: '2026-12-20', basis: 'DUE_DATE', assumption: true, overdue: false, expectedAfterDue: false });
  assert.deepEqual(classifyTiming(D, { dueDate: '', expectedDate: '' }), { basis: 'UNKNOWN', assumption: false, overdue: false, expectedAfterDue: false });
  assert.deepEqual(classifyTiming(D, { dueDate: '2026-12-01', expectedDate: '', revisedPaymentDate: '2027-01-05' }), { date: '2027-01-05', basis: 'REVISED_SCHEDULE', assumption: false, overdue: false, expectedAfterDue: false });
  assert.equal(classifyTiming(D, { dueDate: '2026-12-01', expectedDate: '' }).overdue, true);
});

test('M02 v2: full synthetic dataset — layers separate, BUG-11 budget fields, pooling attributes, flags, provenance', async () => {
  const h = harness();
  await stagePublish(h, 'b1', 'D01_CASH', SYNTHETIC_CSV_D01_CASH);
  await stagePublish(h, 'b2', 'D02_RECEIVABLES', SYNTHETIC_CSV_D02_RECEIVABLES);
  await stagePublish(h, 'b3', 'D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES_WITH_PO);
  await stagePublish(h, 'b4', 'D04_STOCK', SYNTHETIC_CSV_D04_STOCK);
  await stagePublish(h, 'b5', 'D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO, { sourceId: SYNTHETIC_D05_SOURCE_ID });
  await stagePublish(h, 'b6', 'D06_SALES_DEMAND', SYNTHETIC_CSV_D06_SALES_DEMAND, { sourceId: SYNTHETIC_D06_SOURCE_ID });
  await stagePublish(h, 'b7', 'D07_BUDGET', SYNTHETIC_CSV_D07_BUDGET);
  await stagePublish(h, 'b9', 'D09_FX_RATES', SYNTHETIC_CSV_D09_FX_RATES);
  const snap = (await h.twin.publishSnapshot(checker, { snapshotId: 'full-1', asOf: SYNTHETIC_AS_OF })).data;
  assert.equal(snap.schemaVersion, 2);
  assert.equal(snap.coverage.isComplete, true);
  const by = (k) => snap.positions.find((p) => p.resourceKey === k);
  // layers
  assert.deepEqual([by('CASH:BANK1').layer, by('AR:INV-C1').layer, by('AP:INV-S1').layer, by('PO:PO-1:1').layer, by('DEMAND:SO-1:1').layer], ['ACTUAL', 'FORECAST', 'COMMITMENT', 'COMMITMENT', 'FORECAST']);
  assert.ok(snap.positions.every((p) => p.reservedMinor === undefined)); // reservations live in M16, never "0" here
  // BUG-11: actualMinor is actual spend, free budget is its own field
  const bud = by('BUDGET:B1:PROC');
  assert.deepEqual([bud.budgetLimitMinor, bud.actualMinor, bud.committedMinor, bud.budgetFreeMinor], [500000000, 100000000, 0, 400000000]);
  // pooling attributes (Swetha C)
  assert.deepEqual([by('CASH:BANK1').legalEntityId, by('CASH:BANK1').transferable, by('CASH:BANK1').earmarkedMinor, by('CASH:BANK1').minimumBalanceMinor], ['LE-DEMO', true, 0, undefined]);
  // timing: INV-S2 has no expected date -> due date assumption flagged
  assert.equal(by('AP:INV-S2').timing.basis, 'DUE_DATE');
  assert.ok(snap.dataQualityFlags.some((f) => f.code === 'AP_DUE_DATE_ASSUMED' && f.resourceKey === 'AP:INV-S2'));
  // D05 meaning not configured for DEMO-PO yet: PO-1 has an invoice, so the uninvoiced part is unknown
  assert.ok(snap.dataQualityFlags.some((f) => f.code === 'D05_INTERPRETATION_NOT_CONFIGURED'));
  const line = snap.poReconciliation.lines.find((l) => l.poId === 'PO-1');
  assert.deepEqual([line.basis, line.uninvoicedMinor, line.claimMinor], ['UNCONFIRMED', null, null]);
  // FX rates kept as exact decimal strings with provenance
  assert.deepEqual(snap.fxRates.map((r) => [r.baseCurrency, r.quoteCurrency, r.rate, r.rateType]), [['USD', 'INR', '84.25', 'MARKET'], ['USD', 'INR', '83.9', 'CONTRACTED']]);
  assert.match(snap.fxRates[0].sourceRowRef, /^b9:2$/);
  // provenance on every position
  assert.ok(snap.positions.every((p) => /^b\d:\d+$/.test(p.sourceRowRef)));
  assert.deepEqual(snap.sourceBatches.find((b) => b.batchId === 'b5').sourceId, 'DEMO-PO');
});

test('Swetha J: once the D05 meaning is approved for the source, PO-1 commitment is the stated remainder — never netted twice', async () => {
  const h = harness();
  await approveSetting(h, 'd05.outstandingMeaning', { kind: 'ENUM', value: 'REMAINING_UNINVOICED_COMMITMENT' }, { sourceId: SYNTHETIC_D05_SOURCE_ID });
  await stagePublish(h, 'b3', 'D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES_WITH_PO);
  await stagePublish(h, 'b5', 'D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO, { sourceId: SYNTHETIC_D05_SOURCE_ID });
  const snap = (await h.twin.publishSnapshot(checker, { snapshotId: 'j1', asOf: SYNTHETIC_AS_OF })).data;
  const line = snap.poReconciliation.lines.find((l) => l.poId === 'PO-1');
  // PO 8L (original), invoiced 3L (INV-S2, unpaid), remaining uninvoiced 5L: claim = 3L payable + 5L = 8L
  assert.deepEqual(
    [line.basis, line.poAmountMinor, line.originalPoValueMinor, line.sourceInvoicedToDateMinor, line.invoicedMinor, line.uninvoicedMinor, line.payableMinor, line.claimMinor, line.overInvoicedMinor],
    ['REMAINING_UNINVOICED', 80000000, 80000000, 30000000, 30000000, 50000000, 30000000, 80000000, 0],
  );
  assert.deepEqual(snap.d05Interpretations.map((d) => [d.sourceId, d.value]), [['DEMO-PO', 'REMAINING_UNINVOICED_COMMITMENT']]);
  assert.equal(snap.dataQualityFlags.some((f) => f.code === 'D05_INTERPRETATION_NOT_CONFIGURED'), false);
  assert.equal(snap.poReconciliation.exceptions.filter((e) => e.poId === 'PO-1').length, 0);
});

test('Swetha J reconciliation: over-invoicing against the amended value; mismatched invoiced-to-date and balance are raised, not netted', () => {
  const inv = (id, amt, paid = 0) => ({ invoiceId: id, poId: 'PO-9', supplierId: 'S', invoiceAmountMinor: amt, paidMinor: paid, outstandingMinor: amt - paid, currency: 'INR', sourceRef: id });
  const r = reconcilePurchaseOrders(
    [{ poId: 'PO-9', amountMinor: 100, valueConfirmed: false, basis: 'REMAINING_UNINVOICED', originalPoValueMinor: 1000, amendedPoValueMinor: 900, invoicedToDateMinor: 800, currency: 'INR', sourceRefs: ['d05'] }],
    [inv('I1', 600, 600), inv('I2', 400)],
  );
  const l = r.lines[0];
  assert.deepEqual([l.poAmountMinor, l.invoicedMinor, l.uninvoicedMinor, l.payableMinor, l.claimMinor, l.overInvoicedMinor], [900, 1000, 100, 400, 500, 100]);
  assert.deepEqual(r.exceptions.map((e) => e.kind).sort(), ['INVOICED_TO_DATE_MISMATCH', 'OVER_INVOICED']);
  // stated balance inconsistent with value − invoiced-to-date
  const r2 = reconcilePurchaseOrders([{ poId: 'PO-8', amountMinor: 300, valueConfirmed: false, basis: 'REMAINING_UNINVOICED', originalPoValueMinor: 1000, invoicedToDateMinor: 800, currency: 'INR', sourceRefs: ['d05'] }], []);
  assert.deepEqual(r2.exceptions.map((e) => e.kind), ['PO_BALANCE_MISMATCH']);
  assert.equal(r2.lines[0].uninvoicedMinor, 300); // the stated remainder is still used (conservative), with the exception raised
  // TOTAL_PO_VALUE behaves as a confirmed PO value
  const r3 = reconcilePurchaseOrders([{ poId: 'PO-7', amountMinor: 1000, valueConfirmed: false, basis: 'PO_VALUE', currency: 'INR', sourceRefs: ['d05'] }], [{ ...inv('I3', 400), poId: 'PO-7' }]);
  assert.deepEqual([r3.lines[0].uninvoicedMinor, r3.lines[0].claimMinor], [600, 1000]);
});

test('M02 v2: cancelled/fulfilled orders are not demand; returns keep condition and cost, missing cost is flagged', async () => {
  const h = harness();
  const so = 'orderId,lineId,customerId,sku,locationId,pendingQty,unit,priceMinor,deliveryDate,collectionDate,confirmationStatus,orderStatus';
  await stagePublish(h, 'd6', 'D06_SALES_DEMAND', `${so}\nSO-1,1,C,RM-001,WH1,10,EA,1,2026-12-20,2026-12-30,CONFIRMED,OPEN\nSO-2,1,C,RM-001,WH1,10,EA,1,2026-12-20,2026-12-30,CONFIRMED,CANCELLED\nSO-3,1,C,RM-001,WH1,10,EA,1,2026-12-20,2026-12-30,CONFIRMED,FULFILLED\nSO-4,1,C,RM-001,WH1,10,EA,1,2026-12-20,2026-12-30,CONFIRMED,`);
  const st = await h.ing.stageManualReturns(maker, {
    batchId: 'ret', asOf: SYNTHETIC_AS_OF,
    rows: [
      { returnId: 'R1', orderId: 'SO-1', sku: 'RM-001', locationId: 'WH1', qty: '5', unit: 'EA', condition: 'RESALEABLE', returnDate: '2026-12-13', currency: 'INR', revenueReversalMinor: '7000000', refundMinor: '7000000', refundDate: '2026-12-20', originalUnitCostMinor: '1000000' },
      { returnId: 'R2', orderId: 'SO-1', sku: 'RM-001', locationId: 'WH1', qty: '2', unit: 'EA', condition: 'NON_RESALEABLE', returnDate: '2026-12-13', currency: 'INR', revenueReversalMinor: '2800000', refundMinor: '2800000', refundDate: '2026-12-20', recoverableValueMinor: '100000' },
    ],
  });
  assert.equal(st.ok, true, JSON.stringify(st));
  assert.equal((await h.ing.publishBatch(maker, 'ret', 1)).code, 'FORBIDDEN'); // maker cannot publish
  assert.equal((await h.ing.publishBatch(checker, 'ret', 1)).ok, true);
  const snap = (await h.twin.publishSnapshot(checker, { snapshotId: 'r1', asOf: SYNTHETIC_AS_OF })).data;
  assert.deepEqual(snap.positions.filter((p) => p.kind === 'DEMAND').map((p) => p.orderId), ['SO-1', 'SO-4']);
  assert.equal(snap.dataQualityFlags.filter((f) => f.code === 'DEMAND_EXCLUDED_STATUS').length, 2);
  const r1 = snap.positions.find((p) => p.resourceKey === 'RETURN:R1');
  const r2 = snap.positions.find((p) => p.resourceKey === 'RETURN:R2');
  assert.deepEqual([r1.returnCondition, r1.originalUnitCostMinor, r1.refundMinor], ['RESALEABLE', 1000000, 7000000]);
  assert.deepEqual([r2.returnCondition, r2.originalUnitCostMinor, r2.recoverableValueMinor], ['NON_RESALEABLE', undefined, 100000]);
  assert.ok(snap.dataQualityFlags.some((f) => f.code === 'RETURN_ORIGINAL_COST_MISSING' && f.resourceKey === 'RETURN:R2'));
});

test('M02 v2: freshness threshold marks stale report types (when configured); unconfigured is reported', async () => {
  const h = harness();
  await stagePublish(h, 'old', 'D07_BUDGET', SYNTHETIC_CSV_D07_BUDGET, { asOf: '2026-11-01' });
  const s1 = (await h.twin.publishSnapshot(checker, { snapshotId: 'f1', asOf: SYNTHETIC_AS_OF })).data;
  assert.deepEqual([s1.coverage.freshnessConfigured, s1.coverage.staleReportTypes], [false, []]);
  assert.ok(s1.dataQualityFlags.some((f) => f.code === 'FRESHNESS_NOT_CONFIGURED'));
  await approveSetting(h, 'data.freshnessThreshold', { kind: 'DURATION', duration: { amount: 14, unit: 'DAYS' } }, undefined);
  const s2 = (await h.twin.publishSnapshot(checker, { snapshotId: 'f2', asOf: SYNTHETIC_AS_OF })).data;
  assert.deepEqual([s2.coverage.freshnessConfigured, s2.coverage.staleReportTypes], [true, ['D07_BUDGET']]);
  assert.equal(s2.coverage.isComplete, false);
  // snapshots are immutable
  assert.equal((await h.twin.publishSnapshot(checker, { snapshotId: 'f2', asOf: SYNTHETIC_AS_OF })).code, 'CONFLICT');
});
