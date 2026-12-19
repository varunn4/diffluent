import { DiffluentError } from '../domain/errors';

/**
 * Encodes a tenant identifier for use inside a Forge storage key.
 *
 * Forge keys accept only `[a-zA-Z0-9:._\s-#]`. The trusted tenant id is the Forge `cloudId` or,
 * when absent, `installContext` — an ARI such as `ari:cloud:jira::site/<id>` whose `/` is not a
 * legal key character. Every character outside `[A-Za-z0-9._-]` (including `:` and `#`) is written
 * as `#` + two-digit hex per UTF-8 byte, so the mapping is injective: two different tenant ids can
 * never produce the same key prefix.
 */
export function encodeTenantKeyPart(tenantId: string): string {
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    throw new DiffluentError('UNAUTHORIZED', 'tenantId is required for storage access.');
  }
  let out = '';
  // encodeURIComponent yields UTF-8 percent-escapes; re-map them to `#hh` and escape the few
  // remaining non-key characters it leaves unescaped (! ' ( ) * ~) the same way.
  for (const ch of tenantId) {
    if (/[A-Za-z0-9._-]/.test(ch)) {
      out += ch;
      continue;
    }
    const enc = encodeURIComponent(ch);
    out += enc.startsWith('%')
      ? enc.replace(/%([0-9A-F]{2})/g, (_m, hh: string) => `#${hh.toLowerCase()}`)
      : `#${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
  }
  if (out.length > 200) throw new DiffluentError('UNAUTHORIZED', 'Tenant identifier is too long for a storage key.');
  return out;
}
