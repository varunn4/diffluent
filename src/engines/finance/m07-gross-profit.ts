import { errResult, newTraceId, okResult } from '../../domain/result';
import { Result } from '../../domain/types';
import { ApprovedRulesMap, isRuleApproved } from '../registry';

/**
 * M07 — Accrual gross profit (V0.3 Q4, V0.3.1 C7).
 *
 *   GP = net sales revenue − COGS;  margin = GP / net revenue (unavailable when revenue is 0)
 *
 * - COGS uses the weighted-average cost of EXISTING plus NEW inventory, applied in transaction
 *   order: each sale is costed at the average of what is on hand at that moment.
 * - Inventory cost = purchase cost (excluding recoverable GST) + attributable freight
 *   − purchase discounts + non-recoverable acquisition taxes. Unsold inventory stays inventory.
 * - Revenue = sales at prices net of GST and discounts, less returns.
 * - A cost or revenue component is never assumed to be zero. Each one is KNOWN, CONFIRMED_ZERO,
 *   ASSUMED (a disclosed scenario assumption) or UNKNOWN. Any UNKNOWN component, or a missing
 *   price, makes GP unavailable and lists what is missing.
 * - Money is integer minor units; proportional COGS uses exact integer arithmetic with half-up rounding.
 * - Customer returns (Swetha 2026-12-18, H). A RETURN reverses revenue and COGS consistently:
 *     revenue reversal = returned units × the sale's net unit price;
 *     COGS reversal    = the original recognised cost of those units (the sale's COGS, pro rata).
 *   RESALEABLE units go back into inventory at the original recognised cost (capped at an
 *   assessed recoverable value when one is recorded) and feed the weighted average.
 *   NON_RESALEABLE units are quarantined (never available to sell) at recoverable value, using the
 *   configured method (returns.recoverableValueMethod): ASSESSED_RECOVERABLE_VALUE (the value
 *   recorded on the return) or FULL_WRITE_OFF (zero). The write-down (original cost − recoverable
 *   value) is reported separately and included in cost of sales (flagged for confirmation).
 *   UNKNOWN condition, an unconfigured method, a missing recoverable value or a missing original
 *   cost make GP unavailable (listed as missing) — nothing is assumed. A return of a sale outside
 *   the transaction list must say so (priorPeriodSale) and state its original unit cost and
 *   revenue reversal. A sale whose `returns` component is non-zero cannot also have RETURN
 *   transactions (the same return would be counted twice).
 */

export type CostComponent =
  | { readonly status: 'KNOWN'; readonly amountMinor: number }
  | { readonly status: 'CONFIRMED_ZERO' }
  | { readonly status: 'ASSUMED'; readonly amountMinor: number; readonly note: string }
  | { readonly status: 'UNKNOWN' };

export interface ReceiptTxn {
  readonly kind: 'RECEIPT';
  readonly txnId: string;
  readonly date: string;
  readonly qty: number;
  /** Purchase cost for the whole receipt, excluding recoverable GST. */
  readonly purchaseCostMinor: number;
  readonly freight: CostComponent;
  readonly purchaseDiscount: CostComponent;
  readonly nonRecoverableTax: CostComponent;
}

export interface SaleTxn {
  readonly kind: 'SALE';
  readonly txnId: string;
  readonly date: string;
  readonly qty: number;
  /** Unit price net of GST and discounts; undefined = price unknown. */
  readonly netUnitPriceMinor?: number;
  /** Value of returns deducted from revenue. */
  readonly returns: CostComponent;
}

export type ReturnCondition = 'RESALEABLE' | 'NON_RESALEABLE' | 'UNKNOWN';

export interface ReturnTxn {
  readonly kind: 'RETURN';
  readonly txnId: string;
  readonly date: string;
  /** The earlier SALE these units came back from. */
  readonly originalSaleTxnId: string;
  readonly qty: number;
  readonly condition: ReturnCondition;
  /** The original sale is outside this transaction list (an earlier period). */
  readonly priorPeriodSale?: boolean;
  /** Prior-period sales only: original recognised cost per unit (undefined = missing, flagged). */
  readonly originalUnitCostMinor?: number;
  /** Prior-period sales only: revenue to reverse for the returned units. */
  readonly revenueReversalMinor?: number;
  /** Assessed recoverable value of all returned units (non-resaleable; or a cap for resaleable). */
  readonly recoverableValueMinor?: number;
  /** Swetha 2026-12-19 #4: documented assessment proceeds, recovery costs, source, and checker validation. */
  readonly estimatedProceedsMinor?: number;
  readonly recoveryCostsMinor?: number;
  readonly recoverySource?: 'SCRAP_SALE' | 'REFURBISHMENT' | 'SUPPLIER_RETURN' | 'ALTERNATIVE_USE';
  readonly assessedBy?: string;
  readonly validatedBy?: string;
}

export type RecoverableValueMethod = 'ASSESSED_RECOVERABLE_VALUE' | 'FULL_WRITE_OFF';

export interface ReturnTreatment {
  readonly txnId: string;
  readonly originalSaleTxnId: string;
  readonly qty: number;
  readonly condition: 'RESALEABLE' | 'NON_RESALEABLE';
  readonly revenueReversalMinor: number;
  readonly cogsReversalMinor: number;
  /** Resaleable: value restored to sellable inventory. */
  readonly restoredToInventoryMinor: number;
  /** Non-resaleable: value held in quarantine (not available to sell). */
  readonly quarantinedValueMinor: number;
  readonly writeDownMinor: number;
}

export interface ReturnedUnitsPending {
  readonly txnId: string;
  readonly originalSaleTxnId: string;
  readonly qty: number;
  readonly condition: ReturnCondition;
}

export interface OpeningInventory {
  readonly qty: number;
  /** Carrying value of the opening units (D04 carryingValueMinor). */
  readonly costMinor: number;
}

export interface GrossProfitInput {
  /** Opening inventory; undefined = unknown (GP unavailable). Use { qty: 0, costMinor: 0 } for a confirmed empty start. */
  readonly openingInventory?: OpeningInventory;
  /** Transactions in the order they happened; dates must not go backwards. */
  readonly transactions: readonly (ReceiptTxn | SaleTxn | ReturnTxn)[];
  readonly approvedRules?: ApprovedRulesMap;
  /** M04 returns.recoverableValueMethod; needed only when a non-resaleable return is present. */
  readonly recoverableValueMethod?: RecoverableValueMethod;
}

export interface DisclosedAssumption {
  readonly txnId: string;
  readonly component: string;
  readonly amountMinor: number;
  readonly note: string;
}

export interface GrossProfitResult {
  readonly engineVersion: 'm07-gp-v0.4';
  readonly available: boolean;
  /** Components that are UNKNOWN (or prices that are missing); non-empty ⇔ unavailable. */
  readonly missing: readonly string[];
  readonly revenueMinor: number | null;
  readonly cogsMinor: number | null;
  readonly grossProfitMinor: number | null;
  /** Gross margin in basis points (30% = 3000); null when revenue is 0 or GP is unavailable. */
  readonly grossMarginBp: number | null;
  /** Provisional GP when only optional landed-cost components (freight/discount/tax) are unstated; null otherwise. */
  readonly provisionalGrossProfitMinor?: number | null;
  readonly provisionalGrossMarginBp?: number | null;
  readonly provisionalBasis?: 'EXCLUDING_UNSTATED_LANDED_COST_COMPONENTS' | null;
  /** Units on hand, EXCLUDING returned units whose treatment is pending (listed separately). */
  readonly closingInventoryQty: number | null;
  /** Returned units whose condition is UNKNOWN: no treatment can be applied (GP unavailable). */
  readonly returnedUnitsPendingTreatment: readonly ReturnedUnitsPending[];
  readonly closingInventoryCostMinor: number | null;
  /** Swetha H: the treatment applied to each return. */
  readonly returns: readonly ReturnTreatment[];
  /** Non-resaleable returned units held in quarantine (never available to sell). */
  readonly quarantinedInventory: { readonly qty: number; readonly valueMinor: number };
  /** Write-downs of returned goods to recoverable value (included in cogsMinor). */
  readonly returnWriteDownMinor: number;
  readonly assumptions: readonly DisclosedAssumption[];
  readonly confirmedZeros: readonly string[];
}

/** Half-up rounding of a/b for non-negative integers, exactly (BigInt), returned as a number. */
function divRoundHalfUp(a: bigint, b: bigint): number {
  return Number((a * 2n + b) / (b * 2n));
}

function isUnits(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

export function computeGrossProfit(input: GrossProfitInput): Result<GrossProfitResult> {
  const traceId = newTraceId();
  if (!isRuleApproved(input.approvedRules, 'BL01')) {
    return errResult('PENDING_BUSINESS_RULE', [{ field: 'BL01', message: 'M07 gross profit requires the active cash foundation rule (BL01).' }], traceId);
  }

  const missing: string[] = [];
  const assumptions: DisclosedAssumption[] = [];
  const confirmedZeros: string[] = [];
  const resolve = (txnId: string, name: string, c: CostComponent | undefined): number => {
    if (!c || c.status === 'UNKNOWN') {
      missing.push(`${txnId}.${name}`);
      return 0;
    }
    if (c.status === 'CONFIRMED_ZERO') {
      confirmedZeros.push(`${txnId}.${name}`);
      return 0;
    }
    if (!isUnits(c.amountMinor)) throw new RangeError(`${txnId}.${name} must be non-negative integer minor units.`);
    if (c.status === 'ASSUMED') {
      if (typeof c.note !== 'string' || c.note.trim() === '') throw new RangeError(`${txnId}.${name}: an assumption must say what was assumed.`);
      assumptions.push({ txnId, component: name, amountMinor: c.amountMinor, note: c.note });
    }
    return c.amountMinor;
  };

  try {
    if (!input.openingInventory) {
      missing.push('openingInventory');
    } else if (!isUnits(input.openingInventory.qty) || !isUnits(input.openingInventory.costMinor)) {
      throw new RangeError('openingInventory qty and cost must be non-negative integers.');
    }
    let qty = BigInt(input.openingInventory?.qty ?? 0);
    let cost = BigInt(input.openingInventory?.costMinor ?? 0);
    let revenue = 0;
    let cogs = 0;
    let lastDate = '';
    const seen = new Set<string>();
    const salesById = new Map<string, { qty: number; cogs: number; price?: number; legacyReturns: boolean }>();
    const returnedBySale = new Map<string, number>();
    const priorPeriodSaleRefs = new Set<string>();
    const returnedUnitsPendingTreatment: ReturnedUnitsPending[] = [];
    const returns: ReturnTreatment[] = [];
    let quarantinedQty = 0;
    let quarantinedValue = 0;
    let writeDowns = 0;

    for (const t of input.transactions) {
      if (seen.has(t.txnId)) throw new RangeError(`Duplicate transaction ${t.txnId}.`);
      seen.add(t.txnId);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(t.date) || t.date < lastDate) throw new RangeError(`Transaction ${t.txnId}: dates must be ISO and in transaction order.`);
      lastDate = t.date;
      if (!isUnits(t.qty) || t.qty === 0) throw new RangeError(`Transaction ${t.txnId}: qty must be a positive whole number of units.`);

      if (t.kind === 'RECEIPT') {
        if (!isUnits(t.purchaseCostMinor)) throw new RangeError(`Receipt ${t.txnId}: purchase cost must be non-negative integer minor units.`);
        const freight = resolve(t.txnId, 'freight', t.freight);
        const discount = resolve(t.txnId, 'purchaseDiscount', t.purchaseDiscount);
        const tax = resolve(t.txnId, 'nonRecoverableTax', t.nonRecoverableTax);
        const landed = t.purchaseCostMinor + freight - discount + tax;
        if (landed < 0) throw new RangeError(`Receipt ${t.txnId}: discount exceeds the landed cost.`);
        qty += BigInt(t.qty);
        cost += BigInt(landed);
        continue;
      }

      if (t.kind === 'RETURN') {
        if (t.condition !== 'RESALEABLE' && t.condition !== 'NON_RESALEABLE' && t.condition !== 'UNKNOWN') {
          throw new RangeError(`Return ${t.txnId}: condition must be RESALEABLE, NON_RESALEABLE or UNKNOWN.`);
        }
        for (const [f, v] of [['originalUnitCostMinor', t.originalUnitCostMinor], ['revenueReversalMinor', t.revenueReversalMinor], ['recoverableValueMinor', t.recoverableValueMinor]] as const) {
          if (v !== undefined && !isUnits(v)) throw new RangeError(`Return ${t.txnId}: ${f} must be non-negative integer minor units.`);
        }
        let revenueReversal: number | undefined;
        let originalCost: number | undefined;
        const sale = salesById.get(t.originalSaleTxnId);
        if (sale) {
          if (t.priorPeriodSale) throw new RangeError(`Return ${t.txnId}: sale ${t.originalSaleTxnId} is in this period; priorPeriodSale must not be set.`);
          if (sale.legacyReturns) throw new RangeError(`Return ${t.txnId}: sale ${t.originalSaleTxnId} already deducts returns in its own returns component; recording both would count the return twice.`);
          const prior = returnedBySale.get(t.originalSaleTxnId) ?? 0;
          if (prior + t.qty > sale.qty) throw new RangeError(`Return ${t.txnId}: ${prior + t.qty} units returned against sale ${t.originalSaleTxnId} of ${sale.qty}.`);
          returnedBySale.set(t.originalSaleTxnId, prior + t.qty);
          // Original recognised cost of the returned units: the sale's COGS, pro rata (exact, half-up).
          originalCost = divRoundHalfUp(BigInt(sale.cogs) * BigInt(t.qty), BigInt(sale.qty));
          if (sale.price === undefined) missing.push(`${t.txnId}.revenueReversal`);
          else revenueReversal = sale.price * t.qty;
        } else if (t.priorPeriodSale === true) {
          if (seen.has(t.originalSaleTxnId)) throw new RangeError(`Return ${t.txnId}: ${t.originalSaleTxnId} is not a sale.`);
          priorPeriodSaleRefs.add(t.originalSaleTxnId);
          if (t.originalUnitCostMinor === undefined) missing.push(`${t.txnId}.originalCost`);
          else originalCost = t.originalUnitCostMinor * t.qty;
          if (t.revenueReversalMinor === undefined) missing.push(`${t.txnId}.revenueReversal`);
          else revenueReversal = t.revenueReversalMinor;
        } else {
          throw new RangeError(`Return ${t.txnId}: original sale ${String(t.originalSaleTxnId)} is not an earlier sale (set priorPeriodSale for a sale outside this list).`);
        }

        if (t.condition === 'UNKNOWN') {
          returnedUnitsPendingTreatment.push({ txnId: t.txnId, originalSaleTxnId: t.originalSaleTxnId, qty: t.qty, condition: t.condition });
          missing.push(`${t.txnId}.returnCondition`);
          continue;
        }
        if (revenueReversal !== undefined) revenue -= revenueReversal;
        if (originalCost === undefined) continue; // missing original cost: listed, valuation not invented
        cogs -= originalCost;
        if (t.condition === 'RESALEABLE') {
          // Restored at original recognised cost, subject to recoverability (an assessed lower value caps it).
          const restored = t.recoverableValueMinor !== undefined ? Math.min(originalCost, t.recoverableValueMinor) : originalCost;
          const writeDown = originalCost - restored;
          qty += BigInt(t.qty);
          cost += BigInt(restored);
          cogs += writeDown;
          writeDowns += writeDown;
          returns.push({ txnId: t.txnId, originalSaleTxnId: t.originalSaleTxnId, qty: t.qty, condition: 'RESALEABLE', revenueReversalMinor: revenueReversal ?? 0, cogsReversalMinor: originalCost, restoredToInventoryMinor: restored, quarantinedValueMinor: 0, writeDownMinor: writeDown });
          continue;
        }
        // NON_RESALEABLE: quarantined at recoverable value per the configured method.
        let recoverable: number | undefined;
        if (input.recoverableValueMethod === 'FULL_WRITE_OFF') recoverable = 0;
        else if (input.recoverableValueMethod === 'ASSESSED_RECOVERABLE_VALUE') {
          if (t.recoverableValueMinor !== undefined) {
            recoverable = Math.max(0, Math.min(originalCost, t.recoverableValueMinor));
          } else if (t.estimatedProceedsMinor !== undefined) {
            const net = t.estimatedProceedsMinor - (t.recoveryCostsMinor ?? 0);
            recoverable = Math.max(0, Math.min(originalCost, net));
          } else {
            missing.push(`${t.txnId}.recoverableValue`);
          }
        } else {
          missing.push('returns.recoverableValueMethod');
        }
        if (recoverable === undefined) continue;
        const writeDown = originalCost - recoverable;
        cogs += writeDown;
        writeDowns += writeDown;
        quarantinedQty += t.qty;
        quarantinedValue += recoverable;
        returns.push({ txnId: t.txnId, originalSaleTxnId: t.originalSaleTxnId, qty: t.qty, condition: 'NON_RESALEABLE', revenueReversalMinor: revenueReversal ?? 0, cogsReversalMinor: originalCost, restoredToInventoryMinor: 0, quarantinedValueMinor: recoverable, writeDownMinor: writeDown });
        continue;
      }

      // SALE: cost at the weighted average of what is on hand now (existing + new).
      if (priorPeriodSaleRefs.has(t.txnId)) throw new RangeError(`Sale ${t.txnId} appears after a return that called it a prior-period sale.`);
      if (BigInt(t.qty) > qty) {
        return errResult('INCOMPLETE', [{ field: t.txnId, message: `Sale of ${t.qty} units exceeds the ${qty} units on hand; inventory is not verified.` }], traceId);
      }
      const saleCost = divRoundHalfUp(cost * BigInt(t.qty), qty);
      cogs += saleCost;
      cost -= BigInt(saleCost);
      qty -= BigInt(t.qty);
      const legacyReturns = !!t.returns && (t.returns.status === 'KNOWN' || t.returns.status === 'ASSUMED') && t.returns.amountMinor > 0;
      salesById.set(t.txnId, { qty: t.qty, cogs: saleCost, ...(isUnits(t.netUnitPriceMinor) ? { price: t.netUnitPriceMinor } : {}), legacyReturns });
      if (t.netUnitPriceMinor === undefined) {
        missing.push(`${t.txnId}.netUnitPrice`);
      } else if (!isUnits(t.netUnitPriceMinor)) {
        throw new RangeError(`Sale ${t.txnId}: price must be non-negative integer minor units.`);
      } else {
        revenue += t.qty * t.netUnitPriceMinor;
      }
      revenue -= resolve(t.txnId, 'returns', t.returns);
    }

    const available = missing.length === 0;
    const uniqueMissing = Array.from(new Set(missing));
    const gp = available ? revenue - cogs : null;
    const margin = gp === null || revenue === 0 ? null : divRoundSigned(gp * 10000, revenue);
    const onlyLandedMissing =
      !available &&
      uniqueMissing.length > 0 &&
      uniqueMissing.every((m) => /\.(freight|purchaseDiscount|nonRecoverableTax)$/.test(m));
    const provisionalGp = onlyLandedMissing ? revenue - cogs : null;
    const provisionalMargin =
      provisionalGp === null || revenue === 0 ? null : divRoundSigned(provisionalGp * 10000, revenue);
    return okResult(
      {
        engineVersion: 'm07-gp-v0.4',
        available,
        missing: uniqueMissing,
        revenueMinor: available ? revenue : null,
        cogsMinor: available ? cogs : null,
        grossProfitMinor: gp,
        grossMarginBp: margin,
        provisionalGrossProfitMinor: provisionalGp,
        provisionalGrossMarginBp: provisionalMargin,
        provisionalBasis: onlyLandedMissing ? 'EXCLUDING_UNSTATED_LANDED_COST_COMPONENTS' : null,
        closingInventoryQty: input.openingInventory ? Number(qty) : null,
        returnedUnitsPendingTreatment,
        closingInventoryCostMinor: available ? Number(cost) : null,
        returns,
        quarantinedInventory: { qty: quarantinedQty, valueMinor: quarantinedValue },
        returnWriteDownMinor: writeDowns,
        assumptions,
        confirmedZeros,
      },
      1,
      traceId,
    );
  } catch (err) {
    if (err instanceof RangeError) return errResult('VALIDATION_ERROR', [{ field: 'transactions', message: err.message }], traceId);
    throw err;
  }
}

/** Half-away-from-zero rounding for a signed ratio of safe integers. */
function divRoundSigned(a: number, b: number): number {
  const neg = a < 0 !== b < 0;
  const r = divRoundHalfUp(BigInt(Math.abs(a)), BigInt(Math.abs(b)));
  return neg ? -r : r;
}

/**
 * Incremental GP = scenario GP − baseline GP. Only defined when both are available; the caller
 * is responsible for consistent periods and assumptions (both results are returned for audit).
 */
export function incrementalGrossProfit(baseline: GrossProfitResult, scenario: GrossProfitResult): number | null {
  if (baseline.grossProfitMinor === null || scenario.grossProfitMinor === null) return null;
  return scenario.grossProfitMinor - baseline.grossProfitMinor;
}
