// Workstream D — customer returns in gross profit (Swetha 2026-12-18, answer H).
// Every figure below is worked by hand in the comment beside it; the engine must match exactly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeGrossProfit } from '../dist/src/engines/finance/m07-gross-profit.js';
import { testRuleSnapshot } from './helpers/rules.mjs';

const { snapshot: RULES } = await testRuleSnapshot('t-wsd', ['BL01', 'BL02', 'BL06']);

const receipt = (txnId, date, qty, purchaseCostMinor) => ({
  kind: 'RECEIPT', txnId, date, qty, purchaseCostMinor,
  freight: { status: 'CONFIRMED_ZERO' }, purchaseDiscount: { status: 'CONFIRMED_ZERO' }, nonRecoverableTax: { status: 'CONFIRMED_ZERO' },
});
const sale = (txnId, date, qty, price, returns = { status: 'CONFIRMED_ZERO' }) => ({ kind: 'SALE', txnId, date, qty, netUnitPriceMinor: price, returns });
const ret = (txnId, date, originalSaleTxnId, qty, condition, extra = {}) => ({ kind: 'RETURN', txnId, date, originalSaleTxnId, qty, condition, ...extra });
const gp = (transactions, extra = {}) => computeGrossProfit({ openingInventory: { qty: 0, costMinor: 0 }, transactions, approvedRules: RULES, ...extra });

// R1: 10 units for 1000 (100/unit). S1: 6 units at 300 → revenue 1800, COGS 600, on hand 4 @ 400.
const BASE = [receipt('R1', '2026-12-01', 10, 1000), sale('S1', '2026-12-02', 6, 300)];

test('D: a resaleable return reverses revenue and COGS and is restocked at its original recognised cost', () => {
  const r = gp([...BASE, ret('RT1', '2026-12-03', 'S1', 2, 'RESALEABLE')]);
  assert.equal(r.ok, true, JSON.stringify(r));
  const d = r.data;
  assert.equal(d.available, true);
  assert.equal(d.revenueMinor, 1200); // 1800 − 2×300
  assert.equal(d.cogsMinor, 400); // 600 − 2×100
  assert.equal(d.grossProfitMinor, 800);
  assert.equal(d.closingInventoryQty, 6);
  assert.equal(d.closingInventoryCostMinor, 600); // 400 + 200 restored
  assert.equal(d.returnWriteDownMinor, 0);
  assert.deepEqual(d.quarantinedInventory, { qty: 0, valueMinor: 0 });
  assert.deepEqual(d.returns, [{ txnId: 'RT1', originalSaleTxnId: 'S1', qty: 2, condition: 'RESALEABLE', revenueReversalMinor: 600, cogsReversalMinor: 200, restoredToInventoryMinor: 200, quarantinedValueMinor: 0, writeDownMinor: 0 }]);
  // the same position as never having sold the 2 units: 4 units sold at 300 with cost 100 each
  const direct = gp([receipt('R1', '2026-12-01', 10, 1000), sale('S1', '2026-12-02', 4, 300)]).data;
  assert.equal(direct.grossProfitMinor, d.grossProfitMinor);
  assert.equal(direct.closingInventoryCostMinor, d.closingInventoryCostMinor);
});

test('D: restocked units feed the weighted average used for later sales', () => {
  // after S1: 4 @ 400. R2: 4 for 600 → 8 @ 1000. RT1 restores 2 @ 200 → 10 @ 1200 (120/unit).
  // S2: 5 units → COGS 600 (1200×5/10). Total COGS 600 − 200 + 600 = 1000.
  const d = gp([...BASE, receipt('R2', '2026-12-03', 4, 600), ret('RT1', '2026-12-04', 'S1', 2, 'RESALEABLE'), sale('S2', '2026-12-05', 5, 400)]).data;
  assert.equal(d.available, true);
  assert.equal(d.cogsMinor, 1000);
  assert.equal(d.revenueMinor, 1800 - 600 + 2000);
  assert.equal(d.closingInventoryQty, 5);
  assert.equal(d.closingInventoryCostMinor, 600);
  // mutation guard: restoring at the current average (125) instead of original cost (100) would give 1025
  assert.notEqual(d.cogsMinor, 1025);
});

test('D: an assessed recoverable value below original cost caps a resaleable restock; the shortfall is written down', () => {
  const d = gp([...BASE, ret('RT1', '2026-12-03', 'S1', 2, 'RESALEABLE', { recoverableValueMinor: 150 })]).data;
  assert.equal(d.available, true);
  assert.equal(d.closingInventoryCostMinor, 550); // 400 + 150
  assert.equal(d.returnWriteDownMinor, 50);
  assert.equal(d.cogsMinor, 450); // 600 − 200 + 50
  assert.equal(d.grossProfitMinor, 750);
  // a recoverable value above cost never writes up
  const up = gp([...BASE, ret('RT1', '2026-12-03', 'S1', 2, 'RESALEABLE', { recoverableValueMinor: 900 })]).data;
  assert.equal(up.closingInventoryCostMinor, 600);
  assert.equal(up.returnWriteDownMinor, 0);
});

test('D: non-resaleable returns are quarantined, never available to sell, and written down to recoverable value', () => {
  // ASSESSED: original cost 200, recoverable 50 → write-down 150; quarantine 2 @ 50.
  const a = gp([...BASE, ret('RT1', '2026-12-03', 'S1', 2, 'NON_RESALEABLE', { recoverableValueMinor: 50 })], { recoverableValueMethod: 'ASSESSED_RECOVERABLE_VALUE' }).data;
  assert.equal(a.available, true);
  assert.equal(a.revenueMinor, 1200);
  assert.equal(a.returnWriteDownMinor, 150);
  assert.equal(a.cogsMinor, 550); // 600 − 200 + 150
  assert.equal(a.grossProfitMinor, 650);
  assert.deepEqual(a.quarantinedInventory, { qty: 2, valueMinor: 50 });
  assert.equal(a.closingInventoryQty, 4); // sellable stock excludes quarantine
  assert.equal(a.closingInventoryCostMinor, 400);
  // quarantined units can never be sold: selling 5 now exceeds the 4 sellable units
  const oversell = gp([...BASE, ret('RT1', '2026-12-03', 'S1', 2, 'NON_RESALEABLE', { recoverableValueMinor: 50 }), sale('S2', '2026-12-04', 5, 300)], { recoverableValueMethod: 'ASSESSED_RECOVERABLE_VALUE' });
  assert.equal(oversell.code, 'INCOMPLETE');

  // FULL_WRITE_OFF: recoverable 0 → write-down 200, quarantine value 0 (an assessed value is ignored).
  const w = gp([...BASE, ret('RT1', '2026-12-03', 'S1', 2, 'NON_RESALEABLE', { recoverableValueMinor: 50 })], { recoverableValueMethod: 'FULL_WRITE_OFF' }).data;
  assert.equal(w.returnWriteDownMinor, 200);
  assert.equal(w.cogsMinor, 600);
  assert.equal(w.grossProfitMinor, 600);
  assert.deepEqual(w.quarantinedInventory, { qty: 2, valueMinor: 0 });

  // ASSESSED without a recorded value: flagged, not assumed
  const m = gp([...BASE, ret('RT1', '2026-12-03', 'S1', 2, 'NON_RESALEABLE')], { recoverableValueMethod: 'ASSESSED_RECOVERABLE_VALUE' }).data;
  assert.equal(m.available, false);
  assert.deepEqual(m.missing, ['RT1.recoverableValue']);
  assert.equal(m.grossProfitMinor, null);
  assert.equal(m.quarantinedInventory.qty, 0);
});

test('D: COGS reversal uses the sale\'s exact recognised cost (pro rata, half-up), not the current average', () => {
  // R1: 3 units for 100. S1 sells 2 → COGS round(200/3)=67, on hand 1 @ 33. Return 1 → reverse round(67/2)=34.
  const d = gp([receipt('R1', '2026-12-01', 3, 100), sale('S1', '2026-12-02', 2, 90), ret('RT1', '2026-12-03', 'S1', 1, 'RESALEABLE')]).data;
  assert.equal(d.cogsMinor, 67 - 34);
  assert.equal(d.closingInventoryCostMinor, 33 + 34);
  assert.equal(d.closingInventoryQty, 2);
  // returning the remaining unit reverses the rest: total reversal never exceeds what was recognised
  const all = gp([receipt('R1', '2026-12-01', 3, 100), sale('S1', '2026-12-02', 2, 90), ret('RT1', '2026-12-03', 'S1', 1, 'RESALEABLE'), ret('RT2', '2026-12-04', 'S1', 1, 'RESALEABLE')]).data;
  assert.equal(all.closingInventoryQty, 3);
  assert.equal(all.revenueMinor, 0);
});

test('D: prior-period sales need their original cost and revenue reversal; a missing cost flags the valuation', () => {
  const opening = { qty: 5, costMinor: 500 };
  const ok = computeGrossProfit({ openingInventory: opening, approvedRules: RULES, transactions: [
    ret('RT9', '2026-12-03', 'S-NOV-7', 2, 'RESALEABLE', { priorPeriodSale: true, originalUnitCostMinor: 90, revenueReversalMinor: 500 }),
  ] }).data;
  assert.equal(ok.available, true);
  assert.equal(ok.revenueMinor, -500);
  assert.equal(ok.cogsMinor, -180);
  assert.equal(ok.grossProfitMinor, -320);
  assert.equal(ok.closingInventoryQty, 7);
  assert.equal(ok.closingInventoryCostMinor, 680);

  const noCost = computeGrossProfit({ openingInventory: opening, approvedRules: RULES, transactions: [
    ret('RT9', '2026-12-03', 'S-NOV-7', 2, 'RESALEABLE', { priorPeriodSale: true, revenueReversalMinor: 500 }),
  ] }).data;
  assert.equal(noCost.available, false);
  assert.deepEqual(noCost.missing, ['RT9.originalCost']);
  assert.equal(noCost.closingInventoryQty, 5); // no valuation is invented, so nothing is restocked
  assert.equal(noCost.closingInventoryCostMinor, null);

  const noRevenue = computeGrossProfit({ openingInventory: opening, approvedRules: RULES, transactions: [
    ret('RT9', '2026-12-03', 'S-NOV-7', 2, 'RESALEABLE', { priorPeriodSale: true, originalUnitCostMinor: 90 }),
  ] }).data;
  assert.deepEqual(noRevenue.missing, ['RT9.revenueReversal']);
  assert.equal(noRevenue.grossProfitMinor, null);
});

test('D: a return cannot be counted twice against a sale that already deducts returns', () => {
  const legacy = [receipt('R1', '2026-12-01', 10, 1000), sale('S1', '2026-12-02', 6, 300, { status: 'KNOWN', amountMinor: 600 })];
  assert.equal(gp(legacy).ok, true);
  const both = gp([...legacy, ret('RT1', '2026-12-03', 'S1', 2, 'RESALEABLE')]);
  assert.equal(both.code, 'VALIDATION_ERROR');
  assert.match(both.issues[0].message, /counted twice|count the return twice/);
});

test('D: a sale without a price cannot invent a revenue reversal', () => {
  const d = gp([receipt('R1', '2026-12-01', 10, 1000), sale('S1', '2026-12-02', 6, undefined), ret('RT1', '2026-12-03', 'S1', 2, 'RESALEABLE')]).data;
  assert.equal(d.available, false);
  assert.ok(d.missing.includes('S1.netUnitPrice'));
  assert.ok(d.missing.includes('RT1.revenueReversal'));
  assert.equal(d.revenueMinor, null);
});

test('D: returns stay gated by BL01 like every GP figure', () => {
  const r = computeGrossProfit({ openingInventory: { qty: 0, costMinor: 0 }, transactions: [...BASE, ret('RT1', '2026-12-03', 'S1', 2, 'RESALEABLE')] });
  assert.equal(r.code, 'PENDING_BUSINESS_RULE');
});
