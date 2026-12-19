/**
 * Synthetic Day 1 fixtures (INR paise) from Day 1 Implementation Pack V0.1 (p. 8).
 * Clearly marked synthetic — never live business data.
 */

export const SYNTHETIC_AS_OF = '2026-12-14';

// Swetha 2026-12-18 (C): SYNTHETIC pooling attributes — one legal entity, nothing earmarked, the
// account transferable. No account-specific minimum balance is recorded (column omitted).
export const SYNTHETIC_LEGAL_ENTITY = 'LE-DEMO';
export const SYNTHETIC_CSV_D01_CASH = [
  'accountId,asOf,currency,balanceMinor,restrictedMinor,legalEntityId,earmarkedMinor,transferable',
  'BANK1,2026-12-14,INR,600000000,0,LE-DEMO,0,TRUE',
].join('\n');

export const SYNTHETIC_CSV_D02_RECEIVABLES = [
  'invoiceId,customerId,asOf,outstandingMinor,dueDate,expectedDate,currency',
  'INV-C1,CUST1,2026-12-14,200000000,2026-12-22,2026-12-22,INR',
].join('\n');

// V0.3.1 C1: invoice amount and paid amount columns added (INV-S1 is unpaid and not linked to a PO).
export const SYNTHETIC_CSV_D03_PAYABLES = [
  'invoiceId,supplierId,asOf,outstandingMinor,dueDate,expectedDate,currency,poId,invoiceAmountMinor,paidMinor',
  'INV-S1,SUP1,2026-12-14,50000000,2026-12-15,2026-12-15,INR,,50000000,0',
].join('\n');

export const SYNTHETIC_CSV_D04_STOCK = [
  'sku,locationId,asOf,qty,unit,carryingValueMinor,currency,safetyStock,spacePerUnit',
  'RM-001,WH1,2026-12-14,100,EA,100000000,INR,0,1',
].join('\n');

/**
 * Swetha 2026-12-18 (J): for the demo dataset, D05 outstandingMinor is the remaining uninvoiced
 * commitment. That reading is applied only once an authorised per-source setting
 * (d05.outstandingMeaning for source SYNTHETIC_D05_SOURCE_ID) is approved; the file never states
 * it. Original/amended PO values and invoiced-to-date are separate columns.
 */
export const SYNTHETIC_D05_SOURCE_ID = 'DEMO-PO';
export const SYNTHETIC_CSV_D05_OPEN_PO_EMPTY = [
  'poId,lineId,supplierId,sku,locationId,pendingQty,unit,unitPriceMinor,receiptDate,paymentDate,outstandingMinor,currency,originalPoValueMinor,amendedPoValueMinor,invoicedToDateMinor',
].join('\n');

/** SYNTHETIC open PO used by reconciliation tests: ₹8L PO, ₹3L invoiced (INV-S2), ₹5L still uninvoiced. */
export const SYNTHETIC_CSV_D05_OPEN_PO = [
  'poId,lineId,supplierId,sku,locationId,pendingQty,unit,unitPriceMinor,receiptDate,paymentDate,outstandingMinor,currency,originalPoValueMinor,amendedPoValueMinor,invoicedToDateMinor',
  'PO-1,1,SUP2,RM-001,WH1,50,EA,1000000,2026-12-24,2027-01-08,50000000,INR,80000000,,30000000',
].join('\n');
export const SYNTHETIC_CSV_D03_PAYABLES_WITH_PO = [
  'invoiceId,supplierId,asOf,outstandingMinor,dueDate,expectedDate,currency,poId,invoiceAmountMinor,paidMinor',
  'INV-S1,SUP1,2026-12-14,50000000,2026-12-15,2026-12-15,INR,,50000000,0',
  'INV-S2,SUP2,2026-12-14,30000000,2026-12-30,,INR,PO-1,30000000,0',
].join('\n');

// V0.3.1 C7: priceMinor is net of GST and discounts (₹14,000 per unit net).
// DEC-007 (decision 5): the synthetic source states confirmation explicitly; rows are never assumed confirmed.
// Swetha 2026-12-18: orderStatus — CANCELLED / FULFILLED orders are excluded from demand.
export const SYNTHETIC_D06_SOURCE_ID = 'DEMO-OPEN-SO';
export const SYNTHETIC_CSV_D06_SALES_DEMAND = [
  'orderId,lineId,customerId,sku,locationId,pendingQty,unit,priceMinor,deliveryDate,collectionDate,confirmationStatus,orderStatus',
  'SO-1,1,CUST1,RM-001,WH1,100,EA,1400000,2026-12-21,2027-01-10,CONFIRMED,OPEN',
  'SO-2,1,CUST1,RM-001,WH1,200,EA,1400000,2026-12-28,2027-01-17,CONFIRMED,OPEN',
].join('\n');

/**
 * Swetha 2026-12-18 (D): SYNTHETIC dated exchange rates (not market data). 1 USD = 84.25 INR on
 * 2026-12-11 (a Friday) and a contracted rate for one supplier contract.
 */
export const SYNTHETIC_CSV_D09_FX_RATES = [
  'baseCurrency,quoteCurrency,rate,rateDate,rateType,source,contractRef',
  'USD,INR,84.25,2026-12-11,MARKET,SYNTHETIC-DEMO-RATES,',
  'USD,INR,83.9,2026-12-01,CONTRACTED,SYNTHETIC-DEMO-RATES,CTR-USD-1',
].join('\n');

export const SYNTHETIC_CSV_D07_BUDGET = [
  'budgetId,departmentId,category,periodStart,periodEnd,limitMinor,actualMinor,commitmentMinor,currency',
  'B1,PROC,PURCHASE,2026-12-01,2026-12-31,500000000,100000000,0,INR',
].join('\n');

/**
 * V0.3.1 C2: SYNTHETIC weekly demand history for RM-001 at WH1 — 30 weeks ending the week before
 * the as-of date. Every row is labelled source=SYNTHETIC; it is demo data, not observed sales.
 * Deterministic pattern: a gentle upward level shift plus a repeating 4-week cycle.
 */
export const SYNTHETIC_DEMAND_HISTORY_WEEKS = 30;
export const SYNTHETIC_CSV_D08_DEMAND_HISTORY = [
  'sku,locationId,weekStart,qty,unit,source',
  ...Array.from({ length: SYNTHETIC_DEMAND_HISTORY_WEEKS }, (_, i) => {
    const start = new Date(Date.UTC(2026, 4, 18) + i * 7 * 86_400_000).toISOString().slice(0, 10); // Mondays from 2026-05-18 to 2026-12-07
    const qty = 40 + Math.floor(i / 6) * 5 + [0, 6, 3, -4][i % 4]!;
    return `RM-001,WH1,${start},${qty},EA,SYNTHETIC`;
  }),
].join('\n');
