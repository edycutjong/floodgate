/**
 * In-memory Store: same contract as SqlStore (both run test/store-contract.test.ts). Used by the unit tests and the
 * end-to-end decoy-storm run; never by the Forge runtime.
 */
import { compareKeys } from '../core/scorer';
import {
  TERMINAL_ITEM,
  type ArrivalRow,
  type AuditEvent,
  type Item,
  type Job,
  type JobStatus,
  type PreviewSnapshot,
  type ItemStep,
  type ProjectConfig,
  type RefusalRow,
  type Suggestion,
  type SeedItem,
  type SeedProgress,
  type Storm,
  type Store,
} from './types';

const clone = <T>(x: T): T => structuredClone(x);

export class MemoryStore implements Store {
  configs = new Map<string, ProjectConfig>();
  seen = new Map<string, ArrivalRow>();
  buckets = new Map<string, number>();
  storms = new Map<string, Storm>();
  previews = new Map<string, PreviewSnapshot>();
  jobs = new Map<string, Job>();
  itemRows = new Map<string, Item>();
  claims = new Map<string, string>();
  variantRows = new Map<string, Record<string, string>>();
  refusalRows = new Map<string, RefusalRow>();
  suggestionRows = new Map<string, Suggestion[]>();
  auditRows: AuditEvent[] = [];
  seedRows = new Map<string, SeedProgress>();
  seedItemRows = new Map<string, SeedItem>();

  async getConfig(projectId: string) {
    const c = this.configs.get(projectId);
    return c ? clone(c) : null;
  }
  async upsertConfig(c: ProjectConfig) {
    this.configs.set(c.projectId, clone(c));
  }
  async claimReconcile(projectId: string, nowMs: number, holdMs: number) {
    const c = this.configs.get(projectId);
    if (!c) return false;
    if (c.reconcileInflightUntil !== null && c.reconcileInflightUntil >= nowMs) return false;
    c.reconcileInflightUntil = nowMs + holdMs;
    return true;
  }

  async recordArrival(a: ArrivalRow, _nowMs?: number) {
    if (this.seen.has(a.issueId)) return false;
    this.seen.set(a.issueId, clone(a));
    const k = `${a.projectId}|${a.serviceKey}|${Math.floor(a.createdMs / 60_000) * 60_000}`;
    this.buckets.set(k, (this.buckets.get(k) ?? 0) + 1);
    return true;
  }
  async arrivals(projectId: string, serviceKey: string, fromMs: number, toMs: number) {
    return [...this.seen.values()]
      .filter((a) => a.projectId === projectId && a.serviceKey === serviceKey && a.createdMs >= fromMs && a.createdMs <= toMs)
      .map((a) => a.createdMs)
      .sort((x, y) => x - y);
  }
  async velocities(projectId: string, fromMs: number, toMs: number) {
    const out: Record<string, number> = {};
    for (const a of this.seen.values())
      if (a.projectId === projectId && a.createdMs > fromMs && a.createdMs <= toMs) out[a.serviceKey] = (out[a.serviceKey] ?? 0) + 1;
    return out;
  }
  async ledger(projectId: string, fromMs: number) {
    return [...this.seen.values()].filter((a) => a.projectId === projectId && a.createdMs >= fromMs).map(clone);
  }
  async rebuildBuckets(projectId: string, fromMs: number) {
    const fromMinute = Math.floor(fromMs / 60_000) * 60_000;
    for (const k of [...this.buckets.keys()]) {
      const [p, , m] = k.split('|');
      if (p === projectId && Number(m) >= fromMinute) this.buckets.delete(k);
    }
    let n = 0;
    for (const a of this.seen.values()) {
      if (a.projectId !== projectId || a.createdMs < fromMinute) continue;
      const k = `${a.projectId}|${a.serviceKey}|${Math.floor(a.createdMs / 60_000) * 60_000}`;
      if (!this.buckets.has(k)) n++;
      this.buckets.set(k, (this.buckets.get(k) ?? 0) + 1);
    }
    return n;
  }

  async insertStorm(s: Storm) {
    if (this.storms.has(s.stormId)) return false;
    if (s.activeKey && [...this.storms.values()].some((x) => x.activeKey === s.activeKey)) return false;
    this.storms.set(s.stormId, clone(s));
    return true;
  }
  async getStorm(id: string) {
    const s = this.storms.get(id);
    return s ? clone(s) : null;
  }
  async activeStorm(projectId: string, serviceKey: string) {
    const s = [...this.storms.values()].find((x) => x.activeKey === `${projectId}:${serviceKey}`);
    return s ? clone(s) : null;
  }
  async listStorms(projectId: string, limit: number) {
    return [...this.storms.values()]
      .filter((s) => s.projectId === projectId)
      .sort((a, b) => b.detectedMs - a.detectedMs)
      .slice(0, limit)
      .map(clone);
  }
  async stormByParent(parentKey: string) {
    const s = [...this.storms.values()].find((x) => x.parentKey === parentKey);
    return s ? clone(s) : null;
  }
  async updateStorm(id: string, patch: Partial<Storm>) {
    const s = this.storms.get(id);
    if (!s) return;
    if (patch.activeKey && [...this.storms.values()].some((x) => x !== s && x.activeKey === patch.activeKey))
      throw new Error('duplicate active_key');
    Object.assign(s, clone(patch));
  }
  async acquireLease(stormId: string, jobId: string, owner: string, nowMs: number, ttlMs: number) {
    const s = this.storms.get(stormId);
    if (!s) return false;
    if (s.writerOwner !== null && (s.writerUntilMs ?? 0) >= nowMs) return false;
    Object.assign(s, { writerJob: jobId, writerOwner: owner, writerUntilMs: nowMs + ttlMs });
    return true;
  }
  async renewLease(stormId: string, owner: string, nowMs: number, ttlMs: number) {
    const s = this.storms.get(stormId);
    if (!s || s.writerOwner !== owner) return false;
    s.writerUntilMs = nowMs + ttlMs;
    return true;
  }
  async releaseLease(stormId: string, owner: string) {
    const s = this.storms.get(stormId);
    if (s && s.writerOwner === owner) Object.assign(s, { writerJob: null, writerOwner: null, writerUntilMs: null });
  }

  async savePreview(p: PreviewSnapshot) {
    this.previews.set(p.previewId, clone(p));
  }
  async getPreview(id: string) {
    const p = this.previews.get(id);
    return p ? clone(p) : null;
  }
  async latestPreview(stormId: string) {
    const ps = [...this.previews.values()].filter((p) => p.stormId === stormId).sort((a, b) => b.createdMs - a.createdMs);
    return ps[0] ? clone(ps[0]) : null;
  }

  async insertJob(j: Job) {
    for (const x of this.jobs.values()) {
      if (x.jobId === j.jobId) return false;
      if (x.stormId === j.stormId && x.kind === j.kind && x.fingerprint === j.fingerprint) return false;
      if (j.cascadeGuard && x.cascadeGuard === j.cascadeGuard) return false;
    }
    this.jobs.set(j.jobId, clone(j));
    return true;
  }
  async getJob(id: string) {
    const j = this.jobs.get(id);
    return j ? clone(j) : null;
  }
  async jobsForStorm(stormId: string) {
    return [...this.jobs.values()]
      .filter((j) => j.stormId === stormId)
      .sort((a, b) => (a.approvedMs ?? Infinity) - (b.approvedMs ?? Infinity) || a.jobId.localeCompare(b.jobId))
      .map(clone);
  }
  async updateJob(id: string, patch: Partial<Job>, whereStatus?: readonly JobStatus[]) {
    const j = this.jobs.get(id);
    if (!j || (whereStatus && !whereStatus.includes(j.status))) return false;
    Object.assign(j, clone(patch));
    return true;
  }
  async staleApprovals(beforeMs: number) {
    return [...this.jobs.values()]
      .filter((j) => j.kind === 'FOLD' && j.status === 'PROPOSED' && j.proposedBy === 'ui' && j.heartbeatMs !== null && j.heartbeatMs < beforeMs)
      .map(clone);
  }
  async unclaimJob(jobId: string) {
    for (const [k, v] of this.claims) if (v === jobId) this.claims.delete(k);
  }
  async orphanClaimJobs() {
    const ids = new Set(this.claims.values());
    return [...ids].filter((id) => {
      const j = this.jobs.get(id);
      return j !== undefined && j.approvedBy === null && (j.status === 'SUPERSEDED' || j.status === 'DISMISSED');
    });
  }
  async liveJobs() {
    return [...this.jobs.values()].filter((j) => ['APPROVED', 'RUNNING', 'PAUSED'].includes(j.status)).map(clone);
  }

  private ik(jobId: string, key: string) {
    return `${jobId}|${key}`;
  }
  async insertItems(items: Item[]) {
    for (const i of items) if (!this.itemRows.has(this.ik(i.jobId, i.issueKey))) this.itemRows.set(this.ik(i.jobId, i.issueKey), clone(i));
  }
  async items(jobId: string) {
    return [...this.itemRows.values()]
      .filter((i) => i.jobId === jobId)
      .sort((a, b) => compareKeys(a.issueKey, b.issueKey))
      .map(clone);
  }
  async nextItem(jobId: string, excludeKeys: readonly string[] = []) {
    const x = (await this.items(jobId)).find((i) => !TERMINAL_ITEM.includes(i.step) && !excludeKeys.includes(i.issueKey));
    return x ?? null;
  }
  async updateItem(jobId: string, key: string, patch: Partial<Item>) {
    const i = this.itemRows.get(this.ik(jobId, key));
    if (i) Object.assign(i, clone(patch));
  }
  async updateItemIf(jobId: string, key: string, patch: Partial<Item>, whereSteps: readonly ItemStep[]) {
    const i = this.itemRows.get(this.ik(jobId, key));
    if (!i || !whereSteps.includes(i.step)) return false;
    Object.assign(i, clone(patch));
    return true;
  }

  async claim(jobId: string, keys: readonly string[]) {
    const won: string[] = [];
    for (const k of keys) {
      const owner = this.claims.get(k);
      if (owner === undefined) this.claims.set(k, jobId);
      if (this.claims.get(k) === jobId) won.push(k);
    }
    return won;
  }
  async unclaim(jobId: string, keys: readonly string[]) {
    for (const k of keys) if (this.claims.get(k) === jobId) this.claims.delete(k);
  }
  async claimedBy(keys: readonly string[]) {
    const out: Record<string, string> = {};
    for (const k of keys) {
      const j = this.claims.get(k);
      if (j) out[k] = j;
    }
    return out;
  }

  async saveVariants(jobId: string, v: Record<string, string>) {
    this.variantRows.set(jobId, { ...v });
  }
  async variants(jobId: string) {
    return { ...(this.variantRows.get(jobId) ?? {}) };
  }

  async saveSuggestions(jobId: string, rows: readonly { issueKey: string; reason: string }[]) {
    const seen = new Set<string>();
    const prior = new Map((this.suggestionRows.get(jobId) ?? []).map((x) => [x.issueKey, x]));
    this.suggestionRows.set(
      jobId,
      rows
        .filter((r) => !seen.has(r.issueKey) && seen.add(r.issueKey))
        .map((r) => ({ jobId, issueKey: r.issueKey, reason: r.reason, state: prior.get(r.issueKey)?.state ?? ('PENDING' as const), decidedBy: prior.get(r.issueKey)?.decidedBy ?? null })),
    );
  }
  async suggestions(jobId: string) {
    return clone((this.suggestionRows.get(jobId) ?? []).slice().sort((a, b) => compareKeys(a.issueKey, b.issueKey)));
  }
  async decideSuggestion(jobId: string, issueKey: string, state: 'ACCEPTED' | 'KEPT', accountId: string) {
    const r = (this.suggestionRows.get(jobId) ?? []).find((x) => x.issueKey === issueKey);
    if (!r) return false;
    r.state = state;
    r.decidedBy = accountId;
    return true;
  }

  async saveRefusals(rows: RefusalRow[]) {
    for (const r of rows) this.refusalRows.set(`${r.stormId}|${r.issueKey}`, clone(r));
  }
  async refusal(issueKey: string) {
    const rs = [...this.refusalRows.values()].filter((r) => r.issueKey === issueKey);
    return rs.length ? clone(rs[rs.length - 1]!) : null;
  }
  async refusals(stormId: string) {
    return [...this.refusalRows.values()].filter((r) => r.stormId === stormId).map(clone);
  }

  async audit(e: AuditEvent) {
    this.auditRows.push(clone(e));
  }
  async auditFor(stormId: string) {
    return this.auditRows.filter((e) => e.stormId === stormId).map(clone);
  }

  async getSeed(projectId: string) {
    const r = this.seedRows.get(projectId);
    return r ? clone(r) : null;
  }
  async putSeed(p: SeedProgress) {
    this.seedRows.set(p.projectId, clone(p));
  }
  async claimSeed(projectId: string, owner: string, nowMs: number, ttlMs: number) {
    const r = this.seedRows.get(projectId);
    if (!r || (r.leaseOwner !== owner && r.leaseUntilMs > nowMs)) return false;
    r.leaseOwner = owner;
    r.leaseUntilMs = Math.max(nowMs + ttlMs, r.leaseUntilMs + 1);
    return true;
  }
  async seedItems(jobId: string) {
    return [...this.seedItemRows.values()].filter((i) => i.jobId === jobId).map(clone);
  }
  async putSeedItem(it: SeedItem) {
    this.seedItemRows.set(`${it.jobId}|${it.rowId}`, clone(it));
  }
  async listConfigs() {
    return [...this.configs.values()].map(clone);
  }
  async forgetArrivals(projectId: string, issueKeys: readonly string[]) {
    const keys = new Set(issueKeys);
    let n = 0;
    let oldest = Infinity;
    for (const [id, a] of [...this.seen.entries()])
      if (a.projectId === projectId && keys.has(a.issueKey)) {
        this.seen.delete(id);
        oldest = Math.min(oldest, a.createdMs);
        n++;
      }
    if (n) await this.rebuildBuckets(projectId, oldest);
    return n;
  }
  async prune(bucketsBeforeMs: number, ledgerBeforeMs: number) {
    let buckets = 0;
    let ledger = 0;
    for (const k of [...this.buckets.keys()])
      if (Number(k.split('|')[2]) < bucketsBeforeMs) {
        this.buckets.delete(k);
        buckets++;
      }
    for (const [id, a] of [...this.seen.entries()])
      if (a.createdMs < ledgerBeforeMs) {
        this.seen.delete(id);
        ledger++;
      }
    return { buckets, ledger };
  }
}
