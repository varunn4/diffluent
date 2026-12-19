/**
 * PO and invoice reconciliation (V0.3 Q5, V0.3.1 C1: Option A, match by poId).
 *
 *   Uninvoiced commitment = max(0, valid PO amount − matched invoice amount)
 *   Payable (unpaid invoices) = matched invoice amount − paid amount
 *   Outstanding claim        = payable + uninvoiced commitment
 *
 * - Invoices are matched to a PO by poId only; they are never allocated to lines without evidence.
 * - Invoice IDs are deduplicated. An identical repeat counts once; a conflicting repeat raises an
 *   exception and is assessed conservatively (the larger payable is kept).
 * - Invoicing above the PO value raises an OVER_INVOICED exception for control review. Validated
 *   liabilities stay in the claim, and the snapshot is never rejected because of it.
 * - Valid unmatched payables (no poId, or a poId with no open PO) are retained and flagged.
 * - Disputed amounts are shown separately and still counted in the claim (conservative).
 * - All amounts are integer minor units in one currency; an invoice in a different currency from
 *   its PO is not matched and is flagged (no FX conversion without a dated rate, Q1).
 *
 * - DEC-007 (decision 4): an amount is used as the PO value only when `valueConfirmed`. D05
 *   `outstandingMinor` is NOT assumed to be the PO value (awaiting Swetha, question J). For an
 *   unconfirmed PO with matched invoices, uninvoiced commitment, over-invoicing and claim are null
 *   (unknown, never zero) and PO_VALUE_UNCONFIRMED is raised; payable stays known. With no matched
 *   invoices the outstanding amount is the uninvoiced commitment under either interpretation.
 *
 * - Swetha 2026-12-18 (J): the meaning of D05 outstandingMinor is a per-source business setting.
 *   REMAINING_UNINVOICED_COMMITMENT: the amount IS the uninvoiced commitment (never netted
 *   against invoices again — no double counting); the PO value is the amended value, else the
 *   original value, when the source states them. TOTAL_PO_VALUE: the amount is the PO value.
 *   Original and amended PO values, cumulative invoiced (source-stated and matched) and unpaid
 *   balances stay separate fields. Over-invoicing is tested against the PO value when known.
 *
 * Pure data reconciliation: it decides nothing and approves nothing.
 */

/** What a PO amount means (from the approved per-source D05 setting, or a confirmed source). */
export type PoAmountBasis = 'PO_VALUE' | 'REMAINING_UNINVOICED' | 'UNCONFIRMED';

export interface PurchaseOrderAmount {
  readonly poId: string;
  /** Amount reported by the source. It is the valid PO value only when `valueConfirmed`. */
  readonly amountMinor: number;
  /**
   * True only when the source (or an approved mapping) states that `amountMinor` is the valid PO
   * amount after cancellations, credits and settlements. D05 rows are false (DEC-007).
   */
  readonly valueConfirmed: boolean;
  /** Swetha J: overrides `valueConfirmed` when present. */
  readonly basis?: PoAmountBasis;
  /** Source-stated original and amended PO values and cumulative invoiced amount (D05 optional columns). */
  readonly originalPoValueMinor?: number;
  readonly amendedPoValueMinor?: number;
  readonly invoicedToDateMinor?: number;
  /** Undefined when the source does not state it (D05 has no required currency column). */
  readonly currency?: string;
  readonly sourceRefs: readonly string[];
}

function basisOf(po: PurchaseOrderAmount): PoAmountBasis {
  return po.basis ?? (po.valueConfirmed ? 'PO_VALUE' : 'UNCONFIRMED');
}

function sumOpt(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined || b === undefined ? undefined : a + b;
}

export interface InvoiceAmount {
  readonly invoiceId: string;
  readonly poId?: string;
  readonly supplierId: string;
  readonly invoiceAmountMinor: number;
  readonly paidMinor: number;
  /** Outstanding balance as reported by the source system; checked against invoice − paid. */
  readonly outstandingMinor: number;
  readonly disputedMinor?: number;
  readonly currency: string;
  readonly sourceRef: string;
}

export type ReconciliationExceptionKind =
  | 'OVER_INVOICED'
  | 'DUPLICATE_INVOICE_CONFLICT'
  | 'INVOICE_BALANCE_MISMATCH'
  | 'OVERPAID_INVOICE'
  | 'CURRENCY_MISMATCH'
  | 'CURRENCY_UNVERIFIED'
  | 'PO_VALUE_UNCONFIRMED'
  | 'INVOICED_TO_DATE_MISMATCH'
  | 'PO_BALANCE_MISMATCH'
  | 'UNMATCHED_PAYABLE';

export interface ReconciliationException {
  readonly kind: ReconciliationExceptionKind;
  readonly poId?: string;
  readonly invoiceId?: string;
  readonly amountMinor: number;
  readonly message: string;
}

export interface PoReconciliationLine {
  readonly poId: string;
  /** The PO currency, or the matched invoices' currency when the PO does not state one (flagged). */
  readonly currency?: string;
  readonly currencyVerified: boolean;
  /** DEC-007: whether a PO value is known (stated by a confirmed source or derivable). */
  readonly valueConfirmed: boolean;
  readonly basis: PoAmountBasis;
  readonly originalPoValueMinor?: number;
  readonly amendedPoValueMinor?: number;
  /** Cumulative invoiced amount as the PO source states it (kept separate from matched invoices). */
  readonly sourceInvoicedToDateMinor?: number;
  /** Amount reported by the source (summed over its lines). */
  readonly sourceAmountMinor: number;
  /** The confirmed PO value; null when not confirmed. */
  readonly poAmountMinor: number | null;
  readonly invoicedMinor: number;
  readonly paidMinor: number;
  /** Null = unknown (unconfirmed PO value with matched invoices). Never read as zero. */
  readonly uninvoicedMinor: number | null;
  readonly payableMinor: number;
  /** Null = unknown; the payable part is still known through payableMinor. */
  readonly claimMinor: number | null;
  readonly overInvoicedMinor: number | null;
  readonly disputedMinor: number;
  /** Lineage: PO → invoices (payments are carried on each invoice). */
  readonly invoiceIds: readonly string[];
  readonly sourceRefs: readonly string[];
}

export interface UnmatchedPayable {
  readonly invoiceId: string;
  readonly poId?: string;
  readonly currency: string;
  readonly payableMinor: number;
  readonly disputedMinor: number;
  readonly sourceRef: string;
}

export interface PoReconciliationResult {
  readonly engineVersion: 'po-recon-v0.4';
  readonly lines: readonly PoReconciliationLine[];
  readonly unmatched: readonly UnmatchedPayable[];
  readonly exceptions: readonly ReconciliationException[];
}

function payableOf(inv: InvoiceAmount): number {
  return Math.max(0, inv.invoiceAmountMinor - inv.paidMinor);
}

export function reconcilePurchaseOrders(pos: readonly PurchaseOrderAmount[], invoices: readonly InvoiceAmount[]): PoReconciliationResult {
  const exceptions: ReconciliationException[] = [];

  // 1. Deduplicate invoice IDs.
  const byId = new Map<string, InvoiceAmount>();
  for (const inv of invoices) {
    const prev = byId.get(inv.invoiceId);
    if (!prev) {
      byId.set(inv.invoiceId, inv);
      continue;
    }
    const same =
      prev.poId === inv.poId &&
      prev.invoiceAmountMinor === inv.invoiceAmountMinor &&
      prev.paidMinor === inv.paidMinor &&
      prev.currency === inv.currency;
    if (!same) {
      const keep = payableOf(inv) > payableOf(prev) ? inv : prev;
      byId.set(inv.invoiceId, keep);
      exceptions.push({
        kind: 'DUPLICATE_INVOICE_CONFLICT',
        invoiceId: inv.invoiceId,
        poId: keep.poId,
        amountMinor: payableOf(keep),
        message: `Invoice ${inv.invoiceId} appears more than once with different values; the larger payable is used until it is resolved.`,
      });
    }
  }

  // 2. Per-invoice checks.
  for (const inv of byId.values()) {
    if (inv.paidMinor > inv.invoiceAmountMinor) {
      exceptions.push({
        kind: 'OVERPAID_INVOICE',
        invoiceId: inv.invoiceId,
        poId: inv.poId,
        amountMinor: inv.paidMinor - inv.invoiceAmountMinor,
        message: `Invoice ${inv.invoiceId} is paid above its amount.`,
      });
    }
    if (inv.outstandingMinor !== payableOf(inv)) {
      exceptions.push({
        kind: 'INVOICE_BALANCE_MISMATCH',
        invoiceId: inv.invoiceId,
        poId: inv.poId,
        amountMinor: Math.abs(inv.outstandingMinor - payableOf(inv)),
        message: `Invoice ${inv.invoiceId}: reported outstanding ${inv.outstandingMinor} differs from invoice − paid ${payableOf(inv)}.`,
      });
    }
  }

  // 3. Aggregate POs (several sources for one poId are summed; all must share a currency).
  const poById = new Map<string, PurchaseOrderAmount>();
  for (const po of pos) {
    const prev = poById.get(po.poId);
    if (!prev) {
      poById.set(po.poId, po);
    } else if (prev.currency !== po.currency) {
      exceptions.push({ kind: 'CURRENCY_MISMATCH', poId: po.poId, amountMinor: po.amountMinor, message: `PO ${po.poId} has lines in more than one currency.` });
    } else {
      // Lines of one PO share a basis only if every line does; otherwise the value is unconfirmed.
      const basis = basisOf(prev) === basisOf(po) ? basisOf(po) : 'UNCONFIRMED';
      poById.set(po.poId, {
        ...prev,
        amountMinor: prev.amountMinor + po.amountMinor,
        valueConfirmed: basis === 'PO_VALUE',
        basis,
        originalPoValueMinor: sumOpt(prev.originalPoValueMinor, po.originalPoValueMinor),
        amendedPoValueMinor: sumOpt(prev.amendedPoValueMinor, po.amendedPoValueMinor),
        invoicedToDateMinor: sumOpt(prev.invoicedToDateMinor, po.invoicedToDateMinor),
        sourceRefs: [...prev.sourceRefs, ...po.sourceRefs],
      });
    }
  }

  // 4. Match by poId.
  const matched = new Map<string, InvoiceAmount[]>();
  const unmatched: UnmatchedPayable[] = [];
  for (const inv of [...byId.values()].sort((a, b) => a.invoiceId.localeCompare(b.invoiceId))) {
    const po = inv.poId ? poById.get(inv.poId) : undefined;
    const already = po ? matched.get(po.poId) ?? [] : [];
    // A PO without a stated currency matches only invoices that agree with each other.
    const compatible = po && (po.currency === undefined ? already.every((i) => i.currency === inv.currency) : po.currency === inv.currency);
    if (po && compatible) {
      matched.set(po.poId, [...already, inv]);
      continue;
    }
    if (po) {
      exceptions.push({ kind: 'CURRENCY_MISMATCH', poId: po.poId, invoiceId: inv.invoiceId, amountMinor: inv.invoiceAmountMinor, message: `Invoice ${inv.invoiceId} currency ${inv.currency} differs from PO ${po.poId} (${po.currency ?? 'other matched invoices'}); not matched.` });
    }
    unmatched.push({ invoiceId: inv.invoiceId, poId: inv.poId, currency: inv.currency, payableMinor: payableOf(inv), disputedMinor: inv.disputedMinor ?? 0, sourceRef: inv.sourceRef });
    exceptions.push({
      kind: 'UNMATCHED_PAYABLE',
      invoiceId: inv.invoiceId,
      poId: inv.poId,
      amountMinor: payableOf(inv),
      message: inv.poId ? `Invoice ${inv.invoiceId} references PO ${inv.poId}, which is not an open PO; retained as an unmatched payable.` : `Invoice ${inv.invoiceId} has no PO; retained as an unmatched payable.`,
    });
  }

  const lines: PoReconciliationLine[] = [...poById.values()]
    .sort((a, b) => a.poId.localeCompare(b.poId))
    .map((po) => {
      const invs = matched.get(po.poId) ?? [];
      const invoicedMinor = invs.reduce((s, i) => s + i.invoiceAmountMinor, 0);
      const paidMinor = invs.reduce((s, i) => s + Math.min(i.paidMinor, i.invoiceAmountMinor), 0);
      const payableMinor = invoicedMinor - paidMinor;
      // DEC-007: without a known basis, invoiced amounts cannot be netted against the source
      // amount (it may already be net of invoicing). With nothing invoiced, both readings agree.
      const basis = basisOf(po);
      const statedValue = po.amendedPoValueMinor ?? po.originalPoValueMinor;
      let poValue: number | null;
      let uninvoicedMinor: number | null;
      if (basis === 'PO_VALUE') {
        poValue = po.amountMinor;
        uninvoicedMinor = Math.max(0, po.amountMinor - invoicedMinor);
      } else if (basis === 'REMAINING_UNINVOICED') {
        // Swetha J: the amount is already net of invoicing; it is never reduced again.
        poValue = statedValue ?? null;
        uninvoicedMinor = po.amountMinor;
      } else if (invs.length === 0) {
        poValue = null;
        uninvoicedMinor = po.amountMinor;
      } else {
        poValue = null;
        uninvoicedMinor = null;
      }
      const derivable = uninvoicedMinor !== null;
      const valueConfirmed = poValue !== null;
      const overInvoicedMinor = poValue !== null ? Math.max(0, invoicedMinor - poValue) : basis === 'UNCONFIRMED' && invs.length === 0 ? 0 : null;
      if (po.invoicedToDateMinor !== undefined && invs.length > 0 && po.invoicedToDateMinor !== invoicedMinor) {
        exceptions.push({
          kind: 'INVOICED_TO_DATE_MISMATCH',
          poId: po.poId,
          amountMinor: Math.abs(po.invoicedToDateMinor - invoicedMinor),
          message: `PO ${po.poId}: the PO source states ${po.invoicedToDateMinor} invoiced to date; matched invoices total ${invoicedMinor}. Both are kept; the difference needs review.`,
        });
      }
      if (basis === 'REMAINING_UNINVOICED' && statedValue !== undefined && po.invoicedToDateMinor !== undefined && statedValue - po.invoicedToDateMinor !== po.amountMinor) {
        exceptions.push({
          kind: 'PO_BALANCE_MISMATCH',
          poId: po.poId,
          amountMinor: Math.abs(statedValue - po.invoicedToDateMinor - po.amountMinor),
          message: `PO ${po.poId}: PO value ${statedValue} − invoiced to date ${po.invoicedToDateMinor} differs from the stated remaining commitment ${po.amountMinor}.`,
        });
      }
      if (!derivable) {
        exceptions.push({
          kind: 'PO_VALUE_UNCONFIRMED',
          poId: po.poId,
          amountMinor: po.amountMinor,
          message: `PO ${po.poId}: the source amount is not confirmed as the PO value, so uninvoiced commitment and claim are unknown; the payable is known. Awaiting the business decision on the D05 amount.`,
        });
      }
      if (overInvoicedMinor !== null && overInvoicedMinor > 0) {
        exceptions.push({
          kind: 'OVER_INVOICED',
          poId: po.poId,
          amountMinor: overInvoicedMinor,
          message: `PO ${po.poId} is invoiced ${overInvoicedMinor} above its value; validated liabilities are kept in the claim, pending control review.`,
        });
      }
      const currency = po.currency ?? invs[0]?.currency;
      if (po.currency === undefined && invs.length > 0) {
        exceptions.push({ kind: 'CURRENCY_UNVERIFIED', poId: po.poId, amountMinor: po.amountMinor, message: `PO ${po.poId} does not state a currency; its invoices' currency (${currency}) is used and must be verified.` });
      }
      return {
        poId: po.poId,
        currency,
        currencyVerified: po.currency !== undefined,
        valueConfirmed,
        basis,
        ...(po.originalPoValueMinor !== undefined ? { originalPoValueMinor: po.originalPoValueMinor } : {}),
        ...(po.amendedPoValueMinor !== undefined ? { amendedPoValueMinor: po.amendedPoValueMinor } : {}),
        ...(po.invoicedToDateMinor !== undefined ? { sourceInvoicedToDateMinor: po.invoicedToDateMinor } : {}),
        sourceAmountMinor: po.amountMinor,
        poAmountMinor: poValue,
        invoicedMinor,
        paidMinor,
        uninvoicedMinor,
        payableMinor,
        claimMinor: uninvoicedMinor === null ? null : payableMinor + uninvoicedMinor,
        overInvoicedMinor,
        disputedMinor: invs.reduce((s, i) => s + (i.disputedMinor ?? 0), 0),
        invoiceIds: invs.map((i) => i.invoiceId),
        sourceRefs: po.sourceRefs,
      };
    });

  return { engineVersion: 'po-recon-v0.4', lines, unmatched, exceptions };
}
