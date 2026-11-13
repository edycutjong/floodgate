/**
 * Offline decoy-storm suite: runs the product's own detection, onset rule, gate and scorer on the seeded fixtures with
 * no network, and prints gate-only, scorer-only and combined confusion matrices.
 *
 *   npm run sim                 # print the table, write evidence/sim-seed-{a,b}.json
 *   npm run sim -- --check      # also exit 1 on any false fold, or recall < 90 % on a coded run
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, SERVICE_NAMES, type Fixture, type FixtureRow, type Service } from '../fixtures/generate';
import { runStorm } from '../src/core/run';
import { velocity } from '../src/core/storm';
import { DEFAULT_SCORER, demoProfile, PRODUCTION_STORM, type Req, type ScorerConfig, type StormConfig } from '../src/core/types';

const BASE_MS = Date.UTC(2026, 11, 1, 6, 0, 0); // fixed epoch: every run is identical
type Mapping = 5 | 3 | 2;
const MAP: Record<Mapping, Record<Service, string>> = {
  5: { login: 'login', billing: 'billing', invoices: 'invoices', integrations: 'integrations', general: 'general' },
  3: { login: 'login', billing: 'billing', invoices: 'billing', integrations: 'other', general: 'other' },
  2: { login: 'login', billing: 'other', invoices: 'other', integrations: 'other', general: 'other' },
};

export function toReqs(f: Fixture, c: number, mapping: Mapping, extraHistory = 0): Req[] {
  const rows: Req[] = f.rows.map((x: FixtureRow) => ({
    key: `SUP-${101 + x.rowId}`,
    service: MAP[mapping][x.service],
    createdMs: BASE_MS + Math.round((x.offsetSec * 1000) / c),
    summary: x.summary,
    description: x.description,
    statusCategory: x.status === 'done' ? 'done' : 'new',
    linked: x.linked,
    linkedTo: x.linked ? 'SUP-100' : undefined,
    labels: [],
    isCustomer: true,
    orgId: x.orgId,
  }));
  // Older history (bg200 mode): 200 background requests spread over the previous 5 days.
  const bg = f.rows.filter((x) => x.kind === 'background');
  for (let i = 0; i < extraHistory && bg.length; i++) {
    const x = bg[i % bg.length]!;
    rows.push({
      key: `OLD-${i + 1}`,
      service: MAP[mapping][x.service],
      createdMs: BASE_MS - Math.round(((i + 1) * 5 * 86400_000) / (extraHistory + 1)),
      summary: x.summary,
      description: `${x.description} (${i})`,
      statusCategory: 'done',
      linked: false,
      labels: [],
      isCustomer: true,
      orgId: x.orgId,
    });
  }
  return rows;
}

interface Cm {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
}

export function simulate(
  set: 'A' | 'B',
  mode: { c: number; mapping: Mapping; bg: 'bg24' | 'bg0' | 'bg200'; noCode: boolean },
  scorer: ScorerConfig = DEFAULT_SCORER,
) {
  const f = makeFixture(set, { noCode: mode.noCode, noBackground: mode.bg === 'bg0' });
  const truth = new Map(f.rows.map((x) => [`SUP-${101 + x.rowId}`, x]));
  const reqs = toReqs(f, mode.c, mode.mapping, mode.bg === 'bg200' ? 200 : 0);
  const cfg: StormConfig = mode.c === 1 ? PRODUCTION_STORM : demoProfile(mode.c);
  const p2 = BASE_MS + (f.phase2StartSec * 1000) / mode.c;
  // Baseline from the storm service's arrivals before phase 2 (fresh site → floored).
  const prior = reqs.filter((r) => r.service === 'login' && r.createdMs < p2 - (cfg.windowMs * 2));
  const spanMs = 7 * 86400_000;
  const b = (prior.length * cfg.windowMs) / spanMs;
  const run = runStorm(reqs, 'login', cfg, scorer, { baseline: b });
  if (!run.preview || run.t0 === null || run.tDetect === null) return { set, mode, error: 'no storm detected' };
  const pv = run.preview;
  const fold = new Set(pv.fold.map((x) => x.key));
  const isStorm = (k: string) => truth.get(k)?.truth === 'storm';
  const members170 = f.rows.filter((x) => ['storm', 'terse', 'trap'].includes(x.kind)).map((x) => `SUP-${101 + x.rowId}`);
  const universe = new Set(pv.universe);
  const gatePass = new Set([...pv.fold.map((x) => x.key), ...pv.refused.filter((x) => x.code === 'NOT_SIMILAR').map((x) => x.key)]);

  const cm = (pred: (k: string) => boolean, among: string[]): Cm => {
    const m = { tp: 0, fp: 0, fn: 0, tn: 0 };
    for (const k of among) {
      const p = pred(k);
      const t = isStorm(k);
      if (p && t) m.tp++;
      else if (p && !t) m.fp++;
      else if (!p && t) m.fn++;
      else m.tn++;
    }
    return m;
  };
  const allKeys = [...truth.keys()];
  const falseFolds = [...fold].filter((k) => !isStorm(k));
  const refusedBy = Object.fromEntries(pv.refused.map((x) => [x.key, x.code]));
  const kindOf = (k: string) => truth.get(k)!.kind;
  const scoreOf = new Map([...pv.fold, ...pv.refused].map((x) => [x.key, x.score]));
  const memberScores = members170.filter((k) => gatePass.has(k)).map((k) => scoreOf.get(k)!).sort((x, y) => x - y);
  const decoyScores = [...gatePass].filter((k) => !isStorm(k)).map((k) => ({ k, kind: kindOf(k), s: scoreOf.get(k)! }));

  // "Include Billing?" beat: tick the misfiled type into Σ and re-run.
  const misfiledType = MAP[mode.mapping].billing;
  const ticked = runStorm(reqs, 'login', cfg, scorer, { baseline: b, extraSigma: [misfiledType] }).preview!;
  const tickedFold = new Set(ticked.fold.map((x) => x.key));
  const misfiled = f.rows.filter((x) => x.kind === 'misfiled').map((x) => `SUP-${101 + x.rowId}`);
  const otherSvc = f.rows.filter((x) => x.kind === 'decoy_service').map((x) => `SUP-${101 + x.rowId}`);

  // False-storm check: peak velocity of every non-storm type over the timeline.
  const peak: Record<string, number> = {};
  for (const t of new Set(reqs.map((r) => r.service))) {
    if (t === 'login') continue;
    const arr = reqs.filter((r) => r.service === t).map((r) => r.createdMs).sort((x, y) => x - y);
    peak[t] = Math.max(0, ...arr.map((x) => velocity(arr, x, cfg.windowMs)));
  }
  const loginArr = reqs.filter((r) => r.service === 'login' && r.createdMs <= run.tDetect!);
  const membersAtDetect = loginArr.filter((r) => isStorm(r.key) && r.createdMs >= p2 - 1).length;

  // Code-only guard accounting: what the score threshold alone would have folded, and the guard's margin.
  const guarded = pv.refused.filter((x) => x.codeOnly);
  const guardDecoys = guarded.filter((x) => !isStorm(x.key));
  const codeOnlyGuard = {
    decoysAboveSFoldStoppedOnlyByGuard: guardDecoys.filter((x) => x.score >= scorer.sFold).length,
    maxDecoyTextScore: round3(Math.max(-1, ...guardDecoys.map((x) => x.textScore ?? -1))),
    marginToSTextMin: round3(scorer.sTextMin - Math.max(-1, ...guardDecoys.map((x) => x.textScore ?? -1))),
    membersRefusedByGuard: guarded.filter((x) => isStorm(x.key)).length,
  };

  return {
    set,
    mode,
    windowSec: cfg.windowMs / 1000,
    threshold: run.thr,
    baseline: Math.round(run.baseline * 1000) / 1000,
    detectSecIntoPhase2: Math.round((run.tDetect - p2) / 100) / 10,
    loginArrivalsAtDetect: loginArr.filter((r) => r.createdMs >= p2 - (cfg.windowMs * 2)).length,
    stormMembersAtDetect: membersAtDetect,
    t0SecVsPhase2: Math.round((run.t0 - p2) / 100) / 10,
    universe: pv.universe.length,
    otherServiceDecoysInUniverse: otherSvc.filter((k) => universe.has(k)).length,
    gatePass: gatePass.size,
    folded: fold.size,
    counts: pv.counts,
    recall170: Math.round((members170.filter((k) => fold.has(k)).length / 170) * 10000) / 10000,
    membersFolded: members170.filter((k) => fold.has(k)).length,
    falseFolds: falseFolds.length,
    falseFoldKinds: falseFolds.map(kindOf),
    trueMembersRefusedBeforeStorm: members170.filter((k) => refusedBy[k] === 'BEFORE_STORM').length,
    terseFolded: members170.filter((k) => kindOf(k) === 'terse' && fold.has(k)).length,
    trapsFolded: members170.filter((k) => kindOf(k) === 'trap' && fold.has(k)).length,
    minMemberScore: round3(memberScores[0] ?? NaN),
    p5MemberScore: round3(memberScores[Math.floor(memberScores.length / 20)] ?? NaN),
    maxDecoyScore: round3(Math.max(-1, ...decoyScores.map((x) => x.s))),
    decoyScores: decoyScores.map((x) => ({ kind: x.kind, s: round3(x.s) })),
    billingTicked: {
      misfiledFolded: misfiled.filter((k) => tickedFold.has(k)).length,
      otherServiceDecoysFolded: otherSvc.filter((k) => tickedFold.has(k)).length,
      falseFolds: [...tickedFold].filter((k) => !isStorm(k)).length,
    },
    confusion: {
      gateOnly: cm((k) => gatePass.has(k), allKeys),
      scorerOnly: cm((k) => fold.has(k), [...gatePass]),
      combined: cm((k) => fold.has(k), allKeys),
    },
    nonStormTypePeakVelocity: peak,
    codeOnlyGuard,
  };
}
const round3 = (x: number) => Math.round(x * 1000) / 1000;

if (require.main === module) {
  const check = process.argv.includes('--check');
  const failures: string[] = [];
  const out: Record<string, unknown[]> = { A: [], B: [] };
  for (const set of ['A', 'B'] as const) {
    for (const c of [1, 10]) {
      for (const mapping of [5, 3, 2] as const) {
        for (const bg of ['bg24', 'bg0', 'bg200'] as const) {
          if (mapping !== 5 && bg !== 'bg24') continue;
          for (const noCode of [false, true]) {
            if (noCode && (mapping !== 5 || bg !== 'bg24')) continue;
            const r = simulate(set, { c, mapping, bg, noCode });
            out[set]!.push(r);
            const tag = `${set} c=${c} types=${mapping} ${bg}${noCode ? ' nocode' : ''}`;
            if ('error' in r) {
              failures.push(`${tag}: ${r.error}`);
              console.log(tag, r.error);
              continue;
            }
            console.log(
              `${tag.padEnd(28)} detect +${r.detectSecIntoPhase2}s t0 ${r.t0SecVsPhase2}s U=${r.universe} G=${r.gatePass} fold=${r.folded} ` +
                `recall=${(r.recall170 * 100).toFixed(1)}% FF=${r.falseFolds} beforeStorm(members)=${r.trueMembersRefusedBeforeStorm} ` +
                `terse=${r.terseFolded}/8 traps=${r.trapsFolded}/6 maxDecoy=${r.maxDecoyScore} p5member=${r.p5MemberScore} ` +
                `billing-ticked: misfiled ${r.billingTicked.misfiledFolded}/3, FF ${r.billingTicked.falseFolds} · ` +
                `guard: ${r.codeOnlyGuard.decoysAboveSFoldStoppedOnlyByGuard} decoys ≥ sFold stopped, margin ${r.codeOnlyGuard.marginToSTextMin}, members refused ${r.codeOnlyGuard.membersRefusedByGuard}`,
            );
            if (r.falseFolds > 0 || r.billingTicked.falseFolds > 0) failures.push(`${tag}: false folds`);
            if (!noCode && r.recall170 < 0.9) failures.push(`${tag}: recall ${r.recall170}`);
            if (r.trueMembersRefusedBeforeStorm > 0) failures.push(`${tag}: true members refused BEFORE_STORM`);
            const maxPeak = Math.max(0, ...Object.values(r.nonStormTypePeakVelocity));
            if (maxPeak >= r.threshold) failures.push(`${tag}: false storm on a non-storm type (peak ${maxPeak})`);
          }
        }
      }
    }
  }
  const meta = { generatedBy: 'npm run sim', scorer: DEFAULT_SCORER, storm: PRODUCTION_STORM, serviceNames: SERVICE_NAMES };
  for (const set of ['A', 'B'] as const)
    writeFileSync(join(__dirname, '..', 'evidence', `sim-seed-${set.toLowerCase()}.json`), JSON.stringify({ ...meta, runs: out[set] }, null, 1) + '\n');
  if (failures.length) {
    console.log(`\nFAIL (${failures.length}):\n- ${failures.join('\n- ')}`);
    if (check) process.exit(1);
  } else console.log('\nPASS: 0 false folds in every run; recall >= 90% on every coded run; no member refused BEFORE_STORM.');
}
