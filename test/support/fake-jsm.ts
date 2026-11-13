/** JSM administration (customers, organizations, request types, raise-on-behalf) over the FakeJira, with faults. */
import { JiraError } from '../../src/jira/client';
import type { SeedPort } from '../../src/flow/seeder';
import type { FakeJira } from './fake-jira';

export type JsmOp = 'createCustomer' | 'createOrganization' | 'raiseRequest' | 'addLabels' | 'requestTypes' | 'deleteIssue';
type JsmFault = 'lost' | '5xx' | '429' | '403';

export class FakeJsm implements SeedPort {
  orgs = new Map<string, string>(); // id → name
  orgUsers = new Map<string, Set<string>>();
  deskOrgs = new Set<string>();
  deskCustomers = new Set<string>();
  customers = new Map<string, { accountId: string; displayName: string }>(); // email → account
  types = [
    { id: '1', name: 'Login & SSO', fields: [] as { fieldId: string; required: boolean; validValues: string[]; schemaType: string }[] },
    { id: '2', name: 'Billing', fields: [] },
    { id: '3', name: 'Invoices & PDF export', fields: [] },
    { id: '4', name: 'Integrations', fields: [] },
    { id: '5', name: 'General question', fields: [] },
  ];
  linkTypes = [{ id: '10', name: 'Problem/Incident', inward: 'is caused by', outward: 'causes' }];
  issueTypes = [
    { id: '10050', name: 'Problem', subtask: false },
    { id: '10051', name: 'Service request', subtask: false },
  ];
  /** Raise as the app instead of the customer (a site without create-on-behalf rights). */
  reporterOverride: string | null = null;
  calls: { op: JsmOp; arg: string }[] = [];
  private faults: { op: JsmOp; fault: JsmFault; times: number }[] = [];
  private seq = 0;
  onCreate: ((key: string) => Promise<void>) | null = null;

  constructor(
    readonly jira: FakeJira,
    readonly serviceDeskId = '7',
  ) {}

  inject(op: JsmOp, fault: JsmFault, times = 1) {
    this.faults.push({ op, fault, times });
  }
  private fault(op: JsmOp): JsmFault | null {
    const f = this.faults.find((x) => x.op === op && x.times > 0);
    if (!f) return null;
    f.times--;
    return f.fault;
  }
  private fail(f: JsmFault, path: string): never {
    if (f === '429') throw new JiraError('RETRY', 429, path, 7, null);
    if (f === '403') throw new JiraError('FATAL', 403, path, null, null);
    throw new JiraError('UNKNOWN', 502, path, null, null);
  }
  /** Runs `apply`, honouring a fault: 'lost' applies and then loses the response. */
  private async op<T>(op: JsmOp, arg: string, path: string, apply: () => T): Promise<T> {
    this.calls.push({ op, arg });
    const f = this.fault(op);
    if (f && f !== 'lost') this.fail(f, path);
    const r = apply();
    if (f === 'lost') this.fail('5xx', path);
    return r;
  }

  async serviceDeskIdForProject(projectId: string) {
    return projectId === this.jira.projectId ? this.serviceDeskId : null;
  }
  async requestTypes(_sd: string) {
    return this.op('requestTypes', '', '/requesttype', () => this.types.map((t) => ({ id: t.id, name: t.name })));
  }
  async requestTypeFields(_sd: string, rt: string) {
    const t = this.types.find((x) => x.id === rt)!;
    return [
      { fieldId: 'summary', required: true, validValues: [], schemaType: 'string' },
      { fieldId: 'description', required: false, validValues: [], schemaType: 'string' },
      ...t.fields,
    ];
  }
  async listIssueTypes(_projectId: string) {
    return this.issueTypes;
  }
  async listLinkTypes() {
    return this.linkTypes;
  }
  async listOrganizations() {
    return [...this.orgs.entries()].map(([id, name]) => ({ id, name }));
  }
  async createOrganization(name: string) {
    return this.op('createOrganization', name, '/organization', () => {
      const id = String(500 + ++this.seq);
      this.orgs.set(id, name);
      return id;
    });
  }
  async addOrganizationToServiceDesk(_sd: string, orgId: string) {
    this.deskOrgs.add(orgId);
  }
  async deleteOrganization(orgId: string) {
    this.orgs.delete(orgId);
    this.deskOrgs.delete(orgId);
  }
  async createCustomer(email: string, displayName: string) {
    return this.op('createCustomer', email, '/customer', () => {
      const hit = this.customers.get(email);
      if (hit) return hit.accountId;
      const accountId = `acct-${email}`;
      this.customers.set(email, { accountId, displayName });
      return accountId;
    });
  }
  async addUsersToOrganization(orgId: string, ids: readonly string[]) {
    const s = this.orgUsers.get(orgId) ?? new Set();
    ids.forEach((i) => s.add(i));
    this.orgUsers.set(orgId, s);
  }
  async addCustomersToServiceDesk(_sd: string, ids: readonly string[]) {
    ids.forEach((i) => this.deskCustomers.add(i));
  }
  orgOf(accountId: string): { id: string; name: string }[] {
    for (const [id, users] of this.orgUsers) if (users.has(accountId)) return [{ id, name: this.orgs.get(id) ?? '' }];
    return [];
  }
  async raiseRequest(input: { serviceDeskId: string; requestTypeId: string; values: Record<string, unknown>; onBehalfOf: string }) {
    const key = await this.op('raiseRequest', String(input.values.summary), '/request', () => {
      if (!this.deskCustomers.has(input.onBehalfOf)) throw new JiraError('FATAL', 400, '/request', null, null);
      const t = this.types.find((x) => x.id === input.requestTypeId)!;
      for (const f of t.fields) if (f.required && input.values[f.fieldId] === undefined) throw new JiraError('FATAL', 400, '/request', null, null);
      const key = `${this.jira.projectKey}-${2000 + ++this.seq}`;
      const acct = this.reporterOverride ?? input.onBehalfOf;
      this.jira.addRequest({
        key,
        id: `id-${key}`,
        summary: String(input.values.summary),
        description: String(input.values.description ?? ''),
        serviceKey: input.requestTypeId,
        labels: Array.isArray(input.values.labels) ? (input.values.labels as string[]) : [],
        orgs: this.orgOf(acct),
        reporter: { accountId: acct, displayName: acct, accountType: this.reporterOverride ? 'app' : 'customer' },
      });
      return key;
    });
    if (this.onCreate) await this.onCreate(key);
    return key;
  }
  async addLabels(key: string, labels: readonly string[]) {
    return this.op('addLabels', key, '/issue', () => {
      const s = this.jira.issues.get(key)!.snap;
      for (const l of labels) if (!s.labels.includes(l)) s.labels.push(l);
    });
  }
  async deleteIssue(key: string) {
    return this.op('deleteIssue', key, '/issue', () => void this.jira.issues.delete(key));
  }
}
