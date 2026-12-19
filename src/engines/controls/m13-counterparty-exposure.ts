import { convertMinor, FxPolicy, SelectedRate, selectRate } from '../finance/fx';
import type { BusinessSnapshot } from '../../services/m02-business-twin';
import type { HoldView } from '../../services/m02-cash-projection';
import type { DecisionVersionRecord } from '../../services/m05-decision-intake';

/**
 * M13 — Counterparty exposure control (Swetha 2026-12-18, J-counterparty).
 *
 * - Supplier/customer exposure limits are business settings (M04 `counterparty.decisionExposureLimit`
 *   and `counterparty.cumulativeExposureLimit`, counterparty-specific over ORG), separate from
 *   approval authority. Absent limits = the control is not configured: never zero, never unlimited.
 * - Decision exposure: this decision plus its CONFIRMED economically related decisions (M05 links)
 *   with the same counterparty. A shared counterparty alone is not a relationship, so unrelated
 *   decisions with the same supplier count only towards the cumulative limit.
 * - Cumulative exposure: open obligations to the counterparty in the decision's pinned snapshot
 *   (PO claim = payable + uninvoiced commitment from the PO/invoice reconciliation, so PO and
 *   invoice amounts are never double counted; plus unmatched payables), other active decisions
 *   with the counterparty (in-flight proposals at cost; reserved decisions through their unbound
 *   cash holds, and bound holds whose obligation is not yet in the data), and this decision.
 * - Amounts are converted into the limit currency with validated dated rates (Swetha D), rounded
 *   up (conservative). Any unknown amount, ambiguous supplier or missing/stale rate makes the check
 *   UNAVAILABLE, which fails the control closed.
 */
export const COUNTERPARTY_EXPOSURE_ENGINE_VERSION = 'm13-counterparty-v1';

export interface MoneyLimitView {
  readonly amountMinor: string;
  readonly currency: string;
}

export type ExposureComponentKind =
  | 'THIS_DECISION'
  | 'RELATED_DECISION'
  | 'OPEN_PO_CLAIM'
  | 'UNMATCHED_PAYABLE'
  | 'IN_FLIGHT_DECISION'
  | 'UNBOUND_HOLD'
  | 'BOUND_HOLD_NOT_IN_DATA';

export interface ExposureComponent {
  readonly kind: ExposureComponentKind;
  readonly ref: string;
  readonly originalCurrency: string;
  readonly originalMinor: number;
  readonly convertedMinor: number;
  readonly rate?: SelectedRate;
}

export interface ExposureCheck {
  readonly status: 'NOT_CONFIGURED' | 'WITHIN' | 'EXCEEDED' | 'UNAVAILABLE';
  readonly limit?: MoneyLimitView;
  readonly exposureMinor?: number;
  readonly warningTriggered?: boolean;
  readonly exposureReducingAllowed?: boolean;
  readonly components: readonly ExposureComponent[];
  readonly reasons: readonly string[];
}

export interface CounterpartyExposureAssessment {
  readonly engineVersion: typeof COUNTERPARTY_EXPOSURE_ENGINE_VERSION;
  readonly counterpartyId: string;
  readonly decisionLimit: ExposureCheck;
  readonly cumulativeLimit: ExposureCheck;
  /** M04 setting references the limits came from (for revalidation and the Passport). */
  readonly limitRefs: readonly string[];
  readonly notes: readonly string[];
}

export interface CounterpartyExposureInput {
  readonly decision: DecisionVersionRecord;
  /** Confirmed related decisions (C8); only those with the same counterparty count. */
  readonly relatedDecisions: readonly DecisionVersionRecord[];
  readonly decisionLimit?: MoneyLimitView;
  readonly cumulativeLimit?: MoneyLimitView;
  readonly limitRefs: readonly string[];
  /** Swetha 2026-12-19 #9: warning threshold % (default 80 when omitted). */
  readonly warningThresholdPct?: number;
  /** True when the proposed transaction reduces exposure (remains permissible even if existing > limit). */
  readonly exposureReducing?: boolean;
  /** The decision's pinned snapshot; null = unavailable. Needed only for the cumulative limit. */
  readonly snapshot: BusinessSnapshot | null;
  /** Undefined = no FX policy configured: only same-currency amounts can be used. */
  readonly fx?: FxPolicy;
  /** Other decisions (this one excluded): in-flight proposals and reserved holds. */
  readonly others: {
    readonly inFlight: readonly DecisionVersionRecord[];
    readonly holds: readonly HoldView[];
    /** The decision record behind each hold, by decisionId (to find its counterparty). */
    readonly holdDecisions: ReadonlyMap<string, DecisionVersionRecord>;
    readonly note: string;
  };
}

export const supplierCounterparty = (d: DecisionVersionRecord): string | undefined => (d.supplierId?.trim() ? `SUPPLIER.${d.supplierId.trim()}` : undefined);

/** Decision cost in minor units of its currency (payments reconcile exactly to quantity × price in M05). */
function decisionCostMinor(d: DecisionVersionRecord): bigint {
  return BigInt(d.quantity) * BigInt(d.unitPriceMinor);
}

class Converter {
  readonly reasons: string[] = [];
  constructor(
    private readonly target: string,
    private readonly snapshot: BusinessSnapshot | null,
    private readonly fx: FxPolicy | undefined,
    private readonly dataDate: string | undefined,
  ) {}

  convert(kind: ExposureComponentKind, ref: string, currency: string | undefined, amount: bigint, contractRef?: string): ExposureComponent | null {
    if (!currency) {
      this.reasons.push(`${ref}: currency not stated.`);
      return null;
    }
    if (amount > BigInt(Number.MAX_SAFE_INTEGER)) {
      this.reasons.push(`${ref}: amount exceeds the supported range.`);
      return null;
    }
    const n = Number(amount);
    if (currency === this.target) return { kind, ref, originalCurrency: currency, originalMinor: n, convertedMinor: n };
    if (!this.fx || !this.dataDate) {
      this.reasons.push(`${ref}: ${currency} → ${this.target} needs a validated dated rate and a configured maximum rate age.`);
      return null;
    }
    const sel = selectRate(this.snapshot?.fxRates ?? [], currency, this.target, this.dataDate, this.fx, contractRef ? { contractRef } : {});
    if (!sel.ok) {
      this.reasons.push(`${ref}: ${sel.message}`);
      return null;
    }
    return { kind, ref, originalCurrency: currency, originalMinor: n, convertedMinor: convertMinor(n, sel.rate, 'OUTFLOW'), rate: sel.rate };
  }
}

function check(
  limit: MoneyLimitView | undefined,
  components: readonly ExposureComponent[],
  reasons: readonly string[],
  warningThresholdPct = 80,
  exposureReducing = false,
): ExposureCheck {
  if (!limit) return { status: 'NOT_CONFIGURED', components: [], reasons: [] };
  if (reasons.length > 0) return { status: 'UNAVAILABLE', limit, components, reasons };
  const total = components.reduce((s, c) => s + BigInt(c.convertedMinor), 0n);
  const limitVal = BigInt(limit.amountMinor);
  const exceeded = total > limitVal;
  const warningTriggered = total * 100n >= limitVal * BigInt(warningThresholdPct);
  if (exceeded && exposureReducing) {
    return {
      status: 'WITHIN',
      limit,
      exposureMinor: Number(total),
      warningTriggered,
      exposureReducingAllowed: true,
      components,
      reasons: [],
    };
  }
  return { status: exceeded ? 'EXCEEDED' : 'WITHIN', limit, exposureMinor: Number(total), warningTriggered, components, reasons: [] };
}

export function assessCounterpartyExposure(input: CounterpartyExposureInput): CounterpartyExposureAssessment {
  const cp = supplierCounterparty(input.decision);
  const notes: string[] = [];
  const base = { engineVersion: COUNTERPARTY_EXPOSURE_ENGINE_VERSION, limitRefs: input.limitRefs } as const;
  if (!cp) {
    const unavailable = (limit?: MoneyLimitView): ExposureCheck =>
      limit ? { status: 'UNAVAILABLE', limit, components: [], reasons: ['The decision names no counterparty.'] } : { status: 'NOT_CONFIGURED', components: [], reasons: [] };
    return { ...base, counterpartyId: 'UNKNOWN', decisionLimit: unavailable(input.decisionLimit), cumulativeLimit: unavailable(input.cumulativeLimit), notes };
  }
  const dataDate = input.snapshot?.asOf;
  const own = input.decision;

  // ---- decision limit: this decision + confirmed related decisions with the same counterparty ----
  let decisionLimit: ExposureCheck = { status: 'NOT_CONFIGURED', components: [], reasons: [] };
  if (input.decisionLimit) {
    const conv = new Converter(input.decisionLimit.currency, input.snapshot, input.fx, dataDate);
    const parts: ExposureComponent[] = [];
    const push = (c: ExposureComponent | null) => c && parts.push(c);
    push(conv.convert('THIS_DECISION', `decision ${own.decisionId} v${own.recordVersion}`, own.currency, decisionCostMinor(own), own.fxContractRef));
    for (const r of input.relatedDecisions) {
      if (supplierCounterparty(r) !== cp) continue;
      push(conv.convert('RELATED_DECISION', `related decision ${r.decisionId} v${r.recordVersion}`, r.currency, decisionCostMinor(r), r.fxContractRef));
    }
    decisionLimit = check(input.decisionLimit, parts, conv.reasons, input.warningThresholdPct ?? 80, input.exposureReducing ?? false);
  }

  // ---- cumulative limit: open obligations + other active decisions + this decision ----
  let cumulativeLimit: ExposureCheck = { status: 'NOT_CONFIGURED', components: [], reasons: [] };
  if (input.cumulativeLimit) {
    const conv = new Converter(input.cumulativeLimit.currency, input.snapshot, input.fx, dataDate);
    const parts: ExposureComponent[] = [];
    const push = (c: ExposureComponent | null) => c && parts.push(c);
    const snap = input.snapshot;
    if (!snap) {
      conv.reasons.push(`The decision's pinned snapshot ${own.snapshotId} is unavailable; open obligations cannot be established.`);
    } else {
      const poSuppliers = new Map<string, Set<string>>();
      for (const p of snap.positions) {
        if (p.kind !== 'OPEN_PO' || !p.poId) continue;
        const set = poSuppliers.get(p.poId) ?? new Set<string>();
        if (p.counterpartyId) set.add(p.counterpartyId);
        poSuppliers.set(p.poId, set);
      }
      const apCounterparty = new Map(snap.positions.filter((p) => p.kind === 'PAYABLE').map((p) => [p.resourceKey, p.counterpartyId]));
      const hasCpObligations = snap.positions.some((p) => (p.kind === 'OPEN_PO' || p.kind === 'PAYABLE') && p.counterpartyId === cp);
      const recon = snap.poReconciliation;
      if (!recon) {
        if (hasCpObligations) conv.reasons.push('The PO/invoice reconciliation is unavailable in the snapshot (payables missing); open obligations cannot be established without double counting.');
      } else {
        for (const line of recon.lines) {
          const suppliers = poSuppliers.get(line.poId);
          if (!suppliers || !suppliers.has(cp)) continue;
          if (suppliers.size > 1) {
            conv.reasons.push(`PO ${line.poId}: lines name more than one supplier (${[...suppliers].sort().join(', ')}).`);
            continue;
          }
          if (line.claimMinor === null) {
            conv.reasons.push(`PO ${line.poId}: the outstanding claim is unknown (PO value unconfirmed).`);
            continue;
          }
          if (!line.currencyVerified) {
            conv.reasons.push(`PO ${line.poId}: the PO currency is not verified.`);
            continue;
          }
          push(conv.convert('OPEN_PO_CLAIM', `PO ${line.poId}`, line.currency, BigInt(line.claimMinor)));
        }
        for (const u of recon.unmatched) {
          if (apCounterparty.get(`AP:${u.invoiceId}`) !== cp) continue;
          push(conv.convert('UNMATCHED_PAYABLE', `invoice ${u.invoiceId}`, u.currency, BigInt(u.payableMinor)));
        }
      }
      // Other active decisions with the same counterparty (a shared counterparty is not a relationship,
      // but it is exposure).
      for (const d of input.others.inFlight) {
        if (d.decisionId === own.decisionId || supplierCounterparty(d) !== cp) continue;
        push(conv.convert('IN_FLIGHT_DECISION', `decision ${d.decisionId} v${d.recordVersion}`, d.currency, decisionCostMinor(d), d.fxContractRef));
      }
      const obligationIds = new Set<string>();
      for (const p of snap.positions) {
        if (p.kind === 'PAYABLE' || p.kind === 'OPEN_PO') {
          obligationIds.add(p.canonicalObligationId.replace(/^AP:/, ''));
          if (p.poId) obligationIds.add(p.poId);
        }
      }
      const accountCurrency = new Map(snap.positions.filter((p) => p.kind === 'CASH').map((p) => [p.resourceKey, p.currency]));
      for (const h of input.others.holds) {
        if (h.decisionId === own.decisionId || !h.resourceKey.startsWith('CASH:')) continue;
        const held = input.others.holdDecisions.get(h.decisionId);
        if (!held) {
          conv.reasons.push(`Hold ${h.reservationId}: its decision cannot be loaded.`);
          continue;
        }
        if (supplierCounterparty(held) !== cp) continue;
        const cur = accountCurrency.get(h.resourceKey);
        if (h.heldUnboundMinor > 0) push(conv.convert('UNBOUND_HOLD', `hold ${h.reservationId}`, cur, BigInt(h.heldUnboundMinor)));
        if (h.convertedBoundMinor > 0 && !(h.obligationId && obligationIds.has(h.obligationId))) {
          push(conv.convert('BOUND_HOLD_NOT_IN_DATA', `hold ${h.reservationId} (bound)`, cur, BigInt(h.convertedBoundMinor)));
        }
      }
      notes.push(input.others.note);
    }
    push(conv.convert('THIS_DECISION', `decision ${own.decisionId} v${own.recordVersion}`, own.currency, decisionCostMinor(own), own.fxContractRef));
    cumulativeLimit = check(input.cumulativeLimit, parts, conv.reasons, input.warningThresholdPct ?? 80, input.exposureReducing ?? false);
  }

  return { ...base, counterpartyId: cp, decisionLimit, cumulativeLimit, notes };
}

export function describeExposure(name: string, c: ExposureCheck): string {
  if (c.status === 'UNAVAILABLE') return `${name} exposure cannot be established: ${c.reasons.join(' ')}`;
  const parts = c.components.map((x) => `${x.ref} ${x.convertedMinor}`).join(' + ');
  return c.status === 'WITHIN'
    ? `${name} exposure ${c.exposureMinor} ${c.limit!.currency} is within the limit ${c.limit!.amountMinor} (${parts}).`
    : `${name} exposure ${c.exposureMinor} ${c.limit!.currency} exceeds the limit ${c.limit!.amountMinor} (${parts}).`;
}
