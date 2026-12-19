import { assessCounterpartyExposure, CounterpartyExposureAssessment, supplierCounterparty } from '../engines/controls/m13-counterparty-exposure';
import { FxPolicy } from '../engines/finance/fx';
import { DiffluentError } from '../domain/errors';
import type { BusinessSnapshot } from './m02-business-twin';
import type { HoldView } from './m02-cash-projection';
import type { DecisionVersionRecord } from './m05-decision-intake';
import type { CounterpartyExposurePort, DecisionReader } from './m13-controls';
import { ParameterRegistryService, resolveBusinessCalendar, resolveCounterpartyLimits, resolveCounterpartyWarningPct, resolveFxMaxRateAge, settingRefOf } from './m04-parameters';

/**
 * Adapter for the M13 counterparty exposure control (Swetha J). Reads the limits from approved M04
 * settings, the decision's pinned snapshot (M02), the FX policy (M04, Swetha D) and the other
 * active decisions (M17/M16/M05). Nothing is defaulted: an unset limit means the control is not
 * configured; an unset FX policy means only same-currency amounts can be used.
 */
export class CounterpartyExposureService implements CounterpartyExposurePort {
  constructor(
    private readonly deps: {
      readonly registry: () => ParameterRegistryService;
      readonly snapshots: { loadSnapshot(tenantId: string, snapshotId: string): Promise<BusinessSnapshot | null> };
      readonly portfolio: {
        otherCommitments(tenantId: string, excludeDecisionId: string): Promise<{ readonly holds: readonly HoldView[]; readonly inFlight: readonly DecisionVersionRecord[]; readonly note: string }>;
      };
      readonly decisions: DecisionReader;
    },
  ) {}

  async assess(tenantId: string, decision: DecisionVersionRecord, relatedDecisions: readonly DecisionVersionRecord[]): Promise<CounterpartyExposureAssessment> {
    const cp = supplierCounterparty(decision);
    const reg = this.deps.registry();
    const limits = cp ? await resolveCounterpartyLimits(reg, tenantId, cp) : { used: [] };
    const warn = await resolveCounterpartyWarningPct(reg, tenantId, cp ?? undefined);
    const limitRefs = [...limits.used.map(settingRefOf), ...warn.used.map(settingRefOf)];
    const base = {
      decision,
      relatedDecisions,
      ...('decisionLimit' in limits && limits.decisionLimit ? { decisionLimit: limits.decisionLimit } : {}),
      ...('cumulativeLimit' in limits && limits.cumulativeLimit ? { cumulativeLimit: limits.cumulativeLimit } : {}),
      warningThresholdPct: warn.pct,
      limitRefs,
    };
    const configured = 'decisionLimit' in base || 'cumulativeLimit' in base;
    if (!cp || !configured) {
      // Nothing to evaluate against (or no counterparty: the engine reports it per configured limit).
      return assessCounterpartyExposure({ ...base, snapshot: null, others: { inFlight: [], holds: [], holdDecisions: new Map(), note: '' } });
    }
    const snapshot = await this.deps.snapshots.loadSnapshot(tenantId, decision.snapshotId);
    let fx: FxPolicy | undefined;
    try {
      const age = await resolveFxMaxRateAge(reg, tenantId);
      const cal = await resolveBusinessCalendar(reg, tenantId);
      fx = { maxAgeBusinessDays: age.businessDays, ...(cal.calendar ? { calendar: cal.calendar } : {}) };
      limitRefs.push(...age.used.map(settingRefOf), ...cal.used.map(settingRefOf));
    } catch (err) {
      if (!(err instanceof DiffluentError && err.code === 'INCOMPLETE')) throw err;
    }
    const others = await this.deps.portfolio.otherCommitments(tenantId, decision.decisionId);
    const holdDecisions = new Map<string, DecisionVersionRecord>();
    for (const h of others.holds) {
      if (holdDecisions.has(h.decisionId)) continue;
      const d = await this.deps.decisions.getDecision(tenantId, h.decisionId);
      if (d) holdDecisions.set(h.decisionId, d);
    }
    return assessCounterpartyExposure({ ...base, snapshot, ...(fx ? { fx } : {}), others: { ...others, holdDecisions } });
  }
}
