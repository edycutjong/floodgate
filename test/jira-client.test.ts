import { describe, expect, it } from 'vitest';
import { classify, JiraClient, parseRetryAfter, JiraError, p, renderPath, type HttpResult, type Method, type PathT, type Transport } from '../src/jira/client';

interface Call {
  method: Method;
  path: string;
  body?: unknown;
}

function fake(handler: (c: Call) => HttpResult | Error): { t: Transport; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    t: {
      async request(method: Method, path: PathT, body?: unknown) {
        const c = { method, path: renderPath(path), body };
        calls.push(c);
        const r = handler(c);
        if (r instanceof Error) throw r;
        return r;
      },
    },
  };
}
const ok = (body: unknown, status = 200): HttpResult => ({ status, retryAfterSec: null, body });

describe('classify', () => {
  it.each([
    [200, false, 'OK'],
    [201, true, 'OK'],
    [429, true, 'RETRY'],
    [503, false, 'RETRY'],
    [503, true, 'UNKNOWN'], // a 503 does not prove a write did not commit: only 429 does
    [500, true, 'UNKNOWN'],
    [502, false, 'RETRY'],
    [404, false, 'FATAL'],
    [403, true, 'FATAL'],
  ] as const)('%i write=%s → %s', (status, write, out) => expect(classify(status, write)).toBe(out));
});

describe('paths', () => {
  it('escapes path parameters', () => expect(renderPath(p`/rest/api/3/issue/${'A B/1'}`)).toBe('/rest/api/3/issue/A%20B%2F1'));
});

describe('JiraClient', () => {
  it('getRequest maps JSM fields, null on 404', async () => {
    const { t, calls } = fake((c) =>
      c.path.endsWith('SUP-1')
        ? ok({ issueId: 10001, issueKey: 'SUP-1', requestTypeId: 7, serviceDeskId: 2, reporter: { accountId: 'qm:1' }, createdDate: { epochMillis: 5 } })
        : ok({ errorMessage: 'no' }, 404),
    );
    const j = new JiraClient(t);
    expect(await j.getRequest('SUP-1')).toEqual({ issueId: '10001', issueKey: 'SUP-1', requestTypeId: '7', serviceDeskId: '2', reporterAccountId: 'qm:1', createdMs: 5 });
    expect(await j.getRequest('SUP-2')).toBeNull();
    expect(calls[0]!.path).toBe('/rest/servicedeskapi/request/SUP-1');
  });

  it('searchJql pages with nextPageToken until exhausted', async () => {
    let n = 0;
    const { t, calls } = fake(() => {
      n++;
      return ok({ issues: [{ id: String(n), key: `SUP-${n}`, fields: {} }], ...(n < 3 ? { nextPageToken: `t${n}` } : {}) });
    });
    const keys: string[] = [];
    for await (const i of new JiraClient(t).searchJql('project = SUP', ['summary'])) keys.push(i.key);
    expect(keys).toEqual(['SUP-1', 'SUP-2', 'SUP-3']);
    expect((calls[1]!.body as { nextPageToken: string }).nextPageToken).toBe('t1');
    expect((calls[2]!.body as { nextPageToken: string }).nextPageToken).toBe('t2');
  });

  it('posts a PUBLIC reply on the customer’s own request', async () => {
    const { t, calls } = fake(() => ok({ id: '99', public: true }, 201));
    await new JiraClient(t).addPublicComment('SUP-7', 'We are on it.');
    expect(calls[0]).toEqual({ method: 'POST', path: '/rest/servicedeskapi/request/SUP-7/comment', body: { body: 'We are on it.', public: true } });
  });

  it('links parent (outward) to request (inward)', async () => {
    const { t, calls } = fake(() => ok(null, 201));
    await new JiraClient(t).createIssueLink('Problem/Incident', 'SUP-100', 'SUP-7');
    expect(calls[0]!.body).toEqual({ type: { name: 'Problem/Incident' }, outwardIssue: { key: 'SUP-100' }, inwardIssue: { key: 'SUP-7' } });
  });

  it('creates the parent with an ADF description and labels', async () => {
    const { t, calls } = fake(() => ok({ id: '1', key: 'SUP-100' }, 201));
    await new JiraClient(t).createIssue({ projectId: '10000', issueTypeId: '3', summary: 'S', descriptionText: 'a\nb', labels: ['x'] });
    const f = (calls[0]!.body as { fields: { description: { content: unknown[] }; labels: string[] } }).fields;
    expect(f.description.content).toHaveLength(2);
    expect(f.labels).toEqual(['x']);
  });

  it('reads required transition fields', async () => {
    const { t } = fake(() =>
      ok({ transitions: [{ id: '5', name: 'Resolve', to: { statusCategory: { key: 'done' } }, fields: { resolution: { required: true }, comment: { required: false } } }] }),
    );
    expect(await new JiraClient(t).getTransitions('SUP-1')).toEqual([{ id: '5', name: 'Resolve', toStatusId: '', toStatusCategory: 'done', requiredFields: ['resolution'] }]);
  });

  it('a 5xx on a write is UNKNOWN (re-read before retry), a 429 is RETRY with Retry-After', async () => {
    const j500 = new JiraClient(fake(() => ok({}, 500)).t);
    await expect(j500.addPublicComment('SUP-1', 'x')).rejects.toMatchObject({ outcome: 'UNKNOWN', status: 500 });
    const j429 = new JiraClient(fake(() => ({ status: 429, retryAfterSec: 7, body: {} })).t);
    await expect(j429.transition('SUP-1', '5')).rejects.toMatchObject({ outcome: 'RETRY', retryAfterSec: 7 });
  });

  it('a transport error on a write is UNKNOWN, on a read RETRY', async () => {
    const j = new JiraClient(fake(() => new Error('socket hang up')).t);
    await expect(j.createIssueLink('X', 'A-1', 'A-2')).rejects.toMatchObject({ outcome: 'UNKNOWN' });
    await expect(j.getTransitions('A-1')).rejects.toMatchObject({ outcome: 'RETRY' });
    await expect(j.getTransitions('A-1')).rejects.toBeInstanceOf(JiraError);
  });

  it('myPermissions answers per permission, false when absent', async () => {
    const { t } = fake(() => ok({ permissions: { BROWSE_PROJECTS: { havePermission: true } } }));
    expect(await new JiraClient(t).myPermissions('SUP', ['BROWSE_PROJECTS', 'ADMINISTER_PROJECTS'])).toEqual({ BROWSE_PROJECTS: true, ADMINISTER_PROJECTS: false });
  });

  it('organizations come from the site-specific field', async () => {
    const { t } = fake((c) => (c.path === '/rest/api/3/field' ? ok([{ id: 'customfield_10002', name: 'Organizations' }]) : ok({ fields: { customfield_10002: [{ id: 3 }, { id: 4 }] } })));
    const j = new JiraClient(t);
    const f = await j.findFieldId('Organizations');
    expect(await j.getOrganizationIds('SUP-1', f!)).toEqual(['3', '4']);
  });
});

describe('parseRetryAfter (a2a r03)', () => {
  it('delta-seconds, an HTTP-date, and junk (never NaN)', () => {
    const now = Date.parse('2026-11-14T00:00:00Z');
    expect(parseRetryAfter('30', now)).toBe(30);
    expect(parseRetryAfter('Sat, 14 Nov 2026 00:01:00 GMT', now)).toBe(60);
    expect(parseRetryAfter('soon', now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
    expect(parseRetryAfter('-5', now)).toBeNull();
  });
});

describe('consent and internal notes', () => {
  it('passes Forge\'s asUser consent error through unwrapped (the platform shows "Allow access" only for that error)', async () => {
    const consent = Object.assign(new Error('Authentication Required'), { name: 'NEEDS_AUTHENTICATION_ERR' });
    const { t } = fake(() => consent);
    await expect(new JiraClient(t).myPermissions('SUP', ['BROWSE_PROJECTS'])).rejects.toBe(consent);
    const { t: t2 } = fake(() => new Error('socket hang up'));
    await expect(new JiraClient(t2).myPermissions('SUP', ['BROWSE_PROJECTS'])).rejects.toBeInstanceOf(JiraError);
  });

  it('posts the agent-only note through the platform API with sd.public.comment internal (works on the non-request parent)', async () => {
    const { t, calls } = fake(() => ok({ id: '9' }, 201));
    await new JiraClient(t).addInternalComment('SUP-900', 'Floodgate: resolved.');
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.path).toBe('/rest/api/3/issue/SUP-900/comment');
    const body = calls[0]!.body as { body: { type: string }; properties: unknown };
    expect(body.body.type).toBe('doc');
    expect(body.properties).toEqual([{ key: 'sd.public.comment', value: { internal: true } }]);
  });
});
