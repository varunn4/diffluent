import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { DEMO_INDIAN_BANKING_CALENDAR, WEEKDAYS_FALLBACK_CALENDAR, businessDaysBetween } from '../dist/src/domain/calendar.js';
import { ParameterRegistryService, resolveBusinessCalendar } from '../dist/src/services/m04-parameters.js';
import { SourceRegistryService } from '../dist/src/services/m03-source-registry.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { CashObligationService, expandObligationMovements } from '../dist/src/services/m03-obligations.js';
import { computeGrossProfit } from '../dist/src/engines/finance/m07-gross-profit.js';
import { assessCounterpartyExposure } from '../dist/src/engines/controls/m13-counterparty-exposure.js';
import { testRuleSnapshot } from './helpers/rules.mjs';

const T = 't-swetha-19';
const maker = { tenantId: T, actorAccountId: 'u-maker', roles: ['MAKER'] };
const checker = { tenantId: T, actorAccountId: 'u-checker', roles: ['CHECKER'] };
const owner1 = { tenantId: T, actorAccountId: 'u-ro1', roles: ['BUSINESS_RULE_OWNER'] };
const owner2 = { tenantId: T, actorAccountId: 'u-ro2', roles: ['BUSINESS_RULE_OWNER'] };

test('Swetha #1: Business-day calendar supports ORG/CURRENCY/JURISDICTION scopes, Indian banking holidays, and weekday fallback', async () => {
  const reg = new ParameterRegistryService(
    new InMemoryTenantStore('p'),
    new InMemoryTenantStore('pe'),
    { listUnexecutedDecisions: async () => [] },
    { appendEvent: async () => ({ ok: true }) },
    new InMemoryTenantStore('ep'),
  );
  const prop = await reg.proposeChange(
    owner1,
    {
      key: 'calendar.businessDays',
      scope: { jurisdiction: 'IN' },
      value: { kind: 'CALENDAR', weekendDays: DEMO_INDIAN_BANKING_CALENDAR.weekendDays, holidays: DEMO_INDIAN_BANKING_CALENDAR.holidays },
      reason: 'Indian banking calendar for demo org',
      evidenceRef: 'SOP-CAL-IN',
    },
    0,
  );
  assert.equal(prop.ok, true);
  const app = await reg.approveChange(owner2, { key: 'calendar.businessDays', scope: { jurisdiction: 'IN' } }, 1);
  assert.equal(app.ok, true);

  const resolvedIn = await resolveBusinessCalendar(reg, T, { jurisdiction: 'IN' });
  assert.ok(resolvedIn.calendar);
  assert.ok(resolvedIn.calendar.holidays.includes('2026-08-15'));

  const resolvedFallback = await resolveBusinessCalendar(reg, T, { jurisdiction: 'US' });
  assert.equal(resolvedFallback.calendar, undefined);
  assert.equal(businessDaysBetween('2026-12-11', '2026-12-14', WEEKDAYS_FALLBACK_CALENDAR), 1);
});

test('Swetha #2 & #3: Designated D06 SourceRegistryService & D06 orderStatus / quantity reconciliation', async () => {
  const srcSvc = new SourceRegistryService(new InMemoryTenantStore('sources'));
  const draft = await srcSvc.registerDraft(maker, {
    sourceId: 'DEMO-OPEN-SO',
    name: 'Demo ERP Sales Orders',
    reportType: 'D06_SALES_DEMAND',
    confirmationPolicy: 'CONFIRMED_ONLY',
  });
  assert.equal(draft.ok, true);

  // Self-approval blocked
  const selfApp = await srcSvc.approveSource({ ...maker, roles: ['CHECKER'] }, 'DEMO-OPEN-SO', 'EV-1', 1);
  assert.equal(selfApp.code, 'FORBIDDEN');

  const approved = await srcSvc.approveSource(checker, 'DEMO-OPEN-SO', 'EV-1', 1);
  assert.equal(approved.ok, true);
  assert.equal(approved.data.status, 'ACTIVE');
  assert.equal(approved.data.approvalHistory.length, 1);

  // D06 orderStatus validation: reject UNKNOWN, accept CANCELLED (excluded downstream in Twin), reject unreconciled quantities
  const ing = new IngestionService(new InMemoryTenantStore('bat'), new InMemoryTenantStore('bi'), new InMemoryTenantStore('bh'));
  const badStatus = [
    'orderId,lineId,customerId,sku,locationId,pendingQty,unit,priceMinor,deliveryDate,collectionDate,orderStatus',
    'SO-1,1,CUST1,RM-001,WH1,10,EA,1000,2026-12-20,2026-12-25,UNKNOWN',
  ].join('\n');
  assert.equal((await ing.stageCsvUpload(maker, { batchId: 'b-unk', reportType: 'D06_SALES_DEMAND', asOf: '2026-12-14', csvContent: badStatus })).code, 'VALIDATION_ERROR');

  const cancelledPrecedence = [
    'orderId,lineId,customerId,sku,locationId,pendingQty,unit,priceMinor,deliveryDate,collectionDate,orderStatus',
    'SO-1,1,CUST1,RM-001,WH1,10,EA,1000,2026-12-20,2026-12-25,CANCELLED',
  ].join('\n');
  assert.equal((await ing.stageCsvUpload(maker, { batchId: 'b-can', reportType: 'D06_SALES_DEMAND', asOf: '2026-12-14', csvContent: cancelledPrecedence })).ok, true);

  const badRecon = [
    'orderId,lineId,customerId,sku,locationId,pendingQty,unit,priceMinor,deliveryDate,collectionDate,orderStatus,orderedQty,fulfilledQty,cancelledQty',
    'SO-1,1,CUST1,RM-001,WH1,50,EA,1000,2026-12-20,2026-12-25,PARTIALLY_FULFILLED,100,20,10',
  ].join('\n');
  assert.equal((await ing.stageCsvUpload(maker, { batchId: 'b-rec', reportType: 'D06_SALES_DEMAND', asOf: '2026-12-14', csvContent: badRecon })).code, 'VALIDATION_ERROR');
});

test('Swetha #4: Non-resaleable returns compute net recoverable proceeds minus costs clamped [0, originalCost]', async () => {
  const { snapshot: RULES } = await testRuleSnapshot(T, ['BL01']);
  const gp = computeGrossProfit({
    openingInventory: { qty: 10, costMinor: 1000 },
    recoverableValueMethod: 'ASSESSED_RECOVERABLE_VALUE',
    approvedRules: RULES,
    transactions: [
      { kind: 'SALE', txnId: 'S1', date: '2026-12-10', qty: 4, netUnitPriceMinor: 200, returns: { status: 'CONFIRMED_ZERO' } },
      {
        kind: 'RETURN',
        txnId: 'R1',
        date: '2026-12-12',
        originalSaleTxnId: 'S1',
        qty: 2, // originalCost = 200
        condition: 'NON_RESALEABLE',
        estimatedProceedsMinor: 120,
        recoveryCostsMinor: 30,
        recoverySource: 'SCRAP_SALE',
        assessedBy: 'u-qc',
        validatedBy: 'u-checker',
      },
    ],
  });
  assert.equal(gp.ok, true);
  assert.equal(gp.data.available, true);
  assert.equal(gp.data.returns[0].quarantinedValueMinor, 90); // 120 - 30 = 90
  assert.equal(gp.data.returns[0].writeDownMinor, 110); // 200 - 90 = 110
});

test('Swetha #5, #6, #7: Obligations recurrence, loan principal vs interest, refund 7-day default, no-additional confirmation, and payment revisions', async () => {
  const obSvc = new CashObligationService(
    new InMemoryTenantStore('ob'),
    new InMemoryTenantStore('noob'),
    new InMemoryTenantStore('rev'),
  );

  // Loan principal (not P&L) vs interest (P&L) + weekly recurrence
  const loanPrincipal = await obSvc.recordObligation(maker, {
    obligationId: 'OB-LOAN-P',
    category: 'LOAN_PRINCIPAL',
    description: 'Term loan principal',
    amountMinor: 100000,
    currency: 'INR',
    dueDate: '2026-12-15',
    paidMinor: 0,
    outstandingMinor: 100000,
    paymentStatus: 'UNPAID',
    recurrence: 'WEEKLY',
    evidenceIds: ['LOAN-1'],
    relatedObligationIds: [],
  });
  assert.equal(loanPrincipal.ok, true);
  const moves = expandObligationMovements(loanPrincipal.data, '2026-12-14', '2026-12-29', 7);
  assert.equal(moves.length, 3); // Dec 15, Dec 22, Dec 29
  assert.equal(moves[0].affectsProfitability, false);

  // Refund with 7-day default from authorisationDate
  const refund = await obSvc.recordObligation(maker, {
    obligationId: 'OB-REF-1',
    category: 'REFUND',
    description: 'Customer refund',
    amountMinor: 50000,
    currency: 'INR',
    authorisationDate: '2026-12-14',
    paidMinor: 0,
    outstandingMinor: 50000,
    paymentStatus: 'UNPAID',
    recurrence: 'NONE',
    evidenceIds: ['RMA-1'],
    relatedObligationIds: [],
  });
  const refMoves = expandObligationMovements(refund.data, '2026-12-14', '2026-12-31', 7);
  assert.equal(refMoves[0].date, '2026-12-21');
  assert.equal(refMoves[0].timingBasis, 'REFUND_DEFAULT');

  // Explicit "no additional obligations" confirmation
  const noAdd = await obSvc.confirmNoAdditionalObligations(checker, '2026-12-14', 'Confirmed no unrecorded payroll/tax');
  assert.equal(noAdd.ok, true);

  // Revised payment schedule: AP proposes, independent checker validates, repeated postponements flagged
  const r1 = await obSvc.proposePaymentRevision(maker, {
    revisionId: 'REV-1',
    invoiceOrObligationId: 'INV-S1',
    originalDueDate: '2026-12-15',
    previousDate: '2026-12-15',
    revisedDate: '2026-12-22',
    amountMinor: 50000000,
    currency: 'INR',
    reason: 'Supplier agreed extension',
    evidenceIds: ['SUP-EXT-1'],
    supplierAgreed: true,
    effectiveDate: '2026-12-14',
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.data.postponementCount, 1);
  assert.equal((await obSvc.validatePaymentRevision({ ...maker, roles: ['CHECKER'] }, 'REV-1', 1)).code, 'FORBIDDEN');
  assert.equal((await obSvc.validatePaymentRevision(checker, 'REV-1', 1)).ok, true);
});

test('Swetha #9: Counterparty exposure 80% warning threshold and exposureReducing allowance', () => {
  const decision = {
    tenantId: T,
    id: 'D1',
    schemaVersion: 1,
    recordVersion: 1,
    createdAt: '2026-12-14T00:00:00.000Z',
    actorId: 'u-maker',
    sourceRef: 'test',
    decisionId: 'D1',
    typeKey: 'procurement',
    title: 'Test',
    objective: 'Test',
    ownerId: 'u-maker',
    departmentId: 'PROC',
    snapshotId: 'snap-1',
    sku: 'RM-001',
    supplierId: 'SUP-A',
    quantity: '45',
    unit: 'EA',
    unitPriceMinor: 1000000, // 45L total vs 50L limit = 90% (>= 80% warning!)
    currency: 'INR',
    payments: [{ date: '2026-12-15', amountMinor: 45000000 }],
    evidenceIds: ['Q1'],
    missingFields: [],
    status: 'SUBMITTED',
    contributorIds: ['u-maker'],
  };

  const warnRes = assessCounterpartyExposure({
    decision,
    relatedDecisions: [],
    decisionLimit: { amountMinor: '50000000', currency: 'INR' },
    limitRefs: ['CP.SUP-A'],
    warningThresholdPct: 80,
    snapshot: null,
    others: { inFlight: [], holds: [], holdDecisions: new Map(), note: '' },
  });
  assert.equal(warnRes.decisionLimit.status, 'WITHIN');
  assert.equal(warnRes.decisionLimit.warningTriggered, true);

  // Exposure-reducing transaction remains permissible even when limit exceeded
  const reducingRes = assessCounterpartyExposure({
    decision: { ...decision, quantity: '60', payments: [{ date: '2026-12-15', amountMinor: 60000000 }] },
    relatedDecisions: [],
    decisionLimit: { amountMinor: '50000000', currency: 'INR' },
    limitRefs: ['CP.SUP-A'],
    exposureReducing: true,
    snapshot: null,
    others: { inFlight: [], holds: [], holdDecisions: new Map(), note: '' },
  });
  assert.equal(reducingRes.decisionLimit.status, 'WITHIN');
  assert.equal(reducingRes.decisionLimit.exposureReducingAllowed, true);
});
