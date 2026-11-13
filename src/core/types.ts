/** Shared domain types. Pure data: no Forge imports, so the core runs in tests, the sim and the Forge runtime alike. */

export type StatusCategory = 'new' | 'indeterminate' | 'done';

/** One JSM request as the gate and scorer see it. */
export interface Req {
  key: string;
  /** Service key σ (request type id by default). */
  service: string;
  createdMs: number;
  summary: string;
  description: string;
  statusCategory: StatusCategory;
  /** Has an "is caused by" link, or is already a Floodgate parent/child. */
  linked: boolean;
  /** Key of the issue it is linked to, for the chip text. */
  linkedTo?: string;
  labels: string[];
  /** Reporter is a JSM customer (not an internal agent). */
  isCustomer: boolean;
  /** Customer organization id; replies never cross it (D5). */
  orgId?: string;
}

export type RefusalCode =
  | 'SERVICE'
  | 'BEFORE_STORM'
  | 'CLOSED'
  | 'LINKED'
  | 'OPTED_OUT'
  | 'NOT_CUSTOMER'
  | 'NOT_SIMILAR'
  | 'EXCLUDED';

export interface StormConfig {
  /** Velocity window W in ms (production 15 min; demo profile W / c). */
  windowMs: number;
  /** Multiple of baseline k. */
  k: number;
  /** Absolute floor N_min. */
  nMin: number;
  /** Baseline floor b_floor (requests per W-window). */
  baselineFloor: number;
}

export const PRODUCTION_STORM: StormConfig = {
  windowMs: 15 * 60_000,
  k: 5,
  nMin: 12,
  baselineFloor: 0.5,
};

/** Demo profile: same formula, W divided by the compression factor c (default 10 → W = 90 s). */
export function demoProfile(c = 10, base: StormConfig = PRODUCTION_STORM): StormConfig {
  if (!(c >= 1)) throw new Error('compression factor must be >= 1');
  return { ...base, windowMs: Math.round(base.windowMs / c) };
}

export interface ScorerConfig {
  /** Fold iff score >= sFold. Set to 0.22 on fixture seed A after the single-token code fix (checked on seed B). */
  sFold: number;
  /** Universe entry threshold against the seed centroid. */
  sNear: number;
  /** The lowest sFold the settings page accepts. */
  sFoldFloor: number;
  /**
   * Code-only guard: a request that shares the storm's error code must ALSO describe the same symptom — its similarity
   * with every error/HTTP code removed must reach sTextMin, else it is refused (refuse-only rule, never folds).
   * On fixture seed B the two token-sharing decoys score above sFold (up to 0.249): this guard is the ONLY barrier
   * there, so the sim reports its margin (`codeOnlyGuard.marginToSTextMin`) and the test suite requires it > 0.
   */
  sTextMin: number;
}

// sTextMin 0.12 (was 0.16): re-pinned when the code-free score stopped counting the code's own character shingles
// (a2a r03). Sweep on both seeds: 0.08 folds a decoy; 0.12 keeps 0 false folds with a 0.04 margin to the nearest
// code-sharing decoy (0.08) and recall >= 94.1% on every coded run; 0.16 would drop recall to 88.2%.
export const DEFAULT_SCORER: ScorerConfig = { sFold: 0.22, sNear: 0.2, sFoldFloor: 0.22, sTextMin: 0.12 };
