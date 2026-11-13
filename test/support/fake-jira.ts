/**
 * In-memory Jira/JSM behind the JiraPort, with failure injection:
 *   '429'   → rejected before applying (RETRY, Retry-After)
 *   '5xx'   → UNKNOWN, nothing written
 *   'lost'  → written, then the response is lost (UNKNOWN)
 *   'late'  → UNKNOWN now; the write commits `lateMs` later (seen by reads after that time)
 *   'fatal' → 400 (FATAL)
 *   'readfail' → reads fail with 502 (RETRY)
 */
import { JiraError } from '../../src/jira/client';
import type { CommentInfo, IssueSnapshot, JiraPort, StatusChange, TransitionInfo } from '../../src/flow/ports';
import type { StatusCategory } from '../../src/core/types';

export type Op = 'getIssue' | 'findByLabel' | 'createIssue' | 'createLink' | 'listComments' | 'postPublicComment' | 'postInternalComment' | 'getTransitions' | 'transition' | 'setProperty' | 'statusChanges';
export type Fault = '429' | '5xx' | 'lost' | 'late' | 'fatal' | 'readfail';

export interface Clock {
  now: number;
}

interface FakeIssue {
  snap: IssueSnapshot;
  comments: CommentInfo[];
  changes: StatusChange[];
  props: Record<string, unknown>;
}

export const STATUSES: Record<string, { name: string; cat: StatusCategory }> = {
  '1': { name: 'Waiting for support', cat: 'new' },
  '2': { name: 'Waiting on incident', cat: 'indeterminate' },
  '3': { name: 'In progress', cat: 'indeterminate' },
  '4': { name: 'Resolved', cat: 'done' },
};
const WORKFLOW: TransitionInfo[] = [
  { id: '11', name: 'Wait on incident', toStatusId: '2', toStatusCategory: 'indeterminate' },
  { id: '21', name: 'Start progress', toStatusId: '3', toStatusCategory: 'indeterminate' },
  { id: '31', name: 'Resolve', toStatusId: '4', toStatusCategory: 'done' },
  { id: '41', name: 'Reopen', toStatusId: '1', toStatusCategory: 'new' },
];

export class FakeJira implements JiraPort {
  issues = new Map<string, FakeIssue>();
  writes: { op: Op; key: string; text?: string; at: number }[] = [];
  calls: { op: Op; key: string }[] = [];
  private faults: { op: Op; key?: string; fault: Fault; retryAfterSec?: number; lateMs?: number }[] = [];
  private pending: { at: number; apply: () => void }[] = [];
  private seq = 900;
  private commentSeq = 1;
  labelIndexLagMs = 0;
  /** Advance the clock on every call (time-budget tests). */
  tickMs = 0;
  /** Throw a non-Jira error right after the n-th successful write commits (a killed worker). */
  crashAfterWrites: number | null = null;

  constructor(
    readonly clock: Clock,
    readonly projectId = '10000',
    readonly projectKey = 'SUP',
  ) {}

  addRequest(over: Partial<IssueSnapshot> & { key: string }): IssueSnapshot {
    const snap: IssueSnapshot = {
      projectId: this.projectId,
      summary: '',
      description: '',
      statusId: '1',
      statusCategory: 'new',
      serviceKey: 'login',
      labels: [],
      links: [],
      updatedMs: this.clock.now,
      createdMs: this.clock.now,
      orgs: [],
      reporter: { accountId: `cust-${over.key}`, displayName: `Customer ${over.key}`, accountType: 'customer' },
      ...over,
    };
    this.issues.set(snap.key, { snap, comments: [], changes: [], props: {} });
    return snap;
  }

  inject(op: Op, fault: Fault, opts: { key?: string; retryAfterSec?: number; lateMs?: number; times?: number } = {}) {
    for (let i = 0; i < (opts.times ?? 1); i++) this.faults.push({ op, key: opts.key, fault, retryAfterSec: opts.retryAfterSec, lateMs: opts.lateMs });
  }

  /** Apply late commits whose time has come. */
  private settle() {
    this.clock.now += this.tickMs;
    const due = this.pending.filter((p) => p.at <= this.clock.now);
    this.pending = this.pending.filter((p) => p.at > this.clock.now);
    for (const p of due) p.apply();
  }

  private fault(op: Op, key: string): { fault: Fault; retryAfterSec?: number; lateMs?: number } | null {
    const i = this.faults.findIndex((f) => f.op === op && (f.key === undefined || f.key === key));
    if (i < 0) return null;
    return this.faults.splice(i, 1)[0]!;
  }

  /** Runs a write under fault injection. */
  private write(op: Op, key: string, apply: () => void, text?: string): void {
    this.settle();
    this.calls.push({ op, key });
    const f = this.fault(op, key);
    const record = () => {
      apply();
      this.writes.push({ op, key, text, at: this.clock.now });
    };
    const crashCheck = () => {
      if (this.crashAfterWrites !== null && this.writes.length >= this.crashAfterWrites) {
        this.crashAfterWrites = null;
        throw new Error('worker killed');
      }
    };
    if (!f) {
      record();
      return crashCheck();
    }
    switch (f.fault) {
      case '429':
        throw new JiraError('RETRY', 429, op, f.retryAfterSec ?? 10, null);
      case '5xx':
        throw new JiraError('UNKNOWN', 502, op, null, null);
      case 'lost':
        record();
        throw new JiraError('UNKNOWN', 0, op, null, 'socket hang up');
      case 'late':
        this.pending.push({ at: this.clock.now + (f.lateMs ?? 60_000), apply: record });
        throw new JiraError('UNKNOWN', 0, op, null, 'timeout');
      case 'fatal':
        throw new JiraError('FATAL', 400, op, null, null);
      default:
        return record();
    }
  }

  private read<T>(op: Op, key: string, fn: () => T): T {
    this.settle();
    this.calls.push({ op, key });
    const f = this.fault(op, key);
    if (f?.fault === '429') throw new JiraError('RETRY', 429, op, f.retryAfterSec ?? 10, null);
    if (f?.fault === 'readfail' || f?.fault === '5xx') throw new JiraError('RETRY', 502, op, null, null);
    if (f?.fault === 'fatal') throw new JiraError('FATAL', 404, op, null, null);
    return fn();
  }

  private must(key: string): FakeIssue {
    const i = this.issues.get(key);
    if (!i) throw new JiraError('FATAL', 404, key, null, null);
    return i;
  }

  async getIssue(key: string) {
    return this.read('getIssue', key, () => structuredClone(this.must(key).snap));
  }
  async getIssues(keys: readonly string[]) {
    return this.read('getIssue', keys.join(','), () => keys.filter((k) => this.issues.has(k)).map((k) => structuredClone(this.issues.get(k)!.snap)));
  }
  async searchIssues(projectId: string, sinceMs: number) {
    return this.read('getIssue', 'search', () =>
      [...this.issues.values()].filter((i) => i.snap.projectId === projectId && i.snap.createdMs >= sinceMs).map((i) => structuredClone(i.snap)),
    );
  }
  async findByLabel(projectId: string, label: string) {
    return this.read('findByLabel', label, () =>
      [...this.issues.values()]
        .filter((i) => i.snap.projectId === projectId && i.snap.labels.includes(label) && i.snap.createdMs <= this.clock.now - this.labelIndexLagMs)
        .map((i) => i.snap.key),
    );
  }
  async createIssue(input: { projectId: string; issueTypeId: string; summary: string; description: string; labels: string[] }) {
    const key = `${this.projectKey}-${++this.seq}`;
    this.write('createIssue', key, () => {
      this.addRequest({ key, projectId: input.projectId, summary: input.summary, description: input.description, labels: input.labels, serviceKey: null, reporter: { accountId: 'app', displayName: 'Floodgate', accountType: 'app' } });
    });
    return key;
  }
  async createLink(typeName: string, parentKey: string, childKey: string) {
    this.write('createLink', childKey, () => {
      const parent = this.must(parentKey);
      const child = this.must(childKey);
      child.snap.links.push({ typeName, otherKey: parentKey, direction: 'inward' });
      parent.snap.links.push({ typeName, otherKey: childKey, direction: 'outward' });
      child.snap.updatedMs = this.clock.now;
    });
  }
  async listComments(key: string) {
    return this.read('listComments', key, () => structuredClone(this.must(key).comments));
  }
  private comment(key: string, text: string, isPublic: boolean, op: Op): string {
    const id = String(this.commentSeq++);
    this.write(
      op,
      key,
      () => {
        const i = this.must(key);
        i.comments.push({ id, text, createdMs: this.clock.now, authorId: 'app', authorType: 'app', public: isPublic });
        i.snap.updatedMs = this.clock.now;
      },
      text,
    );
    return id;
  }
  async postPublicComment(key: string, text: string) {
    return this.comment(key, text, true, 'postPublicComment');
  }
  async postInternalComment(key: string, text: string) {
    return this.comment(key, text, false, 'postInternalComment');
  }
  async getTransitions(key: string) {
    return this.read('getTransitions', key, () => WORKFLOW.filter((t) => t.toStatusId !== this.must(key).snap.statusId));
  }
  async transition(key: string, transitionId: string) {
    this.write('transition', key, () => this.applyStatus(key, WORKFLOW.find((t) => t.id === transitionId)!.toStatusId, 'app'));
  }
  async setProperty(key: string, name: string, value: unknown) {
    this.write('setProperty', key, () => {
      this.must(key).props[name] = value;
    });
  }
  async statusChanges(key: string) {
    return this.read('statusChanges', key, () => structuredClone(this.must(key).changes));
  }

  // ------------------------------------------------------------ scenario helpers (not part of the port)
  applyStatus(key: string, toId: string, by: StatusChange['authorType'] = 'atlassian') {
    const i = this.must(key);
    i.changes.push({ atMs: this.clock.now, authorType: by, fromId: i.snap.statusId, toId });
    i.snap.statusId = toId;
    i.snap.statusCategory = STATUSES[toId]!.cat;
    i.snap.updatedMs = this.clock.now;
  }
  addComment(key: string, text: string, authorType: CommentInfo['authorType'], isPublic = true) {
    const i = this.must(key);
    i.comments.push({ id: String(this.commentSeq++), text, createdMs: this.clock.now, authorId: authorType, authorType, public: isPublic });
    i.snap.updatedMs = this.clock.now;
  }
  publicReplies(key: string): CommentInfo[] {
    return this.must(key).comments.filter((c) => c.public && c.authorType === 'app');
  }
  writesTo(key: string): Op[] {
    return this.writes.filter((w) => w.key === key).map((w) => w.op);
  }
}
