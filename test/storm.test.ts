import { describe, expect, it } from 'vitest';
import { baseline, detect, onset, poissonTail, step, threshold, velocity } from '../src/core/storm';
import { demoProfile, PRODUCTION_STORM } from '../src/core/types';

const MIN = 60_000;
const W = PRODUCTION_STORM.windowMs; // 15 min
const D = W / 3;
const at = (h: number, m: number, s = 0) => Date.UTC(2026, 11, 1, h, m, s);
const dense = (from: number, n: number, gapMs: number) => Array.from({ length: n }, (_, i) => from + i * gapMs);

describe('velocity (exact ledger count over (t − W, t])', () => {
  it('counts the half-open window exactly', () => {
    const a = [0, 1000, 2000, 3000];
    expect(velocity(a, 3000, 2000)).toBe(2); // (1000, 3000] → 2000, 3000
    expect(velocity(a, 3000, 3001)).toBe(4);
  });
  it('works for the 90 s demo window', () => {
    const w = demoProfile(10).windowMs;
    expect(w).toBe(90_000);
    const a = dense(0, 20, 5_000); // one every 5 s
    expect(velocity(a, 95_000, w)).toBe(18); // (5 s, 95 s] → 10 s..95 s
  });
});

describe('threshold and baseline', () => {
  it('threshold = max(N_min, k·b), b floored', () => {
    expect(threshold(0, PRODUCTION_STORM)).toBe(12);
    expect(threshold(4, PRODUCTION_STORM)).toBe(20);
  });
  it('excludes past storms from the 7-day baseline', () => {
    const now = at(12, 0) + 7 * 86400_000;
    const quiet = Array.from({ length: 672 }, (_, i) => at(12, 0) + i * W + 1); // 1 per window over 7 days
    const storm = dense(at(12, 0) + 2 * 86400_000, 300, 1_000);
    const all = [...quiet, ...storm].sort((x, y) => x - y);
    const withStorm = baseline(all, now, PRODUCTION_STORM);
    const excluded = baseline(all, now, PRODUCTION_STORM, [{ startMs: storm[0]!, endMs: storm[299]! + 1 }]);
    expect(withStorm).toBeGreaterThan(1.3);
    expect(excluded).toBeCloseTo(1, 1);
  });
  it('floors at b_floor on a fresh site', () => {
    expect(baseline([], at(12, 0), PRODUCTION_STORM)).toBe(0.5);
  });
});

describe('detect: T_detect is the crossing arrival created time', () => {
  it('(f) 12-request burst in 12 s → T_detect = 12th arrival, regardless of ingestion delay', () => {
    const burst = dense(at(14, 0), 12, 1_000);
    expect(detect(burst, 12, W)).toBe(burst[11]);
  });
  it('returns null below threshold', () => {
    expect(detect(dense(at(14, 0), 11, 1_000), 12, W)).toBeNull();
  });
});

describe('onset rule (cases a–g)', () => {
  const b = 0.5;
  it('(a) dense arrivals from s to T_detect → t0 = s', () => {
    const s = at(14, 0);
    const a = dense(s, 30, 40_000); // every 40 s for 20 min
    const td = detect(a, 12, W)!;
    expect(onset(a, td, b, W)).toBe(s);
  });
  it('(b) a lone blip at s − 2D, ramp from s → t0 = s (the blip is BEFORE_STORM)', () => {
    const s = at(14, 0);
    const a = [s - 2 * D, ...dense(s, 20, 30_000)];
    const td = detect(a, 12, W)!;
    expect(onset(a, td, b, W)).toBe(s);
  });
  it('(c) ramp with one lull of 2D (< W) mid-ramp → t0 = s', () => {
    const s = at(14, 0);
    const first = dense(s, 6, 30_000);
    const second = dense(first[5]! + 2 * D, 10, 20_000);
    const a = [...first, ...second];
    const td = detect(a, 12, W)!;
    expect(onset(a, td, b, W)).toBe(s);
  });
  it('(d) a dense cluster ending at s − 1.5W, ramp from s → t0 = s', () => {
    const s = at(14, 0);
    const cluster = dense(s - 1.5 * W - 2 * MIN, 5, 30_000);
    const a = [...cluster, ...dense(s, 20, 30_000)];
    const td = detect(a, 12, W)!;
    expect(onset(a, td, b, W)).toBe(s);
  });
  it('(e) ramp began before T_detect − 2W → t0 = first qualifying arrival ≥ T_detect − 2W', () => {
    const s = at(13, 0);
    const slow = dense(s, 60, 50_000); // one every 50 s for ~50 min
    // T_detect is set by hand (detect() would cross earlier on this ramp): this isolates the onset clamp, the case a
    // late-frozen T_detect would hit. slow[40] is 33 min 20 s in, so T_detect − 2W = s + 3 min 20 s.
    const td = slow[40]!;
    const t0 = onset(slow, td, b, W);
    expect(td - 2 * W).toBeGreaterThan(s);
    expect(t0).toBeGreaterThan(slow[0]!);
    expect(t0).toBe(slow[4]); // first arrival at or after s + 200 s
  });
  it('(f) burst inside 12 s → t0 = first arrival of the burst (fallback interval)', () => {
    const burst = dense(at(14, 0), 12, 1_000);
    const td = detect(burst, 12, W)!;
    expect(onset(burst, td, b, W)).toBe(burst[0]);
  });
  it('(g) 3 @14:00–02, 3 @14:06–08, 9 @14:16–20 → t0 = 14:00, nobody BEFORE_STORM', () => {
    const a = [
      at(14, 0), at(14, 1), at(14, 2),
      at(14, 6), at(14, 7), at(14, 8),
      ...dense(at(14, 16), 9, 30_000),
    ];
    const td = detect(a, 12, W)!;
    expect(td).toBe(at(14, 20));
    const t0 = onset(a, td, b, W);
    expect(t0).toBe(at(14, 0));
    expect(a.filter((t) => t < t0)).toHaveLength(0);
  });
  it('a late preview gives the same t0 (T_detect frozen, later arrivals ignored)', () => {
    const s = at(14, 0);
    const a = dense(s, 30, 40_000);
    const td = detect(a, 12, W)!;
    const later = [...a, ...dense(a[29]! + 60_000, 40, 10_000)];
    expect(onset(later, td, b, W)).toBe(onset(a, td, b, W));
  });
  it.each([
    ['production', W],
    ['demo (W / 10)', demoProfile(10).windowMs],
  ])('%s profile: cases (a)–(d) and (g) scale with W', (_name, w) => {
    const d = w / 3;
    const u = w / 15; // one "minute" at this profile
    const s = at(14, 0);
    const exp = (a: number[]) => onset(a, detect(a, 12, w)!, b, w);
    expect(exp(dense(s, 30, (40 * u) / 60))).toBe(s); // (a)
    expect(exp([s - 2 * d, ...dense(s, 20, u / 2)])).toBe(s); // (b)
    const first = dense(s, 6, u / 2);
    expect(exp([...first, ...dense(first[5]! + 2 * d, 10, u / 3)])).toBe(s); // (c)
    expect(exp([...dense(s - 1.5 * w - 2 * u, 5, u / 2), ...dense(s, 20, u / 2)])).toBe(s); // (d)
    const g = [s, s + u, s + 2 * u, s + 6 * u, s + 7 * u, s + 8 * u, ...dense(s + 16 * u, 9, u / 2)];
    expect(exp(g)).toBe(s); // (g)
  });

  it('demo profile: same cases scale with W / 10', () => {
    const w = demoProfile(10).windowMs;
    const s = at(14, 0);
    const a = [s - (2 * w) / 3, ...dense(s, 20, 3_000)];
    const td = detect(a, 12, w)!;
    expect(onset(a, td, b, w)).toBe(s);
  });
});

describe('hysteresis', () => {
  it('ACTIVE at thr, stays ACTIVE at ≥ thr/2, SUBSIDED after one full W below', () => {
    let s = step({ phase: 'QUIET', belowSinceMs: null }, 12, 12, 0, W);
    expect(s.phase).toBe('ACTIVE');
    s = step(s, 6, 12, MIN, W);
    expect(s.phase).toBe('ACTIVE');
    s = step(s, 5, 12, 2 * MIN, W);
    expect(s).toEqual({ phase: 'ACTIVE', belowSinceMs: 2 * MIN });
    s = step(s, 5, 12, 2 * MIN + W - 1, W);
    expect(s.phase).toBe('ACTIVE');
    s = step(s, 5, 12, 2 * MIN + W, W);
    expect(s.phase).toBe('SUBSIDED');
  });
});

describe('Poisson table (computed, not measured)', () => {
  it('P(X ≥ 12 | λ=1) ≈ 8.3e-10 and P(X ≥ 20 | λ=4) ≈ 1.0e-8', () => {
    expect(poissonTail(1, 12)).toBeGreaterThan(8.0e-10);
    expect(poissonTail(1, 12)).toBeLessThan(8.6e-10);
    expect(poissonTail(4, 20)).toBeGreaterThan(0.9e-8);
    expect(poissonTail(4, 20)).toBeLessThan(1.1e-8);
    expect(poissonTail(2, 1)).toBeCloseTo(1 - Math.exp(-2), 10);
  });
});
