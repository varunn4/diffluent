import { Decision, Policy, Snapshot } from '../domain/entities';

export interface Repository<T> {
  getById(tenantId: string, id: string): Promise<T | null>;
  save(tenantId: string, entity: T): Promise<void>;
}

export interface SnapshotRepository extends Repository<Snapshot> {
  getLatestPublished(tenantId: string): Promise<Snapshot | null>;
}

export interface PolicyRepository extends Repository<Policy> {
  getActive(tenantId: string): Promise<Policy | null>;
}

export interface DecisionRepository extends Repository<Decision> {
  listByTenant(tenantId: string): Promise<readonly Decision[]>;
}

import { RecordEnvelope } from '../domain/types';

/** One record write inside an all-or-nothing group (see putAtomic). */
export interface StoreWrite {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly store: TenantScopedStore<any>;
  readonly record: RecordEnvelope;
  /** Version the record must currently have; 0 = the record must not exist yet. */
  readonly expectedVersion: number;
  /**
   * Check only: the record is NOT written; the group fails unless the stored record is still at
   * `expectedVersion` (e.g. "the policy epoch has not moved"). On Forge an expectedVersion of 0
   * cannot be asserted inside a transaction and is skipped (documented limitation).
   */
  readonly checkOnly?: boolean;
}

export interface TenantScopedStore<T extends RecordEnvelope> {
  get(tenantId: string, id: string): Promise<T | null>;
  /**
   * Compare-and-set write: succeeds only if the stored version equals expectedVersion
   * (0 = must not exist), otherwise throws STALE_VERSION. Never a blind overwrite.
   */
  put(tenantId: string, record: T, expectedVersion: number): Promise<void>;
  /**
   * Writes every record (this store and other stores of the same backend) all-or-nothing, each
   * under its own version condition. Used to keep a record and its history event together.
   */
  putAtomic(tenantId: string, writes: readonly StoreWrite[]): Promise<void>;
  listByTenant(tenantId: string): Promise<readonly T[]>;
  /** Idempotency entries live in a keyspace separate from records (no id/key collisions). */
  getIdempotency<R>(tenantId: string, idempotencyKey: string): Promise<R | null>;
  /** First writer wins; an existing entry is never overwritten. */
  setIdempotency<R>(tenantId: string, idempotencyKey: string, value: R): Promise<void>;
}
