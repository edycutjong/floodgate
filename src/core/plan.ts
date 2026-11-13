/**
 * Preview = universe → gate → scorer. Pure function of its inputs, so the Forge resolver, the offline sim and the tests
 * run the exact same code. Set algebra guarantees fold ⊆ gate-pass ⊆ universe.
 */
import { createHash } from 'node:crypto';
import { gateCheck, type GateInput } from './gate';
import { centroid, compareKeys, matchedTerms, missingTerms, sharedCodes, similarity, vectorize, withoutCodes, type Vectors } from './scorer';
import { readsAsHowTo } from './text';
import type { RefusalCode, Req, ScorerConfig } from './types';

export interface PreviewInput {
  /** Candidate requests: the project's requests created in [t0 − 24 h, now] (JQL universe combined with the ledger). */
  candidates: readonly Req[];
  stormService: string;
  /** Σ (always contains stormService). */
  sigma: ReadonlySet<string>;
  t0: number;
  scorer: ScorerConfig;
  /**
   * Requests this storm has already folded (linked to its parent, or claimed by one of its jobs). They stay refused
   * (LINKED) and become the centroid: without them a later preview would be scored against the leftovers (the decoys
   * refused last time plus late arrivals), and the leftovers would define the incident.
   */
  anchors?: readonly string[];
}

export interface Row {
  key: string;
  score: number;
  matched: string[];
  textScore?: number;
}

export interface Refused extends Row {
  code: RefusalCode;
  /** NOT_SIMILAR only: the request reads as a how-to question while the storm reads as an outage. */
  howTo?: boolean;
  /** NOT_SIMILAR only: shares the storm's error code but not its symptom (code-only guard). */
  codeOnly?: string[];
  /** Similarity with every error/HTTP code removed. */
  textScore?: number;
  missing?: string[];
}

export interface Preview {
  universe: string[];
  /** How each universe member got in: by service set Σ (or S0), or by s_near against the seed centroid. */
  via: Record<string, 'sigma' | 'near'>;
  fold: Row[];
  refused: Refused[];
  centroidKey: string | null;
  counts: Record<RefusalCode | 'FOLD', number>;
}

export function buildPreview(input: PreviewInput): Preview {
  const { candidates, stormService, t0, scorer } = input;
  const sigma = new Set(input.sigma);
  sigma.add(stormService);
  const byKey = new Map(candidates.map((r) => [r.key, r]));
  const vec = new Map<string, Vectors>(candidates.map((r) => [r.key, vectorize(r)]));

  // Pass 1: seed set S0 = open requests on the storm service created at or after t0.
  const s0 = candidates.filter((r) => r.service === stormService && r.createdMs >= t0 && r.statusCategory !== 'done');
  const seed = centroid(s0.map((r) => vec.get(r.key)!));

  // Pass 2: U = S0 ∪ {type ∈ Σ, created ≥ t0 − 24 h} ∪ {score ≥ s_near vs seed centroid, created ≥ t0 − 24 h}.
  const from = t0 - 24 * 3600_000;
  const via: Record<string, 'sigma' | 'near'> = {};
  for (const r of candidates) {
    if (r.createdMs < from) continue;
    if (sigma.has(r.service)) via[r.key] = 'sigma';
    else if (seed && similarity(vec.get(r.key)!, seed) >= scorer.sNear) via[r.key] = 'near';
  }
  for (const r of s0) via[r.key] = 'sigma';
  const universe = Object.keys(via).sort(compareKeys);

  const gate: GateInput = { sigma, t0 };
  const refused: Refused[] = [];
  const passed: Req[] = [];
  for (const k of universe) {
    const r = byKey.get(k)!;
    const code = gateCheck(r, gate);
    if (code) refused.push({ key: k, code, score: NaN, matched: [] });
    else passed.push(r);
  }

  // Once a lead has approved members of this storm, they ARE the incident: the centroid comes from them alone.
  const anchored = (input.anchors ?? []).filter((k) => vec.has(k)).map((k) => vec.get(k)!);
  const c = centroid(anchored.length ? anchored : passed.map((r) => vec.get(r.key)!));
  const fold: Row[] = [];
  const stormIsHowTo = c ? readsAsHowTo(byKey.get(c.medoidKey)!.summary) : false;
  const cText = c ? withoutCodes(c) : null;
  for (const r of passed) {
    const v = vec.get(r.key)!;
    const s = c ? similarity(v, c) : 0;
    const matched = c ? matchedTerms(v, c) : [];
    const codes = c ? sharedCodes(v, c) : [];
    const textScore = cText ? similarity(withoutCodes(v), cText) : 0;
    const codeOnly = codes.length > 0 && textScore < scorer.sTextMin;
    if (c && s >= scorer.sFold && !codeOnly) fold.push({ key: r.key, score: s, matched, textScore });
    else
      refused.push({
        key: r.key,
        code: 'NOT_SIMILAR',
        score: s,
        textScore,
        matched,
        howTo: !stormIsHowTo && readsAsHowTo(r.summary),
        codeOnly: codeOnly ? codes : undefined,
        missing: c ? missingTerms(v, c) : [],
      });
  }
  // Scores for gate-refused rows (display only; they can never fold).
  if (c) for (const x of refused) if (Number.isNaN(x.score)) x.score = similarity(vec.get(x.key)!, c);

  const counts = { FOLD: fold.length } as Record<RefusalCode | 'FOLD', number>;
  for (const code of ['SERVICE', 'BEFORE_STORM', 'CLOSED', 'LINKED', 'OPTED_OUT', 'NOT_CUSTOMER', 'NOT_SIMILAR', 'EXCLUDED'] as const)
    counts[code] = refused.filter((x) => x.code === code).length;
  fold.sort((p, q) => compareKeys(p.key, q.key));
  refused.sort((p, q) => compareKeys(p.key, q.key));
  return { universe, via, fold, refused, centroidKey: c?.medoidKey ?? null, counts };
}

/** Fold set at a different threshold, from stored scores (no rescoring) — the review slider and approve use this. */
export function foldAt(p: Preview, sFold: number): string[] {
  const all = [...p.fold, ...p.refused.filter((x) => x.code === 'NOT_SIMILAR' && !x.codeOnly)];
  return all.filter((x) => x.score >= sFold).map((x) => x.key).sort(compareKeys);
}

/** Subtract-only: exclusions (lead's Exclude, Rovo suggestions, LLM "keep: false") can only remove keys. */
export function subtract(fold: readonly string[], remove: Iterable<string>): string[] {
  const r = new Set(remove);
  return fold.filter((k) => !r.has(k));
}

/** LLM split path: executor input = deterministic fold set ∩ LLM keep set. A key the LLM invents is ignored. */
export function intersectKeep(fold: readonly string[], keep: Iterable<string>): string[] {
  const k = new Set(keep);
  return fold.filter((x) => k.has(x));
}

/** Approve certifies exactly the set the lead saw: hash over the sorted key set. */
export function keySetHash(keys: Iterable<string>): string {
  const sorted = [...new Set(keys)].sort(compareKeys);
  return createHash('sha256').update(sorted.join('\n')).digest('hex').slice(0, 32);
}
