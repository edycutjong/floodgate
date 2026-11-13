/**
 * Detection + onset + preview for one service, from a list of requests. Shared by the offline sim and (later) the
 * preview resolver, so both run identical logic.
 */
import { buildPreview, type Preview } from './plan';
import { detect, onset, threshold } from './storm';
import type { Req, ScorerConfig, StormConfig } from './types';

export interface StormRun {
  thr: number;
  baseline: number;
  tDetect: number | null;
  t0: number | null;
  preview: Preview | null;
}

export function runStorm(
  reqs: readonly Req[],
  stormService: string,
  storm: StormConfig,
  scorer: ScorerConfig,
  opts: { baseline?: number; extraSigma?: string[]; nowMs?: number } = {},
): StormRun {
  const b = Math.max(opts.baseline ?? 0, storm.baselineFloor);
  const thr = threshold(b, storm);
  const arrivals = reqs
    .filter((r) => r.service === stormService)
    .map((r) => r.createdMs)
    .sort((x, y) => x - y);
  const tDetect = detect(arrivals, thr, storm.windowMs);
  if (tDetect === null) return { thr, baseline: b, tDetect, t0: null, preview: null };
  const t0 = onset(arrivals, tDetect, b, storm.windowMs);
  const now = opts.nowMs ?? Math.max(...reqs.map((r) => r.createdMs));
  const candidates = reqs.filter((r) => r.createdMs <= now);
  const preview = buildPreview({
    candidates,
    stormService,
    sigma: new Set([stormService, ...(opts.extraSigma ?? [])]),
    t0,
    scorer,
  });
  return { thr, baseline: b, tDetect, t0, preview };
}
