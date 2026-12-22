import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { hashContent } from '../domain/hash';
import { rememberResult, replayOrNull, requestHash } from '../domain/idempotency';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { Result } from '../domain/types';
import { CollisionReport, ProposalBundleItem, detectCollisions } from '../engines/collision/m11-collision';
import { FxPolicy } from '../engines/finance/fx';
import { DatedCashEvent } from '../engines/finance/m07-financial-sim';
import { CostComponent, GrossProfitResult, ReceiptTxn, SaleTxn, computeGrossProfit, incrementalGrossProfit } from '../engines/finance/m07-gross-profit';
import { StockEvent } from '../engines/operations/m08-operational-sim';
import { CustomerOrder, StockMovement, StockOutResult, classifyStockOut } from '../engines/operations/m08-stockout';
import { RuleApprovalSnapshot } from '../engines/registry';
import { RankingCriterion, generateRepairCandidates, validateRankingOrder } from '../engines/repair/m12-repair';
import { runStressTest } from '../engines/stress/m09-stress-testing';
import type { RuleSnapshotReader } from '../governance/business-rule-registry';
import type { ActiveReservationView, ReservationLine } from '../governance/m16-reservation';
import type { ActualEventRecord } from '../services/m19-execution';
import { RemainingScope, remainingScopeOf } from './remaining-scope';
import type { DecisionLifecycleRecord, LifecycleStage } from '../lifecycle/m17-lifecycle';
import { StoreWrite, TenantScopedStore } from '../repositories/interfaces';
import { BusinessSnapshot, ResourcePosition } from '../services/m02-business-twin';
import { CashProjection, CashProjectionInput, HoldView, projectCash } from '../services/m02-cash-projection';
import {
  ParameterRegistryService,
  resolveBusinessCalendar,
  resolveCashBuffer,
  resolveCashHorizonEnd,
  resolveD05ReceiptConfirmation,
  resolveFxMaxRateAge,
  resolvePlanningHorizonEnd,
  resolveRankingOrder,
  resolveSafetyStockPolicy,
  settingRefOf,
} from '../services/m04-parameters';
import type { DecisionVersionRecord } from '../services/m05-decision-intake';
import type { ScenarioRecord } from '../services/m06-scenarios';
import { PersistedComparisonReport, compareAnalysisRecords } from '../services/m14-comparison';
import { AnalysisBasis, AnalysisLatestPointer, AnalysisRecord, AnalysisStatus, AnalysisStepResult, latestPointerId } from './analysis-record';

/**
 * Workstream G — the analysis pipeline. The only writer of AnalysisRecords.
 *
 * One run analyses ONE decision version against its pinned, published snapshot under the current
 * policy epoch, with the business rules ACTIVE at that moment, and persists an immutable record of
 * every step (a pending rule or missing data is persisted as such, never skipped or faked):
 *
 *   cash        M02 dated cash projection and feasibility (BL01; Swetha A–D, F, H)     material
 *   stock-out   M08 stock-out classification (BL02)                                     material
 *   collision   M11 collective collision with every in-flight decision (BL01+BL02)      material
 *   gross-profit M07 GP with and without the decision (BL01)                            disclosed
 *   repair      M12 bounded repair when the decision is not feasible (BL01–BL03)        disclosed
 *   scenario.*  M06 scenario / M09 stress re-runs under scenario assumptions             disclosed
 *
 * The run is COMPLETE only when every material step is OK; INCOMPLETE when any material step is
 * pending a rule or missing information; FAILED when an engine fails unexpectedly. Disclosed
 * steps never make a run complete or incomplete on their own (engineering interpretation, to be
 * confirmed by the business owner: GP and repair inform ranking, not feasibility).
 *
 * The record, the latest-run pointer and a policy-epoch check commit together, so a run can never
 * be recorded against an epoch that moved while it ran.
 */
export const ANALYSIS_PIPELINE_VERSION = 'analysis-pipeline-v1';
export const MATERIAL_STEPS: readonly string[] = ['cash', 'stock-out', 'collision'];
const MAX_IN_FLIGHT = 25;
const MAX_SCENARIOS = 5;
const MAX_RECORD_CHARS = 200_000;
const HOLD_STAGES: readonly LifecycleStage[] = ['RESERVED', 'EXECUTING', 'PARTIALLY_EXECUTED'];
const IN_FLIGHT_STAGES: readonly LifecycleStage[] = ['SUBMITTED', 'EVALUATING', 'REVIEW', 'PENDING_APPROVAL', 'APPROVED_PENDING_RESERVE'];

type Overrides = readonly { readonly variable: string; readonly value: string }[];

// ---------------------------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------------------------
export interface CashSettings {
  readonly horizonEnd?: string;
  readonly buffer?: { readonly amountMinor: string; readonly currency: string };
  readonly fx?: FxPolicy;
  readonly refs: readonly string[];
  readonly missing: readonly string[];
}

export interface StockSettings {
  readonly planningHorizonEnd?: string;
  readonly safetyStockPolicy?: 'HARD' | 'SOFT';
  readonly refs: readonly string[];
}

export interface AnalysisSettingsPort {
  baseCurrency(tenantId: string): Promise<{ readonly currency: string; readonly ref: string } | undefined>;
  cash(tenantId: string, dataDate: string, overrides: Overrides): Promise<CashSettings>;
  stock(tenantId: string, dataDate: string, scope: { readonly locationId?: string; readonly sku?: string }, overrides: Overrides): Promise<StockSettings>;
  receiptConfirmation(tenantId: string, sourceId: string | undefined): Promise<{ readonly confirmed?: boolean; readonly ref?: string }>;
  rankingOrder(tenantId: string, overrides: Overrides): Promise<{ readonly order?: readonly string[]; readonly ref?: string }>;
}

/** Other decisions' claims on the same resources. Listing is eventually consistent on Forge. */
export interface PortfolioPort {
  otherCommitments(tenantId: string, excludeDecisionId: string): Promise<{ readonly holds: readonly HoldView[]; readonly inFlight: readonly DecisionVersionRecord[]; readonly note: string }>;
}

export interface AnalysisPipelineDeps {
  readonly analyses: TenantScopedStore<AnalysisRecord>;
  readonly pointers: TenantScopedStore<AnalysisLatestPointer>;
  readonly decisions: { getDecision(tenantId: string, decisionId: string): Promise<DecisionVersionRecord | null> };
  readonly snapshots: { loadSnapshot(tenantId: string, snapshotId: string): Promise<BusinessSnapshot | null> };
  readonly rules: RuleSnapshotReader;
  readonly epochs: { headCheck(tenantId: string): Promise<{ readonly epoch: number; readonly check: StoreWrite | null }> };
  readonly settings: AnalysisSettingsPort;
  readonly portfolio: PortfolioPort;
  readonly scenarios?: { getScenario(tenantId: string, scenarioId: string): Promise<ScenarioRecord | null> };
  /**
   * M20/M21: the decision's own reservation lines (M16, every version its header references) and
   * its recorded actuals (M19), so a run analyses the remaining scope. Absent = the version is
   * analysed as entered (nothing executed is known).
   */
  readonly execution?: {
    ownLines(tenantId: string, decisionId: string): Promise<readonly ReservationLine[]>;
    actuals(tenantId: string, decisionId: string): Promise<readonly ActualEventRecord[]>;
  };
  readonly now?: () => string;
}

// ---------------------------------------------------------------------------------------------
// Production adapters
// ---------------------------------------------------------------------------------------------
async function incompleteAsMissing<T>(key: string, missing: string[], f: () => Promise<T>): Promise<T | undefined> {
  try {
    return await f();
  } catch (err) {
    if (err instanceof DiffluentError && err.code === 'INCOMPLETE') {
      missing.push(key);
      return undefined;
    }
    throw err;
  }
}

/** M04 + M01 adapter. Nothing unset is replaced by a value; it is reported. */
export function registryAnalysisSettings(
  reg: () => ParameterRegistryService,
  org: { activeBaseCurrency(tenantId: string): Promise<{ readonly currency: string; readonly ref: string } | undefined> },
): AnalysisSettingsPort {
  return {
    baseCurrency: (tenantId) => org.activeBaseCurrency(tenantId),
    async cash(tenantId, dataDate, overrides) {
      const missing: string[] = [];
      const refs: string[] = [];
      const horizon = await incompleteAsMissing('cash.horizon', missing, () => resolveCashHorizonEnd(reg(), tenantId, dataDate, overrides));
      const buffer = await resolveCashBuffer(reg(), tenantId, overrides);
      const age = await incompleteAsMissing('fx.maxRateAge', missing, () => resolveFxMaxRateAge(reg(), tenantId, overrides));
      const cal = await resolveBusinessCalendar(reg(), tenantId);
      for (const r of [horizon, buffer, age, cal]) for (const u of r?.used ?? []) refs.push(settingRefOf(u));
      // Swetha D: scenario and stress FX rates are scenario assumptions (`fx.rate:<BASE>/<QUOTE>`).
      const scenarioRates = overrides.filter((o) => o.variable.startsWith('fx.rate:')).map((o) => ({ pair: o.variable.slice('fx.rate:'.length), rate: o.value }));
      return {
        ...(horizon ? { horizonEnd: horizon.horizonEnd } : {}),
        ...(buffer.buffer ? { buffer: buffer.buffer } : {}),
        ...(age ? { fx: { maxAgeBusinessDays: age.businessDays, ...(cal.calendar ? { calendar: cal.calendar } : {}), ...(scenarioRates.length ? { scenarioRates } : {}) } } : {}),
        refs,
        missing,
      };
    },
    async stock(tenantId, dataDate, scope, overrides) {
      const h = await resolvePlanningHorizonEnd(reg(), tenantId, dataDate, scope, overrides);
      const s = await resolveSafetyStockPolicy(reg(), tenantId, scope, overrides);
      return {
        ...(h.horizonEnd ? { planningHorizonEnd: h.horizonEnd } : {}),
        ...(s.mode ? { safetyStockPolicy: s.mode } : {}),
        refs: [...h.used, ...s.used].map(settingRefOf),
      };
    },
    async receiptConfirmation(tenantId, sourceId) {
      const r = await resolveD05ReceiptConfirmation(reg(), tenantId, sourceId);
      return r.confirmed === undefined ? {} : { confirmed: r.confirmed, ref: settingRefOf(r.used[0]!) };
    },
    async rankingOrder(tenantId, overrides) {
      try {
        const r = await resolveRankingOrder(reg(), tenantId, overrides);
        return { order: r.order, ref: settingRefOf(r.used[0]!) };
      } catch (err) {
        if (err instanceof DiffluentError && err.code === 'INCOMPLETE') return {};
        throw err;
      }
    },
  };
}

/** M17 + M05 + M16 adapter: holds of reserved/executing decisions and in-flight proposals. */
export class StorePortfolioReader implements PortfolioPort {
  constructor(
    private readonly lifecycle: TenantScopedStore<DecisionLifecycleRecord>,
    private readonly decisions: { getDecision(tenantId: string, decisionId: string): Promise<DecisionVersionRecord | null> },
    private readonly reservations: {
      getActiveReservation(tenantId: string, decisionId: string, decisionVersion: number): Promise<ActiveReservationView | null>;
      /** Every line the decision's reservation header references, whatever the lifecycle stage. */
      getDecisionHolds?(tenantId: string, decisionId: string): Promise<readonly ReservationLine[]>;
    },
  ) {}

  async otherCommitments(tenantId: string, excludeDecisionId: string) {
    const holds: HoldView[] = [];
    const inFlight: DecisionVersionRecord[] = [];
    const records = (await this.lifecycle.listByTenant(tenantId)).filter((r) => r.decisionId !== excludeDecisionId).sort((a, b) => a.decisionId.localeCompare(b.decisionId));
    for (const rec of records) {
      // Holds stay until released or expired (BL05 V02): a STALE or recovering decision keeps them.
      const lines = this.reservations.getDecisionHolds
        ? await this.reservations.getDecisionHolds(tenantId, rec.decisionId)
        : HOLD_STAGES.includes(rec.stage)
          ? (await this.reservations.getActiveReservation(tenantId, rec.decisionId, rec.decisionVersion))?.lines ?? []
          : [];
      {
        for (const l of lines) {
          if (l.heldUnboundMinor <= 0 && l.convertedBoundMinor <= 0) continue;
          holds.push({
            decisionId: l.decisionId,
            reservationId: l.reservationId,
            resourceKey: l.resourceKey,
            heldUnboundMinor: l.heldUnboundMinor,
            convertedBoundMinor: l.convertedBoundMinor,
            ...(l.obligationId ? { obligationId: l.obligationId } : {}),
            ...(l.requiredDate ? { requiredDate: l.requiredDate } : {}),
          });
        }
      }
      if (IN_FLIGHT_STAGES.includes(rec.stage)) {
        const d = await this.decisions.getDecision(tenantId, rec.decisionId);
        if (d && d.recordVersion === rec.decisionVersion) inFlight.push(d);
      }
    }
    return {
      holds,
      inFlight,
      note: 'Other decisions are listed from M17 (eventually consistent on Forge); reservation lines are read by key from M16. A decision re-approving a recovery version counts both its proposal and its old holds until the new reservation replaces them (conservative).',
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------
const WHOLE = /^(\d{1,12})(\.0+)?$/;
function wholeUnits(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const m = WHOLE.exec(v);
  return m ? Number(m[1]) : undefined;
}
const maxDate = (a: string, b: string) => (a > b ? a : b);

function component(v: number | undefined): CostComponent {
  return v === undefined ? { status: 'UNKNOWN' } : { status: 'KNOWN', amountMinor: v };
}

interface StockOrder extends CustomerOrder {
  readonly priceMinor?: number;
  readonly currency?: string;
  readonly expectedReturnsQty?: number;
}

interface StockReceipt {
  readonly id: string;
  readonly date: string;
  readonly qty: number;
  readonly confirmed: boolean;
  readonly unitPriceMinor?: number;
  readonly currency?: string;
  readonly freightMinor?: number;
  readonly purchaseDiscountMinor?: number;
  readonly nonRecoverableTaxMinor?: number;
}

interface StockContext {
  readonly sku: string;
  readonly locationId?: string;
  readonly position?: ResourcePosition;
  readonly opening?: { readonly qty: number; readonly verified: boolean };
  readonly safetyStock?: number;
  readonly orders: readonly StockOrder[];
  readonly receipts: readonly StockReceipt[];
  readonly decisionQty?: number;
  readonly issues: readonly string[];
  readonly settingRefs: readonly string[];
}

async function buildStockContext(tenantId: string, snap: BusinessSnapshot, d: DecisionVersionRecord, settings: AnalysisSettingsPort): Promise<StockContext> {
  const issues: string[] = [];
  const settingRefs: string[] = [];
  let locationId = d.locationId;
  if (!locationId) {
    const locs = Array.from(new Set(snap.positions.filter((p) => p.kind === 'STOCK' && p.sku === d.sku).map((p) => p.locationId!)));
    if (locs.length === 1) locationId = locs[0];
    else issues.push(locs.length === 0 ? 'DECISION_LOCATION_UNKNOWN: the decision names no location and the SKU has no stock position.' : 'DECISION_LOCATION_AMBIGUOUS: the decision names no location and the SKU is stocked at several.');
  }
  const position = locationId ? snap.positions.find((p) => p.kind === 'STOCK' && p.sku === d.sku && p.locationId === locationId) : undefined;
  const d04Clean = !snap.coverage.missingReportTypes.includes('D04_STOCK') && !(snap.coverage.partialReportTypes ?? []).includes('D04_STOCK') && !(snap.coverage.staleReportTypes ?? []).includes('D04_STOCK');
  let opening: StockContext['opening'];
  let safetyStock: number | undefined;
  if (locationId && !position) issues.push(`STOCK_POSITION_MISSING: no D04 position for ${d.sku} at ${locationId}.`);
  if (position) {
    const q = wholeUnits(position.actualQty);
    if (q === undefined) issues.push(`STOCK_QTY_NOT_WHOLE: ${position.resourceKey} quantity ${position.actualQty} is not a whole number of units.`);
    else opening = { qty: q, verified: d04Clean };
    safetyStock = wholeUnits(position.safetyStockQty);
    if (safetyStock === undefined) issues.push(`SAFETY_STOCK_UNKNOWN: ${position.resourceKey} has no whole-unit safety stock.`);
  }

  const orders: StockOrder[] = [];
  const receipts: StockReceipt[] = [];
  if (locationId) {
    for (const p of snap.positions) {
      if (p.kind === 'DEMAND' && p.sku === d.sku && p.locationId === locationId) {
        const q = wholeUnits(p.actualQty);
        if (q === undefined || !p.deliveryDate) {
          issues.push(`DEMAND_ROW_UNUSABLE: ${p.resourceKey} needs a delivery date and a whole-unit quantity.`);
          continue;
        }
        const ret = p.expectedReturnsQty === undefined ? undefined : wholeUnits(p.expectedReturnsQty);
        orders.push({
          orderId: p.resourceKey,
          dueDate: p.deliveryDate,
          qty: q,
          confirmation: p.demandConfirmation ?? 'UNKNOWN',
          ...(p.criticality ? { criticality: p.criticality } : {}),
          ...(p.priceMinor !== undefined ? { priceMinor: p.priceMinor } : {}),
          ...(p.currency ? { currency: p.currency } : {}),
          ...(ret !== undefined ? { expectedReturnsQty: ret } : {}),
        });
      } else if (p.kind === 'OPEN_PO' && p.sku === d.sku && p.locationId === locationId) {
        const q = wholeUnits(p.actualQty);
        if (q === undefined || !p.receiptDate) {
          issues.push(`PO_ROW_UNUSABLE: ${p.resourceKey} needs a receipt date and a whole-unit quantity.`);
          continue;
        }
        const conf = await settings.receiptConfirmation(tenantId, p.sourceId);
        if (conf.ref && !settingRefs.includes(conf.ref)) settingRefs.push(conf.ref);
        receipts.push({
          id: p.resourceKey,
          date: p.receiptDate,
          qty: q,
          // Not configured = unconfirmed: never relied on for feasibility (disclosed by M08).
          confirmed: conf.confirmed === true,
          ...(p.unitPriceMinor !== undefined ? { unitPriceMinor: p.unitPriceMinor } : {}),
          ...(p.currency ? { currency: p.currency } : {}),
          ...(p.freightMinor !== undefined ? { freightMinor: p.freightMinor } : {}),
          ...(p.purchaseDiscountMinor !== undefined ? { purchaseDiscountMinor: p.purchaseDiscountMinor } : {}),
          ...(p.nonRecoverableTaxMinor !== undefined ? { nonRecoverableTaxMinor: p.nonRecoverableTaxMinor } : {}),
        });
      }
    }
  }
  const decisionQty = wholeUnits(d.quantity);
  if (!d.deliveryDate) issues.push('DECISION_DELIVERY_DATE_MISSING: the decision has no delivery date.');
  return {
    sku: d.sku,
    ...(locationId ? { locationId } : {}),
    ...(position ? { position } : {}),
    ...(opening ? { opening } : {}),
    ...(safetyStock !== undefined ? { safetyStock } : {}),
    orders: orders.sort((a, b) => a.orderId.localeCompare(b.orderId)),
    receipts: receipts.sort((a, b) => a.id.localeCompare(b.id)),
    ...(decisionQty !== undefined ? { decisionQty } : {}),
    issues,
    settingRefs,
  };
}

function engineFailure(step: string, module: string, r: { code: string; issues: readonly { field: string; message: string }[] }): AnalysisStepResult {
  const reasons = r.issues.map((i) => `${i.field}: ${i.message}`);
  if (r.code === 'PENDING_BUSINESS_RULE') return { step, module, status: 'PENDING_BUSINESS_RULE', reasons };
  if (r.code === 'INCOMPLETE' || r.code === 'VALIDATION_ERROR') return { step, module, status: 'INCOMPLETE', reasons: [`${r.code}`, ...reasons] };
  return { step, module, status: 'FAILED', reasons: [`${r.code}`, ...reasons] };
}

function proposalOf(d: DecisionVersionRecord) {
  return { decisionId: d.decisionId, currency: d.currency, ...(d.fxContractRef ? { fxContractRef: d.fxContractRef } : {}), payments: d.payments.map((p) => ({ date: p.date, amountMinor: p.amountMinor })) };
}

/** The decision's converted payments (base currency) from a projection, in and beyond the horizon. */
function proposedPayments(proj: CashProjection, decisionId: string) {
  const prefix = `PROPOSED:${decisionId}:`;
  const inside = proj.events.filter((e) => e.kind === 'PROPOSED_PAYMENT' && e.eventId.startsWith(prefix));
  const outside = proj.outsideHorizon.filter((e) => e.kind === 'PROPOSED_PAYMENT' && e.eventId.startsWith(prefix));
  return { inside, total: [...inside, ...outside].reduce((s, e) => s + e.amountMinor, 0), count: inside.length + outside.length };
}

const toDated = (e: CashProjection['events'][number]): DatedCashEvent => ({ eventId: e.eventId, date: e.date, kind: e.direction, amountMinor: e.amountMinor, sourceRef: e.sourceRef });

/** Exact non-negative decimal string → rational (num/den); null when malformed. */
function rational(v: string): { num: bigint; den: bigint } | null {
  const m = /^(\d{1,15})(?:\.(\d{1,9}))?$/.exec(v);
  if (!m) return null;
  const frac = m[2] ?? '';
  return { num: BigInt(m[1]! + frac), den: 10n ** BigInt(frac.length) };
}

/** Exact floor((max − used) / spacePerUnit) for decimal strings; null when unusable. */
export function unitsThatFit(maxQty: string, usedQty: string, spacePerUnit: string): number | null {
  const a = rational(maxQty);
  const b = rational(usedQty);
  const s = rational(spacePerUnit);
  if (!a || !b || !s || s.num === 0n) return null;
  // (a − b) / s = (a.num·b.den − b.num·a.den)·s.den / (a.den·b.den·s.num)
  const num = (a.num * b.den - b.num * a.den) * s.den;
  const den = a.den * b.den * s.num;
  const q = num / den; // truncates toward zero
  return Number(num < 0n && q * den !== num ? q - 1n : q);
}

function freeCapacity(cap: ResourcePosition): { max: string; used: string } | null {
  if (cap.actualQty === undefined || cap.usedQty === undefined) return null;
  return { max: cap.actualQty, used: cap.usedQty };
}

// ---------------------------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------------------------
export class AnalysisPipelineService {
  private readonly now: () => string;

  constructor(private readonly deps: AnalysisPipelineDeps) {
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  async runAnalysis(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly decisionVersion: number; readonly scenarioIds?: readonly string[] },
    idempotencyKey?: string,
  ): Promise<Result<AnalysisRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'CHECKER']);
      const t = auth.tenantId;
      const hash = requestHash('analysis.run', auth.actorAccountId, input);
      const cached = await replayOrNull<Result<AnalysisRecord>>(this.deps.analyses, t, idempotencyKey, hash);
      if (cached) return cached;

      if (typeof input.decisionId !== 'string' || input.decisionId.trim() === '') return errResult('VALIDATION_ERROR', [{ field: 'decisionId', message: 'decisionId is required.' }], traceId);
      if (!Number.isSafeInteger(input.decisionVersion) || input.decisionVersion < 1) return errResult('VALIDATION_ERROR', [{ field: 'decisionVersion', message: 'decisionVersion must be a positive integer.' }], traceId);
      const scenarioIds = Array.from(new Set(input.scenarioIds ?? []));
      if (scenarioIds.length > MAX_SCENARIOS) return errResult('VALIDATION_ERROR', [{ field: 'scenarioIds', message: `At most ${MAX_SCENARIOS} scenarios per run.` }], traceId);

      const decision = await this.deps.decisions.getDecision(t, input.decisionId);
      if (!decision) return errResult('NOT_FOUND', [{ field: 'decisionId', message: `Decision ${input.decisionId} not found.` }], traceId);
      if (decision.recordVersion !== input.decisionVersion) {
        return errResult('STALE_VERSION', [{ field: 'decisionVersion', message: `Decision is at version ${decision.recordVersion}; only the current version is analysed.` }], traceId);
      }
      const snapshot = await this.deps.snapshots.loadSnapshot(t, decision.snapshotId);
      if (!snapshot) return errResult('NOT_FOUND', [{ field: 'snapshotId', message: `Pinned snapshot ${decision.snapshotId} not found.` }], traceId);

      const scenarios: ScenarioRecord[] = [];
      for (const id of scenarioIds) {
        const s = await this.deps.scenarios?.getScenario(t, id);
        if (!s) return errResult('NOT_FOUND', [{ field: 'scenarioIds', message: `Scenario ${id} not found.` }], traceId);
        if (s.decisionId !== decision.decisionId || s.decisionVersion !== decision.recordVersion || s.baseSnapshotId !== decision.snapshotId || s.status !== 'ACTIVE') {
          return errResult('CONFLICT', [{ field: 'scenarioIds', message: `Scenario ${id} is not an active scenario of this decision version and snapshot.` }], traceId);
        }
        scenarios.push(s);
      }

      const res = await this.recordRun(auth, decision, snapshot, scenarios, 'PINNED_SNAPSHOT', traceId);
      if (res.ok) await rememberResult(this.deps.analyses, t, idempotencyKey, hash, res);
      return res;
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * M20 (trusted internal call; the caller has authorised the actor): runs the CURRENT version of
   * a decision against a newer published snapshot (the data head), with its remaining scope. The
   * run becomes the version's latest, so reservation and execution gates use it.
   */
  async runOnSnapshot(auth: TenantContext, decision: DecisionVersionRecord, snapshot: BusinessSnapshot): Promise<Result<AnalysisRecord>> {
    const traceId = newTraceId();
    try {
      const current = await this.deps.decisions.getDecision(auth.tenantId, decision.decisionId);
      if (!current || current.recordVersion !== decision.recordVersion) {
        return errResult('STALE_VERSION', [{ field: 'decisionVersion', message: 'Only the current decision version is revalidated.' }], traceId);
      }
      return await this.recordRun(auth, current, snapshot, [], 'REVALIDATION', traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  private async recordRun(
    auth: TenantContext,
    decision: DecisionVersionRecord,
    snapshot: BusinessSnapshot,
    scenarios: readonly ScenarioRecord[],
    basis: AnalysisBasis,
    traceId: string,
  ): Promise<Result<AnalysisRecord>> {
    {
      const t = auth.tenantId;
      const startedAt = this.now();
      const head = await this.deps.epochs.headCheck(t);
      const rules = await this.deps.rules.loadSnapshot(t);
      const ruleVersions: Record<string, string> = {};
      for (const r of rules.pinnedVersions()) ruleVersions[r.ruleId] = r.ruleVersion;

      const ctx = await this.analyse(t, decision, snapshot, rules, head.epoch, scenarios);

      const steps = ctx.steps;
      const failed = steps.some((s) => s.status === 'FAILED');
      const materialOk = MATERIAL_STEPS.every((m) => steps.find((s) => s.step === m)?.status === 'OK');
      const status: AnalysisStatus = failed ? 'FAILED' : materialOk ? 'COMPLETE' : 'INCOMPLETE';

      const inputHash = hashContent(
        JSON.stringify({
          engine: ANALYSIS_PIPELINE_VERSION,
          decision: { id: decision.decisionId, version: decision.recordVersion, createdAt: decision.createdAt },
          snapshot: { id: snapshot.id, version: snapshot.recordVersion, createdAt: snapshot.createdAt },
          epoch: head.epoch,
          ruleVersions,
          settings: ctx.settingRefs,
          baseCurrency: ctx.baseCurrency ?? null,
          holds: ctx.holds,
          inFlight: ctx.inFlight,
          scenarios: scenarios.map((s) => ({ id: s.scenarioId, version: s.recordVersion })),
          ...(basis === 'REVALIDATION' ? { basis } : {}),
          ...(ctx.scope.adjusted ? { remaining: ctx.scope } : {}),
        }),
      );
      const compacted = compactSteps(steps);
      const outputHash = hashContent(JSON.stringify(compacted));

      const pointerId = latestPointerId(decision.decisionId, decision.recordVersion);
      const pointer = await this.deps.pointers.get(t, pointerId);
      const runCount = (pointer?.runCount ?? 0) + 1;
      const analysisId = `AN.${decision.decisionId}.v${decision.recordVersion}.r${runCount}`;
      const completedAt = this.now();
      const record: AnalysisRecord = {
        tenantId: t,
        id: analysisId,
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: completedAt,
        actorId: auth.actorAccountId,
        sourceRef: ANALYSIS_PIPELINE_VERSION,
        analysisId,
        decisionId: decision.decisionId,
        decisionVersion: decision.recordVersion,
        snapshotId: snapshot.id,
        snapshotVersion: snapshot.recordVersion,
        policyEpoch: head.epoch,
        scenarioIds: scenarios.map((s) => s.scenarioId),
        ruleVersions,
        basis,
        ...(ctx.scope.adjusted ? { remainingScope: ctx.scope } : {}),
        status,
        steps: compacted,
        inputHash,
        outputHash,
        startedAt,
        completedAt,
        runBy: auth.actorAccountId,
        traceId,
      };
      const nextPointer: AnalysisLatestPointer = {
        tenantId: t,
        id: pointerId,
        schemaVersion: 1,
        recordVersion: (pointer?.recordVersion ?? 0) + 1,
        createdAt: completedAt,
        actorId: auth.actorAccountId,
        sourceRef: ANALYSIS_PIPELINE_VERSION,
        decisionId: decision.decisionId,
        decisionVersion: decision.recordVersion,
        analysisId,
        runCount,
      };
      try {
        await this.deps.analyses.putAtomic(t, [
          { store: this.deps.analyses, record, expectedVersion: 0 },
          { store: this.deps.pointers, record: nextPointer, expectedVersion: pointer?.recordVersion ?? 0 },
          ...(head.check ? [head.check] : []),
        ]);
      } catch (err) {
        if (err instanceof DiffluentError && (err.code === 'STALE_VERSION' || err.code === 'CONFLICT')) {
          return errResult('CONFLICT', [{ field: 'analysis', message: 'Another analysis or a policy change was recorded while this one ran; run it again.' }], traceId);
        }
        throw err;
      }
      return okResult(record, 1, traceId);
    }
  }

  async getAnalysis(authInput: Partial<TenantContext> | undefined, analysisId: string): Promise<Result<AnalysisRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      const rec = typeof analysisId === 'string' && analysisId ? await this.deps.analyses.get(auth.tenantId, analysisId) : null;
      if (!rec || rec.analysisId !== analysisId) return errResult('NOT_FOUND', [{ field: 'analysisId', message: `Analysis ${analysisId} not found.` }], traceId);
      return okResult(rec, rec.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async getLatestAnalysis(authInput: Partial<TenantContext> | undefined, decisionId: string, decisionVersion: number): Promise<Result<AnalysisRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      const rec = await this.latest(auth.tenantId, decisionId, decisionVersion);
      if (!rec) return errResult('NOT_FOUND', [{ field: 'decisionId', message: `No analysis has been run for ${decisionId} v${decisionVersion}.` }], traceId);
      return okResult(rec, rec.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Every run of a decision version, oldest first (key reads; strongly consistent). */
  async listAnalyses(authInput: Partial<TenantContext> | undefined, decisionId: string, decisionVersion: number): Promise<Result<readonly AnalysisRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      const p = await this.deps.pointers.get(auth.tenantId, latestPointerId(decisionId, decisionVersion));
      const out: AnalysisRecord[] = [];
      for (let r = 1; r <= (p?.runCount ?? 0); r++) {
        const rec = await this.deps.analyses.get(auth.tenantId, `AN.${decisionId}.v${decisionVersion}.r${r}`);
        if (rec) out.push(rec);
      }
      return okResult(out, out.length, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** M14: compares persisted runs (same snapshot version and policy epoch), never re-computing them. */
  async compareAnalyses(authInput: Partial<TenantContext> | undefined, analysisIds: readonly string[]): Promise<Result<PersistedComparisonReport>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      const ids = Array.from(new Set(analysisIds));
      if (ids.length === 0 || ids.length > 10) return errResult('VALIDATION_ERROR', [{ field: 'analysisIds', message: 'Compare 1 to 10 analyses.' }], traceId);
      const recs: AnalysisRecord[] = [];
      for (const id of ids) {
        const rec = await this.deps.analyses.get(auth.tenantId, id);
        if (!rec || rec.analysisId !== id) return errResult('NOT_FOUND', [{ field: 'analysisIds', message: `Analysis ${id} not found.` }], traceId);
        recs.push(rec);
      }
      return compareAnalysisRecords(recs);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Trusted internal read: the latest run for an exact decision version. */
  async latest(tenantId: string, decisionId: string, decisionVersion: number): Promise<AnalysisRecord | null> {
    const p = await this.deps.pointers.get(tenantId, latestPointerId(decisionId, decisionVersion));
    if (!p) return null;
    const rec = await this.deps.analyses.get(tenantId, p.analysisId);
    return rec && rec.decisionId === decisionId && rec.decisionVersion === decisionVersion ? rec : null;
  }

  // -------------------------------------------------------------------------------------------
  private async analyse(t: string, decision: DecisionVersionRecord, snap: BusinessSnapshot, rules: RuleApprovalSnapshot, epoch: number, scenarios: readonly ScenarioRecord[]) {
    // M20/M21: analyse what remains of the version (what the data already holds is not counted twice).
    const scope: RemainingScope = remainingScopeOf({
      decision,
      snapshot: snap,
      lines: this.deps.execution ? await this.deps.execution.ownLines(t, decision.decisionId) : [],
      actuals: this.deps.execution ? await this.deps.execution.actuals(t, decision.decisionId) : [],
    });
    const d: DecisionVersionRecord = scope.adjusted ? { ...decision, payments: scope.payments, quantity: scope.quantity ?? 'UNKNOWN' } : decision;
    const steps: AnalysisStepResult[] = [];
    const settingRefs = new Set<string>();
    const base = await this.deps.settings.baseCurrency(t);
    if (base) settingRefs.add(base.ref);
    const portfolio = await this.deps.portfolio.otherCommitments(t, d.decisionId);
    const holds = portfolio.holds.map((h) => ({ reservationId: h.reservationId, resourceKey: h.resourceKey, held: h.heldUnboundMinor, bound: h.convertedBoundMinor }));
    const inFlight = portfolio.inFlight.slice(0, MAX_IN_FLIGHT).map((x) => ({ id: x.decisionId, version: x.recordVersion }));

    // ---- cash (M02, BL01) --------------------------------------------------------------------
    const cashSettings = await this.deps.settings.cash(t, snap.asOf, []);
    cashSettings.refs.forEach((r) => settingRefs.add(r));
    let cashInput: Omit<CashProjectionInput, 'proposal'> | null = null;
    let projection: CashProjection | null = null;
    if (!rules.has('BL01')) {
      steps.push({ step: 'cash', module: 'M02', status: 'PENDING_BUSINESS_RULE', reasons: ['BL01: the cash projection and feasibility rule is not active.'] });
    } else if (!base || cashSettings.missing.length > 0 || !cashSettings.horizonEnd || !cashSettings.fx) {
      steps.push({
        step: 'cash',
        module: 'M02',
        status: 'INCOMPLETE',
        reasons: [...(base ? [] : ['BASE_CURRENCY_UNKNOWN: no single activated organisation profile states the base currency.']), ...cashSettings.missing.map((k) => `SETTING_NOT_CONFIGURED: ${k}`)],
      });
    } else {
      cashInput = {
        snapshot: snap,
        baseCurrency: base.currency,
        horizonEnd: cashSettings.horizonEnd,
        ...(cashSettings.buffer ? { buffer: cashSettings.buffer } : {}),
        fx: cashSettings.fx,
        ...(d.legalEntityId ? { legalEntityId: d.legalEntityId } : {}),
        otherHolds: portfolio.holds,
        ...(scope.carriedHolds.length ? { carriedHolds: scope.carriedHolds } : {}),
      };
      projection = projectCash({ ...cashInput, proposal: proposalOf(d) });
      steps.push({
        step: 'cash',
        module: 'M02',
        status: projection.feasibility === 'INCOMPLETE' ? 'INCOMPLETE' : 'OK',
        reasons: [
          `FEASIBILITY: ${projection.feasibility}`,
          ...projection.incompleteReasons.map((r) => `${r.code}: ${r.message}`),
          `PORTFOLIO: ${portfolio.note}`,
          ...(scope.adjusted ? [`REMAINING_SCOPE: ${scope.adjustments.representedCashMinor} already in the data (${scope.adjustments.representedBasis}), ${scope.adjustments.releasedCashMinor} released; ${scope.carriedHolds.length} carried bound line(s).`, ...scope.notes] : []),
        ],
        output: projection,
      });
    }

    // ---- stock-out (M08, BL02) ---------------------------------------------------------------
    const built = await buildStockContext(t, snap, d, this.deps.settings);
    const stock: StockContext = scope.quantityIssues.length ? { ...built, issues: [...built.issues, ...scope.quantityIssues] } : built;
    // Everything decided is already delivered or pending on the decision's own bound POs.
    const nothingLeft = scope.adjusted && stock.decisionQty === 0 && !!d.deliveryDate;
    stock.settingRefs.forEach((r) => settingRefs.add(r));
    const stockSettings = await this.deps.settings.stock(t, snap.asOf, { ...(stock.locationId ? { locationId: stock.locationId } : {}), sku: d.sku }, []);
    stockSettings.refs.forEach((r) => settingRefs.add(r));
    let stockResult: StockOutResult | null = null;
    const movementsFor = (qty: number): StockMovement[] =>
      d.deliveryDate && qty > 0 ? [{ eventId: `DEC:${d.decisionId}`, date: d.deliveryDate, kind: 'RECEIPT', qty, confirmed: true }] : [];
    const decisionMovements: StockMovement[] = stock.decisionQty !== undefined ? movementsFor(stock.decisionQty) : [];
    const stockInputFor = (qty: number) => ({
      dataDate: snap.asOf,
      ...(stockSettings.planningHorizonEnd ? { planningHorizonEnd: stockSettings.planningHorizonEnd } : {}),
      ...(stock.opening ? { openingStock: stock.opening } : {}),
      orders: stock.orders.map(({ orderId, dueDate, qty: q, confirmation, criticality }) => ({ orderId, dueDate, qty: q, confirmation, ...(criticality ? { criticality } : {}) })),
      baselineMovements: stock.receipts.map((x) => ({ eventId: x.id, date: x.date, kind: 'RECEIPT' as const, qty: x.qty, confirmed: x.confirmed })),
      decisionId: d.decisionId,
      decisionMovements: movementsFor(qty),
      safetyStock: stock.safetyStock ?? 0,
      ...(stockSettings.safetyStockPolicy ? { safetyStockPolicy: stockSettings.safetyStockPolicy } : {}),
      approvedRules: rules,
    });
    if (!rules.has('BL02')) {
      steps.push({ step: 'stock-out', module: 'M08', status: 'PENDING_BUSINESS_RULE', reasons: ['BL02: the stock-out rule is not active.'] });
    } else if (stock.safetyStock === undefined || (decisionMovements.length === 0 && !nothingLeft)) {
      steps.push({ step: 'stock-out', module: 'M08', status: 'INCOMPLETE', reasons: [...stock.issues] });
    } else {
      const r = classifyStockOut(stockInputFor(stock.decisionQty!));
      if (!r.ok) steps.push(engineFailure('stock-out', 'M08', r));
      else {
        stockResult = r.data;
        const unusable = stock.issues.length > 0;
        steps.push({
          step: 'stock-out',
          module: 'M08',
          status: r.data.classification === 'FEASIBILITY_UNAVAILABLE' || unusable ? 'INCOMPLETE' : 'OK',
          reasons: [`CLASSIFICATION: ${r.data.classification}`, ...r.data.reasons, ...r.data.warnings.map((w) => `WARNING: ${w}`), ...stock.issues],
          output: r.data,
        });
      }
    }

    // ---- gross profit (M07, BL01) — disclosed ------------------------------------------------
    const gpStep = this.grossProfitStep(d, snap, stock, stockResult, stockSettings.planningHorizonEnd, base?.currency, rules);
    steps.push(gpStep);
    // M12 ranking by economic benefit: GP of each candidate quantity, from the same M07 engine.
    const gpOut = gpStep.output as { baseline: GrossProfitResult; provisionalIncrementalGrossProfitMinor?: number | null } | undefined;
    const gpBaselineVal =
      gpStep.status === 'OK' && gpOut
        ? gpOut.baseline.grossProfitMinor
        : gpOut?.provisionalIncrementalGrossProfitMinor !== null && gpOut?.provisionalIncrementalGrossProfitMinor !== undefined
          ? (gpOut.baseline.grossProfitMinor ?? gpOut.baseline.provisionalGrossProfitMinor ?? null)
          : null;
    const gpForQty = (qty: number): number | null => {
      if (gpBaselineVal === null || stock.safetyStock === undefined) return null;
      const r = classifyStockOut(stockInputFor(qty));
      if (!r.ok) return null;
      const g = this.grossProfitStep(d, snap, stock, r.data, stockSettings.planningHorizonEnd, base?.currency, rules, qty);
      const w = (g.output as { withDecision: GrossProfitResult } | undefined)?.withDecision;
      if (!w) return null;
      return g.status === 'OK' ? w.grossProfitMinor : (w.grossProfitMinor ?? w.provisionalGrossProfitMinor ?? null);
    };
    const gp = { baseline: gpBaselineVal, forQty: gpForQty };

    // ---- collision (M11, BL01 + BL02) -------------------------------------------------------
    const collisionBuild = this.collisionInputs(d, snap, stock, stockSettings.planningHorizonEnd, projection, cashInput, portfolio.inFlight, decision);
    let collision: CollisionReport | null = null;
    if (!rules.has('BL01') || !rules.has('BL02')) {
      steps.push({ step: 'collision', module: 'M11', status: 'PENDING_BUSINESS_RULE', reasons: ['BL01 and BL02 must both be active for collective collision analysis.'] });
    } else if (!collisionBuild.ok) {
      steps.push({ step: 'collision', module: 'M11', status: 'INCOMPLETE', reasons: collisionBuild.reasons });
    } else {
      try {
        const r = detectCollisions({ ...collisionBuild.input, snapshotId: snap.id, policyVersion: epoch, approvedRules: rules });
        if (!r.ok) steps.push(engineFailure('collision', 'M11', r));
        else {
          collision = r.data;
          steps.push({
            step: 'collision',
            module: 'M11',
            status: 'OK',
            reasons: [
              r.data.combinedFeasible ? 'COMBINED_FEASIBLE' : 'COLLISION_DETECTED',
              ...(r.data.capacityStatus === 'UNVERIFIED' ? ['CAPACITY_UNVERIFIED'] : []),
              ...collisionBuild.notes,
            ],
            output: r.data,
          });
        }
      } catch (err) {
        steps.push({ step: 'collision', module: 'M11', status: 'FAILED', reasons: [`ENGINE_ERROR: ${err instanceof Error ? err.message : String(err)}`] });
      }
    }

    // ---- repair (M12, BL01–BL03) — disclosed -------------------------------------------------
    steps.push(await this.repairStep(t, d, projection, collision, collisionBuild, base?.currency, epoch, snap.id, rules, settingRefs, gp, decision));

    // ---- scenarios (M06 / M09) — disclosed ---------------------------------------------------
    for (const s of scenarios) steps.push(await this.scenarioStep(t, d, snap, s, cashInput, collisionBuild, epoch, rules, settingRefs));

    return { steps, settingRefs: Array.from(settingRefs).sort(), baseCurrency: base?.currency, holds, inFlight, scope };
  }

  private grossProfitStep(
    d: DecisionVersionRecord,
    snap: BusinessSnapshot,
    stock: StockContext,
    stockResult: StockOutResult | null,
    horizonEnd: string | undefined,
    baseCurrency: string | undefined,
    rules: RuleApprovalSnapshot,
    decisionQty: number | undefined = stock.decisionQty,
  ): AnalysisStepResult {
    const step = 'gross-profit';
    if (!rules.has('BL01')) return { step, module: 'M07', status: 'PENDING_BUSINESS_RULE', reasons: ['BL01 is not active.'] };
    if (!stockResult || !horizonEnd || !stock.position || !stock.opening || !baseCurrency) {
      return { step, module: 'M07', status: 'INCOMPLETE', reasons: ['GP needs a stock-out result, the planning horizon, the opening stock position and the base currency.'] };
    }
    const reasons: string[] = [];
    const dataDate = snap.asOf;
    const opening = stock.position.currency === baseCurrency && stock.position.actualMinor !== undefined ? { qty: stock.opening.qty, costMinor: stock.position.actualMinor } : undefined;
    if (!opening) reasons.push(`OPENING_COST_UNAVAILABLE: ${stock.position.resourceKey} carrying value is not in ${baseCurrency}.`);

    const receiptTxn = (id: string, date: string, qty: number, unitPrice: number | undefined, currency: string | undefined, f?: number, disc?: number, tax?: number): ReceiptTxn | null => {
      if (unitPrice === undefined || currency !== baseCurrency) {
        reasons.push(`RECEIPT_COST_UNAVAILABLE: ${id} has no unit price in ${baseCurrency}.`);
        return null;
      }
      return { kind: 'RECEIPT', txnId: id, date: maxDate(date, dataDate), qty, purchaseCostMinor: qty * unitPrice, freight: component(f), purchaseDiscount: component(disc), nonRecoverableTax: component(tax) };
    };
    const receipts = stock.receipts
      .filter((r) => r.confirmed && r.date <= horizonEnd)
      .map((r) => receiptTxn(r.id, r.date, r.qty, r.unitPriceMinor, r.currency, r.freightMinor, r.purchaseDiscountMinor, r.nonRecoverableTaxMinor));
    const decisionReceipt =
      d.deliveryDate && d.deliveryDate <= horizonEnd && decisionQty !== undefined && decisionQty > 0
        ? receiptTxn(`DEC:${d.decisionId}`, d.deliveryDate, decisionQty, d.unitPriceMinor, d.currency, d.landedCost?.freightMinor, d.landedCost?.purchaseDiscountMinor, d.landedCost?.nonRecoverableTaxMinor)
        : null;

    const required = stock.orders.filter((o) => o.confirmation === 'CONFIRMED' && o.dueDate <= horizonEnd);
    const sales = (unmet: readonly { orderId: string; unmetUnits: number }[]): SaleTxn[] =>
      required.flatMap((o) => {
        const filled = o.qty - (unmet.find((u) => u.orderId === o.orderId)?.unmetUnits ?? 0);
        if (filled <= 0) return [];
        const price = o.currency === baseCurrency ? o.priceMinor : undefined;
        if (price === undefined && !reasons.some((r) => r.startsWith(`SALE_PRICE_UNAVAILABLE: ${o.orderId}`))) reasons.push(`SALE_PRICE_UNAVAILABLE: ${o.orderId} price currency is ${o.currency ?? 'unstated'}.`);
        const returns: CostComponent =
          o.expectedReturnsQty === undefined || price === undefined ? { status: 'UNKNOWN' } : { status: 'KNOWN', amountMinor: Math.min(o.expectedReturnsQty, filled) * price };
        return [{ kind: 'SALE' as const, txnId: o.orderId, date: maxDate(o.dueDate, dataDate), qty: filled, ...(price !== undefined ? { netUnitPriceMinor: price } : {}), returns }];
      });
    const ordered = (txns: (ReceiptTxn | SaleTxn)[]) =>
      txns.sort((a, b) => (a.date !== b.date ? a.date.localeCompare(b.date) : a.kind !== b.kind ? (a.kind === 'RECEIPT' ? -1 : 1) : a.txnId.localeCompare(b.txnId)));
    const okReceipts = receipts.filter((r): r is ReceiptTxn => r !== null);
    const baseline = computeGrossProfit({ ...(opening ? { openingInventory: opening } : {}), transactions: ordered([...okReceipts, ...sales(stockResult.baseline.unmetOrders)]), approvedRules: rules });
    const withDecision = computeGrossProfit({
      ...(opening ? { openingInventory: opening } : {}),
      transactions: ordered([...okReceipts, ...(decisionReceipt ? [decisionReceipt] : []), ...sales(stockResult.withDecision.unmetOrders)]),
      approvedRules: rules,
    });
    if (!baseline.ok) return engineFailure(step, 'M07', baseline);
    if (!withDecision.ok) return engineFailure(step, 'M07', withDecision);
    const incremental = incrementalGrossProfit(baseline.data, withDecision.data);
    const missing = Array.from(new Set([...baseline.data.missing, ...withDecision.data.missing]));
    const baseProv = baseline.data.grossProfitMinor ?? baseline.data.provisionalGrossProfitMinor ?? null;
    const withProv = withDecision.data.grossProfitMinor ?? withDecision.data.provisionalGrossProfitMinor ?? null;
    const provisionalIncremental =
      incremental === null && reasons.length === 0 && baseProv !== null && withProv !== null
        ? withProv - baseProv
        : null;
    const output: {
      baseline: GrossProfitResult;
      withDecision: GrossProfitResult;
      incrementalGrossProfitMinor: number | null;
      provisionalIncrementalGrossProfitMinor?: number | null;
    } = {
      baseline: baseline.data,
      withDecision: withDecision.data,
      incrementalGrossProfitMinor: incremental,
      ...(provisionalIncremental !== null ? { provisionalIncrementalGrossProfitMinor: provisionalIncremental } : {}),
    };
    return {
      step,
      module: 'M07',
      status: incremental === null || reasons.length > 0 ? 'INCOMPLETE' : 'OK',
      reasons: [
        ...reasons,
        ...(provisionalIncremental !== null
          ? ['PROVISIONAL_GP_AVAILABLE: computed excluding unstated landed-cost components (freight, purchaseDiscount, nonRecoverableTax).']
          : []),
        ...missing.map((m) => `MISSING: ${m}`),
      ],
      output,
    };
  }

  private collisionInputs(
    d: DecisionVersionRecord,
    snap: BusinessSnapshot,
    stock: StockContext,
    horizonEnd: string | undefined,
    projection: CashProjection | null,
    cashInput: Omit<CashProjectionInput, 'proposal'> | null,
    inFlight: readonly DecisionVersionRecord[],
    /** The version as entered (its schedule defines the budget period); `d` is its remaining scope. */
    original: DecisionVersionRecord = d,
  ):
    | { ok: true; input: Omit<Parameters<typeof detectCollisions>[0], 'snapshotId' | 'policyVersion' | 'approvedRules'>; self: ProposalBundleItem; others: ProposalBundleItem[]; notes: string[] }
    | { ok: false; reasons: string[] } {
    const reasons: string[] = [];
    const notes: string[] = [];
    if (!projection || !cashInput || projection.feasibility === 'INCOMPLETE' || projection.bufferMinor === null) reasons.push('CASH_PROJECTION_UNAVAILABLE: collision needs a complete cash projection with a buffer.');
    if (!horizonEnd) reasons.push('SETTING_NOT_CONFIGURED: stock.planningHorizon');
    if (!stock.opening || stock.safetyStock === undefined || stock.decisionQty === undefined || !stock.locationId) reasons.push(...(stock.issues.length ? stock.issues : ['STOCK_CONTEXT_INCOMPLETE']));
    if (original.payments.length === 0) reasons.push('DECISION_PAYMENTS_MISSING: the decision has no payment schedule.');

    // Budget: the decision department's budget covering its first payment (or delivery) date.
    const refDate = original.payments.length ? original.payments.map((p) => p.date).sort()[0]! : original.deliveryDate;
    const budgets = snap.positions.filter((p) => p.kind === 'BUDGET' && p.departmentId === d.departmentId && (!refDate || ((p.periodStart ?? '') <= refDate && refDate <= (p.periodEnd ?? ''))));
    let budgetFreeMinor: number | undefined;
    if (budgets.length !== 1) reasons.push(budgets.length === 0 ? `BUDGET_UNKNOWN: no D07 budget for department ${d.departmentId} covers ${refDate ?? 'the decision'}.` : `BUDGET_AMBIGUOUS: ${budgets.length} budgets for department ${d.departmentId} cover ${refDate}.`);
    else if (projection && budgets[0]!.currency !== projection.baseCurrency) reasons.push(`BUDGET_CURRENCY: budget ${budgets[0]!.resourceKey} is not in ${projection.baseCurrency}.`);
    else budgetFreeMinor = budgets[0]!.budgetFreeMinor;

    // Capacity: one recorded capacity resource at the location, in the unit D04 spacePerUnit uses.
    // Missing capacity does NOT block financial collision analysis; it is reported separately as UNVERIFIED.
    let warehouseCapacity: number | undefined;
    const capacityReasons: string[] = [];
    if (stock.locationId) {
      const caps = snap.positions.filter((p) => p.kind === 'CAPACITY' && p.locationId === stock.locationId);
      const free = caps.length === 1 ? freeCapacity(caps[0]!) : null;
      if (caps.length !== 1) capacityReasons.push(caps.length === 0 ? `CAPACITY_UNKNOWN: no capacity is recorded for ${stock.locationId}.` : `CAPACITY_AMBIGUOUS: ${caps.length} capacity resources at ${stock.locationId}.`);
      else if (!free || !stock.position?.spacePerUnit) capacityReasons.push(`CAPACITY_UNUSABLE: capacity at ${stock.locationId} needs maximum, used and the SKU's space per unit.`);
      else {
        const fit = unitsThatFit(free.max, free.used, stock.position.spacePerUnit);
        if (fit === null || !stock.opening) capacityReasons.push('CAPACITY_UNUSABLE: capacity figures are not valid decimals.');
        else {
          warehouseCapacity = Math.max(0, stock.opening.qty + fit);
          notes.push(`CAPACITY: ${stock.opening.qty} on hand + ${fit} more units fit (${free.max} − ${free.used}) / ${stock.position.spacePerUnit}.`);
        }
      }
    }
    if (reasons.length > 0 || !projection || !cashInput || !horizonEnd || budgetFreeMinor === undefined) return { ok: false, reasons: [...reasons, ...capacityReasons] };
    if (capacityReasons.length > 0) notes.push(...capacityReasons, 'CAPACITY_UNVERIFIED: financial collision ran independently; warehouse capacity is unverified.');

    const dataDate = snap.asOf;
    const self = proposedPayments(projection, d.decisionId);
    if (self.count !== d.payments.length) return { ok: false, reasons: ['DECISION_PAYMENTS_UNCONVERTED: not every payment could be converted to the base currency.'] };
    const item = (x: DecisionVersionRecord, payments: ReturnType<typeof proposedPayments>, sameStock: boolean, sameBudget: boolean): ProposalBundleItem => ({
      decisionId: x.decisionId,
      quantity: wholeUnits(x.quantity) ?? 0,
      budgetChargeMinor: sameBudget ? payments.total : 0,
      cashEvents: payments.inside.map(toDated),
      stockEvents: sameStock && x.deliveryDate && x.deliveryDate <= horizonEnd ? [{ eventId: `DEC:${x.decisionId}`, date: maxDate(x.deliveryDate, dataDate), kind: 'RECEIPT', qty: wholeUnits(x.quantity) ?? 0 }] : [],
    });
    const selfItem = item(d, self, true, true);

    const others: ProposalBundleItem[] = [];
    if (inFlight.length > MAX_IN_FLIGHT) return { ok: false, reasons: [`IN_FLIGHT_LIMIT: ${inFlight.length} in-flight decisions exceed the ${MAX_IN_FLIGHT} a run can include.`] };
    for (const o of inFlight) {
      if ((o.legalEntityId ?? null) !== (d.legalEntityId ?? null)) {
        notes.push(`IN_FLIGHT_OTHER_ENTITY: ${o.decisionId} pays from another legal entity.`);
        continue;
      }
      const proj = projectCash({ ...cashInput, otherHolds: [], carriedHolds: [], proposal: proposalOf(o) });
      const pays = proposedPayments(proj, o.decisionId);
      if (pays.count !== o.payments.length) return { ok: false, reasons: [`IN_FLIGHT_UNCONVERTED: payments of ${o.decisionId} cannot be converted to ${projection.baseCurrency}.`] };
      const sameStock = o.sku === d.sku && (o.locationId ?? stock.locationId) === stock.locationId;
      others.push(item(o, pays, sameStock, o.departmentId === d.departmentId));
    }

    const baselineCashEvents = projection.events.filter((e) => e.kind !== 'PROPOSED_PAYMENT' && e.kind !== 'PROPOSED_RECEIPT').map(toDated);
    const baselineStockEvents: StockEvent[] = [
      ...stock.receipts.filter((r) => r.confirmed && r.date <= horizonEnd).map((r) => ({ eventId: r.id, date: maxDate(r.date, dataDate), kind: 'RECEIPT' as const, qty: r.qty })),
      ...stock.orders.filter((o) => o.confirmation === 'CONFIRMED' && o.dueDate <= horizonEnd).map((o) => ({ eventId: o.orderId, date: maxDate(o.dueDate, dataDate), kind: 'DEMAND' as const, qty: o.qty })),
    ];
    notes.push(`IN_FLIGHT: ${others.map((o) => o.decisionId).join(', ') || 'none'}.`);
    return {
      ok: true,
      self: selfItem,
      others,
      notes,
      input: {
        openingCashMinor: projection.openingPoolMinor,
        cashBufferMinor: projection.bufferMinor!,
        budgetFreeMinor,
        openingStock: stock.opening!.qty,
        ...(warehouseCapacity !== undefined ? { warehouseCapacity } : {}),
        safetyStock: stock.safetyStock!,
        baselineCashEvents,
        baselineStockEvents,
        proposals: [selfItem, ...others],
      },
    };
  }

  private async repairStep(
    t: string,
    d: DecisionVersionRecord,
    projection: CashProjection | null,
    collision: CollisionReport | null,
    build: ReturnType<AnalysisPipelineService['collisionInputs']>,
    baseCurrency: string | undefined,
    epoch: number,
    snapshotId: string,
    rules: RuleApprovalSnapshot,
    settingRefs: Set<string>,
    gp: { readonly baseline: number | null; readonly forQty: (qty: number) => number | null },
    original: DecisionVersionRecord = d,
  ): Promise<AnalysisStepResult> {
    const step = 'repair';
    if (!collision || !build.ok || !projection) return { step, module: 'M12', status: 'NOT_APPLICABLE', reasons: ['Repair runs on a completed collision analysis.'] };
    if (build.self.quantity === 0) return { step, module: 'M12', status: 'NOT_APPLICABLE', reasons: ['Nothing of the decision remains to be repaired (its scope is already in the data).'] };
    const selfFeasible = collision.individualResults.find((r) => r.decisionId === d.decisionId)?.feasible ?? false;
    if (collision.combinedFeasible && selfFeasible && projection.feasibility === 'FEASIBLE') return { step, module: 'M12', status: 'NOT_APPLICABLE', reasons: ['The decision is feasible; no repair is needed.'] };
    if (d.currency !== baseCurrency) return { step, module: 'M12', status: 'INCOMPLETE', reasons: [`REPAIR_CURRENCY: repair candidates are priced in ${baseCurrency}; the decision is in ${d.currency}.`] };
    const q = build.self.quantity;
    const candidateQuantities = Array.from(new Set(Array.from({ length: 10 }, (_, k) => Math.floor((q * (10 - k)) / 10)).filter((x) => x > 0)));
    const ranking = await this.deps.settings.rankingOrder(t, []);
    if (ranking.ref) settingRefs.add(ranking.ref);
    const firstPayment = (d.payments.length ? d : original).payments.map((p) => p.date).sort()[0]!;
    const grossProfitByQuantity: Record<string, number | null> = {};
    if (gp.baseline !== null) for (const cq of candidateQuantities) grossProfitByQuantity[String(cq)] = gp.forQty(cq);
    const r = generateRepairCandidates({
      ...build.input,
      snapshotId,
      policyVersion: epoch,
      fixedProposals: build.others,
      targetProposal: build.self,
      unitPriceMinor: d.unitPriceMinor,
      candidateQuantities,
      paymentDate: firstPayment,
      receiptDate: d.deliveryDate ?? firstPayment,
      ...(ranking.order && validateRankingOrder(ranking.order) ? { rankingOrder: ranking.order as readonly RankingCriterion[] } : {}),
      ...(gp.baseline !== null ? { grossProfitByQuantity, baselineGrossProfitMinor: gp.baseline } : {}),
      approvedRules: rules,
    });
    if (!r.ok) return engineFailure(step, 'M12', r);
    return { step, module: 'M12', status: 'OK', reasons: [`${r.data.rankedFeasible.length} feasible of ${r.data.evaluatedCount} evaluated; optimality not claimed.`, ...(ranking.order ? [] : ['RANKING_ORDER: approved default order used (repair.rankingOrder not configured).']), gp.baseline !== null ? 'ECONOMIC_BENEFIT: incremental GP from M07 per candidate.' : 'ECONOMIC_BENEFIT: GP unavailable; relevant cost used.'], output: r.data };
  }

  private async scenarioStep(
    t: string,
    d: DecisionVersionRecord,
    snap: BusinessSnapshot,
    s: ScenarioRecord,
    cashInput: Omit<CashProjectionInput, 'proposal'> | null,
    build: ReturnType<AnalysisPipelineService['collisionInputs']>,
    epoch: number,
    rules: RuleApprovalSnapshot,
    settingRefs: Set<string>,
  ): Promise<AnalysisStepResult> {
    const step = `scenario.${s.scenarioId}`;
    const supported = (v: string) => v.startsWith('param:') || v.startsWith('fx.rate:') || v.startsWith('stress.');
    const unsupported = s.overrides.filter((o) => !supported(o.variable)).map((o) => o.variable);
    if (unsupported.length > 0) return { step, module: 'M06', status: 'INCOMPLETE', reasons: [`UNSUPPORTED_OVERRIDE: ${unsupported.join(', ')} (use param:<key>, fx.rate:<BASE>/<QUOTE> or stress.*).`] };
    if (!rules.has('BL01')) return { step, module: 'M06', status: 'PENDING_BUSINESS_RULE', reasons: ['BL01 is not active.'] };
    if (!cashInput) return { step, module: 'M06', status: 'INCOMPLETE', reasons: ['The baseline cash projection is unavailable.'] };

    if (s.type === 'STRESS') {
      if (!rules.has('BL06')) return { step, module: 'M09', status: 'PENDING_BUSINESS_RULE', reasons: ['BL06: the stress-testing rule is not active.'] };
      if (!build.ok) return { step, module: 'M09', status: 'INCOMPLETE', reasons: ['Stress testing needs the collision inputs (cash, budget).', ...build.reasons] };
      const num = (k: string) => {
        const o = s.overrides.find((x) => x.variable === k);
        if (!o) return undefined;
        if (!/^\d{1,12}$/.test(o.value)) throw new DiffluentError('VALIDATION_ERROR', `${k} must be a non-negative whole number.`);
        return Number(o.value);
      };
      const delay = num('stress.collectionDelayDays');
      const extra = num('stress.extraOutflowMinor');
      const required = s.overrides.find((x) => x.variable === 'stress.required')?.value === 'true';
      const r = runStressTest(
        {
          snapshotId: snap.id,
          decisionVersionId: `${d.decisionId}.v${d.recordVersion}`,
          scenarioId: s.scenarioId,
          policyVersion: epoch,
          openingCashMinor: build.input.openingCashMinor,
          cashBufferMinor: build.input.cashBufferMinor,
          budgetFreeMinor: build.input.budgetFreeMinor,
          cashEvents: [...build.input.baselineCashEvents, ...build.self.cashEvents],
          proposalBudgetChargeMinor: build.self.budgetChargeMinor,
          approvedRules: rules,
        },
        { name: s.scenarioId, ...(delay !== undefined ? { collectionDelayDays: delay } : {}), ...(extra !== undefined ? { extraOutflowMinor: extra } : {}), required },
        rules,
      );
      if (!r.ok) return engineFailure(step, 'M09', r);
      return { step, module: 'M09', status: 'OK', reasons: [r.data.breached ? 'STRESS_BREACH' : 'STRESS_WITHSTOOD', ...(required ? ['REQUIRED_SCENARIO'] : [])], output: r.data };
    }

    const cs = await this.deps.settings.cash(t, snap.asOf, s.overrides);
    cs.refs.forEach((r) => settingRefs.add(r));
    if (cs.missing.length > 0 || !cs.horizonEnd || !cs.fx) return { step, module: 'M06', status: 'INCOMPLETE', reasons: cs.missing.map((k) => `SETTING_NOT_CONFIGURED: ${k}`) };
    const proj = projectCash({ ...cashInput, horizonEnd: cs.horizonEnd, fx: cs.fx, ...(cs.buffer ? { buffer: cs.buffer } : {}), proposal: proposalOf(d) });
    return {
      step,
      module: 'M06',
      status: proj.feasibility === 'INCOMPLETE' ? 'INCOMPLETE' : 'OK',
      reasons: [`SCENARIO_ONLY: ${s.overrides.map((o) => `${o.variable}=${o.value}`).join('; ') || 'no overrides'}`, `FEASIBILITY: ${proj.feasibility}`, ...proj.incompleteReasons.map((r) => `${r.code}: ${r.message}`)],
      output: {
        feasibility: proj.feasibility,
        horizonEnd: proj.horizonEnd,
        bufferMinor: proj.bufferMinor,
        committedOnly: { minBalanceMinor: proj.committedOnly.minBalanceMinor, minBalanceDate: proj.committedOnly.minBalanceDate, firstBreachDate: proj.committedOnly.firstBreachDate },
        expected: { minBalanceMinor: proj.expected.minBalanceMinor, minBalanceDate: proj.expected.minBalanceDate, firstBreachDate: proj.expected.firstBreachDate },
      },
    };
  }
}

/**
 * Keeps the record within the storage value limit: when the full record would be too large, the
 * cash step drops its daily series (re-derivable from the persisted inputs) and says so.
 */
function compactSteps(steps: readonly AnalysisStepResult[]): AnalysisStepResult[] {
  if (JSON.stringify(steps).length <= MAX_RECORD_CHARS) return [...steps];
  const out = steps.map((s) => {
    if (s.step !== 'cash' || !s.output) return s;
    const p = s.output as CashProjection;
    return {
      ...s,
      reasons: [...s.reasons, 'OUTPUT_COMPACTED: daily balances omitted to fit the storage limit; re-run to inspect them.'],
      output: { ...p, committedOnly: { ...p.committedOnly, days: [] }, expected: { ...p.expected, days: [] } },
    };
  });
  if (JSON.stringify(out).length > MAX_RECORD_CHARS) throw new DiffluentError('VALIDATION_ERROR', 'The analysis output exceeds the storage limit even when compacted; narrow the horizon.');
  return out;
}

/** M13 reads the collision report of the latest COMPLETE run for an exact decision version. */
export function collisionReaderOf(pipeline: AnalysisPipelineService) {
  return {
    async getCollisionReport(tenantId: string, decisionId: string, decisionVersion: number): Promise<CollisionReport | null> {
      const rec = await pipeline.latest(tenantId, decisionId, decisionVersion);
      if (!rec || rec.status !== 'COMPLETE') return null;
      const step = rec.steps.find((s) => s.step === 'collision');
      return step && step.status === 'OK' ? (step.output as CollisionReport) : null;
    },
  };
}
