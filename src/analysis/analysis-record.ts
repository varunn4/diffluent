import { RecordEnvelope } from '../domain/types';
import type { RemainingScope } from './remaining-scope';
import type { AnalysisReader, AnalysisSummary } from '../lifecycle/m17-lifecycle';
import { TenantScopedStore } from '../repositories/interfaces';

/**
 * Persisted analysis run (Workstream G / Phase B3). One immutable record per run of a decision
 * version against a published snapshot version under a policy epoch. Written only by the
 * analysis pipeline (`AnalysisPipelineService`); read by controls (M13), revalidation (M17),
 * comparison (M14), the Command Centre (M27) and Rovo (M25). Never caller-supplied.
 */
export type AnalysisStatus = 'COMPLETE' | 'INCOMPLETE' | 'FAILED';

/** PINNED_SNAPSHOT: the version's own pinned snapshot. REVALIDATION: a newer snapshot (M20). */
export type AnalysisBasis = 'PINNED_SNAPSHOT' | 'REVALIDATION';

/** Outcome of one engine step. A pending rule is persisted as such, never skipped or faked. */
export type AnalysisStepStatus = 'OK' | 'PENDING_BUSINESS_RULE' | 'INCOMPLETE' | 'NOT_APPLICABLE' | 'FAILED';

export interface AnalysisStepResult {
  readonly step: string;
  readonly module: string;
  readonly status: AnalysisStepStatus;
  readonly reasons: readonly string[];
  /** Engine output (JSON-safe; money as integer minor units or digit strings). */
  readonly output?: unknown;
}

export interface AnalysisRecord extends RecordEnvelope {
  readonly analysisId: string;
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly snapshotId: string;
  readonly snapshotVersion: number;
  readonly policyEpoch: number;
  readonly scenarioIds: readonly string[];
  /** Business-rule versions in force for the run (registry snapshot), e.g. { BL01: 'v1' }. */
  readonly ruleVersions: Readonly<Record<string, string>>;
  /** Absent on runs recorded before M20 (= PINNED_SNAPSHOT). */
  readonly basis?: AnalysisBasis;
  /** Present when part of the version is already in the data, released or carried (M20/M21). */
  readonly remainingScope?: RemainingScope;
  readonly status: AnalysisStatus;
  readonly steps: readonly AnalysisStepResult[];
  /** Hash of the canonical inputs; equal inputs give an equal hash (reproducibility). */
  readonly inputHash: string;
  readonly outputHash: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly runBy: string;
  readonly traceId: string;
}

/** Latest-run pointer per decision version (own store; id `latest.<decisionId>.v<n>`). */
export interface AnalysisLatestPointer extends RecordEnvelope {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly analysisId: string;
  readonly runCount: number;
}

export const latestPointerId = (decisionId: string, decisionVersion: number): string => `latest.${decisionId}.v${decisionVersion}`;

export function analysisSummaryOf(rec: AnalysisRecord): AnalysisSummary {
  return {
    analysisId: rec.analysisId,
    decisionId: rec.decisionId,
    decisionVersion: rec.decisionVersion,
    snapshotId: rec.snapshotId,
    policyEpoch: rec.policyEpoch,
    status: rec.status,
    completedAt: rec.completedAt,
  };
}

/** M17 revalidation reads persisted runs by id (strongly consistent key read). */
export class StoreAnalysisReader implements AnalysisReader {
  constructor(private readonly store: TenantScopedStore<AnalysisRecord>) {}
  async getAnalysisSummary(tenantId: string, analysisId: string): Promise<AnalysisSummary | null> {
    if (typeof analysisId !== 'string' || analysisId.length === 0) return null;
    const rec = await this.store.get(tenantId, analysisId);
    return rec && rec.analysisId === analysisId ? analysisSummaryOf(rec) : null;
  }
}
