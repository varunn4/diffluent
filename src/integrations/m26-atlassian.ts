import { requireAuthenticatedContext } from '../auth/authorization';
import { TenantContext } from '../domain/entities';
import { errResult, newTraceId, okResult } from '../domain/result';
import { Result } from '../domain/types';
import { OutboxRecord } from '../events/contracts';

export interface JiraIssueResult {
  readonly id: string;
  readonly key: string;
}

export interface JiraTransport {
  createIssue(projectKey: string, summary: string, correlationId: string): Promise<JiraIssueResult>;
  findIssueByCorrelation(projectKey: string, correlationId: string): Promise<JiraIssueResult | null>;
}

/**
 * M26 — Atlassian Integration & Idempotent Outbox Dispatcher.
 * Reconciles correlation IDs before retrying to avoid duplicate Jira issues/tasks (T-M26-03).
 */
export class AtlassianIntegrationService {
  constructor(private readonly jira: JiraTransport) {}

  async dispatchOutboxItem(
    authInput: Partial<TenantContext> | undefined,
    record: OutboxRecord<{ projectKey: string; summary: string; correlationId: string }>,
  ): Promise<Result<{ readonly outbox: OutboxRecord; readonly issue?: JiraIssueResult }>> {
    const traceId = newTraceId();
    try {
      requireAuthenticatedContext(authInput);
      const { projectKey, summary, correlationId } = record.event.payload;

      // Reconcile existing Jira issue by correlationId before creating (prevents duplicates on retry)
      const existing = await this.jira.findIssueByCorrelation(projectKey, correlationId);
      if (existing) {
        return okResult(
          {
            outbox: { ...record, status: 'DISPATCHED', attempts: record.attempts + 1 },
            issue: existing,
          },
          1,
          traceId,
        );
      }

      const created = await this.jira.createIssue(projectKey, summary, correlationId);
      return okResult(
        {
          outbox: { ...record, status: 'DISPATCHED', attempts: record.attempts + 1 },
          issue: created,
        },
        1,
        traceId,
      );
    } catch (err) {
      const failedOutbox: OutboxRecord = {
        ...record,
        status: 'FAILED',
        attempts: record.attempts + 1,
        lastError: err instanceof Error ? err.message : String(err),
      };
      return errResult(
        'INTEGRATION_ERROR',
        [{ field: 'jira', message: failedOutbox.lastError ?? 'Jira dispatch failed', code: 'SYNC_FAILED' }],
        traceId,
      );
    }
  }
}
