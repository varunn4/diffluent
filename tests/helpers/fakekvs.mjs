// Conditional fake of the Forge KVS backend, installed by replacing `kvs.storageApi` on the SAME
// @forge/kvs module instance that dist/ uses. It implements the DOCUMENTED semantics only:
//   - transactions are all-or-nothing and every entity condition must hold (an absent row fails
//     an EQUAL_TO condition);
//   - `keyPolicy: 'FAIL_IF_EXISTS'` on a single set rejects an existing key;
//   - an unconditioned set is last-write-wins (even inside a transaction);
//   - index queries return pages (small page size, to exercise cursor loops);
//   - a stored value or entity object above 240 KiB is rejected with MAX_SIZE (documented limit).
// It does NOT prove how live Forge serialises concurrent transactions; that is the purpose of
// the live test plan in FORGE_STORAGE_RESEARCH.md §7. Every call yields so callers interleave.
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../package.json', import.meta.url));
const { kvs, ForgeKvsAPIError } = require('@forge/kvs');

const tick = () => new Promise((r) => setImmediate(r));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

export const plain = new Map();
export const entities = new Map(); // `${entity}|${key}` -> row
export const txLog = [];
const pending = { failures: [] };

function apiError(status, code, message) {
  return new ForgeKvsAPIError({ status, statusText: String(status) }, { code, message });
}

/** The next n backend calls (of the given kind, or any) fail with an HTTP status. */
export function failNext(n, { status = 500, kind = 'any' } = {}) {
  for (let i = 0; i < n; i++) pending.failures.push({ status, kind });
}

/**
 * The next n transactions COMMIT and then report a failure (a lost response): the documented
 * "outcome unknown" case that callers must reconcile by reading back.
 */
export function loseNextResponses(n, { status = 500 } = {}) {
  for (let i = 0; i < n; i++) pending.failures.push({ status, kind: 'transact-after-commit' });
}

function maybeFail(kind) {
  const i = pending.failures.findIndex((f) => (f.kind === 'any' && kind !== 'transact-after-commit') || f.kind === kind);
  if (i >= 0) {
    const [f] = pending.failures.splice(i, 1);
    throw apiError(f.status, f.status === 429 ? 'RATE_LIMIT_EXCEEDED' : 'INTERNAL_SERVER_ERROR', 'injected failure');
  }
}

export function resetFakeKvs() {
  plain.clear();
  entities.clear();
  txLog.length = 0;
  pending.failures.length = 0;
}

export const OBJECT_LIMIT_BYTES = 240 * 1024;
export function storedSize(value) { return Buffer.byteLength(JSON.stringify(value)); }
function assertSize(value) {
  if (storedSize(value) > OBJECT_LIMIT_BYTES) throw apiError(400, 'MAX_SIZE', 'value exceeds 240 KiB');
}

function conditionHolds(row, conditions) {
  if (!conditions) return true;
  const clauses = conditions.and ?? conditions.or ?? [];
  const results = clauses.map((c) => {
    if (c.condition === 'EQUAL_TO') return row !== undefined && row[c.property] === c.values[0];
    if (c.condition === 'NOT_EXISTS') return row === undefined || row[c.property] === undefined;
    if (c.condition === 'EXISTS') return row !== undefined && row[c.property] !== undefined;
    throw new Error(`fake KVS: unsupported condition ${c.condition}`);
  });
  return conditions.or ? results.some(Boolean) : results.every(Boolean);
}

kvs.storageApi = {
  async get({ key }) { await tick(); maybeFail('get'); return clone(plain.get(key)); },
  async set({ key, value, options }) {
    await tick();
    maybeFail('set');
    if (options?.keyPolicy === 'FAIL_IF_EXISTS' && plain.has(key)) throw apiError(409, 'KEY_ALREADY_EXISTS', 'key exists');
    assertSize(value);
    plain.set(key, clone(value));
  },
  async delete({ key }) { await tick(); plain.delete(key); },
  async getEntity({ entityName, key }) { await tick(); maybeFail('get'); return clone(entities.get(`${entityName}|${key}`)); },
  async setEntity({ entityName, key, value, options }) {
    await tick();
    maybeFail('set');
    const k = `${entityName}|${key}`;
    if (options?.keyPolicy === 'FAIL_IF_EXISTS' && entities.has(k)) throw apiError(409, 'KEY_ALREADY_EXISTS', 'key exists');
    assertSize(value);
    entities.set(k, clone(value));
  },
  async deleteEntity({ entityName, key }) { await tick(); entities.delete(`${entityName}|${key}`); },
  async queryEntity({ entityName, indexName, partition, cursor, limit }) {
    await tick();
    if (indexName !== 'by-namespace') throw new Error(`fake KVS: unknown index ${indexName}`);
    const all = [...entities.entries()]
      .filter(([k, v]) => k.startsWith(`${entityName}|`) && v.nsKey === partition?.[0])
      .map(([k, v]) => ({ key: k.slice(entityName.length + 1), value: clone(v) }))
      .sort((a, b) => a.key.localeCompare(b.key));
    const start = cursor ? Number(cursor) : 0;
    const size = Math.min(limit ?? 2, 2);
    const results = all.slice(start, start + size);
    return { results, nextCursor: start + size < all.length ? String(start + size) : undefined };
  },
  async transact(req) {
    await tick();
    maybeFail('transact');
    txLog.push(clone(req));
    const ops = [...(req.set ?? []), ...(req.delete ?? []), ...(req.check ?? [])];
    if (ops.length > 25) throw apiError(400, 'TOO_MANY_OPERATIONS', 'max 25');
    const keys = ops.map((o) => `${o.entityName ?? ''}|${o.key}`);
    if (new Set(keys).size !== keys.length) throw apiError(400, 'DUPLICATE_KEY', 'each key once');
    // validate every condition and size first, then apply every write: all-or-nothing
    for (const s of req.set ?? []) assertSize(s.value);
    for (const o of ops) {
      if (!o.entityName) continue;
      if (!conditionHolds(entities.get(`${o.entityName}|${o.key}`), o.conditions)) {
        throw apiError(409, 'CONDITION_FAILED', `condition failed on ${o.entityName}|${o.key}`);
      }
    }
    for (const s of req.set ?? []) {
      if (s.entityName) entities.set(`${s.entityName}|${s.key}`, clone(s.value));
      else plain.set(s.key, clone(s.value));
    }
    for (const d of req.delete ?? []) {
      if (d.entityName) entities.delete(`${d.entityName}|${d.key}`);
      else plain.delete(d.key);
    }
    maybeFail('transact-after-commit');
  },
};

export { kvs };
