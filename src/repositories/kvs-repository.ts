import { Filter, FilterConditions, kvs } from '@forge/kvs';
import { DiffluentError } from '../domain/errors';
import { logWarning } from '../domain/log';
import { secureRandomId } from '../domain/random';
import { RecordEnvelope } from '../domain/types';
import { StoreWrite, TenantScopedStore } from './interfaces';
import { encodeTenantKeyPart } from './keys';
import { ChunkMarker, INLINE_ROW_LIMIT_BYTES, MAX_CHUNKS, assertStorable, chunkDigest, encodedSize, isChunkMarker, splitForChunks } from './record-size';

/**
 * Forge storage adapter for ordinary versioned records (audit BUG-19 / review F-03, F-08, F-15).
 *
 * Records are Custom Entity rows `{ tenantId, nsKey, version, payload }` in the
 * `diffluent-record` entity (declared in manifest.yml):
 *   - updates are `kvs.transact()` sets conditioned on `version == expectedVersion`, so two
 *     writers holding the same version cannot both succeed;
 *   - a create (expectedVersion 0) of a single record uses `keyPolicy: 'FAIL_IF_EXISTS'`;
 *   - a record and its history event are written in ONE transaction (putAtomic).
 * Idempotency entries live in the plain key-value store under a separate `i:` prefix, so a
 * record id can never collide with an idempotency key.
 *
 * Large values (record-size.ts): a row above the inline limit is split into chunk rows keyed by a
 * random per-write nonce (`c:` entity rows in a separate `#chunks` partition; `ic:` plain values
 * for idempotency results). Chunks are written BEFORE the primary row, which carries only a marker
 * {nonce, count, length, digest} and stays the single version-conditioned row, so compare-and-set,
 * transaction size (one operation per record) and listing are unchanged. Readers verify the digest
 * and follow a concurrent replacement by re-reading the primary. Chunks of a replaced version are
 * deleted after the commit; chunks of a write that did not land are deleted unless the primary
 * references them. A crash between those steps can leave unreferenced chunks (storage only;
 * never read) — see docs/live-verification.md.
 *
 * Guarantees rest on Forge documentation (all-or-nothing transactions; conditions on entities;
 * FAIL_IF_EXISTS on single writes). Concurrent behaviour is NOT yet verified on live Forge —
 * see docs/decisions/reservation-storage.md and FORGE_STORAGE_RESEARCH.md §7.
 */
export const RECORD_ENTITY = 'diffluent-record';
export const RECORD_NAMESPACE_INDEX = 'by-namespace';
export const CHUNK_READ_CONCURRENCY = 4;

interface RecordRow {
  tenantId: string;
  nsKey: string;
  version: number;
  payload: string;
}

/** Forge key pattern (subset): letters, digits and `: . _ - #`; max 500 chars. */
const SAFE_KEY_PART = /^[A-Za-z0-9:._#-]+$/;

interface ChunkRow {
  readonly key: string;
  readonly row: RecordRow;
}

interface PreparedOp {
  readonly key: string;
  readonly row: RecordRow;
  readonly chunks: readonly ChunkRow[];
  readonly expected: number;
}

function versionIs(v: number) {
  return new Filter<RecordRow>().and('version', FilterConditions.equalTo(v));
}

export class ForgeKvsTenantStore<T extends RecordEnvelope> implements TenantScopedStore<T> {
  constructor(private readonly namespace: string) {
    // No ':' in a namespace, so `r:{tenant}:{namespace}:{id}` parses unambiguously.
    if (!/^[A-Za-z0-9._-]+$/.test(namespace)) throw new Error(`Invalid store namespace: ${namespace}`);
  }

  private tenant(tenantId: string): string {
    return encodeTenantKeyPart(tenantId);
  }

  private part(value: string, field: string): string {
    if (typeof value !== 'string' || !SAFE_KEY_PART.test(value)) {
      throw new DiffluentError('VALIDATION_ERROR', `${field} may contain only letters, digits and : . _ - #`, { field });
    }
    return value;
  }

  /** @internal */
  recordKey(tenantId: string, id: string): string {
    const k = `r:${this.tenant(tenantId)}:${this.namespace}:${this.part(id, 'id')}`;
    if (k.length > 500) throw new DiffluentError('VALIDATION_ERROR', 'Record id is too long.');
    return k;
  }

  private nsKey(tenantId: string): string {
    return `${this.tenant(tenantId)}|${this.namespace}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    const k = `i:${this.tenant(tenantId)}:${this.namespace}:${this.part(idempotencyKey, 'idempotencyKey')}`;
    if (k.length > 500) throw new DiffluentError('VALIDATION_ERROR', 'Idempotency key is too long.');
    return k;
  }

  private chunkNsKey(tenantId: string): string {
    // '#' cannot appear in a namespace, so this partition never mixes with a namespace listing.
    return `${this.tenant(tenantId)}|${this.namespace}#chunks`;
  }

  private chunkKey(tenantId: string, nonce: string, index: number): string {
    const k = `c:${this.tenant(tenantId)}:${this.namespace}:${this.part(nonce, 'nonce')}:${index}`;
    if (k.length > 500) throw new DiffluentError('VALIDATION_ERROR', 'Chunk key is too long.');
    return k;
  }

  private idemChunkKey(tenantId: string, nonce: string, index: number): string {
    const k = `ic:${this.tenant(tenantId)}:${this.namespace}:${this.part(nonce, 'nonce')}:${index}`;
    if (k.length > 500) throw new DiffluentError('VALIDATION_ERROR', 'Chunk key is too long.');
    return k;
  }

  /** @internal The primary row to write (inline, or a chunk marker) and any chunk rows it needs first. */
  prepare(tenantId: string, record: RecordEnvelope): { row: RecordRow; chunks: ChunkRow[] } {
    if (record.tenantId !== tenantId) throw new DiffluentError('FORBIDDEN', 'Cross-tenant write denied.');
    if (Object.prototype.hasOwnProperty.call(record, '$dflChunks')) throw new DiffluentError('INTERNAL_ERROR', 'Records may not carry the reserved $dflChunks field.');
    const payload = JSON.stringify(record);
    const base = { tenantId, nsKey: this.nsKey(tenantId), version: record.recordVersion };
    if (encodedSize(payload) <= INLINE_ROW_LIMIT_BYTES) return { row: { ...base, payload }, chunks: [] };
    assertStorable(payload, `Record ${record.id}`);
    const pieces = splitForChunks(payload);
    if (pieces.length > MAX_CHUNKS) throw new DiffluentError('VALIDATION_ERROR', `Record ${record.id} needs more than ${MAX_CHUNKS} storage chunks.`, { field: 'record' });
    const nonce = secureRandomId(12);
    const marker: ChunkMarker = { $dflChunks: 1, nonce, count: pieces.length, length: payload.length, digest: chunkDigest(payload) };
    const nsKey = this.chunkNsKey(tenantId);
    return {
      row: { ...base, payload: JSON.stringify(marker) },
      chunks: pieces.map((piece, i) => ({ key: this.chunkKey(tenantId, nonce, i), row: { tenantId, nsKey, version: i, payload: piece } })),
    };
  }

  /** The chunk text of a marker, or null if any chunk is missing or the digest does not match. */
  private async readChunks(tenantId: string, m: ChunkMarker): Promise<string | null> {
    if (m.count < 1 || m.count > MAX_CHUNKS) return null;
    const parts = new Array<string>(m.count);
    for (let start = 0; start < m.count; start += CHUNK_READ_CONCURRENCY) {
      const end = Math.min(start + CHUNK_READ_CONCURRENCY, m.count);
      const indices = Array.from({ length: end - start }, (_, offset) => start + offset);
      const batch = await Promise.all(
        indices.map((idx) => kvs.entity<RecordRow>(RECORD_ENTITY).get(this.chunkKey(tenantId, m.nonce, idx))),
      );
      for (let offset = 0; offset < batch.length; offset++) {
        const c = batch[offset];
        if (!c) return null;
        parts[indices[offset]!] = c.payload;
      }
    }
    // The digest covers content and order, so a missing, altered or misplaced chunk is detected here.
    const text = parts.join('');
    return text.length === m.length && chunkDigest(text) === m.digest ? text : null;
  }

  /** Parses a primary row; follows a concurrent replacement (chunks of the old version deleted) by re-reading. */
  private async materialise(tenantId: string, key: string, row: RecordRow): Promise<T | null> {
    let cur: RecordRow | undefined = row;
    for (let attempt = 0; attempt < 3 && cur; attempt++) {
      const parsed = JSON.parse(cur.payload) as unknown;
      if (!isChunkMarker(parsed)) return parsed as T;
      const text = await this.readChunks(tenantId, parsed);
      if (text !== null) return JSON.parse(text) as T;
      cur = await kvs.entity<RecordRow>(RECORD_ENTITY).get(key);
    }
    if (!cur) return null;
    throw new DiffluentError('STORAGE_ERROR', 'A stored record is incomplete (missing or inconsistent chunks).', { key });
  }

  async get(tenantId: string, id: string): Promise<T | null> {
    const key = this.recordKey(tenantId, id);
    const row = await kvs.entity<RecordRow>(RECORD_ENTITY).get(key);
    return row ? this.materialise(tenantId, key, row) : null;
  }

  async put(tenantId: string, record: T, expectedVersion: number): Promise<void> {
    await this.putAtomic(tenantId, [{ store: this, record, expectedVersion }]);
  }

  async putAtomic(tenantId: string, writes: readonly StoreWrite[]): Promise<void> {
    if (writes.length === 0) return;
    if (writes.length > 25) throw new DiffluentError('INTERNAL_ERROR', 'An atomic write may contain at most 25 records.');
    const ops: PreparedOp[] = [];
    const allChecks: { key: string; expected: number }[] = [];
    for (const w of writes) {
      if (!(w.store instanceof ForgeKvsTenantStore)) {
        throw new DiffluentError('INTERNAL_ERROR', 'Atomic writes cannot span different storage backends.');
      }
      if (!Number.isSafeInteger(w.expectedVersion) || w.expectedVersion < 0) {
        throw new DiffluentError('INTERNAL_ERROR', 'expectedVersion must be a non-negative integer.');
      }
      const store = w.store as ForgeKvsTenantStore<RecordEnvelope>;
      const key = store.recordKey(tenantId, w.record.id);
      if (w.checkOnly === true) {
        if (w.record.tenantId !== tenantId) throw new DiffluentError('FORBIDDEN', 'Cross-tenant write denied.');
        allChecks.push({ key, expected: w.expectedVersion });
      } else {
        const { row, chunks } = store.prepare(tenantId, w.record);
        ops.push({ key, row, chunks, expected: w.expectedVersion });
      }
    }
    const keys = [...ops.map((o) => o.key), ...allChecks.map((c) => c.key)];
    if (new Set(keys).size !== keys.length) {
      throw new DiffluentError('INTERNAL_ERROR', 'A record may appear only once in an atomic write.');
    }
    // A check of "absent" (expected 0) cannot be expressed as a transaction condition; skipped.
    const checks = allChecks.filter((c) => c.expected > 0);

    const chunkRows = ops.flatMap((o) => o.chunks);
    if (chunkRows.length > 0) await this.writeChunks(chunkRows);
    const replaced = await this.replacedChunkKeys(tenantId, ops);
    try {
      await this.commit(ops, checks);
    } catch (err) {
      if (chunkRows.length > 0) await this.releaseUnreferencedChunks(ops);
      throw err;
    }
    if (replaced.length > 0) await this.deleteEntityKeys(replaced, 'replaced');
  }

  /** Chunk rows are unique per write (random nonce), so writing them early cannot disturb any reader. */
  private async writeChunks(chunks: readonly ChunkRow[]): Promise<void> {
    const written: string[] = [];
    for (const c of chunks) {
      try {
        await kvs.entity<RecordRow>(RECORD_ENTITY).set(c.key, c.row, { keyPolicy: 'FAIL_IF_EXISTS' });
        written.push(c.key);
      } catch (err) {
        await this.deleteEntityKeys(written, 'unwritten');
        throw new DiffluentError('STORAGE_ERROR', 'Storage write failed; nothing was written.', { cause: String(err) });
      }
    }
  }

  /** Chunks the conditioned writes will replace: read now, deleted only after a successful commit. */
  private async replacedChunkKeys(tenantId: string, ops: readonly PreparedOp[]): Promise<string[]> {
    const out: string[] = [];
    for (const o of ops) {
      if (o.expected === 0) continue;
      const cur = await kvs.entity<RecordRow>(RECORD_ENTITY).get(o.key);
      if (!cur || cur.version !== o.expected) continue; // the commit's condition will fail; nothing to replace
      const parsed = JSON.parse(cur.payload) as unknown;
      if (isChunkMarker(parsed) && parsed.count >= 1 && parsed.count <= MAX_CHUNKS) {
        for (let i = 0; i < parsed.count; i++) out.push(this.chunkKey(tenantId, parsed.nonce, i));
      }
    }
    return out;
  }

  /** After a failed commit, this write's chunks are deleted unless its marker is in fact stored. */
  private async releaseUnreferencedChunks(ops: readonly PreparedOp[]): Promise<void> {
    for (const o of ops) {
      if (o.chunks.length === 0) continue;
      let referenced = true; // if the primary cannot be read, keep the chunks (never break a stored record)
      try {
        const cur = await kvs.entity<RecordRow>(RECORD_ENTITY).get(o.key);
        referenced = cur?.payload === o.row.payload;
      } catch (err) {
        logWarning('diffluent.storage.chunkReleaseSkipped', { key: o.key, cause: String(err) });
      }
      if (!referenced) await this.deleteEntityKeys(o.chunks.map((c) => c.key), 'unreferenced');
    }
  }

  /** Best effort: the write has already succeeded or failed; a leftover chunk is logged, never read. */
  private async deleteEntityKeys(keys: readonly string[], reason: string): Promise<void> {
    const left: string[] = [];
    for (const k of keys) {
      try {
        await kvs.entity<RecordRow>(RECORD_ENTITY).delete(k);
      } catch {
        left.push(k);
      }
    }
    if (left.length > 0) logWarning('diffluent.storage.orphanChunks', { reason, keys: left });
  }

  /** The version-conditioned commit of primary rows (chunk markers are small, one operation each). */
  private async commit(ops: readonly PreparedOp[], checks: readonly { key: string; expected: number }[]): Promise<void> {
    if (ops.length === 0) {
      if (checks.length === 0) return;
      let tx = kvs.transact();
      for (const c of checks) tx = tx.check<RecordRow>(c.key, { entityName: RECORD_ENTITY, conditions: versionIs(c.expected) });
      try {
        await tx.execute();
      } catch (err) {
        await this.reconcileFailedUpdate([], err, checks);
      }
      return;
    }

    const conditioned = ops.filter((o) => o.expected > 0);
    const creates = ops.filter((o) => o.expected === 0);

    // A single create: documented create-only primitive.
    if (ops.length === 1 && creates.length === 1 && checks.length === 0) {
      await this.createOnly(creates[0]!.key, creates[0]!.row);
      return;
    }

    // Only creates: claim the first record with create-only, then write the rest in one
    // transaction that re-checks the claimed record. On failure the claim is removed again.
    if (conditioned.length === 0) {
      const [primary, ...rest] = creates;
      await this.createOnly(primary!.key, primary!.row);
      let tx = kvs.transact().check<RecordRow>(primary!.key, { entityName: RECORD_ENTITY, conditions: versionIs(primary!.row.version) });
      for (const o of rest) tx = tx.set<RecordRow>(o.key, o.row, { entityName: RECORD_ENTITY });
      for (const c of checks) tx = tx.check<RecordRow>(c.key, { entityName: RECORD_ENTITY, conditions: versionIs(c.expected) });
      try {
        await tx.execute();
      } catch (err) {
        await this.compensate(primary!.key, primary!.row.version, err);
      }
      return;
    }

    // Updates (+ dependent creates such as history events whose keys derive from the new
    // version of a conditioned record): one transaction, every update version-conditioned.
    let tx = kvs.transact();
    for (const o of ops) {
      tx = o.expected > 0
        ? tx.set<RecordRow>(o.key, o.row, { entityName: RECORD_ENTITY, conditions: versionIs(o.expected) })
        : tx.set<RecordRow>(o.key, o.row, { entityName: RECORD_ENTITY });
    }
    for (const c of checks) tx = tx.check<RecordRow>(c.key, { entityName: RECORD_ENTITY, conditions: versionIs(c.expected) });
    try {
      await tx.execute();
    } catch (err) {
      await this.reconcileFailedUpdate(conditioned, err, checks, creates);
    }
  }

  private async createOnly(key: string, row: RecordRow): Promise<void> {
    try {
      await kvs.entity<RecordRow>(RECORD_ENTITY).set(key, row, { keyPolicy: 'FAIL_IF_EXISTS' });
    } catch (err) {
      const existing = await kvs.entity<RecordRow>(RECORD_ENTITY).get(key);
      if (existing) {
        if (existing.payload === row.payload) return; // our own write already landed (outcome was unknown)
        throw new DiffluentError('STALE_VERSION', 'Record already exists.', { expectedVersion: 0, currentVersion: existing.version });
      }
      throw new DiffluentError('STORAGE_ERROR', 'Storage write failed; nothing was written.', { cause: String(err) });
    }
  }

  private async compensate(key: string, version: number, cause: unknown): Promise<never> {
    try {
      await kvs.transact().delete<RecordRow>(key, { entityName: RECORD_ENTITY, conditions: versionIs(version) }).execute();
    } catch (err) {
      throw new DiffluentError('STORAGE_ERROR', 'Atomic write failed and could not be rolled back; manual reconciliation required.', {
        key,
        cause: String(cause),
        rollbackCause: String(err),
      });
    }
    throw new DiffluentError('STORAGE_ERROR', 'Atomic write failed; nothing was kept.', { cause: String(cause) });
  }

  /** After a rejected or unanswered transaction, read back to decide what actually happened. */
  private async reconcileFailedUpdate(
    conditioned: readonly { key: string; row: RecordRow; expected: number }[],
    cause: unknown,
    checks: readonly { key: string; expected: number }[] = [],
    creates: readonly { key: string; row: RecordRow }[] = [],
  ): Promise<void> {
    // Committed despite a failed response? Only if EVERY row of the transaction — conditioned
    // updates and dependent creates — is stored exactly as written: a concurrent writer can leave
    // an identical conditioned row (e.g. the same version bump) while its other rows differ.
    let allLanded = conditioned.length > 0;
    for (const o of [...conditioned, ...creates]) {
      const cur = await kvs.entity<RecordRow>(RECORD_ENTITY).get(o.key);
      if (!cur || cur.version !== o.row.version || cur.payload !== o.row.payload) {
        allLanded = false;
        break;
      }
    }
    if (allLanded) return; // the transaction committed although the response failed
    // A transaction is all-or-nothing: ours did not land, so a changed conditioned row was changed
    // by someone else, even when its content happens to equal ours.
    for (const o of conditioned) {
      const cur = await kvs.entity<RecordRow>(RECORD_ENTITY).get(o.key);
      if (!cur || cur.version !== o.expected) {
        throw new DiffluentError('STALE_VERSION', 'Record version mismatch.', { expectedVersion: o.expected, currentVersion: cur?.version ?? 0 });
      }
    }
    for (const c of checks) {
      const cur = await kvs.entity<RecordRow>(RECORD_ENTITY).get(c.key);
      if ((cur?.version ?? 0) !== c.expected) {
        throw new DiffluentError('STALE_VERSION', 'A checked record changed; nothing was written.', { expectedVersion: c.expected, currentVersion: cur?.version ?? 0 });
      }
    }
    throw new DiffluentError('STORAGE_ERROR', 'Storage transaction failed; nothing was written.', { cause: String(cause) });
  }

  /** Eventually consistent (Forge entity query); never use the result to decide a balance or existence. */
  async listByTenant(tenantId: string): Promise<readonly T[]> {
    const items: T[] = [];
    let cursor: string | undefined;
    do {
      let q = kvs.entity<RecordRow>(RECORD_ENTITY).query().index(RECORD_NAMESPACE_INDEX, { partition: [this.nsKey(tenantId)] });
      if (cursor) q = q.cursor(cursor);
      const page = await q.getMany();
      for (const entry of page.results) {
        const item = await this.materialise(tenantId, entry.key, entry.value);
        if (item) items.push(item);
      }
      cursor = page.nextCursor;
    } while (cursor);
    return items;
  }

  async getIdempotency<R>(tenantId: string, idempotencyKey: string): Promise<R | null> {
    const item = await kvs.get<unknown>(this.idemKey(tenantId, idempotencyKey));
    if (item === undefined || item === null) return null;
    if (!isChunkMarker(item)) return item as R;
    const parts: string[] = [];
    for (let i = 0; i < item.count && item.count <= MAX_CHUNKS; i++) {
      const piece = await kvs.get<unknown>(this.idemChunkKey(tenantId, item.nonce, i));
      if (typeof piece !== 'string') break;
      parts.push(piece);
    }
    const text = parts.join('');
    // Fail closed: returning null would let a completed request run a second time.
    if (parts.length !== item.count || text.length !== item.length || chunkDigest(text) !== item.digest) {
      throw new DiffluentError('STORAGE_ERROR', 'A stored request result is incomplete; the request can be neither replayed nor repeated safely.', { idempotencyKey });
    }
    return JSON.parse(text) as R;
  }

  async setIdempotency<R>(tenantId: string, idempotencyKey: string, value: R): Promise<void> {
    const k = this.idemKey(tenantId, idempotencyKey);
    const text = JSON.stringify(value);
    let stored: unknown = value;
    const chunkKeys: string[] = [];
    let nonce: string | undefined;
    if (encodedSize(text) > INLINE_ROW_LIMIT_BYTES) {
      assertStorable(text, 'Request result');
      const pieces = splitForChunks(text);
      nonce = secureRandomId(12);
      try {
        for (let i = 0; i < pieces.length; i++) {
          const ck = this.idemChunkKey(tenantId, nonce, i);
          await kvs.set(ck, pieces[i]!, { keyPolicy: 'FAIL_IF_EXISTS' });
          chunkKeys.push(ck);
        }
      } catch (err) {
        await this.deletePlainKeys(chunkKeys);
        throw new DiffluentError('STORAGE_ERROR', 'Could not record idempotency result.', { cause: String(err) });
      }
      const marker: ChunkMarker = { $dflChunks: 1, nonce, count: pieces.length, length: text.length, digest: chunkDigest(text) };
      stored = marker;
    }
    try {
      await kvs.set(k, stored, { keyPolicy: 'FAIL_IF_EXISTS' });
    } catch (err) {
      const existing = await kvs.get<unknown>(k);
      const ours = nonce !== undefined && isChunkMarker(existing) && existing.nonce === nonce;
      if (chunkKeys.length > 0 && !ours) await this.deletePlainKeys(chunkKeys);
      if (existing !== undefined) return; // first writer wins
      throw new DiffluentError('STORAGE_ERROR', 'Could not record idempotency result.', { cause: String(err) });
    }
  }

  private async deletePlainKeys(keys: readonly string[]): Promise<void> {
    const left: string[] = [];
    for (const k of keys) {
      try {
        await kvs.delete(k);
      } catch {
        left.push(k);
      }
    }
    if (left.length > 0) logWarning('diffluent.storage.orphanChunks', { reason: 'idempotency', keys: left });
  }
}
