/**
 * Storm report and history. Durations are measured from job timestamps; the handle-time figure is an ESTIMATE
 * (D7): folded requests × the lead's editable minutes per request, labelled as such everywhere it appears.
 */
import type { RefusalCode } from '../core/types';
import type { Job, ProjectConfig, Storm, Store } from '../store/types';

export interface StormReport {
  storm: Storm;
  fold: { approvedBy: string | null; approvedMs: number | null; startedMs: number | null; finishedMs: number | null; durationMs: number | null; total: number; done: number; skipped: number; failed: number; status: Job['status'] }[];
  cascade: { status: Job['status']; done: number; skipped: number; failed: number; customerReplied: number; approvedBy: string | null } | null;
  refusals: Partial<Record<RefusalCode, number>>;
  skips: Record<string, number>;
  estimate: { label: string; minutesPerRequest: number; minutes: number };
}

export async function getReport(store: Store, cfg: ProjectConfig, stormId: string): Promise<StormReport | null> {
  const storm = await store.getStorm(stormId);
  if (!storm) return null;
  const jobs = await store.jobsForStorm(stormId);
  const folds = jobs.filter((j) => j.kind === 'FOLD' && j.approvedBy);
  const skips: Record<string, number> = {};
  let folded = 0;
  for (const j of folds)
    for (const i of await store.items(j.jobId)) {
      if (i.step === 'DONE') folded++;
      if (i.skipReason) skips[i.skipReason] = (skips[i.skipReason] ?? 0) + 1;
    }
  const c = jobs.find((j) => j.kind === 'CASCADE');
  let cascade: StormReport['cascade'] = null;
  if (c) {
    const items = await store.items(c.jobId);
    cascade = {
      status: c.status,
      done: items.filter((i) => i.step === 'DONE').length,
      skipped: items.filter((i) => i.step === 'SKIPPED').length,
      failed: items.filter((i) => i.step === 'FAILED').length,
      customerReplied: items.filter((i) => i.step === 'DONE' && i.skipReason === 'CUSTOMER_REPLIED').length, // got the note, left open
      approvedBy: c.approvedBy,
    };
  }
  const refusals: Partial<Record<RefusalCode, number>> = {};
  for (const r of await store.refusals(stormId)) refusals[r.code] = (refusals[r.code] ?? 0) + 1;
  return {
    storm,
    fold: folds.map((j) => ({
      approvedBy: j.approvedBy,
      approvedMs: j.approvedMs,
      startedMs: j.startedMs,
      finishedMs: j.finishedMs,
      durationMs: j.finishedMs !== null && j.approvedMs !== null ? j.finishedMs - j.approvedMs : null,
      total: j.nTotal,
      done: j.nDone,
      skipped: j.nSkipped,
      failed: j.nFailed,
      status: j.status,
    })),
    cascade,
    refusals,
    skips,
    estimate: {
      label: `Estimate: ${folded} folded requests × ${cfg.minutesPerRequest} min each (your setting)`,
      minutesPerRequest: cfg.minutesPerRequest,
      minutes: Math.round(folded * cfg.minutesPerRequest),
    },
  };
}

export async function getHistory(store: Store, projectId: string) {
  const storms = await store.listStorms(projectId, 50);
  const out = [];
  for (const s of storms) {
    const jobs = await store.jobsForStorm(s.stormId);
    const folds = jobs.filter((j) => j.kind === 'FOLD' && j.approvedBy);
    out.push({
      stormId: s.stormId,
      serviceKey: s.serviceKey,
      t0Ms: s.t0Ms,
      detectedMs: s.detectedMs,
      phase: s.phase,
      activity: s.activity,
      peakV: s.peakV,
      threshold: s.threshold,
      isDemo: s.isDemo,
      folded: folds.reduce((a, j) => a + j.nDone, 0),
      parentKey: s.parentKey,
    });
  }
  return out;
}
