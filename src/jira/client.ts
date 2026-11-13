/**
 * Typed Jira Cloud + JSM REST calls used by Floodgate. Transport-agnostic: in Forge the transport wraps
 * `api.asApp().requestJira(route…)` (or `asUser`), in tests it is a fake. Every path is built with a tagged template so
 * the Forge adapter can pass it through `route`, which escapes path parameters.
 */

export interface PathT {
  strings: readonly string[];
  values: (string | number)[];
}

/** Tagged template that records a path for the transport (Forge: `route(strings, ...values)`). */
export function p(strings: TemplateStringsArray, ...values: (string | number)[]): PathT {
  return { strings: [...strings], values };
}

export function renderPath(x: PathT): string {
  return x.strings.reduce((acc, s, i) => acc + s + (i < x.values.length ? encodeURIComponent(String(x.values[i])) : ''), '');
}

export interface HttpResult {
  status: number;
  retryAfterSec: number | null;
  body: unknown;
}

export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface Transport {
  request(method: Method, path: PathT, body?: unknown, headers?: Record<string, string>): Promise<HttpResult>;
}

export type Outcome = 'OK' | 'RETRY' | 'UNKNOWN' | 'FATAL';

/**
 * 2xx → OK. 429 → RETRY (honour Retry-After): the only answer that proves a write did not happen. Any 5xx (503
 * included) and transport errors on a WRITE → UNKNOWN: the write may have committed, so the caller re-reads before
 * retrying (never a blind second POST). 5xx on a read → RETRY. 4xx → FATAL.
 */
export function classify(status: number, isWrite: boolean): Outcome {
  if (status >= 200 && status < 300) return 'OK';
  if (status === 429) return 'RETRY';
  if (status >= 500 || status === 0) return isWrite ? 'UNKNOWN' : 'RETRY';
  return 'FATAL';
}

/** Retry-After as seconds: delta-seconds or an HTTP-date; null when absent or unparseable (never NaN). */
export function parseRetryAfter(v: string | null | undefined, nowMs = Date.now()): number | null {
  if (!v) return null;
  const n = Number(v.trim());
  if (Number.isFinite(n)) return n >= 0 ? n : null;
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(1, Math.ceil((at - nowMs) / 1000)) : null;
}

export class JiraError extends Error {
  constructor(
    readonly outcome: Outcome,
    readonly status: number,
    readonly path: string,
    readonly retryAfterSec: number | null,
    readonly body: unknown,
  ) {
    super(`${outcome} ${status} on ${path}`);
  }
}

export interface ServiceDeskRequest {
  issueId: string;
  issueKey: string;
  requestTypeId: string;
  serviceDeskId: string;
  reporterAccountId: string;
  createdMs: number;
}

export interface Transition {
  id: string;
  name: string;
  toStatusId: string;
  toStatusCategory: string;
  requiredFields: string[];
  /** When the transition screen requires Resolution: the value to send (Done / Fixed / Resolved / Complete only). */
  resolutionId?: string;
}

export interface RawUser {
  accountId?: string;
  accountType?: string;
  displayName?: string;
}

export interface RawComment {
  id: string;
  body: unknown;
  created: string;
  author?: RawUser;
  jsdPublic?: boolean;
}

export interface RawHistory {
  created: string;
  author?: RawUser;
  items: { field: string; fieldId?: string; from: string | null; to: string | null }[];
}

/** Forge's NeedsAuthenticationError (asUser before the user granted access). Matched by name: no @forge/api import here. */
export function isConsentError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'NEEDS_AUTHENTICATION_ERR';
}

export class JiraClient {
  constructor(private readonly t: Transport) {}

  /** `read: true` for a POST that only reads (JQL search): its failures are retryable, never "maybe written". */
  private async call<T>(method: Method, path: PathT, body?: unknown, headers?: Record<string, string>, read = method === 'GET'): Promise<T> {
    let res: HttpResult;
    try {
      res = await this.t.request(method, path, body, headers);
    } catch (e) {
      // Forge's asUser consent error must reach the platform unwrapped: only then does Custom UI (or Rovo) show the
      // "Allow access" prompt. A judge is the first user on their site, so this is the very first call they make.
      if (isConsentError(e)) throw e;
      throw new JiraError(read ? 'RETRY' : 'UNKNOWN', 0, renderPath(path), null, String(e));
    }
    const outcome = classify(res.status, !read);
    if (outcome !== 'OK') throw new JiraError(outcome, res.status, renderPath(path), res.retryAfterSec, res.body);
    return res.body as T;
  }

  /** JSM request facts for a Jira issue; null when the issue is not a service-desk request (404). */
  async getRequest(issueIdOrKey: string): Promise<ServiceDeskRequest | null> {
    try {
      const r = await this.call<{
        issueId: string;
        issueKey: string;
        requestTypeId: string;
        serviceDeskId: string;
        reporter?: { accountId?: string };
        createdDate?: { epochMillis?: number };
      }>('GET', p`/rest/servicedeskapi/request/${issueIdOrKey}`);
      return {
        issueId: String(r.issueId),
        issueKey: r.issueKey,
        requestTypeId: String(r.requestTypeId),
        serviceDeskId: String(r.serviceDeskId),
        reporterAccountId: r.reporter?.accountId ?? '',
        createdMs: r.createdDate?.epochMillis ?? 0,
      };
    } catch (e) {
      if (e instanceof JiraError && e.status === 404) return null;
      throw e;
    }
  }

  /** Enhanced JQL search, paged with nextPageToken until exhausted. */
  async *searchJql(jql: string, fields: string[], pageSize = 100): AsyncGenerator<{ id: string; key: string; fields: Record<string, unknown> }> {
    let nextPageToken: string | undefined;
    do {
      const page = await this.call<{ issues: { id: string; key: string; fields: Record<string, unknown> }[]; nextPageToken?: string }>(
        'POST',
        p`/rest/api/3/search/jql`,
        { jql, fields, maxResults: pageSize, ...(nextPageToken ? { nextPageToken } : {}) },
        undefined,
        true,
      );
      for (const i of page.issues ?? []) yield i;
      nextPageToken = page.nextPageToken;
    } while (nextPageToken);
  }

  async createIssue(input: { projectId: string; issueTypeId: string; summary: string; descriptionText: string; labels: string[] }) {
    return this.call<{ id: string; key: string }>('POST', p`/rest/api/3/issue`, {
      fields: {
        project: { id: input.projectId },
        issuetype: { id: input.issueTypeId },
        summary: input.summary,
        description: adf(input.descriptionText),
        labels: input.labels,
      },
    });
  }

  /**
   * Issue link. For "Problem/Incident" the parent is the OUTWARD issue ("causes") and the request the INWARD one
   * ("is caused by") — direction to be confirmed live (spike item zero) before the verifier relies on it.
   */
  async createIssueLink(typeName: string, outwardKey: string, inwardKey: string): Promise<void> {
    await this.call('POST', p`/rest/api/3/issueLink`, { type: { name: typeName }, outwardIssue: { key: outwardKey }, inwardIssue: { key: inwardKey } });
  }

  /** One issue's fields by a direct (consistent) read. */
  async getIssueFields(key: string, fields: readonly string[]): Promise<{ id: string; key: string; fields: Record<string, unknown> }> {
    return this.call('GET', p`/rest/api/3/issue/${key}?fields=${fields.join(',')}`);
  }

  async getIssueLinks(key: string) {
    const r = await this.call<{ fields: { issuelinks?: { id: string; type: { name: string; inward: string; outward: string }; inwardIssue?: { key: string }; outwardIssue?: { key: string } }[] } }>(
      'GET',
      p`/rest/api/3/issue/${key}?fields=issuelinks`,
    );
    return r.fields.issuelinks ?? [];
  }

  async listLinkTypes() {
    const r = await this.call<{ issueLinkTypes: { id: string; name: string; inward: string; outward: string }[] }>('GET', p`/rest/api/3/issueLinkType`);
    return r.issueLinkTypes;
  }

  /** Public reply on the customer's own request (JSM: visible on the portal). */
  async addPublicComment(issueKey: string, body: string) {
    return this.call<{ id: string; public: boolean }>('POST', p`/rest/servicedeskapi/request/${issueKey}/comment`, { body, public: true });
  }

  async getTransitions(issueKey: string): Promise<Transition[]> {
    const r = await this.call<{
      transitions: { id: string; name: string; to: { id?: string; statusCategory: { key: string } }; fields?: Record<string, { required: boolean; allowedValues?: { id: string | number; name?: string }[] }> }[];
    }>('GET', p`/rest/api/3/issue/${issueKey}/transitions?expand=transitions.fields`);
    return r.transitions.map((t) => {
      const res = t.fields?.resolution?.allowedValues ?? [];
      // Only a value that reads as a fix: no fallback to the first offered (it may be "Won't Do" or "Unresolved"); with
      // none, the transition is not offered at all.
      const pick = res.find((v) => /^(done|fixed|resolved|completed?)$/i.test(v.name ?? ''));
      return {
        id: t.id,
        name: t.name,
        toStatusId: String(t.to.id ?? ''),
        toStatusCategory: t.to.statusCategory.key,
        requiredFields: Object.entries(t.fields ?? {})
          .filter(([, f]) => f.required)
          .map(([k]) => k),
        ...(pick ? { resolutionId: String(pick.id) } : {}),
      };
    });
  }

  async transition(issueKey: string, transitionId: string, fields?: Record<string, unknown>): Promise<void> {
    await this.call('POST', p`/rest/api/3/issue/${issueKey}/transitions`, { transition: { id: transitionId }, ...(fields ? { fields } : {}) });
  }

  /** Crash-safe marker on the issue itself: {jobId, role, step}. */
  async setProperty(issueKey: string, name: string, value: unknown): Promise<void> {
    await this.call('PUT', p`/rest/api/3/issue/${issueKey}/properties/${name}`, value);
  }

  async getProperty<T>(issueKey: string, name: string): Promise<T | null> {
    try {
      const r = await this.call<{ value: T }>('GET', p`/rest/api/3/issue/${issueKey}/properties/${name}`);
      return r.value;
    } catch (e) {
      if (e instanceof JiraError && e.status === 404) return null;
      throw e;
    }
  }

  async getParticipants(issueKey: string): Promise<string[]> {
    const r = await this.call<{ values: { accountId: string }[] }>('GET', p`/rest/servicedeskapi/request/${issueKey}/participant`);
    return r.values.map((v) => v.accountId);
  }

  async getIssueProjectId(issueKey: string): Promise<string> {
    const r = await this.call<{ fields: { project: { id: string } } }>('GET', p`/rest/api/3/issue/${issueKey}?fields=project`);
    return String(r.fields.project.id);
  }

  async getProject(projectIdOrKey: string) {
    return this.call<{ id: string; key: string; name: string; projectTypeKey: string; style?: string }>('GET', p`/rest/api/3/project/${projectIdOrKey}`);
  }

  /** Issue types usable in a project (for the internal parent: an issue type without a request type). */
  async listIssueTypes(projectId: string) {
    return this.call<{ id: string; name: string; subtask: boolean }[]>('GET', p`/rest/api/3/issuetype/project?projectId=${projectId}`);
  }

  /** Field id of the JSM "Organizations" field (site-specific custom field id). */
  async findFieldId(name: string): Promise<string | null> {
    const fields = await this.call<{ id: string; name: string }[]>('GET', p`/rest/api/3/field`);
    return fields.find((f) => f.name === name)?.id ?? null;
  }

  async getOrganizationIds(issueKey: string, orgFieldId: string): Promise<string[]> {
    const r = await this.call<{ fields: Record<string, { id: number | string }[] | null> }>('GET', p`/rest/api/3/issue/${issueKey}?fields=${orgFieldId}`);
    return (r.fields[orgFieldId] ?? []).map((o) => String(o.id));
  }

  /**
   * Internal (agent-only) note through the platform API, so it also works on an issue that is not a customer request
   * (the internal parent: `/servicedeskapi/request/{key}/comment` 404s there). `sd.public.comment` internal:true is
   * the JSM property that keeps it off the portal.
   */
  async addInternalComment(issueKey: string, body: string) {
    return this.call<{ id: string }>('POST', p`/rest/api/3/issue/${issueKey}/comment`, {
      body: adf(body),
      properties: [{ key: 'sd.public.comment', value: { internal: true } }],
    });
  }

  /** Every comment on an issue (platform API: carries author.accountType and jsdPublic), paged until exhausted. */
  async issueComments(issueKey: string): Promise<RawComment[]> {
    const out: RawComment[] = [];
    for (let startAt = 0; ; ) {
      const r = await this.call<{ comments: RawComment[]; total: number; maxResults: number }>(
        'GET',
        p`/rest/api/3/issue/${issueKey}/comment?startAt=${startAt}&maxResults=100&orderBy=created`,
      );
      out.push(...(r.comments ?? []));
      startAt += (r.comments ?? []).length;
      if (!r.comments?.length || startAt >= r.total) return out;
    }
  }

  /** Issue changelog, paged until isLast. */
  async changelog(issueKey: string): Promise<RawHistory[]> {
    const out: RawHistory[] = [];
    for (let startAt = 0; ; ) {
      const r = await this.call<{ values: RawHistory[]; isLast?: boolean }>('GET', p`/rest/api/3/issue/${issueKey}/changelog?startAt=${startAt}&maxResults=100`);
      out.push(...(r.values ?? []));
      startAt += (r.values ?? []).length;
      if (r.isLast !== false || !r.values?.length) return out;
    }
  }

  /** All fields with their schema (the request-type and organizations fields are site-specific custom fields). */
  async listFields() {
    return this.call<{ id: string; name: string; schema?: { custom?: string } }[]>('GET', p`/rest/api/3/field`);
  }

  /** The invoking user (as the user): an account id for audit lines. */
  async myAccountId(): Promise<string> {
    const r = await this.call<{ accountId?: string }>('GET', p`/rest/api/3/myself`);
    return r.accountId ?? '';
  }

  /** Authorization: never trust context or inputs; ask Jira what the viewer may do. */
  async myPermissions(projectKey: string, permissions: string[]): Promise<Record<string, boolean>> {
    const r = await this.call<{ permissions: Record<string, { havePermission: boolean }> }>(
      'GET',
      p`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=${permissions.join(',')}`,
    );
    return Object.fromEntries(permissions.map((k) => [k, r.permissions[k]?.havePermission === true]));
  }

  // ------------------------------------------------------------ seeder (JSM service desk administration)
  async serviceDeskIdForProject(projectId: string): Promise<string | null> {
    for (let start = 0; ; ) {
      const r = await this.call<{ values: { id: string; projectId: string }[]; isLastPage?: boolean; size?: number }>(
        'GET',
        p`/rest/servicedeskapi/servicedesk?start=${start}&limit=50`,
      );
      const hit = (r.values ?? []).find((sd) => String(sd.projectId) === String(projectId));
      if (hit) return String(hit.id);
      if (r.isLastPage !== false || !r.values?.length) return null;
      start += r.values.length;
    }
  }
  async requestTypes(serviceDeskId: string): Promise<{ id: string; name: string }[]> {
    const out: { id: string; name: string }[] = [];
    for (let start = 0; ; ) {
      const r = await this.call<{ values: { id: string; name: string }[]; isLastPage?: boolean }>('GET', p`/rest/servicedeskapi/servicedesk/${serviceDeskId}/requesttype?start=${start}&limit=50`);
      out.push(...(r.values ?? []).map((t) => ({ id: String(t.id), name: t.name })));
      if (r.isLastPage !== false || !r.values?.length) return out;
      start += r.values.length;
    }
  }
  async requestTypeFields(serviceDeskId: string, requestTypeId: string) {
    const r = await this.call<{ requestTypeFields: { fieldId: string; required: boolean; validValues?: { value: string }[]; jiraSchema?: { type?: string } }[] }>(
      'GET',
      p`/rest/servicedeskapi/servicedesk/${serviceDeskId}/requesttype/${requestTypeId}/field`,
    );
    return (r.requestTypeFields ?? []).map((f) => ({
      fieldId: f.fieldId,
      required: f.required === true,
      validValues: (f.validValues ?? []).map((v) => String(v.value)),
      schemaType: f.jiraSchema?.type ?? '',
    }));
  }
  async listOrganizations(): Promise<{ id: string; name: string }[]> {
    const out: { id: string; name: string }[] = [];
    for (let start = 0; ; ) {
      const r = await this.call<{ values: { id: string; name: string }[]; isLastPage?: boolean }>('GET', p`/rest/servicedeskapi/organization?start=${start}&limit=50`);
      out.push(...(r.values ?? []).map((o) => ({ id: String(o.id), name: o.name })));
      if (r.isLastPage !== false || !r.values?.length) return out;
      start += r.values.length;
    }
  }
  async createOrganization(name: string): Promise<string> {
    return String((await this.call<{ id: string }>('POST', p`/rest/servicedeskapi/organization`, { name })).id);
  }
  async addOrganizationToServiceDesk(serviceDeskId: string, organizationId: string): Promise<void> {
    await this.call('POST', p`/rest/servicedeskapi/servicedesk/${serviceDeskId}/organization`, { organizationId: Number(organizationId) });
  }
  async deleteOrganization(organizationId: string): Promise<void> {
    await this.call('DELETE', p`/rest/servicedeskapi/organization/${organizationId}`);
  }
  /** Create a JSM customer; an existing account with that email is looked up instead (409/400 "already exists"). */
  async createCustomer(email: string, displayName: string): Promise<string> {
    try {
      const r = await this.call<{ accountId: string }>('POST', p`/rest/servicedeskapi/customer`, { email, displayName }, { 'X-ExperimentalApi': 'opt-in' });
      return r.accountId;
    } catch (e) {
      if (!(e instanceof JiraError) || e.outcome !== 'FATAL') throw e;
      const found = await this.call<{ accountId: string }[]>('GET', p`/rest/api/3/user/search?query=${email}`);
      if (found[0]?.accountId) return found[0].accountId;
      throw e;
    }
  }
  async addUsersToOrganization(organizationId: string, accountIds: readonly string[]): Promise<void> {
    await this.call('POST', p`/rest/servicedeskapi/organization/${organizationId}/user`, { accountIds });
  }
  async addCustomersToServiceDesk(serviceDeskId: string, accountIds: readonly string[]): Promise<void> {
    await this.call('POST', p`/rest/servicedeskapi/servicedesk/${serviceDeskId}/customer`, { accountIds });
  }
  async raiseRequest(input: { serviceDeskId: string; requestTypeId: string; values: Record<string, unknown>; onBehalfOf: string }): Promise<string> {
    const r = await this.call<{ issueKey: string }>('POST', p`/rest/servicedeskapi/request`, {
      serviceDeskId: input.serviceDeskId,
      requestTypeId: input.requestTypeId,
      requestFieldValues: input.values,
      raiseOnBehalfOf: input.onBehalfOf,
    });
    return r.issueKey;
  }
  async addLabels(issueKey: string, labels: readonly string[]): Promise<void> {
    await this.call('PUT', p`/rest/api/3/issue/${issueKey}`, { update: { labels: labels.map((l) => ({ add: l })) } });
  }
  async deleteIssue(issueKey: string): Promise<void> {
    try {
      await this.call('DELETE', p`/rest/api/3/issue/${issueKey}?deleteSubtasks=true`);
    } catch (e) {
      if (!(e instanceof JiraError) || e.status !== 404) throw e;
    }
  }
  async createLinkType(name: string, inward: string, outward: string): Promise<void> {
    await this.call('POST', p`/rest/api/3/issueLinkType`, { name, inward, outward });
  }
}

/** Minimal Atlassian Document Format: one paragraph per line. */
export function adf(text: string) {
  return {
    type: 'doc',
    version: 1,
    content: text.split('\n').map((line) => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })),
  };
}
