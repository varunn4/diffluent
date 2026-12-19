import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, Role, TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { hashContent } from '../domain/hash';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { StoreWrite, TenantScopedStore } from '../repositories/interfaces';
import { JiraIssueResult } from './m26-atlassian';

/**
 * M26 — persisted Jira outbox (Workstream J).
 *
 * Every Jira write Diffluent makes is first persisted here (atomically with the business record
 * that caused it, see M18) and then dispatched by a worker. The dispatch protocol makes duplicate
 * issues impossible except in one documented residual (search-index lag beyond the settle window):
 *
 *   1. CLAIM      — CAS the item to IN_FLIGHT with a lease; a concurrent worker loses the CAS.
 *   2. RECONCILE  — search Jira for the item's correlation label; a hit completes the item without
 *                   creating anything (covers "created, but the response or the write was lost").
 *   3. SETTLE     — if an earlier attempt already requested a create and the search is empty, wait
 *                   until the settle window has passed before creating again (index lag).
 *   4. MARK       — CAS `createRequestedAt` BEFORE calling Jira, so a crash after the call is known.
 *   5. CREATE     — create the issue carrying the correlation label.
 *   6. COMPLETE   — CAS to DISPATCHED with the issue key.
 *
 * Failures are classified: retryable (network, 429, 5xx) back off exponentially within an attempt
 * budget and then go DEAD; non-retryable (other 4xx, validation) go DEAD at once. DEAD items are
 * only revived by an explicit, audited manual retry. Every state change writes a history event in
 * the same atomic group as the item.
 *
 * Retry/lease/settle values are technical safeguards (not business parameters); they are
 * constructor options with conservative defaults and are reported in the live-verification report.
 */

export type OutboxItemStatus = 'PENDING' | 'IN_FLIGHT' | 'FAILED' | 'DISPATCHED' | 'DEAD' | 'REMOTE_MISSING';

export interface OutboxError {
  readonly at: string;
  readonly message: string;
  readonly httpStatus?: number;
  readonly retryable: boolean;
}

export interface RemoteIssueState {
  readonly statusName: string;
  readonly statusCategory: string;
  readonly checkedAt: string;
}

export interface OutboxItemRecord extends RecordEnvelope {
  readonly kind: 'JIRA_CREATE_ISSUE';
  /** Business correlation (e.g. `C:v3:release-po`); unique per tenant. */
  readonly correlationId: string;
  /** Stamped on the Jira issue as a label; the reconciliation key. */
  readonly correlationLabel: string;
  readonly aggregateId: string;
  readonly aggregateVersion: number;
  readonly projectKey: string;
  readonly issueTypeName: string;
  readonly summary: string;
  readonly description: string;
  readonly status: OutboxItemStatus;
  /** Total dispatch attempts ever made. */
  readonly attempts: number;
  /** `attempts` at the last (re)start of the attempt budget (enqueue or manual retry). */
  readonly attemptBudgetStart: number;
  readonly nextAttemptAt: string;
  readonly leaseOwner?: string;
  readonly leaseUntil?: string;
  /** Set (and persisted) immediately before each Jira create call. */
  readonly createRequestedAt?: string;
  readonly lastError?: OutboxError;
  readonly issue?: JiraIssueResult;
  readonly dispatchedAt?: string;
  readonly completedBy?: 'CREATE' | 'SEARCH';
  /** Further issues carrying the same label (a duplicate that must be resolved in Jira). */
  readonly duplicateIssueKeys?: readonly string[];
  readonly remote?: RemoteIssueState;
  readonly enqueuedBy: string;
}

export type OutboxAction =
  | 'ENQUEUED'
  | 'CLAIMED'
  | 'AWAITING_SEARCH_INDEX'
  | 'CREATE_REQUESTED'
  | 'DISPATCHED'
  | 'RETRY_SCHEDULED'
  | 'DEAD'
  | 'MANUAL_RETRY'
  | 'RECONCILED'
  | 'REMOTE_STATUS'
  | 'REMOTE_MISSING';

export interface OutboxEventRecord extends RecordEnvelope {
  readonly itemId: string;
  readonly itemVersion: number;
  readonly action: OutboxAction;
  readonly status: OutboxItemStatus;
  readonly byActorId: string;
  readonly detail: string;
}

export interface JiraIssueStatus {
  readonly key: string;
  readonly statusName: string;
  readonly statusCategory: string;
}

export interface JiraCreateRequest {
  readonly projectKey: string;
  readonly issueTypeName: string;
  readonly summary: string;
  readonly description: string;
  readonly label: string;
}

/** The Jira operations the outbox needs. Implemented for Forge by ForgeJiraTransport. */
export interface JiraOutboxTransport {
  createIssue(req: JiraCreateRequest): Promise<JiraIssueResult>;
  /** Issues in the project carrying the label, oldest first. Search is eventually consistent. */
  findIssuesByLabel(projectKey: string, label: string): Promise<readonly JiraIssueResult[]>;
  /** null = the issue does not exist (or is no longer visible to the app). */
  getIssueStatus(issueKey: string): Promise<JiraIssueStatus | null>;
}

/** A transport failure with an explicit retry classification. */
export class IntegrationTransportError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly httpStatus?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'IntegrationTransportError';
  }
}

/** Classifies an HTTP status: 408, 429 and 5xx are transient; every other 4xx is permanent. */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export interface OutboxOptions {
  /** First retry delay. */
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** Attempts per budget before an item goes DEAD. */
  readonly maxAttempts: number;
  /** Deterministic jitter, as a fraction of the delay (0 = none). */
  readonly jitterRatio: number;
  readonly leaseMs: number;
  /** How long to trust an empty label search after a create was requested (index lag). */
  readonly searchSettleMs: number;
  readonly batchLimit: number;
}

export const DEFAULT_OUTBOX_OPTIONS: OutboxOptions = {
  baseDelayMs: 30_000,
  maxDelayMs: 3_600_000,
  maxAttempts: 8,
  jitterRatio: 0.2,
  leaseMs: 300_000,
  searchSettleMs: 600_000,
  batchLimit: 20,
};

export interface EnqueueJiraIssue {
  readonly correlationId: string;
  readonly aggregateId: string;
  readonly aggregateVersion: number;
  readonly projectKey: string;
  readonly issueTypeName: string;
  readonly summary: string;
  readonly description: string;
}

export interface DispatchReport {
  readonly considered: number;
  readonly dispatched: readonly string[];
  readonly retryScheduled: readonly string[];
  readonly dead: readonly string[];
  readonly deferred: readonly string[];
  /** Lost the claim (another worker has it) or the lease while working. */
  readonly skipped: readonly string[];
}

export interface ReconcileReport {
  readonly checked: number;
  readonly statusUpdated: readonly string[];
  readonly remoteMissing: readonly string[];
  readonly recovered: readonly string[];
  readonly duplicates: readonly { readonly itemId: string; readonly issueKeys: readonly string[] }[];
  readonly errors: readonly { readonly itemId: string; readonly message: string }[];
}

const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;
const OPERATOR_ROLES: readonly Role[] = ['ADMIN', 'TECHNICAL_OWNER'];
const DISPATCH_ROLES: readonly Role[] = ['ADMIN', 'TECHNICAL_OWNER', 'APPROVER', 'MAKER'];
const SYSTEM_ACTOR = 'system:outbox-worker';

/** `dfl-<32 hex>`: a Jira-label-safe digest of tenant + correlation (labels cannot hold spaces). */
export function correlationLabelOf(tenantId: string, correlationId: string): string {
  const h = hashContent(`${tenantId}|${correlationId}`);
  const m = /^fnv1a-([0-9a-f]{16})-([0-9a-f]{16})-\d+$/.exec(h);
  if (!m) throw new DiffluentError('INTERNAL_ERROR', 'Unexpected hash format.');
  return `dfl-${m[1]}${m[2]}`;
}

export function outboxItemIdOf(label: string): string {
  return `OBX#${label}`;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function classify(err: unknown, at: string): OutboxError {
  if (err instanceof IntegrationTransportError) {
    return { at, message: err.message, retryable: err.retryable, ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}) };
  }
  if (err instanceof DiffluentError) {
    // Our own validation/authorisation errors do not heal by waiting.
    const transient = err.code === 'UNAVAILABLE' || err.code === 'STORAGE_ERROR' || err.code === 'INTEGRATION_ERROR';
    return { at, message: err.message, retryable: transient };
  }
  // Unknown errors (network resets, timeouts) are treated as transient; the attempt budget bounds them.
  return { at, message: err instanceof Error ? err.message : String(err), retryable: true };
}

/** A 4xx answer to a create means Jira did not create anything (unlike 5xx or a lost response). */
function createDefinitelyRejected(err: unknown): boolean {
  return err instanceof IntegrationTransportError && err.httpStatus !== undefined && err.httpStatus >= 400 && err.httpStatus < 500;
}

function isStale(err: unknown): boolean {
  return err instanceof DiffluentError && err.code === 'STALE_VERSION';
}

export class JiraOutboxService {
  private readonly opts: OutboxOptions;

  constructor(
    private readonly store: TenantScopedStore<OutboxItemRecord>,
    private readonly history: TenantScopedStore<OutboxEventRecord>,
    private readonly transport: JiraOutboxTransport,
    private readonly now: () => number = () => Date.now(),
    options: Partial<OutboxOptions> = {},
  ) {
    this.opts = { ...DEFAULT_OUTBOX_OPTIONS, ...options };
    const o = this.opts;
    if (!(o.baseDelayMs > 0 && o.maxDelayMs >= o.baseDelayMs && o.maxAttempts >= 1 && o.jitterRatio >= 0 && o.jitterRatio <= 1 && o.leaseMs > 0 && o.searchSettleMs >= 0 && o.batchLimit >= 1)) {
      throw new DiffluentError('INTERNAL_ERROR', 'Invalid outbox options.');
    }
  }

  get options(): OutboxOptions {
    return this.opts;
  }

  /**
   * The writes that enqueue new items: for the caller's own atomic group (M18 writes the plan and
   * its outbox items in one putAtomic). Items are create-only (expectedVersion 0).
   */
  enqueueWrites(tenantId: string, actorId: string, items: readonly EnqueueJiraIssue[]): { readonly writes: readonly StoreWrite[]; readonly itemIds: readonly string[] } {
    const nowIso = iso(this.now());
    const writes: StoreWrite[] = [];
    const itemIds: string[] = [];
    for (const i of items) {
      if (!PROJECT_KEY.test(i.projectKey)) throw new DiffluentError('VALIDATION_ERROR', `projectKey ${i.projectKey} is not a valid Jira project key.`);
      if (!i.issueTypeName.trim() || i.issueTypeName.length > 60) throw new DiffluentError('VALIDATION_ERROR', 'issueTypeName is required (at most 60 characters).');
      if (!i.summary.trim() || i.summary.length > 255) throw new DiffluentError('VALIDATION_ERROR', 'summary is required (at most 255 characters).');
      if (!i.correlationId.trim()) throw new DiffluentError('VALIDATION_ERROR', 'correlationId is required.');
      const label = correlationLabelOf(tenantId, i.correlationId);
      const id = outboxItemIdOf(label);
      const rec: OutboxItemRecord = {
        tenantId,
        id,
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: nowIso,
        actorId,
        sourceRef: `m26-outbox:${i.correlationId}`,
        kind: 'JIRA_CREATE_ISSUE',
        correlationId: i.correlationId,
        correlationLabel: label,
        aggregateId: i.aggregateId,
        aggregateVersion: i.aggregateVersion,
        projectKey: i.projectKey,
        issueTypeName: i.issueTypeName.trim(),
        summary: i.summary.trim(),
        description: i.description,
        status: 'PENDING',
        attempts: 0,
        attemptBudgetStart: 0,
        nextAttemptAt: nowIso,
        enqueuedBy: actorId,
      };
      writes.push({ store: this.store, record: rec, expectedVersion: 0 });
      itemIds.push(id);
    }
    if (new Set(itemIds).size !== itemIds.length) throw new DiffluentError('VALIDATION_ERROR', 'Duplicate correlation ids in one enqueue.');
    return { writes, itemIds };
  }

  /** Backoff for the n-th failed attempt of the current budget (n ≥ 1), before Retry-After. */
  backoffMs(n: number, label: string): number {
    const exp = Math.min(this.opts.maxDelayMs, this.opts.baseDelayMs * 2 ** Math.max(0, n - 1));
    if (this.opts.jitterRatio === 0) return exp;
    // Deterministic per item: spreads retries of many items without randomness in tests.
    const frac = (parseInt(label.slice(4, 12), 16) % 1000) / 1000;
    return Math.min(this.opts.maxDelayMs, exp + Math.floor(exp * this.opts.jitterRatio * frac));
  }

  private event(item: OutboxItemRecord, action: OutboxAction, byActorId: string, detail: string): OutboxEventRecord {
    return {
      tenantId: item.tenantId,
      id: `${item.id}#v${item.recordVersion}`,
      schemaVersion: 1,
      recordVersion: 1,
      createdAt: iso(this.now()),
      actorId: byActorId,
      sourceRef: `m26-outbox:${item.id}`,
      itemId: item.id,
      itemVersion: item.recordVersion,
      action,
      status: item.status,
      byActorId,
      detail,
    };
  }

  /** CAS write of the next item version together with its history event. */
  private async save(prev: OutboxItemRecord, next: Omit<OutboxItemRecord, 'recordVersion' | 'createdAt'>, action: OutboxAction, by: string, detail: string): Promise<OutboxItemRecord> {
    const rec = { ...next, recordVersion: prev.recordVersion + 1, createdAt: iso(this.now()) } as OutboxItemRecord;
    await this.store.putAtomic(prev.tenantId, [
      { store: this.store, record: rec, expectedVersion: prev.recordVersion },
      { store: this.history, record: this.event(rec, action, by, detail), expectedVersion: 0 },
    ]);
    return rec;
  }

  private isDue(i: OutboxItemRecord, nowIso: string): boolean {
    if (i.status === 'PENDING' || i.status === 'FAILED') return i.nextAttemptAt <= nowIso;
    if (i.status === 'IN_FLIGHT') return (i.leaseUntil ?? '') <= nowIso; // abandoned lease
    return false;
  }

  /**
   * Dispatches due items of one tenant. Not role-gated: it only performs work that an authorised
   * actor already enqueued, and the tenant comes from the platform invocation context (scheduled
   * trigger) or from an authorised resolver (dispatchNow).
   */
  async dispatchDue(tenantId: string, workerId: string = SYSTEM_ACTOR): Promise<DispatchReport> {
    const nowIso = iso(this.now());
    const due = (await this.store.listByTenant(tenantId))
      .filter((i) => this.isDue(i, nowIso))
      .sort((a, b) => (a.nextAttemptAt === b.nextAttemptAt ? a.id.localeCompare(b.id) : a.nextAttemptAt.localeCompare(b.nextAttemptAt)))
      .slice(0, this.opts.batchLimit);
    const report = { considered: due.length, dispatched: [] as string[], retryScheduled: [] as string[], dead: [] as string[], deferred: [] as string[], skipped: [] as string[] };
    for (const candidate of due) {
      const outcome = await this.dispatchOne(tenantId, candidate.id, workerId);
      report[outcome].push(candidate.id);
    }
    return report;
  }

  private async dispatchOne(tenantId: string, itemId: string, workerId: string): Promise<'dispatched' | 'retryScheduled' | 'dead' | 'deferred' | 'skipped'> {
    const item = await this.store.get(tenantId, itemId);
    const nowMs = this.now();
    if (!item || !this.isDue(item, iso(nowMs))) return 'skipped';

    // 1. CLAIM
    let current: OutboxItemRecord;
    try {
      current = await this.save(
        item,
        { ...item, status: 'IN_FLIGHT', attempts: item.attempts + 1, leaseOwner: workerId, leaseUntil: iso(nowMs + this.opts.leaseMs) },
        'CLAIMED',
        workerId,
        item.status === 'IN_FLIGHT' ? `Reclaimed an abandoned lease of ${item.leaseOwner ?? 'unknown'}.` : `Attempt ${item.attempts + 1}.`,
      );
    } catch (err) {
      if (isStale(err)) return 'skipped';
      throw err;
    }

    let phase: 'search' | 'create' = 'search';
    try {
      // 2. RECONCILE by label: never create what already exists.
      const found = await this.transport.findIssuesByLabel(current.projectKey, current.correlationLabel);
      if (found.length > 0) return await this.complete(current, found, 'SEARCH', workerId);

      // 3. SETTLE: a create was requested earlier and the search may not show it yet.
      if (current.createRequestedAt) {
        const settleAt = Date.parse(current.createRequestedAt) + this.opts.searchSettleMs;
        if (this.now() < settleAt) {
          await this.save(
            current,
            { ...current, status: 'PENDING', attempts: current.attempts - 1, nextAttemptAt: iso(settleAt), leaseOwner: undefined, leaseUntil: undefined },
            'AWAITING_SEARCH_INDEX',
            workerId,
            `A create was requested at ${current.createRequestedAt}; waiting until ${iso(settleAt)} for the Jira search index before creating again.`,
          );
          return 'deferred';
        }
      }

      // 4. MARK before the side effect.
      current = await this.save(current, { ...current, createRequestedAt: iso(this.now()) }, 'CREATE_REQUESTED', workerId, `Creating ${current.issueTypeName} in ${current.projectKey}.`);

      // 5. CREATE
      phase = 'create';
      const issue = await this.transport.createIssue({
        projectKey: current.projectKey,
        issueTypeName: current.issueTypeName,
        summary: current.summary,
        description: current.description,
        label: current.correlationLabel,
      });
      return await this.complete(current, [issue], 'CREATE', workerId);
    } catch (err) {
      if (isStale(err)) return 'skipped'; // lease lost to another worker; it will reconcile
      return this.fail(current, err, workerId, phase === 'create' && createDefinitelyRejected(err));
    }
  }

  private async complete(current: OutboxItemRecord, found: readonly JiraIssueResult[], by: 'CREATE' | 'SEARCH', workerId: string): Promise<'dispatched' | 'skipped'> {
    const [issue, ...dups] = found;
    try {
      await this.save(
        current,
        {
          ...current,
          status: 'DISPATCHED',
          issue: { id: issue!.id, key: issue!.key },
          dispatchedAt: iso(this.now()),
          completedBy: by,
          leaseOwner: undefined,
          leaseUntil: undefined,
          lastError: undefined,
          ...(dups.length > 0 ? { duplicateIssueKeys: dups.map((d) => d.key) } : {}),
        },
        'DISPATCHED',
        workerId,
        by === 'SEARCH' ? `Found existing issue ${issue!.key} by label; nothing created.` : `Created ${issue!.key}.`,
      );
      return 'dispatched';
    } catch (err) {
      // Another worker took the lease. createRequestedAt is persisted, so it will find the issue
      // by label (or wait for the search index) instead of creating a second one.
      if (isStale(err)) return 'skipped';
      throw err;
    }
  }

  /**
   * `createRejected`: Jira answered this attempt's create with a 4xx, so no issue exists from it and
   * the settle window must not delay the next attempt. 5xx/network outcomes stay ambiguous.
   */
  private async fail(current: OutboxItemRecord, err: unknown, workerId: string, createRejected = false): Promise<'retryScheduled' | 'dead' | 'skipped'> {
    const nowMs = this.now();
    const error = classify(err, iso(nowMs));
    const used = current.attempts - current.attemptBudgetStart;
    const dead = !error.retryable || used >= this.opts.maxAttempts;
    const retryAfter = err instanceof IntegrationTransportError ? err.retryAfterMs ?? 0 : 0;
    const delay = Math.max(this.backoffMs(used, current.correlationLabel), retryAfter);
    try {
      await this.save(
        current,
        {
          ...current,
          status: dead ? 'DEAD' : 'FAILED',
          lastError: error,
          nextAttemptAt: dead ? current.nextAttemptAt : iso(nowMs + delay),
          leaseOwner: undefined,
          leaseUntil: undefined,
          ...(createRejected ? { createRequestedAt: undefined } : {}),
        },
        dead ? 'DEAD' : 'RETRY_SCHEDULED',
        workerId,
        dead
          ? `${error.retryable ? `Attempt budget of ${this.opts.maxAttempts} exhausted` : 'Permanent failure'}: ${error.message}`
          : `Attempt ${used} of ${this.opts.maxAttempts} failed (${error.message}); next attempt at ${iso(nowMs + delay)}.`,
      );
    } catch (e) {
      if (isStale(e)) return 'skipped';
      throw e;
    }
    return dead ? 'dead' : 'retryScheduled';
  }

  /**
   * Reconciliation (system): refreshes the Jira status of dispatched items, flags issues deleted in
   * Jira, recovers FAILED/DEAD items whose issue does exist (response lost) and reports duplicates.
   */
  async reconcileTenant(tenantId: string, workerId: string = SYSTEM_ACTOR): Promise<ReconcileReport> {
    const items = await this.store.listByTenant(tenantId);
    const r = { checked: 0, statusUpdated: [] as string[], remoteMissing: [] as string[], recovered: [] as string[], duplicates: [] as { itemId: string; issueKeys: string[] }[], errors: [] as { itemId: string; message: string }[] };
    for (const item of items) {
      try {
        if (item.status === 'DISPATCHED' && item.issue) {
          r.checked++;
          const st = await this.transport.getIssueStatus(item.issue.key);
          const nowIso = iso(this.now());
          if (!st) {
            await this.save(item, { ...item, status: 'REMOTE_MISSING' }, 'REMOTE_MISSING', workerId, `Issue ${item.issue.key} no longer exists in Jira (or is not visible to the app).`);
            r.remoteMissing.push(item.id);
          } else if (!item.remote || item.remote.statusName !== st.statusName || item.remote.statusCategory !== st.statusCategory) {
            await this.save(item, { ...item, remote: { statusName: st.statusName, statusCategory: st.statusCategory, checkedAt: nowIso } }, 'REMOTE_STATUS', workerId, `${item.issue.key}: ${st.statusName} (${st.statusCategory}).`);
            r.statusUpdated.push(item.id);
          }
          if (item.duplicateIssueKeys?.length) r.duplicates.push({ itemId: item.id, issueKeys: [item.issue.key, ...item.duplicateIssueKeys] });
        } else if ((item.status === 'FAILED' || item.status === 'DEAD') && item.createRequestedAt) {
          r.checked++;
          const found = await this.transport.findIssuesByLabel(item.projectKey, item.correlationLabel);
          if (found.length > 0) {
            const [issue, ...dups] = found;
            await this.save(
              item,
              { ...item, status: 'DISPATCHED', issue: { id: issue!.id, key: issue!.key }, dispatchedAt: iso(this.now()), completedBy: 'SEARCH', ...(dups.length ? { duplicateIssueKeys: dups.map((d) => d.key) } : {}) },
              'RECONCILED',
              workerId,
              `Issue ${issue!.key} exists although the dispatch was recorded as ${item.status}; recovered.`,
            );
            r.recovered.push(item.id);
            if (dups.length) r.duplicates.push({ itemId: item.id, issueKeys: found.map((f) => f.key) });
          }
        }
      } catch (err) {
        // Reported, never swallowed: the item keeps its state and is retried next run.
        r.errors.push({ itemId: item.id, message: err instanceof Error ? err.message : String(err) });
      }
    }
    return r;
  }

  // ---- Authorised entry points (UI resolvers) ----

  async dispatchNow(authInput: Partial<TenantContext> | undefined): Promise<Result<DispatchReport>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, DISPATCH_ROLES);
      return okResult(await this.dispatchDue(auth.tenantId, `user:${auth.actorAccountId}`), 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async reconcileNow(authInput: Partial<TenantContext> | undefined): Promise<Result<ReconcileReport>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, OPERATOR_ROLES);
      return okResult(await this.reconcileTenant(auth.tenantId, `user:${auth.actorAccountId}`), 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * Manual retry of a DEAD, FAILED or REMOTE_MISSING item: a fresh attempt budget, audited with the
   * operator and reason. For REMOTE_MISSING the old issue reference is cleared, so the next dispatch
   * searches by label and re-creates only if the issue is really gone.
   */
  async retryItem(authInput: Partial<TenantContext> | undefined, itemId: string, expectedVersion: number, reason: string): Promise<Result<OutboxItemRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, OPERATOR_ROLES);
      if (!reason?.trim()) return errResult('VALIDATION_ERROR', [{ field: 'reason', message: 'A reason is required for a manual retry.' }], traceId);
      const item = await this.store.get(auth.tenantId, itemId);
      if (!item) return errResult('NOT_FOUND', [{ field: 'itemId', message: `Outbox item ${itemId} not found.` }], traceId);
      if (item.recordVersion !== expectedVersion) return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Item is at version ${item.recordVersion}.` }], traceId);
      if (item.status !== 'DEAD' && item.status !== 'FAILED' && item.status !== 'REMOTE_MISSING') {
        return errResult('CONFLICT', [{ field: 'status', message: `Only DEAD, FAILED or REMOTE_MISSING items can be retried (item is ${item.status}).` }], traceId);
      }
      const saved = await this.save(
        item,
        {
          ...item,
          status: 'PENDING',
          nextAttemptAt: iso(this.now()),
          attemptBudgetStart: item.attempts,
          ...(item.status === 'REMOTE_MISSING' ? { issue: undefined, remote: undefined, dispatchedAt: undefined, completedBy: undefined, createRequestedAt: undefined } : {}),
        },
        'MANUAL_RETRY',
        auth.actorAccountId,
        reason.trim(),
      );
      return okResult(saved, saved.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async listItems(authInput: Partial<TenantContext> | undefined, filter: { readonly aggregateId?: string; readonly status?: OutboxItemStatus } = {}): Promise<Result<readonly OutboxItemRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const items = (await this.store.listByTenant(auth.tenantId))
        .filter((i) => (filter.aggregateId === undefined || i.aggregateId === filter.aggregateId) && (filter.status === undefined || i.status === filter.status))
        .sort((a, b) => a.id.localeCompare(b.id));
      return okResult(items, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async getItemHistory(authInput: Partial<TenantContext> | undefined, itemId: string): Promise<Result<readonly OutboxEventRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const events = (await this.history.listByTenant(auth.tenantId)).filter((e) => e.itemId === itemId).sort((a, b) => a.itemVersion - b.itemVersion);
      return okResult(events, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Items by id (M18 plan view). */
  async getItems(tenantId: string, ids: readonly string[]): Promise<ReadonlyMap<string, OutboxItemRecord>> {
    const out = new Map<string, OutboxItemRecord>();
    for (const id of ids) {
      const it = await this.store.get(tenantId, id);
      if (it) out.set(id, it);
    }
    return out;
  }
}
