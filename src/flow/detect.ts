/**
 * Storm detection on the arrival ledger. Velocity is counted exactly from request_seen; detection only looks at
 * arrivals after the service's last storm ended (so an old storm's tail cannot re-trigger), and activity is stateless:
 * SUBSIDED once v_W stayed below threshold / 2 for one full window.
 */
import { randomUUID } from 'node:crypto';
import { baseline, detect, onset, threshold, velocity, type Interval } from '../core/storm';
import { demoProfile, type StormConfig } from '../core/types';
import type { ProjectConfig, Storm, Store } from '../store/types';

export function stormConfigOf(cfg: ProjectConfig): StormConfig {
  const base: StormConfig = { windowMs: cfg.windowMin * 60_000, k: cfg.kMult, nMin: cfg.nMin, baselineFloor: 0.5 };
  return cfg.demoCompression ? demoProfile(cfg.demoCompression, base) : base;
}

/** Max v_W over (now − W, now]: v only changes at arrivals and when one leaves the window. */
export function maxVelocityOver(arrivals: readonly number[], nowMs: number, windowMs: number): number {
  let m = velocity(arrivals, nowMs, windowMs);
  for (const t of arrivals) if (t > nowMs - windowMs && t <= nowMs) m = Math.max(m, velocity(arrivals, t, windowMs));
  return m;
}

export interface Evaluation {
  storm: Storm | null;
  opened: boolean;
  subsided: boolean;
  v: number;
  thr: number;
  baseline: number;
}

export async function evaluateService(store: Store, cfg: ProjectConfig, serviceKey: string, nowMs: number, opts: { isDemo?: boolean } = {}): Promise<Evaluation> {
  const sc = stormConfigOf(cfg);
  const W = sc.windowMs;
  const span = cfg.baselineDays * 86_400_000;
  const storms = (await store.listStorms(cfg.projectId, 500)).filter((s) => s.serviceKey === serviceKey);
  const past: Interval[] = storms.map((s) => ({ startMs: s.t0Ms, endMs: s.subsidedMs ?? nowMs }));
  const hist = await store.arrivals(cfg.projectId, serviceKey, nowMs - span, nowMs);
  const b = baseline(hist, nowMs, sc, past, span);
  const thr = threshold(b, sc);
  const v = velocity(hist, nowMs, W);
  let active = storms.find((s) => s.activeKey !== null) ?? null;

  if (active) {
    const peak = Math.max(active.peakV, v);
    if (active.activity === 'ACTIVE' && nowMs - active.detectedMs >= W && maxVelocityOver(hist, nowMs, W) < thr / 2) {
      // Released once folded (or never folded and dismissed); an OPEN storm keeps its slot so the lead can still fold it.
      const release = active.phase === 'FOLDED' || active.phase === 'CLOSED' || active.phase === 'DISMISSED';
      const patch: Partial<Storm> = { activity: 'SUBSIDED', subsidedMs: nowMs, peakV: peak, ...(release ? { activeKey: null } : {}) };
      await store.updateStorm(active.stormId, patch);
      await store.audit({ atMs: nowMs, actor: 'floodgate', action: 'STORM_SUBSIDED', stormId: active.stormId, detail: `v=${v} < ${thr / 2}` });
      return { storm: { ...active, ...patch }, opened: false, subsided: true, v, thr, baseline: b };
    }
    if (peak !== active.peakV) await store.updateStorm(active.stormId, { peakV: peak });
    return { storm: { ...active, peakV: peak }, opened: false, subsided: false, v, thr, baseline: b };
  }

  const lastEnd = Math.max(0, ...storms.map((s) => s.subsidedMs ?? s.detectedMs));
  const recent = hist.filter((t) => t > lastEnd && t >= nowMs - 3 * W);
  const tDetect = detect(recent, thr, W);
  if (tDetect === null) return { storm: null, opened: false, subsided: false, v, thr, baseline: b };
  const s: Storm = {
    stormId: randomUUID(),
    projectId: cfg.projectId,
    serviceKey,
    t0Ms: onset(recent, tDetect, b, W),
    detectedMs: tDetect,
    subsidedMs: null,
    peakV: Math.max(v, velocity(recent, tDetect, W)),
    threshold: thr,
    baseline: b,
    activity: 'ACTIVE',
    phase: 'OPEN',
    activeKey: `${cfg.projectId}:${serviceKey}`,
    parentKey: null,
    fixNote: null,
    isDemo: Boolean(opts.isDemo ?? cfg.demoCompression),
    writerJob: null,
    writerOwner: null,
    writerUntilMs: null,
  };
  if (await store.insertStorm(s)) {
    await store.audit({ atMs: nowMs, actor: 'floodgate', action: 'STORM_DETECTED', stormId: s.stormId, detail: `${serviceKey}: v=${s.peakV} ≥ ${thr}` });
    return { storm: s, opened: true, subsided: false, v, thr, baseline: b };
  }
  active = await store.activeStorm(cfg.projectId, serviceKey); // a concurrent detector won the insert
  return { storm: active, opened: false, subsided: false, v, thr, baseline: b };
}
