import { DiffluentError } from '../domain/errors';
import { RecordEnvelope } from '../domain/types';
import { StoreWrite, TenantScopedStore } from './interfaces';
import { assertStorable } from './record-size';

/**
 * Deterministic in-memory repository adapter for unit & integration testing.
 * Enforces strict tenant isolation and compare-and-set versioning. Every write validates and
 * applies in one synchronous block, so it is atomic within the process. This proves service
 * logic only — it says nothing about Forge storage guarantees. The per-record capacity is the
 * same as the Forge adapter's (record-size.ts), so services meet the limit in tests too.
 */
function cloneJson<V>(value: V): V {
  return JSON.parse(JSON.stringify(value)) as V;
}

export class InMemoryTenantStore<T extends RecordEnvelope> implements TenantScopedStore<T> {
  private readonly records = new Map<string, T>();
  private readonly idempotency = new Map<string, unknown>();
  private readonly namespace: string;

  constructor(namespace: string) {
    this.namespace = namespace;
  }

  private key(tenantId: string, id: string): string {
    if (!tenantId) {
      throw new DiffluentError('UNAUTHORIZED', 'tenantId is required for repository access.');
    }
    if (typeof id !== 'string' || id.length === 0) {
      throw new DiffluentError('VALIDATION_ERROR', 'Record id is required.');
    }
    return `${tenantId}:${this.namespace}:${id}`;
  }

  async get(tenantId: string, id: string): Promise<T | null> {
    const item = this.records.get(this.key(tenantId, id));
    return item ? cloneJson(item) : null;
  }

  /** @internal validation half of a write; throws without changing anything. */
  checkWrite(tenantId: string, record: RecordEnvelope, expectedVersion: number): string {
    if (record.tenantId !== tenantId) {
      throw new DiffluentError('FORBIDDEN', 'Cross-tenant write denied.');
    }
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
      throw new DiffluentError('INTERNAL_ERROR', 'expectedVersion must be a non-negative integer.');
    }
    const k = this.key(tenantId, record.id);
    assertStorable(JSON.stringify(record), `Record ${record.id}`);
    const currentVersion = this.records.get(k)?.recordVersion ?? 0;
    if (currentVersion !== expectedVersion) {
      throw new DiffluentError('STALE_VERSION', 'Record version mismatch.', { expectedVersion, currentVersion });
    }
    return k;
  }

  /** @internal apply half of a write. */
  applyWrite(k: string, record: RecordEnvelope): void {
    this.records.set(k, cloneJson(record) as T);
  }

  async put(tenantId: string, record: T, expectedVersion: number): Promise<void> {
    await this.putAtomic(tenantId, [{ store: this, record, expectedVersion }]);
  }

  async putAtomic(tenantId: string, writes: readonly StoreWrite[]): Promise<void> {
    await Promise.resolve(); // yield like real I/O so concurrent callers interleave
    const keys: { store: InMemoryTenantStore<RecordEnvelope>; k: string; record: RecordEnvelope; checkOnly: boolean }[] = [];
    const seen = new Set<string>();
    for (const w of writes) {
      if (!(w.store instanceof InMemoryTenantStore)) {
        throw new DiffluentError('INTERNAL_ERROR', 'Atomic writes cannot span different storage backends.');
      }
      const store = w.store as InMemoryTenantStore<RecordEnvelope>;
      const k = store.checkWrite(tenantId, w.record, w.expectedVersion);
      const unique = `${store.namespace}|${k}`;
      if (seen.has(unique)) throw new DiffluentError('INTERNAL_ERROR', 'A record may appear only once in an atomic write.');
      seen.add(unique);
      keys.push({ store, k, record: w.record, checkOnly: w.checkOnly === true });
    }
    for (const { store, k, record, checkOnly } of keys) if (!checkOnly) store.applyWrite(k, record);
  }

  async listByTenant(tenantId: string): Promise<readonly T[]> {
    const prefix = `${tenantId}:${this.namespace}:`;
    const results: T[] = [];
    for (const [k, v] of this.records.entries()) {
      if (k.startsWith(prefix)) {
        results.push(cloneJson(v));
      }
    }
    return results;
  }

  async getIdempotency<R>(tenantId: string, idempotencyKey: string): Promise<R | null> {
    const k = this.key(tenantId, idempotencyKey);
    return this.idempotency.has(k) ? cloneJson(this.idempotency.get(k) as R) : null;
  }

  async setIdempotency<R>(tenantId: string, idempotencyKey: string, value: R): Promise<void> {
    const k = this.key(tenantId, idempotencyKey);
    if (this.idempotency.has(k)) return; // first writer wins
    assertStorable(JSON.stringify(value), 'Request result');
    this.idempotency.set(k, cloneJson(value));
  }
}
