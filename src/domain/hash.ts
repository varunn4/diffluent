/**
 * Pure TypeScript deterministic content hash (dual-seed FNV-1a 64-bit + byte length).
 * Avoids @types/node dependency while remaining deterministic across Forge/Node runtimes.
 */
export function hashContent(input: string): string {
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    const c = BigInt(input.charCodeAt(i));
    h1 = ((h1 ^ c) * prime) & mask;
    h2 = ((h2 ^ (c + BigInt(i))) * prime) & mask;
  }
  return `fnv1a-${h1.toString(16).padStart(16, '0')}-${h2.toString(16).padStart(16, '0')}-${input.length}`;
}
