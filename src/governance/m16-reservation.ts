import { Filter, FilterConditions, kvs } from '@forge/kvs';
import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { IdempotencyEntry, requestHash, scopedIdempotencyKey } from '../domain/idempotency';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { RuleSnapshotReader } from './business-rule-registry';
import { isRuleApproved } from '../engines/registry';
import { LifecycleReader, lifecycleAt } from '../lifecycle/lifecycle-reader';
import type { FeasibilityGate } from './feasibility-gate';
import { encodeTenantKeyPart } from '../repositories/keys';

/**
 * M16 — Resource Reservation Ledger (BL04).
 *
 * Every state change is ONE all-or-nothing commit containing the pool balance changes, the
 * reservation lines, the decision header, a ledger event and the idempotency record.
 * Nothing is written outside that commit, so a failed commit leaves no partial state
 * (fixes BUG-03 over-allocation, BUG-04 funds leak, BUG-05 double release).
 *
 * Concurrency: EVERY commit compare-and-sets a tenant-level allocation epoch (Amendment V0.2
 * BL04 A02; F-09). The epoch is read before anything else (idempotency, header, lines, pools),
 * so any concurrent commit — including one that wrote the same idempotency key, which Forge
 * transactions cannot create-if-absent — makes this commit fail its epoch condition. The loser
 * re-reads (and finds the winner's idempotency record) and retries a bounded number of times.
 *
 * Production guarantees depend on Forge Custom Entity conditional transactions
 * (ForgeEntityReservationStore). See docs/decisions/reservation-storage.md for what is and
 * is not proven on a live installation.
 */

export const MAX_RESOURCE_KEYS_PER_RESERVATION = 10; // 2n + 4 operations <= 25 per Forge transaction
const MAX_COMMIT_ATTEMPTS = 3;

export interface ResourcePoolState {
  readonly tenantId: string;
  readonly resourceKey: string;
  readonly version: number;
  readonly freeMinor: number;
}

export type ReservationLineStatus = 'RESERVED' | 'BOUND' | 'PARTIAL_CONSUMED' | 'CONSUMED' | 'CANCELLED';

export interface ReservationLine extends RecordEnvelope {
  readonly reservationId: string;
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly resourceKey: string;
  readonly originalAmountMinor: number;
  readonly heldUnboundMinor: number;
  readonly convertedBoundMinor: number;
  readonly consumedActualMinor: number;
  readonly releasedMinor: number;
  readonly obligationId?: string;
  readonly status: ReservationLineStatus;
  /**
   * When the held resource is needed (YYYY-MM-DD), derived server-side from the decision: the
   * earliest payment date for money (CASH/BUDGET), the delivery date otherwise. Undefined = unknown
   * (M02 then treats the hold as needed on the data date, conservatively).
   */
  readonly requiredDate?: string;
  /** Last day the unbound hold may be bound (approved `reservation.validity`); undefined = not configured. */
  readonly validUntil?: string;
  readonly validityRef?: string;
}

export interface DecisionReservationHeader extends RecordEnvelope {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly reservationIds: readonly string[];
  readonly approvalId: string;
}

export interface LedgerEvent extends RecordEnvelope {
  readonly eventType: 'RESERVED' | 'BOUND' | 'CONSUMED' | 'RELEASED';
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly changes: readonly { readonly reservationId: string; readonly resourceKey: string; readonly amountMinor: number }[];
  readonly reason?: string;
  /** M21 amendment: unbound holds of the earlier version released in the same commit. */
  readonly released?: readonly { readonly reservationId: string; readonly resourceKey: string; readonly amountMinor: number }[];
}

export interface ReservationCommit {
  /** Always required (F-09): the epoch version read before any other read for this commit. */
  readonly epochExpectedVersion: number;
  readonly pools: readonly { readonly expectedVersion: number; readonly next: ResourcePoolState }[];
  /** expectedVersion 0 = create. */
  readonly lines: readonly { readonly expectedVersion: number; readonly next: ReservationLine }[];
  readonly header?: { readonly expectedVersion: number; readonly next: DecisionReservationHeader };
  readonly event: LedgerEvent;
  readonly idempotency?: { readonly key: string; readonly entry: IdempotencyEntry<unknown> };
}

/**
 * Storage port. `commit` MUST be all-or-nothing and MUST reject (CONFLICT) if any expected
 * version (epoch, pool, line, header) does not match the stored version.
 */
export interface ReservationAtomicStore {
  readEpoch(tenantId: string): Promise<number | null>;
  getPool(tenantId: string, resourceKey: string): Promise<ResourcePoolState | null>;
  getLine(tenantId: string, reservationId: string): Promise<ReservationLine | null>;
  getHeader(tenantId: string, decisionId: string): Promise<DecisionReservationHeader | null>;
  getIdempotency(tenantId: string, key: string): Promise<IdempotencyEntry<unknown> | null>;
  commit(tenantId: string, commit: ReservationCommit): Promise<void>;
  /**
   * Provisioning only (pool seeding from a published Business Twin / admin set-up).
   * CREATE-ONLY (F-14): an existing pool is never overwritten; balances change only through
   * ledgered commits. Rejects with CONFLICT if the pool already exists.
   */
  provisionPool(pool: ResourcePoolState): Promise<void>;
}

export interface ApprovalForReservation {
  readonly approvalId: string;
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly status: string;
  readonly makerActorIds: readonly string[];
  readonly approverActorId?: string;
  readonly approvedAmountMinor: number;
  readonly expiresAt: string;
  /**
   * V0.3 Q7: false when the authority the approval relied on has since been revoked or no longer
   * covers it (revalidation required); undefined when no approval has been granted.
   */
  readonly authorityCurrent?: boolean;
  readonly authorityNote?: string;
}

/** Server-side context for reservation lines (decision dates and the approved validity setting). */
export interface ReservationContext {
  readonly decisions: {
    getDecision(tenantId: string, decisionId: string): Promise<{ readonly recordVersion: number; readonly deliveryDate?: string; readonly payments: readonly { readonly date: string }[] } | null>;
  };
  /** Validity end from the reservation date; undefined = `reservation.validity` not configured. */
  readonly validityEnd?: (tenantId: string, fromDate: string) => Promise<{ readonly validUntil?: string; readonly ref?: string }>;
}

export interface ApprovalReader {
  getApproval(tenantId: string, decisionId: string, decisionVersion: number): Promise<ApprovalForReservation | null>;
}

export interface ActiveReservationView {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly activeHeldMinor: number;
  readonly activeBoundMinor: number;
  readonly lines: readonly ReservationLine[];
  /** Earliest validity end among lines with an unbound hold; undefined = none configured. */
  readonly validUntil?: string;
}

/** True when an unbound hold has passed its validity end (the data is the date part of `nowIso`). */
export function reservationExpired(validUntil: string | undefined, nowIso: string): boolean {
  return validUntil !== undefined && nowIso.slice(0, 10) > validUntil;
}

export interface ReservationTotals {
  readonly heldMinor: number;
  readonly boundMinor: number;
  readonly consumedMinor: number;
}

export interface ReservationReader {
  getActiveReservation(tenantId: string, decisionId: string, decisionVersion: number): Promise<ActiveReservationView | null>;
  /** Totals including consumed amounts (null = nothing was ever reserved for that version). */
  getReservationTotals(tenantId: string, decisionId: string, decisionVersion: number): Promise<ReservationTotals | null>;
}

/** Resource class = the part of the key before the first ':' (e.g. CASH, BUDGET). */
function requiredDateFor(resourceKey: string, firstPayment: string | undefined, deliveryDate: string | undefined): { requiredDate?: string } {
  const cls = resourceClassOf(resourceKey);
  const date = cls === 'CASH' || cls === 'BUDGET' ? firstPayment : deliveryDate;
  return date ? { requiredDate: date } : {};
}

export function resourceClassOf(resourceKey: string): string {
  const i = resourceKey.indexOf(':');
  return i < 0 ? resourceKey : resourceKey.slice(0, i);
}

function assertSafeMinor(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new DiffluentError('VALIDATION_ERROR', `${field} must be a positive safe integer (minor units).`);
  }
  return value;
}

/** Conservation (BL04 A01): original = held + bound + consumed + released. */
export function assertConservation(line: ReservationLine): void {
  const parts = [line.heldUnboundMinor, line.convertedBoundMinor, line.consumedActualMinor, line.releasedMinor];
  const sum = parts.reduce((a, b) => a + b, 0);
  if (sum !== line.originalAmountMinor || parts.some((p) => p < 0 || !Number.isSafeInteger(p))) {
    throw new DiffluentError('INTERNAL_ERROR', `Conservation violated for ${line.reservationId}.`);
  }
}

function reservationIdFor(decisionId: string, decisionVersion: number, resourceKey: string): string {
  return `${decisionId}:v${decisionVersion}:${resourceKey}`;
}

function clone<V>(v: V): V {
  return JSON.parse(JSON.stringify(v)) as V;
}

// ---------------------------------------------------------------------------------------------
// In-memory store (tests and local runs). All conditions are validated, then all writes are
// applied, in one synchronous block, so a commit is atomic with respect to every other commit
// in the process. It proves the service logic, NOT Forge's storage guarantees.
// ---------------------------------------------------------------------------------------------
export class InMemoryReservationStore implements ReservationAtomicStore {
  private readonly epochs = new Map<string, number>();
  private readonly pools = new Map<string, ResourcePoolState>();
  private readonly lines = new Map<string, ReservationLine>();
  private readonly headers = new Map<string, DecisionReservationHeader>();
  private readonly events = new Map<string, LedgerEvent>();
  private readonly idem = new Map<string, IdempotencyEntry<unknown>>();
  private pendingFailures = 0;

  /** Test hook: the next n commits fail as a storage outage would, before anything is written. */
  failNextCommits(n: number): void {
    this.pendingFailures = n;
  }

  ledgerEvents(tenantId: string): readonly LedgerEvent[] {
    return Array.from(this.events.values()).filter((e) => e.tenantId === tenantId).map(clone);
  }

  async readEpoch(tenantId: string): Promise<number | null> {
    return this.epochs.get(tenantId) ?? null;
  }
  async getPool(tenantId: string, resourceKey: string): Promise<ResourcePoolState | null> {
    const p = this.pools.get(`${tenantId}:${resourceKey}`);
    return p ? clone(p) : null;
  }
  async getLine(tenantId: string, reservationId: string): Promise<ReservationLine | null> {
    const l = this.lines.get(`${tenantId}:${reservationId}`);
    return l ? clone(l) : null;
  }
  async getHeader(tenantId: string, decisionId: string): Promise<DecisionReservationHeader | null> {
    const h = this.headers.get(`${tenantId}:${decisionId}`);
    return h ? clone(h) : null;
  }
  async getIdempotency(tenantId: string, key: string): Promise<IdempotencyEntry<unknown> | null> {
    const e = this.idem.get(`${tenantId}:${key}`);
    return e ? clone(e) : null;
  }
  async provisionPool(pool: ResourcePoolState): Promise<void> {
    await Promise.resolve();
    const k = `${pool.tenantId}:${pool.resourceKey}`;
    if (this.pools.has(k)) throw new DiffluentError('CONFLICT', `Resource pool ${pool.resourceKey} already exists; it cannot be re-provisioned.`);
    this.pools.set(k, clone(pool));
    if (!this.epochs.has(pool.tenantId)) this.epochs.set(pool.tenantId, 1);
  }

  async commit(tenantId: string, c: ReservationCommit): Promise<void> {
    await Promise.resolve(); // yield like real I/O so concurrent callers interleave
    if (this.pendingFailures > 0) {
      this.pendingFailures -= 1;
      throw new DiffluentError('STORAGE_ERROR', 'Simulated storage failure; nothing was written.');
    }
    const conflict = (what: string) => new DiffluentError('CONFLICT', `Concurrent modification detected (${what}).`);
    if (!Number.isInteger(c.epochExpectedVersion)) {
      throw new DiffluentError('INTERNAL_ERROR', 'Every reservation commit requires an allocation epoch condition.');
    }
    // ---- validate every condition first (no writes) ----
    if ((this.epochs.get(tenantId) ?? null) !== c.epochExpectedVersion) throw conflict('epoch');
    for (const p of c.pools) {
      const cur = this.pools.get(`${tenantId}:${p.next.resourceKey}`);
      if (!cur || cur.version !== p.expectedVersion) throw conflict(`pool ${p.next.resourceKey}`);
      if (p.next.freeMinor < 0) throw new DiffluentError('CONFLICT', `Insufficient free balance on ${p.next.resourceKey}.`);
    }
    for (const l of c.lines) {
      const cur = this.lines.get(`${tenantId}:${l.next.reservationId}`);
      if ((cur?.recordVersion ?? 0) !== l.expectedVersion) throw conflict(`line ${l.next.reservationId}`);
      assertConservation(l.next);
    }
    if (c.header) {
      const cur = this.headers.get(`${tenantId}:${c.header.next.decisionId}`);
      if ((cur?.recordVersion ?? 0) !== c.header.expectedVersion) throw conflict('header');
    }
    if (c.idempotency && this.idem.has(`${tenantId}:${c.idempotency.key}`)) throw conflict('idempotency key');
    // ---- apply ----
    this.epochs.set(tenantId, c.epochExpectedVersion + 1);
    for (const p of c.pools) this.pools.set(`${tenantId}:${p.next.resourceKey}`, clone(p.next));
    for (const l of c.lines) this.lines.set(`${tenantId}:${l.next.reservationId}`, clone(l.next));
    if (c.header) this.headers.set(`${tenantId}:${c.header.next.decisionId}`, clone(c.header.next));
    this.events.set(`${tenantId}:${c.event.id}`, clone(c.event));
    if (c.idempotency) this.idem.set(`${tenantId}:${c.idempotency.key}`, clone(c.idempotency.entry));
  }
}

// ---------------------------------------------------------------------------------------------
// Forge Custom Entity store. One kvs.transact() per commit; every existing record is written
// with a `version` equality condition and EVERY commit carries the epoch condition (F-09).
// Transaction sets cannot be create-if-absent, so new rows (lines, header, events, idempotency)
// are protected only by the epoch condition. Amounts travel inside a JSON string attribute, so
// entity integer range limits never apply to money.
// LIVE VERIFICATION PENDING — see docs/decisions/reservation-storage.md.
// ---------------------------------------------------------------------------------------------
interface EntityRow {
  tenantId: string;
  version: number;
  payload: string;
}

export const RESERVATION_ENTITIES = {
  epoch: 'diffluent-alloc-epoch',
  pool: 'diffluent-resource-pool',
  line: 'diffluent-reservation-line',
  header: 'diffluent-reservation-header',
  event: 'diffluent-ledger-event',
  idem: 'diffluent-reservation-idem',
} as const;

function versionIs(v: number) {
  return new Filter<EntityRow>().and('version', FilterConditions.equalTo(v));
}

export class ForgeEntityReservationStore implements ReservationAtomicStore {
  private k(tenantId: string, ...parts: string[]): string {
    const k = [encodeTenantKeyPart(tenantId), ...parts].join(':');
    if (k.length > 500 || !/^[A-Za-z0-9:._#-]+$/.test(k)) {
      throw new DiffluentError('VALIDATION_ERROR', 'Reservation identifiers may contain only letters, digits and : . _ - #.');
    }
    return k;
  }
  private async read<T>(entity: string, key: string): Promise<T | null> {
    const row = await kvs.entity<EntityRow>(entity).get(key);
    return row ? (JSON.parse(row.payload) as T) : null;
  }

  async readEpoch(tenantId: string): Promise<number | null> {
    const row = await kvs.entity<EntityRow>(RESERVATION_ENTITIES.epoch).get(this.k(tenantId, 'epoch'));
    return row ? row.version : null;
  }
  async getPool(tenantId: string, resourceKey: string): Promise<ResourcePoolState | null> {
    return this.read<ResourcePoolState>(RESERVATION_ENTITIES.pool, this.k(tenantId, 'pool', resourceKey));
  }
  async getLine(tenantId: string, reservationId: string): Promise<ReservationLine | null> {
    return this.read<ReservationLine>(RESERVATION_ENTITIES.line, this.k(tenantId, 'line', reservationId));
  }
  async getHeader(tenantId: string, decisionId: string): Promise<DecisionReservationHeader | null> {
    return this.read<DecisionReservationHeader>(RESERVATION_ENTITIES.header, this.k(tenantId, 'hdr', decisionId));
  }
  async getIdempotency(tenantId: string, key: string): Promise<IdempotencyEntry<unknown> | null> {
    return this.read<IdempotencyEntry<unknown>>(RESERVATION_ENTITIES.idem, this.k(tenantId, 'idem', key));
  }

  async provisionPool(pool: ResourcePoolState): Promise<void> {
    // F-14: create-only. FAIL_IF_EXISTS is supported on a single entity set (not in transactions).
    const poolKey = this.k(pool.tenantId, 'pool', pool.resourceKey);
    try {
      await kvs.entity<EntityRow>(RESERVATION_ENTITIES.pool).set(
        poolKey,
        { tenantId: pool.tenantId, version: pool.version, payload: JSON.stringify(pool) },
        { keyPolicy: 'FAIL_IF_EXISTS' },
      );
    } catch (err) {
      if ((await kvs.entity<EntityRow>(RESERVATION_ENTITIES.pool).get(poolKey)) !== undefined) {
        throw new DiffluentError('CONFLICT', `Resource pool ${pool.resourceKey} already exists; it cannot be re-provisioned.`);
      }
      throw classifyForgeError(err, 'Pool provisioning failed.');
    }
    // The epoch is created once and never reset (a reset would break serialisation).
    try {
      await kvs.entity<EntityRow>(RESERVATION_ENTITIES.epoch).set(
        this.k(pool.tenantId, 'epoch'),
        { tenantId: pool.tenantId, version: 1, payload: '{}' },
        { keyPolicy: 'FAIL_IF_EXISTS' },
      );
    } catch (err) {
      if ((await this.readEpoch(pool.tenantId)) === null) throw classifyForgeError(err, 'Allocation epoch creation failed.');
    }
  }

  async commit(tenantId: string, c: ReservationCommit): Promise<void> {
    if (!Number.isInteger(c.epochExpectedVersion)) {
      throw new DiffluentError('INTERNAL_ERROR', 'Every reservation commit requires an allocation epoch condition.');
    }
    for (const l of c.lines) assertConservation(l.next);
    let tx = kvs.transact();
    let ops = 0;
    const set = (entity: string, key: string, version: number, payload: unknown, expected?: number) => {
      ops += 1;
      tx = tx.set<EntityRow>(
        key,
        { tenantId, version, payload: JSON.stringify(payload) },
        expected === undefined || expected === 0 ? { entityName: entity } : { entityName: entity, conditions: versionIs(expected) },
      );
    };
    set(RESERVATION_ENTITIES.epoch, this.k(tenantId, 'epoch'), c.epochExpectedVersion + 1, {}, c.epochExpectedVersion);
    for (const p of c.pools) set(RESERVATION_ENTITIES.pool, this.k(tenantId, 'pool', p.next.resourceKey), p.next.version, p.next, p.expectedVersion);
    for (const l of c.lines) set(RESERVATION_ENTITIES.line, this.k(tenantId, 'line', l.next.reservationId), l.next.recordVersion, l.next, l.expectedVersion);
    if (c.header) set(RESERVATION_ENTITIES.header, this.k(tenantId, 'hdr', c.header.next.decisionId), c.header.next.recordVersion, c.header.next, c.header.expectedVersion);
    set(RESERVATION_ENTITIES.event, this.k(tenantId, 'evt', c.event.id), 1, c.event);
    if (c.idempotency) set(RESERVATION_ENTITIES.idem, this.k(tenantId, 'idem', c.idempotency.key), 1, c.idempotency.entry);
    if (ops > 25) throw new DiffluentError('VALIDATION_ERROR', `Reservation commit needs ${ops} operations; Forge allows 25.`);
    try {
      await tx.execute();
    } catch (err) {
      throw classifyForgeError(err, 'Reservation transaction was rejected; no changes were written.');
    }
  }
}

/**
 * Classifies a Forge KVS failure. ForgeKvsAPIError carries `code` and `responseDetails.status`
 * at runtime (FORGE_STORAGE_RESEARCH.md §0). The exact code for a failed condition is not
 * documented and must be captured on a live installation; until then any other 4xx is treated
 * as a condition conflict (safe: nothing is written and the service re-reads). 429 is
 * UNAVAILABLE; 5xx and transport errors are STORAGE_ERROR (outcome may be unknown; a retry with
 * the same idempotency key replays the result if the write did land).
 */
export function classifyForgeError(err: unknown, message: string): DiffluentError {
  const e = err as { code?: unknown; responseDetails?: { status?: unknown } } | null;
  const status = typeof e?.responseDetails?.status === 'number' ? e.responseDetails.status : undefined;
  const details = { cause: String(err), forgeCode: typeof e?.code === 'string' ? e.code : undefined, status };
  if (status === undefined) return new DiffluentError('STORAGE_ERROR', `${message} (storage unreachable or outcome unknown)`, details);
  if (status === 429) return new DiffluentError('UNAVAILABLE', `${message} (rate limited)`, details);
  if (status >= 500) return new DiffluentError('STORAGE_ERROR', `${message} (storage error; outcome may be unknown)`, details);
  return new DiffluentError('CONFLICT', message, details);
}

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------
export class ReservationLedgerService implements ReservationReader {
  constructor(
    private readonly store: ReservationAtomicStore,
    private readonly approvals: ApprovalReader,
    private readonly rules: RuleSnapshotReader,
    private readonly lifecycle: LifecycleReader,
    /** Workstream G / C4 / Swetha F: feasibility of the latest persisted analysis. Absent = fail closed. */
    private readonly feasibility: FeasibilityGate | undefined,
    private readonly now: () => string = () => new Date().toISOString(),
    /** Decision dates and reservation validity; absent = requiredDate and validity unknown (disclosed). */
    private readonly context?: ReservationContext,
  ) {}

  async getReservationTotals(tenantId: string, decisionId: string, decisionVersion: number): Promise<ReservationTotals | null> {
    const lines = await this.loadLines(tenantId, decisionId, decisionVersion);
    if (!lines) return null;
    return {
      heldMinor: lines.reduce((s, l) => s + l.heldUnboundMinor, 0),
      boundMinor: lines.reduce((s, l) => s + l.convertedBoundMinor, 0),
      consumedMinor: lines.reduce((s, l) => s + l.consumedActualMinor, 0),
    };
  }

  private async loadLines(tenantId: string, decisionId: string, decisionVersion: number): Promise<ReservationLine[] | null> {
    const header = await this.store.getHeader(tenantId, decisionId);
    if (!header || header.decisionVersion !== decisionVersion) return null;
    return this.linesOf(tenantId, header);
  }

  /**
   * Every line the decision's reservation header references — its version's lines and the bound
   * lines it carries from earlier versions — whatever the lifecycle stage (holds stay until they
   * are released or expire, BL05 V02; a STALE or recovering decision keeps them).
   */
  async getDecisionHolds(tenantId: string, decisionId: string): Promise<readonly ReservationLine[]> {
    const header = await this.store.getHeader(tenantId, decisionId);
    return header ? this.linesOf(tenantId, header) : [];
  }

  private async linesOf(tenantId: string, header: DecisionReservationHeader): Promise<ReservationLine[]> {
    const lines: ReservationLine[] = [];
    for (const id of header.reservationIds) {
      const line = await this.store.getLine(tenantId, id);
      if (!line) throw new DiffluentError('STORAGE_ERROR', `Reservation header references missing line ${id}.`);
      lines.push(line);
    }
    return lines;
  }

  /** The version a line is governed by: the version whose header references it (carried lines included); null = none. */
  private async governingVersion(tenantId: string, line: ReservationLine): Promise<number | null> {
    const header = await this.store.getHeader(tenantId, line.decisionId);
    return header && header.reservationIds.includes(line.reservationId) ? header.decisionVersion : null;
  }

  /** F-05: only the decision's makers or the approval's approver may act on its reservation. */
  private async requireDecisionActor(auth: TenantContext, decisionId: string, decisionVersion: number): Promise<ApprovalForReservation> {
    const approval = await this.approvals.getApproval(auth.tenantId, decisionId, decisionVersion);
    if (!approval) throw new DiffluentError('FORBIDDEN', 'No approval exists for the decision that owns this reservation.');
    const isMaker = approval.makerActorIds.includes(auth.actorAccountId) && auth.roles.includes('MAKER');
    const isApprover = approval.approverActorId === auth.actorAccountId && auth.roles.includes('APPROVER');
    if (!isMaker && !isApprover) {
      throw new DiffluentError('FORBIDDEN', 'Only the decision maker or its approver may act on this reservation.');
    }
    return approval;
  }

  /** Authorised read for the UI: every line of the decision version's reservation, with totals. */
  async getDecisionReservation(
    authInput: Partial<TenantContext> | undefined,
    decisionId: string,
    decisionVersion: number,
  ): Promise<Result<{ readonly lines: readonly ReservationLine[]; readonly totals: ReservationTotals }>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const lines = await this.loadLines(auth.tenantId, decisionId, decisionVersion);
      if (!lines) return errResult('NOT_FOUND', [{ field: 'decisionId', message: `No reservation for ${decisionId} v${decisionVersion}.` }], traceId);
      return okResult(
        {
          lines,
          totals: {
            heldMinor: lines.reduce((s, l) => s + l.heldUnboundMinor, 0),
            boundMinor: lines.reduce((s, l) => s + l.convertedBoundMinor, 0),
            consumedMinor: lines.reduce((s, l) => s + l.consumedActualMinor, 0),
          },
        },
        1,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async getActiveReservation(tenantId: string, decisionId: string, decisionVersion: number): Promise<ActiveReservationView | null> {
    const lines = await this.loadLines(tenantId, decisionId, decisionVersion);
    if (!lines) return null;
    const held = lines.reduce((s, l) => s + l.heldUnboundMinor, 0);
    const bound = lines.reduce((s, l) => s + l.convertedBoundMinor, 0);
    if (held + bound === 0) return null;
    const ends = lines.filter((l) => l.heldUnboundMinor > 0 && l.validUntil).map((l) => l.validUntil!).sort();
    return { decisionId, decisionVersion, activeHeldMinor: held, activeBoundMinor: bound, lines, ...(ends[0] ? { validUntil: ends[0] } : {}) };
  }

  async reserveResources(
    authInput: Partial<TenantContext> | undefined,
    input: {
      readonly decisionId: string;
      readonly decisionVersion: number;
      readonly allocations: readonly { readonly resourceKey: string; readonly amountMinor: number }[];
    },
    idempotencyKey?: string,
  ): Promise<Result<readonly ReservationLine[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['APPROVER']);

      const rules = await this.rules.loadSnapshot(auth.tenantId);
      if (!isRuleApproved(rules, 'BL04')) {
        return errResult('PENDING_BUSINESS_RULE', [{ field: 'BL04', message: 'Resource reservation requires approved BL04 (and its storage proof).' }], traceId);
      }

      const approval = await this.approvals.getApproval(auth.tenantId, input.decisionId, input.decisionVersion);
      if (!approval || approval.status !== 'APPROVED_PENDING_RESERVE') {
        return errResult('FORBIDDEN', [{ field: 'approval', message: 'Decision version has no approval awaiting reservation.' }], traceId);
      }
      if (approval.makerActorIds.includes(auth.actorAccountId)) {
        return errResult('FORBIDDEN', [{ field: 'actor', message: 'The decision maker cannot reserve resources for their own decision.' }], traceId);
      }
      if (this.now() > approval.expiresAt) {
        return errResult('CONFLICT', [{ field: 'approval', message: 'Approval has expired; re-approval required.' }], traceId);
      }
      if (approval.authorityCurrent === false) {
        return errResult('CONFLICT', [{ field: 'authority', message: `AUTHORITY_REVALIDATION_REQUIRED: ${approval.authorityNote ?? 'the approving authority changed.'}` }], traceId);
      }
      // F-04: reservation is only possible while M17 has the version at APPROVED_PENDING_RESERVE.
      if (!(await lifecycleAt(this.lifecycle, auth.tenantId, input.decisionId, input.decisionVersion, ['APPROVED_PENDING_RESERVE']))) {
        return errResult('CONFLICT', [{ field: 'stage', message: 'The decision version is not APPROVED_PENDING_RESERVE in the lifecycle (M17).' }], traceId);
      }
      // Swetha 2026-12-18: an affecting approved policy change blocks reservation until revalidated.
      if (await this.lifecycle.revalidationOutstanding(auth.tenantId, input.decisionId)) {
        return errResult('CONFLICT', [{ field: 'revalidation', message: 'NEEDS_REVALIDATION: an approved policy change affects this decision; an independent checker must revalidate before reservation.' }], traceId);
      }
      // M20: newer published data must be revalidated (and not STALE) before a hold is taken.
      const dataStale = this.lifecycle.dataRevalidationOutstanding ? await this.lifecycle.dataRevalidationOutstanding(auth.tenantId, input.decisionId) : null;
      if (dataStale) return errResult('CONFLICT', [{ field: 'revalidation', message: dataStale }], traceId);
      // Workstream G: nothing is reserved for a decision whose latest analysis is not feasible.
      const gate = this.feasibility
        ? await this.feasibility.check(auth.tenantId, input.decisionId, input.decisionVersion, 'RESERVE')
        : ({ allowed: false, code: 'INCOMPLETE', message: 'FEASIBILITY_GATE_NOT_CONFIGURED' } as const);
      if (!gate.allowed) return errResult(gate.code, [{ field: 'feasibility', message: gate.message }], traceId);

      // Aggregate by resource key BEFORE any availability check (BUG-03).
      if (!Array.isArray(input.allocations) || input.allocations.length === 0) {
        return errResult('VALIDATION_ERROR', [{ field: 'allocations', message: 'At least one allocation is required.' }], traceId);
      }
      const demand = new Map<string, number>();
      for (const a of input.allocations) {
        const key = typeof a.resourceKey === 'string' ? a.resourceKey.trim() : '';
        if (!key) return errResult('VALIDATION_ERROR', [{ field: 'resourceKey', message: 'resourceKey is required.' }], traceId);
        const total = (demand.get(key) ?? 0) + assertSafeMinor(a.amountMinor, 'amountMinor');
        if (!Number.isSafeInteger(total)) throw new DiffluentError('VALIDATION_ERROR', `Aggregate demand on ${key} overflows.`);
        demand.set(key, total);
      }
      if (demand.size > MAX_RESOURCE_KEYS_PER_RESERVATION) {
        return errResult('VALIDATION_ERROR', [{ field: 'allocations', message: `At most ${MAX_RESOURCE_KEYS_PER_RESERVATION} resource keys per reservation.` }], traceId);
      }
      // F-06: the cap applies to the TOTAL per resource class (CASH, BUDGET, ...), not per key, so
      // splitting a claim across keys cannot multiply the approved amount.
      const perClass = new Map<string, number>();
      for (const [key, amt] of demand) {
        const cls = resourceClassOf(key);
        const total = (perClass.get(cls) ?? 0) + amt;
        if (!Number.isSafeInteger(total)) throw new DiffluentError('VALIDATION_ERROR', `Aggregate demand on ${cls} overflows.`);
        perClass.set(cls, total);
      }
      for (const [cls, amt] of perClass) {
        if (amt > approval.approvedAmountMinor) {
          return errResult('VALIDATION_ERROR', [{ field: 'amountMinor', message: `Total claim on ${cls} (${amt}) exceeds the approved amount (${approval.approvedAmountMinor}).` }], traceId);
        }
      }

      const hash = requestHash('m16.reserve', auth.actorAccountId, {
        d: input.decisionId,
        v: input.decisionVersion,
        demand: Array.from(demand.entries()).sort(([a], [b]) => a.localeCompare(b)),
      });

      for (let attempt = 1; attempt <= MAX_COMMIT_ATTEMPTS; attempt++) {
        // F-09: the epoch is read FIRST, so every later read is covered by the commit's epoch condition.
        const epoch = await this.store.readEpoch(auth.tenantId);
        const replay = await this.replay<readonly ReservationLine[]>(auth.tenantId, idempotencyKey, hash);
        if (replay) return replay;
        if (epoch === null) {
          return errResult('UNAVAILABLE', [{ field: 'pools', message: 'Resource pools have not been provisioned for this tenant.' }], traceId);
        }

        const existingHeader = await this.store.getHeader(auth.tenantId, input.decisionId);
        if (existingHeader && existingHeader.decisionVersion === input.decisionVersion) {
          return errResult('CONFLICT', [{ field: 'decisionId', message: 'Resources are already reserved for this decision version.' }], traceId);
        }
        if (existingHeader && existingHeader.decisionVersion > input.decisionVersion) {
          return errResult('CONFLICT', [{ field: 'decisionVersion', message: `A newer version (v${existingHeader.decisionVersion}) of this decision already holds its reservation.` }], traceId);
        }

        const now = this.now();
        // M21-R02: an earlier version's hold is replaceable only by the same decision, in this same
        // commit: its unbound holds are released (and are available to this version), its bound and
        // consumed amounts are carried by the new header. A failed commit leaves the original hold.
        const previous = existingHeader ? await this.linesOf(auth.tenantId, existingHeader) : [];
        const freedByKey = new Map<string, number>();
        const replaced: { expectedVersion: number; next: ReservationLine }[] = [];
        const releasedChanges: { reservationId: string; resourceKey: string; amountMinor: number }[] = [];
        for (const l of previous) {
          if (l.heldUnboundMinor <= 0) continue;
          freedByKey.set(l.resourceKey, (freedByKey.get(l.resourceKey) ?? 0) + l.heldUnboundMinor);
          releasedChanges.push({ reservationId: l.reservationId, resourceKey: l.resourceKey, amountMinor: l.heldUnboundMinor });
          replaced.push({
            expectedVersion: l.recordVersion,
            next: {
              ...l,
              recordVersion: l.recordVersion + 1,
              createdAt: now,
              actorId: auth.actorAccountId,
              heldUnboundMinor: 0,
              releasedMinor: l.releasedMinor + l.heldUnboundMinor,
              status: l.convertedBoundMinor > 0 ? 'BOUND' : l.consumedActualMinor > 0 ? 'PARTIAL_CONSUMED' : 'CANCELLED',
            },
          });
        }
        const carriedIds = previous.filter((l) => l.convertedBoundMinor + l.consumedActualMinor > 0).map((l) => l.reservationId);
        // Server-side dates: the caller never supplies when a resource is needed or how long a hold lasts.
        const decision = this.context ? await this.context.decisions.getDecision(auth.tenantId, input.decisionId) : null;
        if (this.context && (!decision || decision.recordVersion !== input.decisionVersion)) {
          return errResult('STALE_VERSION', [{ field: 'decisionVersion', message: 'The decision changed; it cannot be reserved at this version.' }], traceId);
        }
        const firstPayment = decision?.payments.map((p) => p.date).sort()[0];
        const validity = this.context?.validityEnd ? await this.context.validityEnd(auth.tenantId, now.slice(0, 10)) : {};
        const pools: { expectedVersion: number; next: ResourcePoolState }[] = [];
        const lines: { expectedVersion: number; next: ReservationLine }[] = [];
        for (const [resourceKey, amountMinor] of demand) {
          const pool = await this.store.getPool(auth.tenantId, resourceKey);
          if (!pool) return errResult('NOT_FOUND', [{ field: 'resourceKey', message: `Resource pool ${resourceKey} not found.` }], traceId);
          const freed = freedByKey.get(resourceKey) ?? 0;
          if (pool.freeMinor + freed < amountMinor) {
            return errResult('CONFLICT', [{ field: 'amountMinor', message: `Insufficient balance on ${resourceKey}: free=${pool.freeMinor}${freed ? ` (+${freed} replaced from v${existingHeader!.decisionVersion})` : ''}, requested=${amountMinor}.` }], traceId);
          }
          pools.push({ expectedVersion: pool.version, next: { ...pool, version: pool.version + 1, freeMinor: pool.freeMinor + freed - amountMinor } });
          const reservationId = reservationIdFor(input.decisionId, input.decisionVersion, resourceKey);
          if (await this.store.getLine(auth.tenantId, reservationId)) {
            return errResult('CONFLICT', [{ field: 'reservationId', message: `Reservation ${reservationId} already exists.` }], traceId);
          }
          lines.push({
            expectedVersion: 0,
            next: {
              tenantId: auth.tenantId, id: reservationId, schemaVersion: 1, recordVersion: 1, createdAt: now,
              actorId: auth.actorAccountId, sourceRef: `m16:reserve:${approval.approvalId}`,
              reservationId, decisionId: input.decisionId, decisionVersion: input.decisionVersion, resourceKey,
              originalAmountMinor: amountMinor, heldUnboundMinor: amountMinor, convertedBoundMinor: 0,
              consumedActualMinor: 0, releasedMinor: 0, status: 'RESERVED',
              ...requiredDateFor(resourceKey, firstPayment, decision?.deliveryDate),
              ...(validity.validUntil ? { validUntil: validity.validUntil, ...(validity.ref ? { validityRef: validity.ref } : {}) } : {}),
            },
          });
        }
        for (const [resourceKey, freed] of freedByKey) {
          if (demand.has(resourceKey)) continue;
          const pool = await this.store.getPool(auth.tenantId, resourceKey);
          if (!pool) return errResult('UNAVAILABLE', [{ field: 'resourceKey', message: `Pool ${resourceKey} of the replaced hold is unavailable; nothing was reserved.` }], traceId);
          pools.push({ expectedVersion: pool.version, next: { ...pool, version: pool.version + 1, freeMinor: pool.freeMinor + freed } });
        }
        // epoch + pools + new and replaced lines + header + event (+ idempotency): one Forge transaction.
        const ops = 3 + pools.length + lines.length + replaced.length + (idempotencyKey ? 1 : 0);
        if (ops > 25) {
          return errResult('VALIDATION_ERROR', [{ field: 'allocations', message: `Replacing the earlier version's holds needs ${ops} writes in one transaction (at most 25); release some of its unbound holds first.` }], traceId);
        }
        const lineRecords = lines.map((l) => l.next);
        const result = okResult<readonly ReservationLine[]>(lineRecords, 1, traceId);
        const header: DecisionReservationHeader = {
          tenantId: auth.tenantId, id: input.decisionId, schemaVersion: 1,
          recordVersion: (existingHeader?.recordVersion ?? 0) + 1, createdAt: now, actorId: auth.actorAccountId,
          sourceRef: 'm16:reserve', decisionId: input.decisionId, decisionVersion: input.decisionVersion,
          reservationIds: [...lineRecords.map((l) => l.reservationId), ...carriedIds], approvalId: approval.approvalId,
        };
        const reserved = this.event(auth, traceId, 'RESERVED', input.decisionId, input.decisionVersion,
          lineRecords.map((l) => ({ reservationId: l.reservationId, resourceKey: l.resourceKey, amountMinor: l.originalAmountMinor })),
          existingHeader ? `AMENDMENT: replaces the unbound holds of v${existingHeader.decisionVersion}; carries ${carriedIds.length} bound or consumed line(s).` : undefined);
        try {
          await this.store.commit(auth.tenantId, {
            epochExpectedVersion: epoch,
            pools,
            lines: [...lines, ...replaced],
            header: { expectedVersion: existingHeader?.recordVersion ?? 0, next: header },
            event: releasedChanges.length ? { ...reserved, released: releasedChanges } : reserved,
            idempotency: idempotencyKey ? { key: scopedIdempotencyKey(idempotencyKey, hash), entry: { requestHash: hash, result } } : undefined,
          });
          return result;
        } catch (err) {
          if (err instanceof DiffluentError && err.code === 'CONFLICT' && attempt < MAX_COMMIT_ATTEMPTS) continue;
          throw err;
        }
      }
      return errResult('CONFLICT', [{ field: 'reservation', message: 'Could not reserve after retries; please retry.' }], traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Releases ONLY the unbound hold; bound commitments and actuals are preserved (T-M16-05). */
  async cancelUnbound(
    authInput: Partial<TenantContext> | undefined,
    reservationId: string,
    expectedVersion: number,
    reason: string,
    idempotencyKey?: string,
  ): Promise<Result<ReservationLine>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'APPROVER']);
      if (typeof reason !== 'string' || !reason.trim()) {
        return errResult('VALIDATION_ERROR', [{ field: 'reason', message: 'A cancellation reason is required.' }], traceId);
      }
      const hash = requestHash('m16.cancel', auth.actorAccountId, { reservationId, expectedVersion });

      for (let attempt = 1; attempt <= MAX_COMMIT_ATTEMPTS; attempt++) {
        const epoch = await this.store.readEpoch(auth.tenantId);
        const replay = await this.replay<ReservationLine>(auth.tenantId, idempotencyKey, hash);
        if (replay) return replay;

        const line = await this.store.getLine(auth.tenantId, reservationId);
        if (!line) return errResult('NOT_FOUND', [{ field: 'reservationId', message: 'Reservation not found.' }], traceId);
        // A hold left behind by a superseded version can still be released by that version's actors.
        await this.requireDecisionActor(auth, line.decisionId, (await this.governingVersion(auth.tenantId, line)) ?? line.decisionVersion);
        if (line.recordVersion !== expectedVersion) {
          return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Reservation is at version ${line.recordVersion}.` }], traceId);
        }
        if (line.heldUnboundMinor === 0) {
          return errResult('CONFLICT', [{ field: 'reservationId', message: 'No unbound hold remains to release.' }], traceId);
        }
        const pool = await this.store.getPool(auth.tenantId, line.resourceKey);
        if (epoch === null || !pool) {
          return errResult('UNAVAILABLE', [{ field: 'resourceKey', message: `Pool ${line.resourceKey} is unavailable; nothing was released.` }], traceId);
        }
        const release = line.heldUnboundMinor;
        const updated: ReservationLine = {
          ...line,
          recordVersion: line.recordVersion + 1,
          createdAt: this.now(),
          actorId: auth.actorAccountId,
          heldUnboundMinor: 0,
          releasedMinor: line.releasedMinor + release,
          status: line.convertedBoundMinor > 0 ? 'BOUND' : line.consumedActualMinor > 0 ? 'PARTIAL_CONSUMED' : 'CANCELLED',
        };
        const result = okResult(updated, updated.recordVersion, traceId);
        try {
          await this.store.commit(auth.tenantId, {
            epochExpectedVersion: epoch,
            pools: [{ expectedVersion: pool.version, next: { ...pool, version: pool.version + 1, freeMinor: pool.freeMinor + release } }],
            lines: [{ expectedVersion: line.recordVersion, next: updated }],
            event: this.event(auth, traceId, 'RELEASED', line.decisionId, line.decisionVersion,
              [{ reservationId, resourceKey: line.resourceKey, amountMinor: release }], reason.trim()),
            idempotency: idempotencyKey ? { key: scopedIdempotencyKey(idempotencyKey, hash), entry: { requestHash: hash, result } } : undefined,
          });
          return result;
        } catch (err) {
          if (err instanceof DiffluentError && err.code === 'CONFLICT' && attempt < MAX_COMMIT_ATTEMPTS) continue;
          throw err;
        }
      }
      return errResult('CONFLICT', [{ field: 'reservation', message: 'Could not release after retries; please retry.' }], traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async bindToObligation(
    authInput: Partial<TenantContext> | undefined,
    reservationId: string,
    bindAmountMinor: number,
    obligationId: string,
    expectedVersion: number,
    idempotencyKey?: string,
  ): Promise<Result<ReservationLine>> {
    return this.mutateLine(authInput, 'm16.bind', reservationId, expectedVersion, idempotencyKey, { bindAmountMinor, obligationId }, (line) => {
      const amt = assertSafeMinor(bindAmountMinor, 'bindAmountMinor');
      if (typeof obligationId !== 'string' || !obligationId.trim()) throw new DiffluentError('VALIDATION_ERROR', 'obligationId is required.');
      if (amt > line.heldUnboundMinor) throw new DiffluentError('CONFLICT', 'Bind amount exceeds the unbound hold.');
      if (reservationExpired(line.validUntil, this.now())) {
        throw new DiffluentError('CONFLICT', `RESERVATION_EXPIRED: the hold was valid until ${line.validUntil}; release it and reserve again.`);
      }
      return {
        eventType: 'BOUND',
        amount: amt,
        next: { ...line, heldUnboundMinor: line.heldUnboundMinor - amt, convertedBoundMinor: line.convertedBoundMinor + amt, obligationId: obligationId.trim(), status: 'BOUND' },
      };
    });
  }

  async consume(
    authInput: Partial<TenantContext> | undefined,
    reservationId: string,
    consumeAmountMinor: number,
    expectedVersion: number,
    idempotencyKey?: string,
  ): Promise<Result<ReservationLine>> {
    return this.mutateLine(authInput, 'm16.consume', reservationId, expectedVersion, idempotencyKey, { consumeAmountMinor }, (line) => {
      const amt = assertSafeMinor(consumeAmountMinor, 'consumeAmountMinor');
      if (amt > line.convertedBoundMinor + line.heldUnboundMinor) throw new DiffluentError('CONFLICT', 'Consumption exceeds remaining held and bound amount.');
      const fromBound = Math.min(line.convertedBoundMinor, amt);
      const held = line.heldUnboundMinor - (amt - fromBound);
      const bound = line.convertedBoundMinor - fromBound;
      return {
        eventType: 'CONSUMED',
        amount: amt,
        next: { ...line, convertedBoundMinor: bound, heldUnboundMinor: held, consumedActualMinor: line.consumedActualMinor + amt, status: held + bound === 0 ? 'CONSUMED' : 'PARTIAL_CONSUMED' },
      };
    });
  }

  private async mutateLine(
    authInput: Partial<TenantContext> | undefined,
    operation: string,
    reservationId: string,
    expectedVersion: number,
    idempotencyKey: string | undefined,
    payload: unknown,
    change: (line: ReservationLine) => { eventType: LedgerEvent['eventType']; amount: number; next: ReservationLine },
  ): Promise<Result<ReservationLine>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'APPROVER']);
      const hash = requestHash(operation, auth.actorAccountId, { reservationId, expectedVersion, payload });
      // F-09: epoch first, so the idempotency row this commit creates is epoch-guarded.
      const epoch = await this.store.readEpoch(auth.tenantId);
      const replay = await this.replay<ReservationLine>(auth.tenantId, idempotencyKey, hash);
      if (replay) return replay;
      if (epoch === null) return errResult('UNAVAILABLE', [{ field: 'pools', message: 'Resource pools have not been provisioned for this tenant.' }], traceId);

      const line = await this.store.getLine(auth.tenantId, reservationId);
      if (!line) return errResult('NOT_FOUND', [{ field: 'reservationId', message: 'Reservation not found.' }], traceId);
      if (line.recordVersion !== expectedVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Reservation is at version ${line.recordVersion}.` }], traceId);
      }
      // F-05: scoped to the decision's maker/approver and to the execution stages, under the version
      // that governs the line (a bound line carried by a recovery version is executed under it).
      const governing = await this.governingVersion(auth.tenantId, line);
      if (governing === null) return errResult('CONFLICT', [{ field: 'reservationId', message: 'The line belongs to a superseded decision version that no reservation carries.' }], traceId);
      await this.requireDecisionActor(auth, line.decisionId, governing);
      if (!(await lifecycleAt(this.lifecycle, auth.tenantId, line.decisionId, governing, ['EXECUTING', 'PARTIALLY_EXECUTED']))) {
        return errResult('CONFLICT', [{ field: 'stage', message: 'Bind and consume are only allowed while the decision is EXECUTING (M17).' }], traceId);
      }
      // Swetha 2026-12-18: the unexecuted remainder may not be bound or consumed until revalidated.
      if (await this.lifecycle.revalidationOutstanding(auth.tenantId, line.decisionId)) {
        return errResult('CONFLICT', [{ field: 'revalidation', message: 'NEEDS_REVALIDATION: an approved policy change affects this decision; further binding or consumption waits for independent revalidation.' }], traceId);
      }
      // M20: binding is a new commitment and waits for data revalidation; consuming an obligation
      // already bound (legally binding, BR-M20-01) does not.
      if (operation === 'm16.bind' && this.lifecycle.dataRevalidationOutstanding) {
        const dataStale = await this.lifecycle.dataRevalidationOutstanding(auth.tenantId, line.decisionId);
        if (dataStale) return errResult('CONFLICT', [{ field: 'revalidation', message: dataStale }], traceId);
      }
      const { eventType, amount, next } = change(line);
      const updated: ReservationLine = { ...next, recordVersion: line.recordVersion + 1, createdAt: this.now(), actorId: auth.actorAccountId };
      const result = okResult(updated, updated.recordVersion, traceId);
      try {
        await this.store.commit(auth.tenantId, {
          epochExpectedVersion: epoch,
          pools: [],
          lines: [{ expectedVersion: line.recordVersion, next: updated }],
          event: this.event(auth, traceId, eventType, line.decisionId, line.decisionVersion, [{ reservationId, resourceKey: line.resourceKey, amountMinor: amount }]),
          idempotency: idempotencyKey ? { key: scopedIdempotencyKey(idempotencyKey, hash), entry: { requestHash: hash, result } } : undefined,
        });
      } catch (err) {
        if (err instanceof DiffluentError && err.code === 'CONFLICT') {
          const again = await this.replay<ReservationLine>(auth.tenantId, idempotencyKey, hash);
          if (again) return again;
          return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: 'Reservation changed concurrently; reload and retry.' }], traceId);
        }
        throw err;
      }
      return result;
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  private async replay<R>(tenantId: string, key: string | undefined, hash: string): Promise<Result<R> | null> {
    if (!key) return null;
    const entry = await this.store.getIdempotency(tenantId, scopedIdempotencyKey(key, hash));
    if (!entry) return null;
    if (entry.requestHash !== hash) {
      throw new DiffluentError('CONFLICT', 'Idempotency key was already used with a different request payload.');
    }
    return entry.result as Result<R>;
  }

  private event(
    auth: TenantContext,
    traceId: string,
    eventType: LedgerEvent['eventType'],
    decisionId: string,
    decisionVersion: number,
    changes: LedgerEvent['changes'],
    reason?: string,
  ): LedgerEvent {
    return {
      tenantId: auth.tenantId, id: `${traceId}:${eventType}`, schemaVersion: 1, recordVersion: 1, createdAt: this.now(),
      actorId: auth.actorAccountId, sourceRef: 'm16:ledger', eventType, decisionId, decisionVersion, changes, reason,
    };
  }
}
