/**
 * The fold set at a slider value, computed in the browser from the stored preview snapshot, and the hash Approve must
 * echo. Mirrors `foldFromSnapshot`, `compareKeys` and `keySetHash` on the server; `test/ui-fold.test.ts` checks the
 * two agree on the decoy fixture, so the slider can never certify a set the server would not.
 */
export interface Row {
  key: string;
  score: number;
  code: string | null;
  codeOnly: boolean;
}

export function compareKeys(x: string, y: string): number {
  const mx = /^(.*?)-(\d+)$/.exec(x);
  const my = /^(.*?)-(\d+)$/.exec(y);
  if (mx && my && mx[1] === my[1]) return Number(mx[2]) - Number(my[2]);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function foldAt(rows: readonly Row[], sFold: number): string[] {
  return rows.filter((r) => (r.code === null || (r.code === 'NOT_SIMILAR' && !r.codeOnly)) && r.score >= sFold).map((r) => r.key);
}

/** Rows the gate refused: they never move with the slider. */
export const gateRefused = <R extends Row>(rows: readonly R[]): R[] => rows.filter((r) => r.code !== null && r.code !== 'NOT_SIMILAR');

export async function keySetHash(keys: Iterable<string>): Promise<string> {
  const sorted = [...new Set(keys)].sort(compareKeys);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(sorted.join('\n')));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

/**
 * The fold jobs that get a progress log on the storm card: only folds a person approved. A stored Rovo proposal, or
 * an approval attempt that never completed, is not a fold and must never look like one is running (D1).
 */
export function approvedFolds<T extends { kind: string; approvedBy: string | null }>(jobs: readonly T[]): T[] {
  return jobs.filter((j) => j.kind === 'FOLD' && j.approvedBy !== null);
}

/**
 * A job a person paused keeps its status (APPROVED/RUNNING) and carries `pausedBy`; Floodgate's own parks and backoffs
 * set status PAUSED. Either way the keeper's log says "paused" and offers Resume, never a Pause that does nothing.
 */
export function isPaused(j: { status: string; pausedBy?: string | null }): boolean {
  return j.status === 'PAUSED' || Boolean(j.pausedBy);
}

/** What a skip code means, in the words the keeper's log shows: never a raw code on screen. */
const SKIP_TEXT: Record<string, string> = {
  CHANGED_STATUS: 'resolved since the review',
  LINKED_ELSEWHERE: 'already linked to another issue',
  SERVICE_CHANGED: 'request type changed since the review',
  OPTED_OUT: 'marked do-not-fold',
  NOT_LINKED: 'no longer linked to the incident',
  ALREADY_CLOSED: 'already resolved',
  HELD: 'marked do-not-fold',
  REOPENED: 'an agent reopened it or added a note after the fold',
};
export function skipText(code: string | null): string {
  return code ? (SKIP_TEXT[code] ?? code.toLowerCase().replace(/_/g, ' ')) : '';
}

/**
 * A close item whose customer wrote back gets the fix note and is NOT resolved (the executor skips the transition), so
 * the log must never say "resolved" for it.
 */
export function closeStepText(step: string, skipReason: string | null): string | null {
  return skipReason === 'CUSTOMER_REPLIED' && (step === 'TRANSITIONED' || step === 'DONE') ? 'fix note posted · left open: the customer wrote back' : null;
}

/** The keeper's log lists what needs a person first (failed, then skipped or left open), then the rest, newest first. */
export function logOrder<T extends { step: string; skipReason: string | null; atMs: number }>(items: readonly T[]): T[] {
  const rank = (i: T) => (i.step === 'FAILED' ? 0 : i.step === 'SKIPPED' || closeStepText(i.step, i.skipReason) !== null ? 1 : 2);
  return [...items].sort((a, b) => rank(a) - rank(b) || b.atMs - a.atMs);
}

