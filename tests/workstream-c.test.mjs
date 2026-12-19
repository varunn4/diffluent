// Workstream C — cash foundation: FX (Swetha D), pooling (C), timing (A, B), PO commitments (J),
// refunds (H), holds once, daily two-path projection, buffer test, feasibility (F).
// L = INR lakh = 10,000,000 paise. Buffers, holds and decisions here are TEST FIXTURES.
import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { BusinessTwinService } from '../dist/src/services/m02-business-twin.js';
import { projectCash } from '../dist/src/services/m02-cash-projection.js';
import { convertMinor, parseDecimal, selectRate } from '../dist/src/engines/finance/fx.js';
import { ParameterRegistryService, resolveCashBuffer, twinSettingsReader } from '../dist/src/services/m04-parameters.js';
import { DecisionPassportService } from '../dist/src/services/m23-passport.js';
import {
  SYNTHETIC_AS_OF, SYNTHETIC_CSV_D01_CASH, SYNTHETIC_CSV_D02_RECEIVABLES, SYNTHETIC_CSV_D03_PAYABLES, SYNTHETIC_CSV_D03_PAYABLES_WITH_PO, SYNTHETIC_CSV_D04_STOCK,
  SYNTHETIC_CSV_D05_OPEN_PO, SYNTHETIC_CSV_D05_OPEN_PO_EMPTY, SYNTHETIC_CSV_D06_SALES_DEMAND, SYNTHETIC_CSV_D07_BUDGET, SYNTHETIC_CSV_D09_FX_RATES, SYNTHETIC_D05_SOURCE_ID,
} from '../dist/fixtures/day1-inr-paise.js';

const L = 10_000_000;
const T = 't-c';
const maker = { tenantId: T, actorAccountId: 'u-maker', roles: ['MAKER'] };
const checker = { tenantId: T, actorAccountId: 'u-checker', roles: ['CHECKER'] };
const ro1 = { tenantId: T, actorAccountId: 'u-ro1', roles: ['BUSINESS_RULE_OWNER'] };
const ro2 = { tenantId: T, actorAccountId: 'u-ro2', roles: ['BUSINESS_RULE_OWNER'] };
const BUFFER_15L = { amountMinor: String(15 * L), currency: 'INR' }; // TEST FIXTURE (V0.3 acceptance fixture value)
const FX3 = { maxAgeBusinessDays: 3 };

async function snapshotFrom(files, { d05Meaning, asOf = SYNTHETIC_AS_OF } = {}) {
  const ing = new IngestionService(new InMemoryTenantStore('b'), new InMemoryTenantStore('bi'), new InMemoryTenantStore('bh'));
  const params = new ParameterRegistryService(new InMemoryTenantStore('p'), new InMemoryTenantStore('ph'), { listUnexecutedDecisions: async () => [] }, new DecisionPassportService(new InMemoryTenantStore('pp')), new InMemoryTenantStore('pe'));
  if (d05Meaning) {
    const p = await params.proposeChange(ro1, { key: 'd05.outstandingMeaning', value: { kind: 'ENUM', value: d05Meaning }, scope: { sourceId: SYNTHETIC_D05_SOURCE_ID }, reason: 'TEST', evidenceRef: 'TEST' }, 0);
    await params.approveChange(ro2, { key: 'd05.outstandingMeaning', scope: { sourceId: SYNTHETIC_D05_SOURCE_ID } }, p.data.recordVersion);
  }
  const twin = new BusinessTwinService(new InMemoryTenantStore('s'), ing, twinSettingsReader(() => params));
  let i = 0;
  for (const [type, csv, sourceId] of files) {
    const id = `b${++i}`;
    const st = await ing.stageCsvUpload(maker, { batchId: id, reportType: type, asOf, csvContent: csv, ...(sourceId ? { sourceId } : {}) });
    assert.equal(st.ok, true, JSON.stringify(st));
    assert.equal((await ing.publishBatch(checker, id, 1)).ok, true);
  }
  const s = await twin.publishSnapshot(checker, { snapshotId: 'snap', asOf });
  assert.equal(s.ok, true, JSON.stringify(s));
  return s.data;
}

const DAY1 = [
  ['D01_CASH', SYNTHETIC_CSV_D01_CASH],
  ['D02_RECEIVABLES', SYNTHETIC_CSV_D02_RECEIVABLES],
  ['D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES],
  ['D04_STOCK', SYNTHETIC_CSV_D04_STOCK],
  ['D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO_EMPTY, SYNTHETIC_D05_SOURCE_ID],
  ['D06_SALES_DEMAND', SYNTHETIC_CSV_D06_SALES_DEMAND],
  ['D07_BUDGET', SYNTHETIC_CSV_D07_BUDGET],
];
const holdsAB = [
  { decisionId: 'A', reservationId: 'rA', resourceKey: 'CASH:BANK1', heldUnboundMinor: 18 * L, convertedBoundMinor: 0, requiredDate: '2026-12-15' },
  { decisionId: 'B', reservationId: 'rB', resourceKey: 'CASH:BANK1', heldUnboundMinor: 12 * L, convertedBoundMinor: 0, requiredDate: '2026-12-15' },
];
const proposalC = (date, amount) => ({ decisionId: 'C', currency: 'INR', payments: [{ date, amountMinor: amount }] });
const base = (snapshot, extra = {}) => ({ snapshot, baseCurrency: 'INR', horizonEnd: '2027-03-14', buffer: BUFFER_15L, fx: FX3, otherHolds: holdsAB, ...extra });

// ------------------------------------------------------------------------------------------
// V0.3 Q1 acceptance + Swetha F classification
// ------------------------------------------------------------------------------------------
test('Q1 acceptance: A+B paid 15 Dec leaves 25L; C pays 15L on 22 Dec before the 20L receipt → min 10L (5L below buffer), then 30L; NOT_FEASIBLE', async () => {
  const snap = await snapshotFrom(DAY1);
  const r = projectCash(base(snap, { proposal: proposalC('2026-12-22', 15 * L) }));
  const day = (p, d) => p.days.find((x) => x.date === d);
  assert.equal(r.openingPoolMinor, 60 * L);
  assert.equal(day(r.expected, '2026-12-15').closingMinor, 25 * L); // A 18L + B 12L + INV-S1 5L
  assert.deepEqual([day(r.expected, '2026-12-22').lowMinor, day(r.expected, '2026-12-22').closingMinor], [10 * L, 30 * L]);
  assert.deepEqual([r.expected.minBalanceMinor, r.expected.minHeadroomMinor, r.expected.firstBreachDate], [10 * L, -5 * L, '2026-12-22']);
  assert.notEqual(r.expected.minBalanceMinor, 25 * L); // receipt-first ordering is never used
  assert.equal(r.feasibility, 'NOT_FEASIBLE');
  assert.deepEqual(r.expected.breachContributors.map((c) => c.eventId), ['HOLD:rA:unbound', 'PROPOSED:C:pay1', 'HOLD:rB:unbound', 'AP:AP:INV-S1']);
  assert.deepEqual(r.incompleteReasons, []);
});

test('Swetha F: only the expected case passes → CONDITIONALLY_FEASIBLE with the receipt dependency and a revalidation date', async () => {
  const snap = await snapshotFrom(DAY1);
  const r = projectCash(base(snap, { proposal: proposalC('2026-12-23', 15 * L) }));
  assert.equal(r.expected.firstBreachDate, null);
  assert.equal(r.committedOnly.firstBreachDate, '2026-12-23');
  assert.equal(r.feasibility, 'CONDITIONALLY_FEASIBLE');
  assert.deepEqual(r.receiptDependencies.map((d) => [d.eventId, d.date, d.amountMinor]), [['AR:AR:INV-C1', '2026-12-22', 20 * L]]);
  assert.equal(r.revalidateBefore, '2026-12-23');
  // both paths carry every known mandatory outflow
  const outs = (p) => p.days.reduce((s, d) => s + d.outflowMinor, 0);
  assert.equal(outs(r.committedOnly), outs(r.expected));
});

test('Swetha F: both paths pass → FEASIBLE; missing buffer → INCOMPLETE (never tested against zero)', async () => {
  const snap = await snapshotFrom(DAY1);
  const ok = projectCash(base(snap, { proposal: proposalC('2026-12-23', 5 * L) }));
  assert.equal(ok.feasibility, 'FEASIBLE');
  assert.equal(ok.committedOnly.minBalanceMinor, 20 * L);
  const noBuffer = projectCash(base(snap, { buffer: undefined, proposal: proposalC('2026-12-23', 5 * L) }));
  assert.equal(noBuffer.feasibility, 'INCOMPLETE');
  assert.deepEqual(noBuffer.incompleteReasons.map((x) => x.code), ['CASH_BUFFER_NOT_CONFIGURED']);
  assert.equal(noBuffer.expected.minHeadroomMinor, null);
  assert.equal(noBuffer.expected.firstBreachDate, null);
  // a buffer in another currency is not silently used
  assert.equal(projectCash(base(snap, { buffer: { amountMinor: '1', currency: 'USD' } })).feasibility, 'INCOMPLETE');
});

test('M04: cash.minimumBuffer has no default; an approved value resolves as MONEY', async () => {
  const params = new ParameterRegistryService(new InMemoryTenantStore('p'), new InMemoryTenantStore('ph'), { listUnexecutedDecisions: async () => [] }, new DecisionPassportService(new InMemoryTenantStore('pp')), new InMemoryTenantStore('pe'));
  assert.equal((await resolveCashBuffer(params, T)).buffer, undefined);
  const p = await params.proposeChange(ro1, { key: 'cash.minimumBuffer', value: { kind: 'MONEY', amountMinor: String(15 * L), currency: 'INR' }, reason: 'TEST', evidenceRef: 'TEST' }, 0);
  await params.approveChange(ro2, { key: 'cash.minimumBuffer' }, p.data.recordVersion);
  assert.deepEqual((await resolveCashBuffer(params, T)).buffer, BUFFER_15L);
});

// ------------------------------------------------------------------------------------------
// Timing rules, PO commitments, refunds, horizon, holds once
// ------------------------------------------------------------------------------------------
test('Swetha A/B in the projection: overdue payables are immediate; revised schedules move them; past receipts excluded; unknown timing → INCOMPLETE', async () => {
  const ap = 'invoiceId,supplierId,asOf,outstandingMinor,dueDate,expectedDate,currency,poId,invoiceAmountMinor,paidMinor,revisedPaymentDate,revisedScheduleRef';
  const ar = 'invoiceId,customerId,asOf,outstandingMinor,dueDate,expectedDate,currency';
  const snap = await snapshotFrom([
    ['D01_CASH', SYNTHETIC_CSV_D01_CASH],
    ['D02_RECEIVABLES', `${ar}\nR-PAST,C1,2026-12-14,${3 * L},2026-12-01,2026-12-10,INR\nR-DUE,C1,2026-12-14,${2 * L},2026-12-20,,INR`],
    ['D03_PAYABLES', `${ap}\nP-OVERDUE,S1,2026-12-14,${4 * L},2026-12-01,,INR,,${4 * L},0,,\nP-REVISED,S1,2026-12-14,${6 * L},2026-12-02,,INR,,${6 * L},0,2027-01-15,SCHED-77`],
    ['D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO_EMPTY, SYNTHETIC_D05_SOURCE_ID],
  ]);
  const r = projectCash(base(snap, { otherHolds: [] }));
  const ev = (id) => r.events.find((e) => e.eventId === id);
  assert.deepEqual([ev('AP:AP:P-OVERDUE').date, ev('AP:AP:P-OVERDUE').dateBasis], ['2026-12-14', 'OVERDUE_IMMEDIATE']);
  assert.deepEqual([ev('AP:AP:P-REVISED').date, ev('AP:AP:P-REVISED').dateBasis], ['2027-01-15', 'REVISED_SCHEDULE']);
  assert.deepEqual([ev('AR:AR:R-DUE').date, ev('AR:AR:R-DUE').dateBasis, ev('AR:AR:R-DUE').committed], ['2026-12-20', 'DUE_DATE', false]);
  assert.equal(ev('AR:AR:R-PAST'), undefined);
  assert.deepEqual(r.excludedReceipts.map((x) => [x.resourceKey, x.amountMinor]), [['AR:R-PAST', 3 * L]]);
  assert.equal(r.expected.days[0].lowMinor, 56 * L); // overdue 4L out on the data date
  // missing report types (D04, D06, D07 are not cash-relevant; nothing missing here for cash) and no unknown timing
  assert.deepEqual(r.incompleteReasons.map((x) => x.code), []);

  const unknown = await snapshotFrom([['D01_CASH', SYNTHETIC_CSV_D01_CASH], ['D02_RECEIVABLES', `${ar}\nR-X,C1,2026-12-14,100,,,INR`], ['D03_PAYABLES', `${ap}\nP-X,S1,2026-12-14,100,,,INR,,100,0,,`], ['D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO_EMPTY]]);
  const ru = projectCash(base(unknown, { otherHolds: [] }));
  assert.equal(ru.feasibility, 'INCOMPLETE');
  assert.deepEqual(ru.incompleteReasons.map((x) => x.code).sort(), ['AP_TIMING_UNKNOWN', 'AR_TIMING_UNKNOWN']);
});

test('Swetha J in the projection: PO commitment is the reconciled remainder on its payment date; unconfirmed meaning with invoices → INCOMPLETE', async () => {
  const files = [
    ['D01_CASH', SYNTHETIC_CSV_D01_CASH],
    ['D02_RECEIVABLES', SYNTHETIC_CSV_D02_RECEIVABLES],
    ['D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES_WITH_PO],
    ['D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO, SYNTHETIC_D05_SOURCE_ID],
  ];
  const unconfigured = projectCash(base(await snapshotFrom(files), { otherHolds: [] }));
  assert.equal(unconfigured.feasibility, 'INCOMPLETE');
  assert.ok(unconfigured.incompleteReasons.some((x) => x.code === 'PO_COMMITMENT_UNKNOWN' && x.resourceKey === 'PO:PO-1'));

  const r = projectCash(base(await snapshotFrom(files, { d05Meaning: 'REMAINING_UNINVOICED_COMMITMENT' }), { otherHolds: [] }));
  const po = r.events.find((e) => e.eventId === 'PO:PO-1');
  assert.deepEqual([po.amountMinor, po.date, po.dateBasis], [5 * L, '2027-01-08', 'PAYMENT_DATE']);
  const inv = r.events.find((e) => e.eventId === 'AP:AP:INV-S2');
  assert.deepEqual([inv.amountMinor, inv.date, inv.dateBasis], [3 * L, '2026-12-30', 'DUE_DATE']);
  // total PO-related outflow = 8L (3L invoiced + 5L uninvoiced), never 11L or 13L
  assert.equal(r.events.filter((e) => e.eventId === 'PO:PO-1' || e.eventId === 'AP:AP:INV-S2').reduce((s, e) => s + e.amountMinor, 0), 8 * L);
});

test('Holds once: other decisions\' unbound holds count on their required date; bound holds matched to data obligations do not; own hold never', async () => {
  const snap = await snapshotFrom(DAY1);
  const holds = [
    { decisionId: 'A', reservationId: 'rA', resourceKey: 'CASH:BANK1', heldUnboundMinor: 2 * L, convertedBoundMinor: 3 * L, obligationId: 'INV-S1', requiredDate: '2026-12-18' },
    { decisionId: 'B', reservationId: 'rB', resourceKey: 'CASH:BANK1', heldUnboundMinor: 0, convertedBoundMinor: 4 * L, obligationId: 'PO-NOT-IN-DATA' },
    { decisionId: 'C', reservationId: 'rC', resourceKey: 'CASH:BANK1', heldUnboundMinor: 9 * L, convertedBoundMinor: 0 },
    { decisionId: 'D', reservationId: 'rD', resourceKey: 'BUDGET:B1:PROC', heldUnboundMinor: 9 * L, convertedBoundMinor: 0 },
  ];
  const r = projectCash(base(snap, { otherHolds: holds, proposal: proposalC('2026-12-23', 1 * L) }));
  const holdEvents = r.events.filter((e) => e.kind === 'HOLD').map((e) => [e.eventId, e.date, e.amountMinor, e.dateBasis]);
  assert.deepEqual(holdEvents, [
    ['HOLD:rB:bound', '2026-12-14', 4 * L, 'DATA_DATE_CONSERVATIVE'],
    ['HOLD:rA:unbound', '2026-12-18', 2 * L, 'REQUIRED_DATE'],
  ]);
  assert.deepEqual(r.holdsCountedOnce, [{ reservationId: 'rA', obligationId: 'INV-S1' }]);
});

test('Swetha H: refunds are outflows; beyond-horizon events are retained and disclosed; daily buckets cover the horizon', async () => {
  const snap0 = await snapshotFrom(DAY1);
  const snap = { ...snap0, positions: [...snap0.positions, { resourceKey: 'RETURN:R1', kind: 'RETURN', layer: 'ACTUAL', canonicalObligationId: 'RET:R1', sourceBatchId: 'x', sourceRowRef: 'x:2', currency: 'INR', refundMinor: 2 * L, refundDate: '2026-12-16', returnCondition: 'RESALEABLE' }] };
  const r = projectCash(base(snap, { otherHolds: [], horizonEnd: '2026-12-31', proposal: proposalC('2027-02-01', 7 * L) }));
  assert.deepEqual(r.events.filter((e) => e.kind === 'RETURN_REFUND').map((e) => [e.date, e.amountMinor]), [['2026-12-16', 2 * L]]);
  assert.deepEqual(r.outsideHorizon.map((e) => [e.eventId, e.date]), [['PROPOSED:C:pay1', '2027-02-01']]);
  assert.equal(r.expected.days.length, 18); // 14 Dec .. 31 Dec inclusive
  assert.equal(r.expected.days.at(-1).date, '2026-12-31');
  assert.throws(() => projectCash(base(snap, { horizonEnd: '2026-12-01' })), /before the data date/);
});

// ------------------------------------------------------------------------------------------
// Pooling (Swetha C)
// ------------------------------------------------------------------------------------------
test('Swetha C: pool = unrestricted, unearmarked, transferable cash of one legal entity net of account minimums; others reported separately', async () => {
  const head = 'accountId,asOf,currency,balanceMinor,restrictedMinor,legalEntityId,earmarkedMinor,transferable,minimumBalanceMinor';
  const d01 = [
    head,
    `OP1,2026-12-14,INR,${50 * L},${5 * L},LE1,${5 * L},TRUE,${10 * L}`, // 50 − 5 − 5 − 10 = 30L
    `OP2,2026-12-14,INR,${20 * L},0,LE1,0,TRUE,`, // 20L
    `ESCROW,2026-12-14,INR,${40 * L},0,LE1,0,FALSE,`, // non-transferable: separate
    `SUB,2026-12-14,INR,${99 * L},0,LE2,0,TRUE,`, // other entity
  ].join('\n');
  const snap = await snapshotFrom([['D01_CASH', d01], ['D02_RECEIVABLES', SYNTHETIC_CSV_D02_RECEIVABLES], ['D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES], ['D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO_EMPTY]]);
  const r = projectCash(base(snap, { otherHolds: [], legalEntityId: 'LE1' }));
  assert.equal(r.openingPoolMinor, 50 * L);
  assert.deepEqual(r.accounts.map((a) => [a.resourceKey, a.included, a.reason ?? null, a.pooledMinor ?? null]), [
    ['CASH:OP1', true, null, 30 * L],
    ['CASH:OP2', true, null, 20 * L],
    ['CASH:ESCROW', false, 'NON_TRANSFERABLE', null],
    ['CASH:SUB', false, 'OTHER_ENTITY', null],
  ]);
  // two entities: obligations without an entity cannot be attributed → INCOMPLETE; no entity named → ambiguous
  assert.ok(r.incompleteReasons.some((x) => x.code === 'OBLIGATION_ENTITY_UNKNOWN'));
  const amb = projectCash(base(snap, { otherHolds: [] }));
  assert.ok(amb.incompleteReasons.some((x) => x.code === 'LEGAL_ENTITY_AMBIGUOUS'));
  // unknown transferability / earmark / entity are material
  const legacy = await snapshotFrom([['D01_CASH', 'accountId,asOf,currency,balanceMinor,restrictedMinor\nB1,2026-12-14,INR,100,0'], ['D02_RECEIVABLES', SYNTHETIC_CSV_D02_RECEIVABLES], ['D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES], ['D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO_EMPTY]]);
  const lr = projectCash(base(legacy, { otherHolds: [] }));
  assert.equal(lr.feasibility, 'INCOMPLETE');
  assert.deepEqual(lr.incompleteReasons.map((x) => x.code), ['CASH_LEGAL_ENTITY_UNKNOWN']);
  assert.equal(lr.openingPoolMinor, 0);
});

test('Swetha C: an account below its recorded minimum reduces the pool (it must be topped up)', async () => {
  const head = 'accountId,asOf,currency,balanceMinor,restrictedMinor,legalEntityId,earmarkedMinor,transferable,minimumBalanceMinor';
  const snap = await snapshotFrom([['D01_CASH', `${head}\nA1,2026-12-14,INR,${10 * L},0,LE1,0,TRUE,${12 * L}\nA2,2026-12-14,INR,${30 * L},0,LE1,0,TRUE,`], ['D02_RECEIVABLES', SYNTHETIC_CSV_D02_RECEIVABLES], ['D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES], ['D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO_EMPTY]]);
  const r = projectCash(base(snap, { otherHolds: [] }));
  assert.equal(r.openingPoolMinor, 28 * L);
  assert.equal(r.legalEntityId, 'LE1');
});

// ------------------------------------------------------------------------------------------
// FX (Swetha D)
// ------------------------------------------------------------------------------------------
const RATES = [
  { baseCurrency: 'USD', quoteCurrency: 'INR', rate: '84.25', rateDate: '2026-12-11', rateType: 'MARKET', source: 'S' },
  { baseCurrency: 'USD', quoteCurrency: 'INR', rate: '83.10', rateDate: '2026-12-01', rateType: 'MARKET', source: 'S' },
  { baseCurrency: 'USD', quoteCurrency: 'INR', rate: '83.9', rateDate: '2026-12-01', rateType: 'CONTRACTED', source: 'S', contractRef: 'CTR-1' },
  { baseCurrency: 'INR', quoteCurrency: 'JPY', rate: '1.7', rateDate: '2026-12-14', rateType: 'MARKET', source: 'S' },
  { baseCurrency: 'USD', quoteCurrency: 'INR', rate: '90', rateDate: '2026-12-20', rateType: 'MARKET', source: 'S' },
];

test('FX: latest validated rate on or before the data date; age in business days (calendar) or every day (none, never lenient); stale and missing flagged', () => {
  const cal = { weekendDays: [0, 6], holidays: [] };
  const withCal = selectRate(RATES, 'USD', 'INR', '2026-12-14', { maxAgeBusinessDays: 3, calendar: cal });
  assert.deepEqual([withCal.ok, withCal.rate.rate, withCal.rate.rateDate, withCal.rate.ageBusinessDays, withCal.rate.calendarConfigured], [true, '84.25', '2026-12-11', 1, true]);
  const noCal = selectRate(RATES, 'USD', 'INR', '2026-12-14', { maxAgeBusinessDays: 3 });
  assert.deepEqual([noCal.ok, noCal.rate.ageBusinessDays], [true, 3]);
  const stale = selectRate(RATES, 'USD', 'INR', '2026-12-16', { maxAgeBusinessDays: 3 });
  assert.deepEqual([stale.ok, stale.reason, stale.stale.ageBusinessDays], [false, 'STALE', 5]);
  assert.match(stale.message, /no business-day calendar configured/);
  assert.equal(selectRate(RATES, 'USD', 'INR', '2026-12-16', { maxAgeBusinessDays: 3, calendar: cal }).ok, true); // 3 business days
  assert.equal(selectRate(RATES, 'EUR', 'INR', '2026-12-14', FX3).reason, 'MISSING');
  assert.equal(selectRate(RATES, 'XYZ', 'INR', '2026-12-14', FX3).reason, 'UNSUPPORTED_CURRENCY');
  // a rate dated after the data date is never used for the baseline
  assert.equal(selectRate(RATES, 'USD', 'INR', '2026-12-14', FX3).rate.rate, '84.25');
});

test('FX: contracted rate where the event carries its contract; scenario rate as an assumption; inverse quotes; exact conservative rounding', () => {
  const c = selectRate(RATES, 'USD', 'INR', '2026-12-14', FX3, { contractRef: 'CTR-1' });
  assert.deepEqual([c.rate.basis, c.rate.rate, c.rate.contractRef], ['CONTRACTED', '83.9', 'CTR-1']);
  const s = selectRate(RATES, 'USD', 'INR', '2026-12-14', { ...FX3, scenarioRates: [{ pair: 'USD/INR', rate: '86.5' }] });
  assert.deepEqual([s.rate.basis, s.rate.rate], ['SCENARIO', '86.5']);
  // 1,000.01 USD at 84.25 = 84,250.8425 INR → inflow 8425084 paise, outflow 8425085
  const r = selectRate(RATES, 'USD', 'INR', '2026-12-14', FX3).rate;
  assert.deepEqual([convertMinor(100001, r, 'INFLOW'), convertMinor(100001, r, 'OUTFLOW')], [8425084, 8425085]);
  // inverse: INR → USD at 84.25 (USD/INR stated): 84.25 INR = 1 USD
  const inv = selectRate(RATES, 'INR', 'USD', '2026-12-14', FX3).rate;
  assert.equal(inv.inverted, true);
  assert.equal(convertMinor(8425, inv, 'INFLOW'), 100);
  // minor-unit exponents differ: 1,000 JPY (no minor unit) from INR at 1.7 JPY per INR
  const jpy = selectRate(RATES, 'JPY', 'INR', '2026-12-14', FX3).rate;
  assert.equal(convertMinor(1700, jpy, 'INFLOW'), 100000); // ¥1700 = ₹1000 = 100000 paise
  assert.deepEqual(parseDecimal('84.25'), { num: 8425n, den: 100n });
  assert.throws(() => parseDecimal('0'), /Invalid rate/);
  assert.throws(() => parseDecimal('1e3'), /Invalid rate/);
  assert.throws(() => convertMinor(1.5, r, 'INFLOW'), /safe integer/);
});

test('FX in the projection: foreign balances and payments are converted with provenance; stale or missing rates → INCOMPLETE', async () => {
  const head = 'accountId,asOf,currency,balanceMinor,restrictedMinor,legalEntityId,earmarkedMinor,transferable';
  const files = [
    ['D01_CASH', `${head}\nBANK1,2026-12-14,INR,${60 * L},0,LE-DEMO,0,TRUE\nUSD1,2026-12-14,USD,100000,0,LE-DEMO,0,TRUE`], // $1,000.00
    ['D02_RECEIVABLES', SYNTHETIC_CSV_D02_RECEIVABLES],
    ['D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES],
    ['D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO_EMPTY],
    ['D09_FX_RATES', SYNTHETIC_CSV_D09_FX_RATES],
  ];
  const snap = await snapshotFrom(files);
  const r = projectCash(base(snap, { otherHolds: [], proposal: { decisionId: 'X', currency: 'USD', fxContractRef: 'CTR-USD-1', payments: [{ date: '2026-12-20', amountMinor: 50000 }] } }));
  const usd = r.accounts.find((a) => a.resourceKey === 'CASH:USD1');
  assert.deepEqual([usd.pooledMinor, usd.fx.rate, usd.fx.rateDate, usd.fx.basis], [8425000, '84.25', '2026-12-11', 'MARKET']);
  const pay = r.events.find((e) => e.kind === 'PROPOSED_PAYMENT');
  assert.deepEqual([pay.original, pay.amountMinor, pay.fx.basis, pay.fx.rate], [{ currency: 'USD', amountMinor: 50000 }, 4195000, 'CONTRACTED', '83.9']);
  assert.deepEqual(r.incompleteReasons, []);
  // three days later (no calendar configured) the market rate is stale
  const later = await snapshotFrom(files, { asOf: '2026-12-15' });
  const rl = projectCash(base(later, { otherHolds: [], horizonEnd: '2027-03-15' }));
  assert.equal(rl.feasibility, 'INCOMPLETE');
  assert.ok(rl.incompleteReasons.some((x) => x.code === 'FX_RATE_STALE' && x.resourceKey === 'CASH:USD1'));
});
