import { JiraIssueResult } from './m26-atlassian';
import { IntegrationTransportError, isRetryableHttpStatus, JiraCreateRequest, JiraIssueStatus, JiraOutboxTransport } from './m26-outbox';
import { hashContent } from '../domain/hash';

/**
 * Forge product-API transports for Jira (as the app) and Confluence (as the calling user).
 *
 * The HTTP function is injected so this module does not import @forge/api: the composition root
 * passes `(path, init) => api.asApp().requestJira(assumeTrustedRoute(path), init)`. Every path is
 * built here from fixed templates and `encodeURIComponent`-escaped parameters, which is what makes
 * `assumeTrustedRoute` safe. Tests pass a recording fake.
 *
 * Live behaviour (scopes, search-index lag, error bodies) is unverified until the live checks in
 * docs/live-verification.md are run against a real site.
 */

export interface ProductResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface ProductRequestInit {
  readonly method?: 'GET' | 'POST' | 'PUT';
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

export type ProductRequest = (path: string, init?: ProductRequestInit) => Promise<ProductResponse>;

const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json' };
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;
const LABEL = /^dfl-[0-9a-f]{32}$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,9}-\d+$/;

function retryAfterMs(res: ProductResponse): number | undefined {
  const v = res.headers.get('Retry-After');
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

async function failure(op: string, res: ProductResponse): Promise<IntegrationTransportError> {
  let body = '';
  try {
    body = (await res.text()).slice(0, 300);
  } catch {
    body = '(no body)';
  }
  return new IntegrationTransportError(`${op} failed with HTTP ${res.status}: ${body}`, isRetryableHttpStatus(res.status), res.status, retryAfterMs(res));
}

function asIssue(v: unknown, op: string): JiraIssueResult {
  const o = v as { id?: unknown; key?: unknown } | null;
  if (!o || typeof o.id !== 'string' || typeof o.key !== 'string') {
    throw new IntegrationTransportError(`${op}: unexpected response shape.`, false);
  }
  return { id: o.id, key: o.key };
}

export class ForgeJiraTransport implements JiraOutboxTransport {
  constructor(private readonly request: ProductRequest) {}

  async createIssue(req: JiraCreateRequest): Promise<JiraIssueResult> {
    if (!PROJECT_KEY.test(req.projectKey)) throw new IntegrationTransportError('Invalid project key.', false);
    if (!LABEL.test(req.label)) throw new IntegrationTransportError('Invalid correlation label.', false);
    const fields: Record<string, unknown> = {
      project: { key: req.projectKey },
      issuetype: { name: req.issueTypeName },
      summary: req.summary,
      labels: [req.label],
    };
    if (req.description.trim()) {
      // Atlassian Document Format (required by REST v3 for rich-text fields).
      fields.description = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: req.description }] }] };
    }
    const res = await this.request('/rest/api/3/issue', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ fields }) });
    if (!res.ok) throw await failure('Jira create issue', res);
    return asIssue(await res.json(), 'Jira create issue');
  }

  async findIssuesByLabel(projectKey: string, label: string): Promise<readonly JiraIssueResult[]> {
    if (!PROJECT_KEY.test(projectKey)) throw new IntegrationTransportError('Invalid project key.', false);
    if (!LABEL.test(label)) throw new IntegrationTransportError('Invalid correlation label.', false);
    // Both values are pattern-checked above, so the JQL cannot be injected.
    const jql = `project = "${projectKey}" AND labels = "${label}" ORDER BY created ASC`;
    const res = await this.request('/rest/api/3/search/jql', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ jql, fields: ['created'], maxResults: 10 }) });
    if (!res.ok) throw await failure('Jira label search', res);
    const body = (await res.json()) as { issues?: unknown };
    if (!Array.isArray(body.issues)) throw new IntegrationTransportError('Jira label search: unexpected response shape.', false);
    return body.issues.map((i) => asIssue(i, 'Jira label search'));
  }

  async getIssueStatus(issueKey: string): Promise<JiraIssueStatus | null> {
    if (!ISSUE_KEY.test(issueKey)) throw new IntegrationTransportError('Invalid issue key.', false);
    const res = await this.request(`/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=status`, { method: 'GET', headers: { Accept: 'application/json' } });
    if (res.status === 404) return null;
    if (!res.ok) throw await failure('Jira get issue', res);
    const body = (await res.json()) as { key?: unknown; fields?: { status?: { name?: unknown; statusCategory?: { key?: unknown } } } };
    const name = body.fields?.status?.name;
    const cat = body.fields?.status?.statusCategory?.key;
    if (typeof body.key !== 'string' || typeof name !== 'string' || typeof cat !== 'string') {
      throw new IntegrationTransportError('Jira get issue: unexpected response shape.', false);
    }
    return { key: body.key, statusName: name, statusCategory: cat };
  }
}

// ---- Confluence (read as the calling user, so evidence is only what that user can see) ----

export interface ConfluencePage {
  readonly id: string;
  readonly title: string;
  readonly spaceId: string;
  /** current | draft | archived | trashed … */
  readonly status: string;
  readonly versionNumber: number;
  /** Content digest of the storage-format body: detects edits even if versions were rewritten. */
  readonly bodyHash: string;
  readonly webUiPath?: string;
}

export interface ConfluenceTransport {
  /** null = no such page, or the calling user cannot see it (Confluence answers 404 for both). */
  getPage(pageId: string): Promise<ConfluencePage | null>;
  /** Publishes a formatted report page in the given space as the calling user (`write:page:confluence`). */
  publishPage(spaceId: string, title: string, storageHtml: string): Promise<{ readonly id: string; readonly title: string; readonly webUiPath?: string }>;
}

export class ForgeConfluenceTransport implements ConfluenceTransport {
  constructor(private readonly request: ProductRequest) {}

  async getPage(pageId: string): Promise<ConfluencePage | null> {
    if (!/^\d{1,20}$/.test(pageId)) throw new IntegrationTransportError('Invalid Confluence page id.', false);
    const res = await this.request(`/wiki/api/v2/pages/${encodeURIComponent(pageId)}?body-format=storage`, { method: 'GET', headers: { Accept: 'application/json' } });
    if (res.status === 404) return null;
    if (!res.ok) throw await failure('Confluence get page', res);
    const b = (await res.json()) as {
      id?: unknown;
      title?: unknown;
      spaceId?: unknown;
      status?: unknown;
      version?: { number?: unknown };
      body?: { storage?: { value?: unknown } };
      _links?: { webui?: unknown };
    };
    if (typeof b.id !== 'string' || typeof b.title !== 'string' || typeof b.status !== 'string' || typeof b.version?.number !== 'number') {
      throw new IntegrationTransportError('Confluence get page: unexpected response shape.', false);
    }
    const storage = typeof b.body?.storage?.value === 'string' ? b.body.storage.value : '';
    return {
      id: b.id,
      title: b.title,
      spaceId: typeof b.spaceId === 'string' ? b.spaceId : String(b.spaceId ?? ''),
      status: b.status,
      versionNumber: b.version.number,
      bodyHash: hashContent(storage),
      ...(typeof b._links?.webui === 'string' ? { webUiPath: b._links.webui } : {}),
    };
  }

  async publishPage(spaceId: string, title: string, storageHtml: string): Promise<{ readonly id: string; readonly title: string; readonly webUiPath?: string }> {
    const sid = spaceId.trim();
    const t = title.trim();
    if (!/^\d{1,20}$/.test(sid)) throw new IntegrationTransportError('Invalid Confluence spaceId (must be numeric id).', false);
    if (!t) throw new IntegrationTransportError('Confluence page title is required.', false);
    const res = await this.request('/wiki/api/v2/pages', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        spaceId: sid,
        status: 'current',
        title: t,
        body: { representation: 'storage', value: storageHtml },
      }),
    });
    if (!res.ok) throw await failure('Confluence publish page', res);
    const b = (await res.json()) as { id?: unknown; title?: unknown; _links?: { webui?: unknown } };
    if (typeof b.id !== 'string' || typeof b.title !== 'string') {
      throw new IntegrationTransportError('Confluence publish page: unexpected response shape.', false);
    }
    return {
      id: b.id,
      title: b.title,
      ...(typeof b._links?.webui === 'string' ? { webUiPath: b._links.webui } : {}),
    };
  }
}
