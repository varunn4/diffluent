import { DiffluentError } from './errors';

interface WebCrypto {
  getRandomValues<T extends Uint8Array>(array: T): T;
}

/**
 * Unguessable identifier from the platform CSPRNG (Web Crypto, present on the Forge nodejs22.x
 * runtime and on Node 22). Fails closed: there is no fallback to Math.random, because these ids
 * act as capabilities (e.g. Rovo confirmation tokens).
 */
export function secureRandomId(bytes = 16): string {
  const c = (globalThis as { crypto?: WebCrypto }).crypto;
  if (!c || typeof c.getRandomValues !== 'function') {
    throw new DiffluentError('UNAVAILABLE', 'A secure random source is not available on this runtime.');
  }
  const buf = c.getRandomValues(new Uint8Array(bytes));
  let out = '';
  for (const b of buf) out += b.toString(16).padStart(2, '0');
  return out;
}
