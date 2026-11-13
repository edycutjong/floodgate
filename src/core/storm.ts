/**
 * Storm math. Velocity is counted exactly from arrival times (any W, including the 90 s demo window).
 * Storm when v_W >= max(N_min, k · b). Onset t0 per the pinned rule (see `onset`).
 */
import type { StormConfig } from './types';

/** Requests created in (t − W, t]. `arrivals` must be sorted ascending. */
export function velocity(arrivals: readonly number[], t: number, windowMs: number): number {
  return upperBound(arrivals, t) - upperBound(arrivals, t - windowMs);
}

/** Index of the first element > x. */
function upperBound(a: readonly number[], x: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (a[mid]! <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function threshold(baseline: number, cfg: StormConfig): number {
  return Math.max(cfg.nMin, cfg.k * Math.max(baseline, cfg.baselineFloor));
}

export interface Interval {
  startMs: number;
  endMs: number;
}

/**
 * Baseline b = mean count per W-window over the trailing 7 days before `nowMs`, excluding time inside past storms
 * (a storm must not raise its own baseline), floored at b_floor.
 */
export function baseline(
  arrivals: readonly number[],
  nowMs: number,
  cfg: StormConfig,
  pastStorms: readonly Interval[] = [],
  spanMs = 7 * 24 * 3600_000,
): number {
  const from = nowMs - spanMs;
  const clipped = coalesceIntervals(
    pastStorms
      .map((s) => ({ startMs: Math.max(s.startMs, from), endMs: Math.min(s.endMs, nowMs) }))
      .filter((s) => s.endMs > s.startMs),
  );
  const excluded = clipped.reduce((acc, s) => acc + (s.endMs - s.startMs), 0);
  const inStorm = (t: number) => clipped.some((s) => t >= s.startMs && t < s.endMs);
  const count = arrivals.filter((t) => t >= from && t < nowMs && !inStorm(t)).length;
  const windows = (spanMs - excluded) / cfg.windowMs;
  const b = windows > 0 ? count / windows : 0;
  return Math.max(b, cfg.baselineFloor);
}

function coalesceIntervals(xs: Interval[]): Interval[] {
  const s = [...xs].sort((p, q) => p.startMs - q.startMs);
  const out: Interval[] = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x.startMs <= last.endMs) last.endMs = Math.max(last.endMs, x.endMs);
    else out.push({ ...x });
  }
  return out;
}

/**
 * T_detect = the `created` time of the arrival that first made v_W reach the threshold (not the wall-clock time the
 * check ran, which lags when ingestion is late). Returns null when no arrival crosses.
 */
export function detect(arrivals: readonly number[], thr: number, windowMs: number): number | null {
  for (const t of arrivals) if (velocity(arrivals, t, windowMs) >= thr) return t;
  return null;
}

/**
 * Onset t0 (pinned rule). With m = max(3, ⌈2b/3⌉) and D = W/3: t0 = the start a of the earliest fully observed
 * window [a, a + D] holding ≥ m arrivals, among arrivals a in [T_detect − 2W, T_detect − D], such that no gap between
 * consecutive arrivals in [a, T_detect] exceeds W. If none qualifies, t0 = the first arrival in [T_detect − D, T_detect].
 */
export function onset(arrivals: readonly number[], tDetect: number, b: number, windowMs: number): number {
  const m = Math.max(3, Math.ceil((2 * b) / 3));
  const d = windowMs / 3;
  const upto = arrivals.filter((t) => t <= tDetect);
  for (let i = 0; i < upto.length; i++) {
    const a = upto[i]!;
    if (a < tDetect - 2 * windowMs) continue;
    if (a > tDetect - d) break;
    if (velocityClosed(upto, a, a + d) < m) continue;
    let gapOk = true;
    for (let j = i + 1; j < upto.length; j++) {
      if (upto[j]! - upto[j - 1]! > windowMs) {
        gapOk = false;
        break;
      }
    }
    if (gapOk) return a;
  }
  const fallback = upto.find((t) => t >= tDetect - d);
  return fallback ?? tDetect;
}

/** Arrivals in the closed interval [from, to]. */
function velocityClosed(a: readonly number[], from: number, to: number): number {
  let n = 0;
  for (const t of a) if (t >= from && t <= to) n++;
  return n;
}

export type StormPhase = 'QUIET' | 'ACTIVE' | 'SUBSIDED';

export interface StormTracker {
  phase: StormPhase;
  /** When v_W first dropped below the hysteresis level while ACTIVE; null otherwise. */
  belowSinceMs: number | null;
}

/**
 * Hysteresis: ACTIVE when v_W ≥ thr; stays ACTIVE while v_W ≥ thr / 2; SUBSIDED after one full W below thr / 2.
 */
export function step(prev: StormTracker, v: number, thr: number, nowMs: number, windowMs: number): StormTracker {
  if (prev.phase !== 'ACTIVE') {
    return v >= thr ? { phase: 'ACTIVE', belowSinceMs: null } : prev;
  }
  if (v >= thr / 2) return { phase: 'ACTIVE', belowSinceMs: null };
  const since = prev.belowSinceMs ?? nowMs;
  if (nowMs - since >= windowMs) return { phase: 'SUBSIDED', belowSinceMs: since };
  return { phase: 'ACTIVE', belowSinceMs: since };
}

/** P(X ≥ n) for X ~ Poisson(λ): the chance a quiet service pages by accident. */
export function poissonTail(lambda: number, n: number): number {
  if (n <= 0) return 1;
  let term = Math.exp(-lambda);
  let cdf = term;
  for (let k = 1; k < n; k++) {
    term *= lambda / k;
    cdf += term;
  }
  // For tiny tails, sum the upper terms directly to avoid 1 − cdf cancellation.
  if (1 - cdf < 1e-6) {
    let t = term * (lambda / n);
    let tail = 0;
    for (let k = n; k < n + 200 && t > 0; k++) {
      tail += t;
      t *= lambda / (k + 1);
    }
    return tail;
  }
  return 1 - cdf;
}
