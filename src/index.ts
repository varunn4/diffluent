/**
 * Phase 1A Forge Feasibility Spike — Minimal Resolver & Rovo Action.
 * Note: Uses @forge/resolver and @forge/api when installed.
 */

export async function handler(req: { payload?: Record<string, unknown>; context?: { accountId?: string } }) {
  const accountId = req.context?.accountId ?? 'unknown';
  return {
    ok: true,
    phase: '1A',
    accountId,
    timestamp: new Date().toISOString(),
  };
}

export async function rovoPing() {
  return {
    ok: true,
    source: 'rovo-ping-fn',
    timestamp: new Date().toISOString(),
  };
}
