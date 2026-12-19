/**
 * Event and outbox contracts for external integrations (Jira, Confluence, Rovo).
 */

export type OutboxStatus = 'PENDING' | 'DISPATCHED' | 'FAILED';

export interface DomainEvent<TPayload = Record<string, unknown>> {
  readonly eventId: string;
  readonly tenantId: string;
  readonly eventType: string;
  readonly aggregateId: string;
  readonly occurredAt: string; // ISO 8601
  readonly idempotencyKey: string;
  readonly payload: TPayload;
}

export interface OutboxRecord<TPayload = Record<string, unknown>> {
  readonly event: DomainEvent<TPayload>;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly lastError?: string;
}
