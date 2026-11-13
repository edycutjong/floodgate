/**
 * JiraPort over the REST client: the only place REST shapes (ADF bodies, custom-field values, changelog items) turn
 * into the flow's plain snapshots. The request-type and organizations fields are site-specific custom fields, found
 * once by their schema type (not their display name, which admins can rename).
 */
import type { StatusCategory } from '../core/types';
import type { CommentInfo, IssueLinkInfo, IssueSnapshot, JiraPort, StatusChange, TransitionInfo } from '../flow/ports';
import { JiraError, type JiraClient, type RawUser } from './client';

export const REQUEST_TYPE_SCHEMA = 'com.atlassian.servicedesk:vp-origin';
export const ORGANIZATIONS_SCHEMA = 'com.atlassian.servicedesk:sd-customer-organizations';
const KEYS_PER_QUERY = 50;

/** Plain text of an Atlassian Document Format body: text nodes, one line per block. Strings pass through. */
export function adfText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  const n = node as { type?: string; text?: string; content?: unknown[] };
  if (n.type === 'text') return n.text ?? '';
  if (n.type === 'hardBreak') return '\n';
  const parts = (n.content ?? []).map(adfText);
  // Containers of blocks put one block per line; blocks join their inline nodes directly.
  const container = ['doc', 'bulletList', 'orderedList', 'listItem', 'blockquote', 'panel', 'table', 'tableRow', 'tableCell'].includes(n.type ?? '');
  return parts.join(container ? '\n' : '');
}

export function accountTypeOf(u: RawUser | undefined | null): 'atlassian' | 'customer' | 'app' | 'unknown' {
  const t = u?.accountType;
  return t === 'atlassian' || t === 'customer' || t === 'app' ? t : 'unknown';
}

const category = (k: unknown): StatusCategory => (k === 'done' || k === 'indeterminate' ? k : 'new');
const ms = (iso: unknown) => (typeof iso === 'string' ? Date.parse(iso) || 0 : 0);
/** JQL string literal: quotes and backslashes escaped. */
export const jqlString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

interface FieldIds {
  requestType: string | null;
  organizations: string | null;
}

export class RestJiraPort implements JiraPort {
  private ids: Promise<FieldIds> | null = null;

  constructor(
    private readonly c: JiraClient,
    private readonly now: () => number = Date.now,
  ) {}

  private fieldIds(): Promise<FieldIds> {
    this.ids ??= this.c.listFields().then((fs) => ({
      requestType: fs.find((f) => f.schema?.custom === REQUEST_TYPE_SCHEMA)?.id ?? null,
      organizations: fs.find((f) => f.schema?.custom === ORGANIZATIONS_SCHEMA)?.id ?? null,
    }));
    return this.ids;
  }

  private async fieldList(): Promise<string[]> {
    const ids = await this.fieldIds();
    return ['summary', 'description', 'status', 'labels', 'issuelinks', 'updated', 'created', 'project', 'reporter', ...(ids.requestType ? [ids.requestType] : []), ...(ids.organizations ? [ids.organizations] : [])];
  }

  /** Raw search row → snapshot. Exported shape is what FakeJira returns, so the flow cannot tell them apart. */
  snapshot(raw: { id?: string; key: string; fields: Record<string, unknown> }, ids: FieldIds): IssueSnapshot {
    const f = raw.fields;
    const status = (f.status ?? {}) as { id?: string; statusCategory?: { key?: string } };
    const rt = ids.requestType ? (f[ids.requestType] as { requestType?: { id?: string | number } } | null) : null;
    const orgs = ids.organizations ? ((f[ids.organizations] as { id: string | number; name?: string }[] | null) ?? []) : [];
    const links = ((f.issuelinks ?? []) as { type: { name: string }; inwardIssue?: { key: string }; outwardIssue?: { key: string } }[]).flatMap((l): IssueLinkInfo[] => {
      // Issue view (Jira's documented linking model): an entry holding `inwardIssue` reads "this issue <type.inward>
      // that issue", so this issue is on the INWARD side ("is caused by" it); `outwardIssue` = this issue is the outward
      // side ("causes" it). Unverified live: the executor re-reads every link it creates and stops before any customer
      // write if the request does not read as "is caused by" the parent, and the gate refuses ANY link of the type.
      if (l.inwardIssue) return [{ typeName: l.type.name, otherKey: l.inwardIssue.key, direction: 'inward' as const }];
      if (l.outwardIssue) return [{ typeName: l.type.name, otherKey: l.outwardIssue.key, direction: 'outward' as const }];
      return [];
    });
    const reporter = f.reporter as RawUser | null | undefined;
    return {
      key: raw.key,
      ...(raw.id ? { id: String(raw.id) } : {}),
      projectId: String((f.project as { id?: string } | undefined)?.id ?? ''),
      summary: String(f.summary ?? ''),
      description: adfText(f.description),
      statusId: String(status.id ?? ''),
      statusCategory: category(status.statusCategory?.key),
      serviceKey: rt?.requestType?.id != null ? String(rt.requestType.id) : null,
      labels: (f.labels ?? []) as string[],
      links,
      updatedMs: ms(f.updated),
      createdMs: ms(f.created),
      orgs: orgs.map((o) => ({ id: String(o.id), name: o.name ?? '' })),
      reporter: { accountId: reporter?.accountId ?? '', displayName: reporter?.displayName ?? '', accountType: accountTypeOf(reporter) },
    };
  }

  private async search(jql: string): Promise<IssueSnapshot[]> {
    const [ids, fields] = [await this.fieldIds(), await this.fieldList()];
    const out: IssueSnapshot[] = [];
    for await (const raw of this.c.searchJql(jql, fields)) out.push(this.snapshot(raw, ids));
    return out;
  }

  /**
   * One issue by a direct read, not search: search is eventually consistent, and the executor re-reads to decide
   * whether its own write landed. A missing issue is a JiraError (404, FATAL), so the item fails instead of the run.
   */
  async getIssue(key: string): Promise<IssueSnapshot> {
    const [ids, fields] = [await this.fieldIds(), await this.fieldList()];
    return this.snapshot(await this.c.getIssueFields(key, fields), ids);
  }

  async getIssues(keys: readonly string[]): Promise<IssueSnapshot[]> {
    const safe = keys.filter((k) => /^[A-Z][A-Z0-9_]*-\d+$/.test(k));
    const out: IssueSnapshot[] = [];
    for (let i = 0; i < safe.length; i += KEYS_PER_QUERY) {
      const part = safe.slice(i, i + KEYS_PER_QUERY);
      try {
        out.push(...(await this.search(`key in (${part.join(', ')})`)));
      } catch (e) {
        // JQL rejects the whole query when one key no longer exists (deleted, moved): read that chunk one by one, and
        // a 404 then means "gone" for that key only (unverified live: Jira may instead omit the key, which is fine too).
        if (!(e instanceof JiraError) || e.status !== 400) throw e;
        for (const k of part) {
          try {
            out.push(await this.getIssue(k));
          } catch (x) {
            if (!(x instanceof JiraError) || x.status !== 404) throw x;
          }
        }
      }
    }
    return out;
  }

  async searchIssues(projectId: string, sinceMs: number): Promise<IssueSnapshot[]> {
    // JQL absolute dates are in the caller's time zone; a relative "-Nm" bound is zone-free. One minute of slack,
    // then the exact bound is applied here.
    const mins = Math.max(1, Math.ceil((this.now() - sinceMs) / 60_000) + 1);
    const rows = await this.search(`project = ${Number(projectId)} AND created >= "-${mins}m" ORDER BY created ASC`);
    return rows.filter((r) => r.createdMs >= sinceMs);
  }

  async findByLabel(projectId: string, label: string): Promise<string[]> {
    const keys: string[] = [];
    for await (const raw of this.c.searchJql(`project = ${Number(projectId)} AND labels = ${jqlString(label)} ORDER BY created ASC`, ['created'])) keys.push(raw.key);
    return keys;
  }

  async createIssue(input: { projectId: string; issueTypeId: string; summary: string; description: string; labels: string[] }): Promise<string> {
    const r = await this.c.createIssue({ projectId: input.projectId, issueTypeId: input.issueTypeId, summary: input.summary, descriptionText: input.description, labels: input.labels });
    return r.key;
  }

  createLink(typeName: string, parentKey: string, childKey: string): Promise<void> {
    return this.c.createIssueLink(typeName, parentKey, childKey);
  }

  async listComments(key: string): Promise<CommentInfo[]> {
    return (await this.c.issueComments(key)).map((c) => ({
      id: String(c.id),
      text: adfText(c.body),
      createdMs: ms(c.created),
      authorId: c.author?.accountId ?? '',
      authorType: accountTypeOf(c.author),
      public: c.jsdPublic !== false,
    }));
  }

  async postPublicComment(key: string, text: string): Promise<string> {
    return String((await this.c.addPublicComment(key, text)).id);
  }

  async postInternalComment(key: string, text: string): Promise<string> {
    return String((await this.c.addInternalComment(key, text)).id);
  }

  /** Transitions with required screen fields are left out: the executor never fills a screen it was not mapped to. */
  async getTransitions(key: string): Promise<TransitionInfo[]> {
    // A required Resolution is filled (JSM's "Resolve this issue" screen usually requires it; dropping that transition
    // would leave only e.g. "Cancel request" in Done). Any other required field: left out.
    return (await this.c.getTransitions(key))
      .filter((t) => t.requiredFields.every((f) => f === 'resolution' && t.resolutionId !== undefined))
      .map((t) => ({
        id: t.id,
        name: t.name,
        toStatusId: t.toStatusId,
        toStatusCategory: category(t.toStatusCategory),
        ...(t.requiredFields.includes('resolution') ? { fields: { resolution: { id: t.resolutionId } } } : {}),
      }));
  }

  transition(key: string, transitionId: string, fields?: Record<string, unknown>): Promise<void> {
    return this.c.transition(key, transitionId, fields);
  }

  setProperty(key: string, name: string, value: unknown): Promise<void> {
    return this.c.setProperty(key, name, value);
  }

  async statusChanges(key: string): Promise<StatusChange[]> {
    const out: StatusChange[] = [];
    for (const h of await this.c.changelog(key))
      for (const it of h.items)
        if (it.field === 'status' || it.fieldId === 'status') out.push({ atMs: ms(h.created), authorType: accountTypeOf(h.author), fromId: String(it.from ?? ''), toId: String(it.to ?? '') });
    return out;
  }
}
