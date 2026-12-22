import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { TenantContext } from '../domain/entities';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { ProductRequest } from '../integrations/forge-atlassian-transport';
import { TenantScopedStore } from '../repositories/interfaces';
import { ReservationAtomicStore } from './m16-reservation';

export interface TechProbeRecord extends RecordEnvelope {
  readonly label: string;
  readonly value: number;
}

export interface RuleProbeOutcome {
  readonly ruleId: 'BL04' | 'BL05' | 'BL07';
  readonly prerequisite: string;
  readonly passed: boolean;
  readonly verificationRef?: string;
  readonly details: string;
}

export interface TechnicalPlatformVerificationResult {
  readonly allPassed: boolean;
  readonly combinedVerificationRef?: string;
  readonly probes: readonly RuleProbeOutcome[];
  readonly verifiedAt: string;
}

/**
 * Controlled live technical verification (Swetha 2026-12-21).
 *
 * Breaks the BL04/BL05/BL07 chicken-and-egg deadlock without bypassing governance:
 *  - Requires TECHNICAL_OWNER role.
 *  - Exercises real storage atomicity/concurrency (BL04), integration stores (BL05),
 *    and live Jira/Confluence/Rovo checks (BL07) using isolated probe keys.
 *  - Never modifies business decisions, snapshots, or rule approval/activation state.
 */
export async function runTechnicalPlatformVerification(
  authInput: Partial<TenantContext> | undefined,
  deps: {
    readonly probeStore: TenantScopedStore<TechProbeRecord>;
    readonly reservationStore: ReservationAtomicStore;
    readonly policyEpochCurrent: (tenantId: string) => Promise<number>;
    readonly rovoPing: () => Promise<{ readonly ok: boolean }>;
    readonly jiraRequest: ProductRequest;
    readonly confluenceRequest: ProductRequest;
    readonly confluenceAppRequest?: ProductRequest;
  },
): Promise<Result<TechnicalPlatformVerificationResult>> {
  const traceId = newTraceId();
  try {
    const auth = requireAuthenticatedContext(authInput);
    requireAnyRole(auth, ['TECHNICAL_OWNER']);

    const now = new Date().toISOString();
    const probes: RuleProbeOutcome[] = [];

    // 1. BL04 — Storage atomicity & optimistic concurrency proof
    try {
      const kA = `probe-a-${traceId}`;
      const kB = `probe-b-${traceId}`;
      const base = (id: string, value: number, v: number): TechProbeRecord => ({
        tenantId: auth.tenantId,
        id,
        schemaVersion: 1,
        recordVersion: v,
        createdAt: now,
        actorId: auth.actorAccountId,
        sourceRef: 'technical-verification:bl04',
        label: id,
        value,
      });
      await deps.probeStore.put(auth.tenantId, base(kA, 100, 1), 0);
      await deps.probeStore.put(auth.tenantId, base(kB, 100, 1), 0);

      // Rollback check: stale expectedVersion on kB must leave kA untouched
      let rollbackOk = false;
      try {
        await deps.probeStore.putAtomic(auth.tenantId, [
          { store: deps.probeStore, record: base(kA, 60, 2), expectedVersion: 1 },
          { store: deps.probeStore, record: base(kB, 60, 2), expectedVersion: 99 },
        ]);
      } catch {
        const afterA = await deps.probeStore.get(auth.tenantId, kA);
        rollbackOk = afterA?.value === 100 && afterA.recordVersion === 1;
      }
      if (!rollbackOk) throw new Error('Atomic rollback check failed: partial write observed.');

      // Concurrency CAS check: two competing v1 -> v2 updates must yield 1 win + 1 conflict
      const [r1, r2] = await Promise.allSettled([
        deps.probeStore.put(auth.tenantId, base(kA, 70, 2), 1),
        deps.probeStore.put(auth.tenantId, base(kA, 80, 2), 1),
      ]);
      const wins = [r1, r2].filter((r) => r.status === 'fulfilled').length;
      const losses = [r1, r2].filter((r) => r.status === 'rejected').length;
      if (wins !== 1 || losses !== 1) throw new Error(`Concurrent CAS check expected 1 win / 1 conflict, got ${wins}/${losses}.`);

      // Verify reservation store epoch read succeeds
      await deps.reservationStore.readEpoch(auth.tenantId);

      probes.push({
        ruleId: 'BL04',
        prerequisite: 'storage-proof',
        passed: true,
        verificationRef: `TECH-BL04-${traceId}`,
        details: 'Atomic multi-record rollback, concurrent CAS (1 win / 1 conflict), and reservation store epoch check passed.',
      });
    } catch (err) {
      probes.push({
        ruleId: 'BL04',
        prerequisite: 'storage-proof',
        passed: false,
        details: err instanceof Error ? err.message : String(err),
      });
    }

    // 2. BL05 — Integration & policy-epoch store proof
    try {
      const epoch = await deps.policyEpochCurrent(auth.tenantId);
      const kInteg = `probe-bl05-${traceId}`;
      await deps.probeStore.put(
        auth.tenantId,
        {
          tenantId: auth.tenantId,
          id: kInteg,
          schemaVersion: 1,
          recordVersion: 1,
          createdAt: now,
          actorId: auth.actorAccountId,
          sourceRef: 'technical-verification:bl05',
          label: 'bl05-integration',
          value: epoch,
        },
        0,
      );
      const readBack = await deps.probeStore.get(auth.tenantId, kInteg);
      if (!readBack || readBack.value !== epoch) throw new Error('Integration probe read-back mismatch.');
      probes.push({
        ruleId: 'BL05',
        prerequisite: 'integration-validation',
        passed: true,
        verificationRef: `TECH-BL05-${traceId}`,
        details: `Policy-epoch (${epoch}) and tenant-scoped integration persistence verified.`,
      });
    } catch (err) {
      probes.push({
        ruleId: 'BL05',
        prerequisite: 'integration-validation',
        passed: false,
        details: err instanceof Error ? err.message : String(err),
      });
    }

    // 3. BL07 — Live Rovo, Jira & Confluence platform check (with per-integration diagnostics)
    const parts: string[] = [];
    let bl07Failed = false;

    try {
      const ping = await deps.rovoPing();
      if (!ping?.ok) throw new Error('ping returned ok=false');
      parts.push('Rovo: ok');
    } catch (err) {
      bl07Failed = true;
      parts.push(`Rovo FAILED: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const jiraRes = await deps.jiraRequest('/rest/api/3/project/search?maxResults=1', { method: 'GET' });
      if (jiraRes.status < 200 || jiraRes.status >= 300) throw new Error(`HTTP ${jiraRes.status}`);
      parts.push(`Jira (asApp): HTTP ${jiraRes.status}`);
    } catch (err) {
      bl07Failed = true;
      parts.push(`Jira (asApp) FAILED: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const confRes = await deps.confluenceRequest('/wiki/api/v2/pages?limit=1', { method: 'GET' });
      if (confRes.status < 200 || confRes.status >= 300) throw new Error(`HTTP ${confRes.status}`);
      parts.push(`Confluence (asUser): HTTP ${confRes.status}`);
    } catch (err) {
      bl07Failed = true;
      const msg = err instanceof Error ? err.message : String(err);
      let appHint = '';
      if (deps.confluenceAppRequest) {
        try {
          const appRes = await deps.confluenceAppRequest('/wiki/api/v2/pages?limit=1', { method: 'GET' });
          appHint = appRes.status >= 200 && appRes.status < 300
            ? ` (app-level Confluence HTTP ${appRes.status} works — user needs Confluence access/OAuth consent on this site)`
            : ` (app-level Confluence returned HTTP ${appRes.status})`;
        } catch (appErr) {
          appHint = ` (app-level Confluence also failed: ${appErr instanceof Error ? appErr.message : String(appErr)})`;
        }
      }
      parts.push(`Confluence (asUser) FAILED: ${msg}${appHint}`);
    }

    probes.push({
      ruleId: 'BL07',
      prerequisite: 'live-platform-validation',
      passed: !bl07Failed,
      ...(bl07Failed ? {} : { verificationRef: `TECH-BL07-${traceId}` }),
      details: parts.join(' | '),
    });

    const allPassed = probes.every((p) => p.passed);
    return okResult(
      {
        allPassed,
        ...(allPassed ? { combinedVerificationRef: `TECH-LIVE-${traceId}` } : {}),
        probes,
        verifiedAt: now,
      },
      1,
      traceId,
    );
  } catch (err) {
    return errorToResult(err, traceId);
  }
}
