import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, Role, TenantContext } from '../domain/entities';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { TenantScopedStore } from '../repositories/interfaces';
import { ConfluencePage, ConfluenceTransport } from './forge-atlassian-transport';
import { IntegrationTransportError } from './m26-outbox';

/**
 * M26 — Confluence evidence references (Workstream J).
 *
 * A reference pins the page version and a digest of its body at the moment it is attached, read
 * AS THE CALLING USER (a user cannot cite a page they cannot see). Verification re-reads the page
 * and reports CURRENT, CHANGED (newer version or different body) or NOT_FOUND_OR_NOT_VISIBLE — it
 * never silently re-pins. Re-pinning is an explicit, versioned act; every change is audited.
 * Diffluent stores the reference, never a copy of the page content.
 */

export type EvidenceVerificationStatus = 'CURRENT' | 'CHANGED' | 'NOT_FOUND_OR_NOT_VISIBLE';

export interface EvidenceVerification {
  readonly status: EvidenceVerificationStatus;
  readonly checkedAt: string;
  readonly checkedBy: string;
  readonly currentVersion?: number;
}

export interface EvidenceReferenceRecord extends RecordEnvelope {
  readonly decisionId: string;
  readonly kind: 'CONFLUENCE_PAGE';
  readonly pageId: string;
  readonly title: string;
  readonly spaceId: string;
  readonly pinnedVersion: number;
  readonly pinnedBodyHash: string;
  readonly webUiPath?: string;
  readonly note?: string;
  /** Decision version current when the reference was (re)pinned. */
  readonly decisionVersion: number;
  readonly status: 'ACTIVE' | 'WITHDRAWN';
  readonly pinnedBy: string;
  readonly verification: EvidenceVerification;
  readonly withdrawReason?: string;
}

export interface EvidenceEventRecord extends RecordEnvelope {
  readonly referenceId: string;
  readonly referenceVersion: number;
  readonly action: 'PINNED' | 'REPINNED' | 'VERIFIED' | 'WITHDRAWN';
  readonly byActorId: string;
  readonly detail: string;
}

export interface EvidenceDecisionReader {
  getDecision(tenantId: string, decisionId: string): Promise<{ readonly recordVersion: number } | null>;
}

const WRITE_ROLES: readonly Role[] = ['MAKER', 'CHECKER', 'APPROVER', 'ADMIN'];

export function evidenceReferenceIdOf(decisionId: string, pageId: string): string {
  return `EVD#${decisionId}#confluence#${pageId}`;
}

export class EvidenceReferenceService {
  constructor(
    private readonly store: TenantScopedStore<EvidenceReferenceRecord>,
    private readonly history: TenantScopedStore<EvidenceEventRecord>,
    private readonly confluence: ConfluenceTransport,
    private readonly decisions: EvidenceDecisionReader,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private async save(prev: EvidenceReferenceRecord | null, rec: EvidenceReferenceRecord, action: EvidenceEventRecord['action'], by: string, detail: string): Promise<void> {
    const ev: EvidenceEventRecord = {
      tenantId: rec.tenantId,
      id: `${rec.id}#v${rec.recordVersion}`,
      schemaVersion: 1,
      recordVersion: 1,
      createdAt: rec.createdAt,
      actorId: by,
      sourceRef: `m26-evidence:${rec.id}`,
      referenceId: rec.id,
      referenceVersion: rec.recordVersion,
      action,
      byActorId: by,
      detail,
    };
    await this.store.putAtomic(rec.tenantId, [
      { store: this.store, record: rec, expectedVersion: prev?.recordVersion ?? 0 },
      { store: this.history, record: ev, expectedVersion: 0 },
    ]);
  }

  /** Reads the page as the calling user; transport authorisation failures become FORBIDDEN. */
  private async readPage(pageId: string): Promise<ConfluencePage | null> {
    try {
      return await this.confluence.getPage(pageId);
    } catch (err) {
      if (err instanceof IntegrationTransportError && (err.httpStatus === 401 || err.httpStatus === 403)) {
        throw Object.assign(new Error('You do not have access to this Confluence page.'), { forbidden: true });
      }
      throw err;
    }
  }

  /**
   * Pins a Confluence page as evidence for a decision. `expectedVersion` 0 attaches a new
   * reference; the reference's current version re-pins it to the page's current version.
   */
  async pinConfluencePage(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly pageId: string; readonly note?: string },
    expectedVersion: number,
  ): Promise<Result<EvidenceReferenceRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, WRITE_ROLES);
      if (!/^\d{1,20}$/.test(input.pageId ?? '')) return errResult('VALIDATION_ERROR', [{ field: 'pageId', message: 'pageId must be a numeric Confluence page id.' }], traceId);
      const decision = await this.decisions.getDecision(auth.tenantId, input.decisionId);
      if (!decision) return errResult('NOT_FOUND', [{ field: 'decisionId', message: `Decision ${input.decisionId} not found.` }], traceId);

      const id = evidenceReferenceIdOf(input.decisionId, input.pageId);
      const existing = await this.store.get(auth.tenantId, id);
      if ((existing?.recordVersion ?? 0) !== expectedVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Reference is at version ${existing?.recordVersion ?? 0}.` }], traceId);
      }

      let page: ConfluencePage | null;
      try {
        page = await this.readPage(input.pageId);
      } catch (err) {
        if ((err as { forbidden?: boolean }).forbidden) return errResult('FORBIDDEN', [{ field: 'pageId', message: (err as Error).message }], traceId);
        return errResult('INTEGRATION_ERROR', [{ field: 'confluence', message: err instanceof Error ? err.message : String(err) }], traceId);
      }
      if (!page) return errResult('NOT_FOUND', [{ field: 'pageId', message: `Confluence page ${input.pageId} does not exist or you cannot see it.` }], traceId);
      if (page.status !== 'current') {
        return errResult('VALIDATION_ERROR', [{ field: 'pageId', message: `Only a published page can be evidence (page status is ${page.status}).` }], traceId);
      }

      const at = this.iso();
      const rec: EvidenceReferenceRecord = {
        tenantId: auth.tenantId,
        id,
        schemaVersion: 1,
        recordVersion: (existing?.recordVersion ?? 0) + 1,
        createdAt: at,
        actorId: auth.actorAccountId,
        sourceRef: `confluence:page/${page.id}/v${page.versionNumber}`,
        decisionId: input.decisionId,
        kind: 'CONFLUENCE_PAGE',
        pageId: page.id,
        title: page.title,
        spaceId: page.spaceId,
        pinnedVersion: page.versionNumber,
        pinnedBodyHash: page.bodyHash,
        ...(page.webUiPath ? { webUiPath: page.webUiPath } : {}),
        ...(input.note?.trim() ? { note: input.note.trim() } : {}),
        decisionVersion: decision.recordVersion,
        status: 'ACTIVE',
        pinnedBy: auth.actorAccountId,
        verification: { status: 'CURRENT', checkedAt: at, checkedBy: auth.actorAccountId, currentVersion: page.versionNumber },
      };
      await this.save(existing, rec, existing ? 'REPINNED' : 'PINNED', auth.actorAccountId, `"${page.title}" pinned at version ${page.versionNumber}${existing ? ` (was ${existing.pinnedVersion})` : ''}.`);
      return okResult(rec, rec.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Re-reads every active reference of the decision as the calling user and records the result. */
  async verifyEvidence(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<readonly EvidenceReferenceRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, WRITE_ROLES);
      const refs = (await this.store.listByTenant(auth.tenantId)).filter((r) => r.decisionId === decisionId && r.status === 'ACTIVE');
      const out: EvidenceReferenceRecord[] = [];
      for (const ref of refs) {
        let page: ConfluencePage | null;
        try {
          page = await this.readPage(ref.pageId);
        } catch (err) {
          // Lack of access for THIS user is recorded as not visible; other failures are surfaced.
          if ((err as { forbidden?: boolean }).forbidden) page = null;
          else return errResult('INTEGRATION_ERROR', [{ field: 'confluence', message: err instanceof Error ? err.message : String(err) }], traceId);
        }
        const status: EvidenceVerificationStatus = !page || page.status !== 'current'
          ? 'NOT_FOUND_OR_NOT_VISIBLE'
          : page.versionNumber !== ref.pinnedVersion || page.bodyHash !== ref.pinnedBodyHash
            ? 'CHANGED'
            : 'CURRENT';
        const at = this.iso();
        const next: EvidenceReferenceRecord = {
          ...ref,
          recordVersion: ref.recordVersion + 1,
          createdAt: at,
          actorId: auth.actorAccountId,
          verification: { status, checkedAt: at, checkedBy: auth.actorAccountId, ...(page ? { currentVersion: page.versionNumber } : {}) },
        };
        await this.save(ref, next, 'VERIFIED', auth.actorAccountId, status === 'CHANGED' ? `Page changed: pinned v${ref.pinnedVersion}, now v${page!.versionNumber}.` : status);
        out.push(next);
      }
      return okResult(out, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async withdrawEvidence(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly pageId: string; readonly reason: string },
    expectedVersion: number,
  ): Promise<Result<EvidenceReferenceRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, WRITE_ROLES);
      if (!input.reason?.trim()) return errResult('VALIDATION_ERROR', [{ field: 'reason', message: 'A reason is required.' }], traceId);
      const ref = await this.store.get(auth.tenantId, evidenceReferenceIdOf(input.decisionId, input.pageId));
      if (!ref) return errResult('NOT_FOUND', [{ field: 'pageId', message: 'No such evidence reference.' }], traceId);
      if (ref.recordVersion !== expectedVersion) return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Reference is at version ${ref.recordVersion}.` }], traceId);
      if (ref.status === 'WITHDRAWN') return errResult('CONFLICT', [{ field: 'status', message: 'Already withdrawn.' }], traceId);
      const next: EvidenceReferenceRecord = { ...ref, recordVersion: ref.recordVersion + 1, createdAt: this.iso(), actorId: auth.actorAccountId, status: 'WITHDRAWN', withdrawReason: input.reason.trim() };
      await this.save(ref, next, 'WITHDRAWN', auth.actorAccountId, input.reason.trim());
      return okResult(next, next.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async listEvidence(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<readonly EvidenceReferenceRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const refs = (await this.store.listByTenant(auth.tenantId)).filter((r) => r.decisionId === decisionId).sort((a, b) => a.id.localeCompare(b.id));
      return okResult(refs, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async getEvidenceHistory(authInput: Partial<TenantContext> | undefined, decisionId: string, pageId: string): Promise<Result<readonly EvidenceEventRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const id = evidenceReferenceIdOf(decisionId, pageId);
      const events = (await this.history.listByTenant(auth.tenantId)).filter((e) => e.referenceId === id).sort((a, b) => a.referenceVersion - b.referenceVersion);
      return okResult(events, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}
