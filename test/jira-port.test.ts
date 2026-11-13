/** RestJiraPort: REST shapes → the flow's snapshots, against a scripted transport (no network). */
import { describe, expect, it } from 'vitest';
import { JiraClient, renderPath, type HttpResult, type Method, type PathT } from '../src/jira/client';
import { adfText, jqlString, ORGANIZATIONS_SCHEMA, REQUEST_TYPE_SCHEMA, RestJiraPort } from '../src/jira/port';

interface Call {
  method: Method;
  path: string;
  body?: unknown;
}
const ok = (body: unknown): HttpResult => ({ status: 200, retryAfterSec: null, body });

function port(handler: (c: Call) => HttpResult, now = 1_000_000_000_000) {
  const calls: Call[] = [];
  const client = new JiraClient({
    async request(method: Method, path: PathT, body?: unknown) {
      const c = { method, path: renderPath(path), body };
      calls.push(c);
      return handler(c);
    },
  });
  return { jira: new RestJiraPort(client, () => now), calls };
}

const FIELDS = [
  { id: 'summary', name: 'Summary' },
  { id: 'customfield_10010', name: 'Request Type', schema: { custom: REQUEST_TYPE_SCHEMA } },
  { id: 'customfield_10002', name: 'Organizations', schema: { custom: ORGANIZATIONS_SCHEMA } },
];
const doc = (...lines: string[]) => ({ type: 'doc', version: 1, content: lines.map((l) => ({ type: 'paragraph', content: [{ type: 'text', text: l }] })) });

const RAW = {
  id: '1',
  key: 'SUP-7',
  fields: {
    summary: 'Cannot sign in',
    description: doc('SSO loop', 'error AUTH-502'),
    status: { id: '10001', statusCategory: { key: 'new' } },
    labels: [],
    issuelinks: [{ type: { name: 'Problem/Incident' }, outwardIssue: { key: 'SUP-1' } }],
    updated: '2026-11-14T10:00:00.000+0000',
    created: '2026-11-14T09:59:00.000+0000',
    project: { id: '10000' },
    reporter: { accountId: 'c-1', displayName: 'Ana', accountType: 'customer' },
    customfield_10010: { requestType: { id: '12' } },
    customfield_10002: [{ id: 3, name: 'Acme' }],
  },
};

describe('RestJiraPort', () => {
  it('maps an issue: request type and orgs from schema-found fields, ADF to text, links by the documented issue view', async () => {
    const raw = { ...RAW, fields: { ...RAW.fields, issuelinks: [{ type: { name: 'Problem/Incident' }, inwardIssue: { key: 'SUP-1' } }, { type: { name: 'Problem/Incident' }, outwardIssue: { key: 'SUP-9' } }] } };
    const { jira, calls } = port((c) => (c.path === '/rest/api/3/field' ? ok(FIELDS) : ok(c.path.startsWith('/rest/api/3/issue/') ? raw : { issues: [raw] })));
    const s = await jira.getIssue('SUP-7');
    expect(s).toMatchObject({
      key: 'SUP-7',
      projectId: '10000',
      description: 'SSO loop\nerror AUTH-502',
      statusId: '10001',
      statusCategory: 'new',
      serviceKey: '12',
      orgs: [{ id: '3', name: 'Acme' }],
      reporter: { accountId: 'c-1', accountType: 'customer' },
      // `inwardIssue` = this issue reads "is caused by" SUP-1; `outwardIssue` = this issue "causes" SUP-9.
      links: [
        { typeName: 'Problem/Incident', otherKey: 'SUP-1', direction: 'inward' },
        { typeName: 'Problem/Incident', otherKey: 'SUP-9', direction: 'outward' },
      ],
      createdMs: Date.parse('2026-11-14T09:59:00.000Z'),
    });
    // One issue is a direct (consistent) read, never search: the executor re-reads its own writes.
    const get = calls.find((c) => c.path.startsWith('/rest/api/3/issue/SUP-7?fields='))!;
    expect(get.method).toBe('GET');
    expect(get.path).toContain('customfield_10010');
    expect(get.path).toContain('customfield_10002');
    expect(calls.some((c) => c.path === '/rest/api/3/search/jql')).toBe(false);
    // the field list is read once per port
    await jira.getIssue('SUP-7');
    expect(calls.filter((c) => c.path === '/rest/api/3/field')).toHaveLength(1);
  });

  it('an internal issue has no request type (serviceKey null); a missing key is a 404 JiraError, not a crash', async () => {
    const internal = { ...RAW, fields: { ...RAW.fields, customfield_10010: null } };
    const { jira } = port((c) => (c.path === '/rest/api/3/field' ? ok(FIELDS) : c.path.startsWith('/rest/api/3/issue/SUP-7') ? ok(internal) : { status: 404, retryAfterSec: null, body: {} }));
    expect((await jira.getIssue('SUP-7')).serviceKey).toBeNull();
    await expect(jira.getIssue('SUP-8')).rejects.toMatchObject({ status: 404, outcome: 'FATAL' });
  });

  it('getIssues drops anything that is not an issue key before it reaches JQL, and chunks by 50', async () => {
    const { jira, calls } = port((c) => (c.path === '/rest/api/3/field' ? ok(FIELDS) : ok({ issues: [] })));
    const keys = Array.from({ length: 120 }, (_, i) => `SUP-${i + 1}`);
    await jira.getIssues([...keys, 'SUP-1) OR project = X', 'x']);
    const jqls = calls.filter((c) => c.path === '/rest/api/3/search/jql').map((c) => (c.body as { jql: string }).jql);
    expect(jqls).toHaveLength(3);
    expect(jqls.join(' ')).not.toContain('OR project');
  });

  it('searchIssues uses a zone-free relative bound and applies the exact bound itself', async () => {
    const now = Date.parse('2026-11-14T10:30:00Z');
    const early = { ...RAW, key: 'SUP-6', fields: { ...RAW.fields, created: '2026-11-14T09:00:00.000+0000' } };
    const { jira, calls } = port((c) => (c.path === '/rest/api/3/field' ? ok(FIELDS) : ok({ issues: [early, RAW] })), now);
    const rows = await jira.searchIssues('10000', Date.parse('2026-11-14T09:30:00Z'));
    expect(rows.map((r) => r.key)).toEqual(['SUP-7']);
    expect((calls.at(-1)!.body as { jql: string }).jql).toBe('project = 10000 AND created >= "-61m" ORDER BY created ASC');
  });

  it('comments: platform API with author type and jsdPublic, paged; status changes from the changelog', async () => {
    const { jira } = port((c) => {
      if (c.path.includes('/comment?startAt=0'))
        return ok({ comments: [{ id: 1, body: doc('hi'), created: '2026-11-14T10:00:00.000+0000', author: { accountId: 'app-1', accountType: 'app' }, jsdPublic: true }], total: 2, maxResults: 1 });
      if (c.path.includes('/comment?startAt=1'))
        return ok({ comments: [{ id: 2, body: doc('note'), created: '2026-11-14T10:01:00.000+0000', author: { accountId: 'a-1', accountType: 'atlassian' }, jsdPublic: false }], total: 2, maxResults: 1 });
      if (c.path.includes('/changelog'))
        return ok({ values: [{ created: '2026-11-14T10:02:00.000+0000', author: { accountType: 'atlassian' }, items: [{ field: 'status', from: '1', to: '3' }, { field: 'labels', from: null, to: 'x' }] }], isLast: true });
      throw new Error(c.path);
    });
    expect(await jira.listComments('SUP-7')).toEqual([
      { id: '1', text: 'hi', createdMs: Date.parse('2026-11-14T10:00:00Z'), authorId: 'app-1', authorType: 'app', public: true },
      { id: '2', text: 'note', createdMs: Date.parse('2026-11-14T10:01:00Z'), authorId: 'a-1', authorType: 'atlassian', public: false },
    ]);
    expect(await jira.statusChanges('SUP-7')).toEqual([{ atMs: Date.parse('2026-11-14T10:02:00Z'), authorType: 'atlassian', fromId: '1', toId: '3' }]);
  });

  it('a required Resolution is filled (Done first); any other required field drops the transition; the parent is the outward side of the link', async () => {
    const { jira, calls } = port((c) => {
      if (c.path.includes('/transitions?'))
        return ok({
          transitions: [
            { id: '5', name: 'Resolve', to: { id: '4', statusCategory: { key: 'done' } }, fields: { resolution: { required: true, allowedValues: [{ id: '10001', name: "Won't do" }, { id: '10000', name: 'Done' }] } } },
            { id: '9', name: 'Resolve (refusals only)', to: { id: '4', statusCategory: { key: 'done' } }, fields: { resolution: { required: true, allowedValues: [{ id: '10001', name: "Won't do" }] } } },
            { id: '6', name: 'Close', to: { id: '5', statusCategory: { key: 'done' } } },
            { id: '7', name: 'Escalate', to: { id: '3', statusCategory: { key: 'indeterminate' } }, fields: { customfield_1: { required: true } } },
            { id: '8', name: 'Resolve (no values)', to: { id: '4', statusCategory: { key: 'done' } }, fields: { resolution: { required: true } } },
          ],
        });
      return ok({});
    });
    expect(await jira.getTransitions('SUP-7')).toEqual([
      { id: '5', name: 'Resolve', toStatusId: '4', toStatusCategory: 'done', fields: { resolution: { id: '10000' } } },
      { id: '6', name: 'Close', toStatusId: '5', toStatusCategory: 'done' },
    ]);
    await jira.transition('SUP-7', '5', { resolution: { id: '10000' } });
    expect(calls.at(-1)!.body).toEqual({ transition: { id: '5' }, fields: { resolution: { id: '10000' } } });
    await jira.createLink('Problem/Incident', 'SUP-1', 'SUP-7');
    expect(calls.at(-1)!.body).toEqual({ type: { name: 'Problem/Incident' }, outwardIssue: { key: 'SUP-1' }, inwardIssue: { key: 'SUP-7' } });
  });

  it('labels are quoted JQL literals', () => {
    expect(jqlString('floodgate-storm-ab"c\\')).toBe('"floodgate-storm-ab\\"c\\\\"');
    expect(adfText('plain')).toBe('plain');
    expect(adfText({ type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }] }] }] })).toBe('a');
  });

  it('a batch read survives a key Jira no longer knows: a 400 on the chunk falls back to direct reads, a 404 drops that key', async () => {
    const { jira } = port((c) => {
      if (c.path === '/rest/api/3/field') return ok(FIELDS);
      if (c.path.startsWith('/rest/api/3/search/jql')) return { status: 400, retryAfterSec: null, body: { errorMessages: ["An issue with key 'SUP-9' does not exist"] } };
      if (c.path.startsWith('/rest/api/3/issue/SUP-9')) return { status: 404, retryAfterSec: null, body: {} };
      if (c.path.startsWith('/rest/api/3/issue/SUP-8')) return ok({ id: '8', key: 'SUP-8', fields: { summary: 'x', created: '2026-12-01T10:00:00.000+0000', status: { id: '1', statusCategory: { key: 'new' } }, labels: [], issuelinks: [] } });
      return ok({});
    });
    expect((await jira.getIssues(['SUP-8', 'SUP-9'])).map((i) => i.key)).toEqual(['SUP-8']);
  });
});

