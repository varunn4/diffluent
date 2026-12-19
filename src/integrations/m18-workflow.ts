import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { OutboxRecord } from '../events/contracts';
import { LifecycleReader } from '../lifecycle/lifecycle-reader';
import { TenantScopedStore } from '../repositories/interfaces';
import { JiraOutboxService, OutboxItemRecord, OutboxItemStatus, RemoteIssueState } from './m26-outbox';

export interface ExecutionTaskPlanItem {
  readonly correlationId: string;
  readonly taskKey: string;
  readonly summary: string;
  readonly prerequisiteKeys: readonly string[];
  readonly status: 'PENDING_SYNC' | 'SYNCED';
}

export interface WorkflowGenerationResult {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly tasks: readonly ExecutionTaskPlanItem[];
  readonly outboxEvents: readonly OutboxRecord[];
}

/**
 * M18 — Workflow & Execution Task Generation.
 * Never generates execution tasks before clearance (RESERVED) (T-M18-04).
 * The stage is read from the authoritative M17 record, never taken from the caller (F-16).
 */
export async function generateExecutionWorkflow(
  authInput: Partial<TenantContext> | undefined,
  lifecycle: LifecycleReader,
  input: {
    readonly decisionId: string;
    readonly decisionVersion: number;
    readonly projectKey: string;
  },
): Promise<Result<WorkflowGenerationResult>> {
  const traceId = newTraceId();
  try {
    const auth = requireAuthenticatedContext(authInput);
    requireAnyRole(auth, ['ADMIN', 'APPROVER', 'MAKER']);

    const pos = await lifecycle.getPosition(auth.tenantId, input.decisionId);
    if (!pos || pos.decisionVersion !== input.decisionVersion || (pos.stage !== 'RESERVED' && pos.stage !== 'EXECUTING')) {
      return errResult(
        'FORBIDDEN',
        [{ field: 'stage', message: `Execution tasks require RESERVED clearance for this version; lifecycle stage is ${pos?.stage ?? 'DRAFT'}.` }],
        traceId,
      );
    }

    const template: Array<{ key: string; summary: string; prereqs: string[] }> = [
      { key: 'confirm-demand', summary: `Confirm demand for ${input.decisionId}`, prereqs: [] },
      { key: 'confirm-terms', summary: `Confirm supplier terms for ${input.decisionId}`, prereqs: ['confirm-demand'] },
      { key: 'release-po', summary: `Release PO for ${input.decisionId}`, prereqs: ['confirm-terms'] },
      { key: 'record-receipt', summary: `Record goods receipt for ${input.decisionId}`, prereqs: ['release-po'] },
      { key: 'record-payment', summary: `Record payment for ${input.decisionId}`, prereqs: ['record-receipt'] },
      { key: 'verify-outcome', summary: `Verify outcome for ${input.decisionId}`, prereqs: ['record-payment'] },
    ];

    const tasks: ExecutionTaskPlanItem[] = template.map((t) => ({
      correlationId: `${input.decisionId}:v${input.decisionVersion}:${t.key}`,
      taskKey: t.key,
      summary: t.summary,
      prerequisiteKeys: t.prereqs,
      status: 'PENDING_SYNC',
    }));

    const outboxEvents: OutboxRecord[] = tasks.map((t) => ({
      event: {
        eventId: `evt-${t.correlationId}`,
        tenantId: auth.tenantId,
        eventType: 'JIRA_CREATE_EXECUTION_TASK',
        aggregateId: input.decisionId,
        occurredAt: new Date().toISOString(),
        idempotencyKey: t.correlationId,
        payload: { projectKey: input.projectKey, summary: t.summary, correlationId: t.correlationId },
      },
      status: 'PENDING',
      attempts: 0,
    }));

    return okResult({ decisionId: input.decisionId, decisionVersion: input.decisionVersion, tasks, outboxEvents }, 1, traceId);
  } catch (err) {
    return errorToResult(err, traceId);
  }
}

// ---------------------------------------------------------------------------------------------
// Persisted execution plan (Workstream J). The plan and its Jira outbox items are written in ONE
// atomic group, so a plan never exists without its outbox items and vice versa. Generation is
// idempotent per decision version: a repeat returns the stored plan and enqueues nothing.
// ---------------------------------------------------------------------------------------------

export interface ExecutionPlanTask {
  readonly taskKey: string;
  readonly summary: string;
  readonly prerequisiteKeys: readonly string[];
  readonly correlationId: string;
  readonly outboxItemId: string;
}

export interface ExecutionPlanRecord extends RecordEnvelope {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly projectKey: string;
  readonly issueTypeName: string;
  readonly tasks: readonly ExecutionPlanTask[];
  readonly generatedBy: string;
}

export type TaskSyncStatus = 'PENDING_SYNC' | 'SYNCED' | 'RETRYING' | 'DEAD' | 'REMOTE_MISSING' | 'UNKNOWN';

export interface ExecutionPlanTaskView extends ExecutionPlanTask {
  readonly syncStatus: TaskSyncStatus;
  readonly outboxStatus?: OutboxItemStatus;
  readonly issueKey?: string;
  readonly remote?: RemoteIssueState;
  readonly lastError?: string;
  readonly nextAttemptAt?: string;
}

export interface ExecutionPlanView {
  readonly plan: ExecutionPlanRecord;
  readonly tasks: readonly ExecutionPlanTaskView[];
  readonly synced: number;
  readonly total: number;
}

export function executionPlanIdOf(decisionId: string, decisionVersion: number): string {
  return `PLAN#${decisionId}#v${decisionVersion}`;
}

function syncStatusOf(item: OutboxItemRecord | undefined): TaskSyncStatus {
  if (!item) return 'UNKNOWN';
  switch (item.status) {
    case 'DISPATCHED':
      return 'SYNCED';
    case 'FAILED':
      return 'RETRYING';
    case 'DEAD':
      return 'DEAD';
    case 'REMOTE_MISSING':
      return 'REMOTE_MISSING';
    default:
      return 'PENDING_SYNC';
  }
}

export class ExecutionWorkflowService {
  constructor(
    private readonly plans: TenantScopedStore<ExecutionPlanRecord>,
    private readonly outbox: JiraOutboxService,
    private readonly lifecycle: LifecycleReader,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async generatePlan(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly decisionVersion: number; readonly projectKey: string; readonly issueTypeName: string },
  ): Promise<Result<ExecutionPlanView>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      const id = executionPlanIdOf(input.decisionId, input.decisionVersion);
      const existing = await this.plans.get(auth.tenantId, id);
      if (existing) return this.replay(auth, existing, input, traceId);

      // Clearance (RESERVED/EXECUTING for this exact version) and role checks: the one owner.
      const gen = await generateExecutionWorkflow(auth, this.lifecycle, input);
      if (!gen.ok) return errResult(gen.code, gen.issues, traceId);
      const issueTypeName = input.issueTypeName?.trim();
      if (!issueTypeName) return errResult('VALIDATION_ERROR', [{ field: 'issueTypeName', message: 'issueTypeName is required (the Jira issue type for execution tasks).' }], traceId);

      const { writes, itemIds } = this.outbox.enqueueWrites(
        auth.tenantId,
        auth.actorAccountId,
        gen.data.tasks.map((t) => ({
          correlationId: t.correlationId,
          aggregateId: input.decisionId,
          aggregateVersion: input.decisionVersion,
          projectKey: input.projectKey,
          issueTypeName,
          summary: t.summary,
          description: `Diffluent execution task for decision ${input.decisionId} v${input.decisionVersion} (step ${t.taskKey}). Prerequisites: ${t.prerequisiteKeys.join(', ') || 'none'}. Correlation ${t.correlationId}.`,
        })),
      );
      const plan: ExecutionPlanRecord = {
        tenantId: auth.tenantId,
        id,
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: new Date(this.now()).toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: `m18:${input.decisionId}:v${input.decisionVersion}`,
        decisionId: input.decisionId,
        decisionVersion: input.decisionVersion,
        projectKey: input.projectKey,
        issueTypeName,
        tasks: gen.data.tasks.map((t, i) => ({ taskKey: t.taskKey, summary: t.summary, prerequisiteKeys: t.prerequisiteKeys, correlationId: t.correlationId, outboxItemId: itemIds[i]! })),
        generatedBy: auth.actorAccountId,
      };
      try {
        await this.plans.putAtomic(auth.tenantId, [{ store: this.plans, record: plan, expectedVersion: 0 }, ...writes]);
      } catch (err) {
        if (err instanceof DiffluentError && err.code === 'STALE_VERSION') {
          const raced = await this.plans.get(auth.tenantId, id);
          if (raced) return this.replay(auth, raced, input, traceId);
        }
        throw err;
      }
      return okResult(await this.view(auth.tenantId, plan), 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  private async replay(
    auth: TenantContext,
    plan: ExecutionPlanRecord,
    input: { readonly projectKey: string; readonly issueTypeName: string },
    traceId: string,
  ): Promise<Result<ExecutionPlanView>> {
    requireAnyRole(auth, ['ADMIN', 'APPROVER', 'MAKER']);
    if (plan.projectKey !== input.projectKey || plan.issueTypeName !== input.issueTypeName?.trim()) {
      return errResult(
        'CONFLICT',
        [{ field: 'projectKey', message: `An execution plan for this decision version already exists in ${plan.projectKey} (${plan.issueTypeName}); it is not regenerated.` }],
        traceId,
      );
    }
    return okResult(await this.view(auth.tenantId, plan), plan.recordVersion, traceId);
  }

  private async view(tenantId: string, plan: ExecutionPlanRecord): Promise<ExecutionPlanView> {
    const items = await this.outbox.getItems(tenantId, plan.tasks.map((t) => t.outboxItemId));
    const tasks = plan.tasks.map((t): ExecutionPlanTaskView => {
      const it = items.get(t.outboxItemId);
      return {
        ...t,
        syncStatus: syncStatusOf(it),
        ...(it ? { outboxStatus: it.status } : {}),
        ...(it?.issue ? { issueKey: it.issue.key } : {}),
        ...(it?.remote ? { remote: it.remote } : {}),
        ...(it?.lastError ? { lastError: it.lastError.message } : {}),
        ...(it && (it.status === 'FAILED' || it.status === 'PENDING') ? { nextAttemptAt: it.nextAttemptAt } : {}),
      };
    });
    return { plan, tasks, synced: tasks.filter((t) => t.syncStatus === 'SYNCED').length, total: tasks.length };
  }

  async getPlan(authInput: Partial<TenantContext> | undefined, decisionId: string, decisionVersion: number): Promise<Result<ExecutionPlanView>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const plan = await this.plans.get(auth.tenantId, executionPlanIdOf(decisionId, decisionVersion));
      if (!plan) return errResult('NOT_FOUND', [{ field: 'decisionId', message: `No execution plan for ${decisionId} v${decisionVersion}.` }], traceId);
      return okResult(await this.view(auth.tenantId, plan), plan.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}
