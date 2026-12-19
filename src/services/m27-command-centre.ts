import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { Result } from '../domain/types';
import { LifecycleStage } from '../lifecycle/m17-lifecycle';
import { BusinessSnapshot } from '../services/m02-business-twin';
import { DecisionVersionRecord } from '../services/m05-decision-intake';

export type RibbonGroupKey = 'INPUTS' | 'EVIDENCE' | 'ANALYSIS' | 'DECISION' | 'APPROVAL' | 'IMPACT';
export type RibbonNodeStatus = 'COMPLETED' | 'ACTIVE' | 'UPCOMING' | 'REWORK' | 'UNAVAILABLE';

export interface RibbonNode {
  readonly id: RibbonGroupKey;
  readonly label: string;
  readonly status: RibbonNodeStatus;
  readonly detail: string;
}

export interface CommandCentreView {
  readonly decisionId: string | null;
  readonly decisionTitle: string;
  readonly lifecycleStage: LifecycleStage | 'NONE';
  readonly snapshotId: string | null;
  readonly coverageComplete: boolean;
  readonly ribbonNodes: readonly RibbonNode[];
  readonly confidenceLabel: string; // Never hardcoded 92% — explicitly unavailable until calibrated model approved
  readonly evidenceCount: number;
  readonly missingFields: readonly string[];
}

/**
 * M27 — Command Centre & Decision Ribbon View Builder.
 * Derives all Ribbon Logic V1.0 stages strictly from backend state.
 */
export function buildCommandCentreView(
  authInput: Partial<TenantContext> | undefined,
  input: {
    readonly snapshot: BusinessSnapshot | null;
    readonly decision: DecisionVersionRecord | null;
    readonly lifecycleStage: LifecycleStage | 'NONE';
    readonly hasAnalysisRun?: boolean;
    /** The latest persisted analysis of the exact decision version (Workstream G record). */
    readonly analysis?: { readonly analysisId: string; readonly status: string };
  },
): Result<CommandCentreView> {
  const traceId = newTraceId();
  try {
    requireAnyRole(requireAuthenticatedContext(authInput), ALL_ROLES); // F-12

    const dec = input.decision;
    const snap = input.snapshot;
    const stage = input.lifecycleStage;

    const isRework = stage === 'STALE' || stage === 'RECOVERY' || stage === 'REJECTED';
    const isApproved =
      stage === 'APPROVED_PENDING_RESERVE' ||
      stage === 'RESERVED' ||
      stage === 'EXECUTING' ||
      stage === 'PARTIALLY_EXECUTED' ||
      stage === 'COMPLETED' ||
      stage === 'VERIFIED' ||
      stage === 'CLOSED';

    const ribbonNodes: RibbonNode[] = [
      {
        id: 'INPUTS',
        label: 'Inputs',
        status: dec ? 'COMPLETED' : snap ? 'ACTIVE' : 'UPCOMING',
        detail: dec ? `${dec.decisionId} v${dec.recordVersion}` : 'Awaiting decision draft',
      },
      {
        id: 'EVIDENCE',
        label: 'Evidence',
        status:
          snap && dec && dec.evidenceIds.length > 0
            ? 'COMPLETED'
            : snap
              ? 'ACTIVE'
              : 'UPCOMING',
        detail: snap ? `${snap.positions.length} twin positions` : 'No published snapshot',
      },
      {
        id: 'ANALYSIS',
        label: 'Analysis',
        status: isRework
          ? 'REWORK'
          : input.analysis
            ? input.analysis.status === 'COMPLETE' ? 'COMPLETED' : 'ACTIVE'
            : input.hasAnalysisRun ? 'COMPLETED' : dec ? 'ACTIVE' : 'UPCOMING',
        detail: input.analysis
          ? `Analysis ${input.analysis.analysisId}: ${input.analysis.status}`
          : input.hasAnalysisRun ? 'Deterministic run linked' : 'Pending simulation',
      },
      {
        id: 'DECISION',
        label: 'Decision',
        status: isRework ? 'REWORK' : dec?.status === 'SUBMITTED' ? 'COMPLETED' : dec ? 'ACTIVE' : 'UPCOMING',
        detail: dec ? dec.status : 'No active decision',
      },
      {
        id: 'APPROVAL',
        label: 'Approval',
        status: isRework
          ? 'REWORK'
          : isApproved
            ? 'COMPLETED'
            : stage === 'PENDING_APPROVAL' || stage === 'REVIEW'
              ? 'ACTIVE'
              : 'UPCOMING',
        detail: stage,
      },
      {
        id: 'IMPACT',
        label: 'Impact',
        status:
          stage === 'VERIFIED' || stage === 'CLOSED'
            ? 'COMPLETED'
            : stage === 'EXECUTING' || stage === 'RESERVED'
              ? 'ACTIVE'
              : 'UPCOMING',
        detail: stage === 'RESERVED' || stage === 'EXECUTING' ? 'Resources reserved' : 'Awaiting clearance',
      },
    ];

    return okResult(
      {
        decisionId: dec?.decisionId ?? null,
        decisionTitle: dec?.title ?? 'No Active Decision',
        lifecycleStage: stage,
        snapshotId: snap?.id ?? null,
        coverageComplete: snap?.coverage.isComplete ?? false,
        ribbonNodes,
        confidenceLabel: 'Unavailable (pending calibrated BL06 model approval)',
        evidenceCount: (dec?.evidenceIds.length ?? 0) + (snap?.sourceBatchIds.length ?? 0),
        missingFields: dec?.missingFields ?? [],
      },
      1,
      traceId,
    );
  } catch (err) {
    return errorToResult(err, traceId);
  }
}
