import { invoke } from '@forge/bridge';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { approvedFolds, closeStepText, compareKeys, foldAt, gateRefused, isPaused, keySetHash, logOrder, skipText } from './fold';
import { gaugeScale } from './gauge';
import { FirstRun, SEEDING, SeedPlate, type SeedView } from './Onboarding';
import './floodgate.css';

// ------------------------------------------------------------------ resolver shapes
interface Gauge {
  serviceKey: string;
  count: number;
  threshold: number;
}
interface Storm {
  stormId: string;
  serviceKey: string;
  t0Ms: number;
  detectedMs: number;
  peakV: number;
  threshold: number;
  baseline: number;
  activity: 'ACTIVE' | 'SUBSIDED';
  phase: 'OPEN' | 'FOLDED' | 'CLOSING' | 'CLOSED' | 'DISMISSED';
  parentKey: string | null;
  isDemo: boolean;
}
interface JobView {
  jobId: string;
  kind: 'FOLD' | 'CASCADE';
  status: string;
  pausedBy?: string | null;
  blockedReason?: string | null;
  proposedBy: string | null;
  approvedBy: string | null;
  total: number;
  done: number;
  skipped: number;
  failed: number;
  reply: string;
  startedMs: number | null;
  finishedMs: number | null;
  terminal: boolean;
}
interface State {
  project: { id: string; key: string };
  windowMin: number;
  demo: boolean;
  gauges: Gauge[];
  active: { storm: Storm; jobs: JobView[] }[];
  canAct: boolean;
  diagnostics: boolean;
  seed: SeedView | null;
  serviceNames?: Record<string, string>;
  /** Set only by the local preview (scripts/preview.ts): an in-memory Jira double on a simulated clock. */
  preview?: boolean;
  at: number;
}
interface Row {
  key: string;
  service: string;
  createdMs: number;
  score: number;
  code: string | null;
  codeOnly: boolean;
  orgIds: string[];
  orgNames?: string[];
  matched: string[];
  summary: string;
  chip?: string;
}
interface Preview {
  previewId: string;
  stormId: string;
  sFold: number;
  sFoldFloor: number;
  serviceSet: string[];
  rows: Row[];
  keySetHash: string;
  truncated: boolean;
  proposal: Proposal | null;
}
interface Suggestion {
  issueKey: string;
  reason: string;
  state: 'PENDING' | 'ACCEPTED' | 'KEPT';
}
/** A fold proposal stored by the Rovo agent. It holds no claims and has no approver until the lead approves. */
interface Proposal {
  jobId: string;
  atMs: number | null;
  reply: string;
  variants: Record<string, string>;
  suggestions: Suggestion[];
}
interface LogItem {
  key: string;
  step: string;
  skipReason: string | null;
  error: string | null;
  attempts: number;
  atMs: number;
}

const POLL_MS = 15_000;
const LOG_POLL_MS = 3_000;
const SLIDER_MAX = 0.8;
const WEAKEST = 5; // the lowest-scoring folds, shown open with their matched terms: the ones worth a second look
const DEFAULT_REPLY =
  "Thanks for reporting this. We know about the problem, several customers are affected, and we are working on a fix now. You don't need to send more details: we will update this request when it is fixed.";

const call = <T,>(key: string, payload?: Record<string, unknown>) => invoke(key, payload) as Promise<T>;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error:\s*/, '');
const hhmmss = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** The desk's own request-type names from getState; the id stands in until they arrive (or if Jira would not say). */
let NAMES: Record<string, string> = {};
let PREVIEW = false;
const service = (k: string) => NAMES[k] ?? `Request type ${k}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const LIVE_FOLD = ['APPROVED', 'RUNNING', 'PAUSED'];

// ------------------------------------------------------------------ app
export function App() {
  const [tab, setTab] = useState<'storm' | 'history' | 'settings'>('storm');
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      call<State>('getState')
        .then((s) => {
          NAMES = s.serviceNames ?? NAMES;
          PREVIEW = s.preview === true;
          setState(s);
          setError(null);
        })
        .catch((e: unknown) => setError(errText(e))),
    [],
  );
  useEffect(() => {
    void load();
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, [load]);

  return (
    <main className="fg">
      <header className="fg-head">
        <h1>Floodgate</h1>
        <nav role="tablist">
          {(['storm', 'history', 'settings'] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'tab on' : 'tab'} onClick={() => setTab(t)}>
              {t === 'storm' ? 'Storm' : t === 'history' ? 'History' : 'Settings'}
            </button>
          ))}
        </nav>
        {state?.preview && <span className="plate plate-demo preview-plate">Local preview · simulated clock · not a Jira site</span>}
      </header>
      {error && (
        <p className="fg-alert" role="alert">
          Could not load Floodgate: {error}. Nothing was changed.{' '}
          <button className="link" onClick={() => void load()}>
            Try again
          </button>
        </p>
      )}
      {!state && !error && tab === 'storm' && <p className="muted" role="status">Reading this project's request queue…</p>}
      {tab === 'storm' && state && <StormTab state={state} reload={load} openFirstRun={() => setTab('settings')} openHistory={() => setTab('history')} />}
      {tab === 'history' && <HistoryTab />}
      {tab === 'settings' && <SettingsTab />}
      {state?.diagnostics && <Diagnostics />}
    </main>
  );
}

// ------------------------------------------------------------------ S1/S2: gauges and storms
/** The signature element: a graduated staff, the water at the live count, the painted flood line with its value on it. */
function GaugeRow({ g, windowMin, big }: { g: Gauge; windowMin: number; big?: boolean }) {
  const { top, numerals, minors } = gaugeScale(g.count, g.threshold);
  const over = g.count >= g.threshold;
  const at = (n: number) => `${(100 * Math.min(n, top)) / top}%`;
  return (
    <div className={`gauge${big ? ' big' : ''}${over ? ' over' : ''}`} role="img" aria-label={`${service(g.serviceKey)}: ${g.count} requests in the last ${windowMin} min, flood line at ${g.threshold}${over ? ', over the line' : ''}`}>
      <div className="gauge-name">{service(g.serviceKey)}</div>
      <div className="gauge-staff" aria-hidden="true">
        <div className="gauge-water" style={{ transform: `scaleX(${Math.min(g.count, top) / top})` }} />
        {minors.map((n) => (
          <i key={`m${n}`} className="tick minor" style={{ left: at(n) }} />
        ))}
        {numerals.map((n) => (
          <i key={`n${n}`} className="tick" style={{ left: at(n) }} />
        ))}
        <div className="flood-line" style={{ left: at(g.threshold) }}>
          <span>Flood line {g.threshold}</span>
        </div>
      </div>
      {big && (
        <div className="gauge-numerals" aria-hidden="true">
          {numerals.map((n) => (
            <span key={n} style={{ left: at(n) }}>
              {n}
            </span>
          ))}
        </div>
      )}
      <div className="gauge-read">
        <b>{g.count}</b> in {windowMin} min
      </div>
    </div>
  );
}

/** S1 calm: the last three storms, so the page ends a closed storm on its CLOSED plate instead of an empty screen. */
function RecentStorms({ at, openHistory }: { at: number; openHistory: () => void }) {
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  useEffect(() => {
    call<{ history: HistoryRow[] }>('getReport', {})
      .then((r) => setRows(r.history.slice(0, 3)))
      .catch(() => setRows([]));
  }, [at]);
  if (!rows?.length) return null;
  return (
    <section className="recent" aria-labelledby="recent-h">
      <h3 id="recent-h" className="col-sub">
        Recent storms
      </h3>
      <ul className="rows">
        {rows.map((r) => (
          <li key={r.stormId} className="recent-row">
            <span className={`plate ${r.phase === 'DISMISSED' ? 'plate-watch' : 'plate-folded'}`}>{r.phase.toLowerCase()}</span>
            <span>
              <strong>{service(r.serviceKey)}</strong>
              {r.isDemo ? ' (demo)' : ''} · {new Date(r.t0Ms).toLocaleDateString([], { month: 'short', day: 'numeric' })} {hhmm(r.t0Ms)} · peak {r.peakV} · {r.folded} folded
              {r.parentKey ? ` under ${r.parentKey}` : ''}
            </span>
            <button className="link" onClick={openHistory}>
              Report
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function StormTab({ state, reload, openFirstRun, openHistory }: { state: State; reload: () => Promise<unknown>; openFirstRun: () => void; openHistory: () => void }) {
  const live = state.active.filter((a) => a.storm.phase !== 'CLOSED' && a.storm.phase !== 'DISMISSED');
  const seeding = state.seed && SEEDING.includes(state.seed.step);
  return (
    <section>
      {seeding && <SeedPlate seed={state.seed!} compact />}
      {!seeding && !state.seed && state.gauges.length === 0 && live.length === 0 && (
        <p className="first-hint">
          New here? Run the first-run checklist and seed a demo storm to see Floodgate work end to end.{' '}
          <button className="link" onClick={openFirstRun}>
            Open the checklist
          </button>
        </p>
      )}
      <div className="watch-head">
        {live.length === 0 && <span className="plate plate-watch">Watching</span>}
        <p className="muted">
          Requests per request type in the last {state.windowMin} min{state.demo ? ' (demo profile: window shortened, sped up)' : ''}. A storm starts when the water crosses the red flood line.
        </p>
      </div>
      {state.gauges.length === 0 && <p className="muted">{live.length ? `No new requests in the last ${state.windowMin} min.` : 'No requests in the window. No storm.'}</p>}
      <div className="gauges">
        {state.gauges.map((g) => (
          <GaugeRow key={g.serviceKey} g={g} windowMin={state.windowMin} big={live.some((a) => a.storm.serviceKey === g.serviceKey)} />
        ))}
      </div>
      {!state.canAct && live.length > 0 && <p className="muted">You can watch this storm. Folding needs link, comment and transition permissions on {state.project.key}.</p>}
      {live.map((a) => (
        <StormCard key={a.storm.stormId} storm={a.storm} jobs={a.jobs} state={state} reload={reload} />
      ))}
      {live.length === 0 && <RecentStorms at={state.at} openHistory={openHistory} />}
    </section>
  );
}

/**
 * Rovo may not be enabled on this site, and a page cannot tell (V24): so the agent hint is a prompt to copy, never a
 * button that assumes chat exists. The agent only proposes; the Approve button stays on this page.
 */
function RovoPrompt({ storm, projectKey }: { storm: Storm; projectKey: string }) {
  const [copied, setCopied] = useState(false);
  const prompt = `In Floodgate, project ${projectKey}: draft the reply for storm ${storm.stormId}, list the weakest folds, and propose the fold.`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <details className="rovo-prompt">
      <summary>Ask the Floodgate agent in Rovo chat</summary>
      <p className="muted">
        If Rovo is on for your site, paste this into chat. The agent stores a proposal for you to review here; it cannot approve, post to customers or add a request.
      </p>
      <p>
        <code>{prompt}</code>{' '}
        <button className="link" onClick={() => void copy()}>
          {copied ? 'Copied' : 'Copy prompt'}
        </button>
      </p>
    </details>
  );
}

function bannerLine(s: Storm, windowMin: number): string {
  const base = `${service(s.serviceKey)} · peak ${s.peakV} requests in ${windowMin} min`;
  return s.baseline > 0 ? `${base} · ${(s.peakV / s.baseline).toFixed(0)}× normal` : `${base} · above the ${s.threshold}-request minimum · baseline: learning`;
}

const PLATE: Record<Storm['phase'], { text: string; cls: string }> = {
  OPEN: { text: 'Storm', cls: 'plate-storm' },
  FOLDED: { text: 'Folded', cls: 'plate-folded' },
  CLOSING: { text: 'Closing', cls: 'plate-folded' },
  CLOSED: { text: 'Closed', cls: 'plate-folded' },
  DISMISSED: { text: 'Dismissed', cls: 'plate-watch' },
};

function StormCard({ storm, jobs, state, reload }: { storm: Storm; jobs: JobView[]; state: State; reload: () => Promise<unknown> }) {
  const [reviewing, setReviewing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fold = approvedFolds(jobs);
  const runningFold = fold.find((j) => LIVE_FOLD.includes(j.status));
  const cascade = jobs.find((j) => j.kind === 'CASCADE' && j.status !== 'DISMISSED');
  const plate = PLATE[storm.phase];

  const act = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try {
      await fn();
      await reload();
    } catch (e) {
      setErr(errText(e));
    }
  };

  return (
    <article className="storm-card">
      <div className="storm-head">
        <span className={`plate ${plate.cls}`}>{plate.text}</span>
        <h2 className="banner">{bannerLine(storm, state.windowMin)}</h2>
        {storm.isDemo && <span className="plate plate-demo">Demo storm · sped up</span>}
      </div>
      <p className="muted storm-times">
        Started {hhmmss(storm.t0Ms)} · detected {hhmmss(storm.detectedMs)} · {storm.activity === 'ACTIVE' ? 'still arriving' : 'subsided'}
        {storm.parentKey ? ` · internal incident ${storm.parentKey}` : ''}
      </p>
      {err && <p className="fg-alert" role="alert">{err}</p>}

      {fold.map((j) => (
        <KeeperLog key={j.jobId} job={j} title="Fold" live={LIVE_FOLD.includes(j.status)} canAct={state.canAct} onChange={reload} parentKey={storm.parentKey} />
      ))}

      {cascade && cascade.status === 'PROPOSED' && <ProposedClose storm={storm} job={cascade} canAct={state.canAct} act={act} />}
      {cascade && cascade.status !== 'PROPOSED' && <KeeperLog job={cascade} title="Close" live={!cascade.terminal} canAct={state.canAct} onChange={reload} parentKey={storm.parentKey} />}

      {state.canAct && storm.phase === 'OPEN' && !runningFold && !reviewing && (
        <div className="actions">
          <button className="primary" onClick={() => setReviewing(true)}>
            Review storm
          </button>
          <button className="subtle" onClick={() => act(() => call('dismiss', { stormId: storm.stormId, what: 'storm' }))}>
            Not a storm (dismiss)
          </button>
        </div>
      )}
      {state.canAct && storm.phase === 'FOLDED' && !runningFold && !reviewing && cascade && (
        <div className="actions">
          <button className="subtle" onClick={() => setReviewing(true)}>
            Review new arrivals
          </button>
        </div>
      )}
      {reviewing && (
        <Review
          storm={storm}
          gauges={state.gauges}
          onDone={async () => {
            setReviewing(false);
            await reload();
          }}
        />
      )}
      {state.canAct && storm.phase === 'FOLDED' && !runningFold && !cascade && (
        <ResolveIncident
          storm={storm}
          act={act}
          secondary={
            reviewing ? null : (
              <button className="subtle" onClick={() => setReviewing(true)}>
                Review new arrivals
              </button>
            )
          }
        />
      )}
      {storm.phase !== 'CLOSED' && <RovoPrompt storm={storm} projectKey={state.project.key} />}
    </article>
  );
}

// ------------------------------------------------------------------ S3/S3b/S4: review, composer, approve
function Review({ storm, gauges, onDone }: { storm: Storm; gauges: Gauge[]; onDone: () => Promise<void> }) {
  const [sigma, setSigma] = useState<string[]>([]);
  const [p, setP] = useState<Preview | null>(null);
  const [s, setS] = useState(0);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [reply, setReply] = useState('');
  const [variants, setVariants] = useState<Record<string, string>>({});
  const [sugg, setSugg] = useState<Suggestion[]>([]);
  const proposalSeen = useRef<string | null>(null); // which proposal the local variants and exclusions came from
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const replyTouched = useRef(false); // the lead's own words are never replaced by a default or a proposal
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);

  useEffect(() => {
    setP(null);
    let stale = false; // a slower, older response must not land after a newer one
    call<Preview>('getPreview', { stormId: storm.stormId, serviceSet: sigma })
      .then((x) => {
        if (stale) return;
        setP(x);
        setS((cur) => (cur >= x.sFoldFloor ? cur : x.sFold));
        // A Rovo proposal pre-fills the reply and the per-row suggestions; it excludes only what the lead accepted. The
        // lead's own exclusions survive a reload (a ticked request type); keys outside the new fold are dropped below.
        // A different (newer or gone) proposal starts clean: nothing from the old one carries over.
        const same = proposalSeen.current === (x.proposal?.jobId ?? null);
        const accepted = (x.proposal?.suggestions ?? []).filter((q) => q.state === 'ACCEPTED').map((q) => q.issueKey);
        setExcluded((cur) => new Set([...(same ? cur : []), ...accepted]));
        setSugg(x.proposal?.suggestions ?? []);
        setVariants((cur) => ({ ...(x.proposal?.variants ?? {}), ...(same ? cur : {}) }));
        proposalSeen.current = x.proposal?.jobId ?? null;
        if (!replyTouched.current) setReply(x.proposal?.reply || DEFAULT_REPLY);
      })
      .catch((e: unknown) => !stale && setErr(errText(e)));
    return () => {
      stale = true;
    };
  }, [storm.stormId, sigma]);

  const decide = async (issueKey: string, accept: boolean) => {
    if (!p?.proposal) return;
    try {
      await call('decideSuggestion', { jobId: p.proposal.jobId, issueKey, accept });
      // Functional updaters: two quick clicks must both land (the closure's state is from before the first await).
      setSugg((cur) => cur.map((q) => (q.issueKey === issueKey ? { ...q, state: accept ? 'ACCEPTED' : 'KEPT' } : q)));
      setExcluded((cur) => (accept ? new Set([...cur, issueKey]) : new Set([...cur].filter((k) => k !== issueKey))));
    } catch (e) {
      setErr(errText(e));
    }
  };

  const view = useMemo(() => {
    if (!p) return null;
    const foldKeys = new Set(foldAt(p.rows, s));
    // Only keys inside the current fold can be excluded (Approve rejects any other): a stale key is simply not shown.
    const fold = p.rows.filter((r) => foldKeys.has(r.key) && !excluded.has(r.key));
    const gate = gateRefused(p.rows);
    const scored = p.rows.filter((r) => !foldKeys.has(r.key) && !gate.includes(r));
    const mine = p.rows.filter((r) => excluded.has(r.key) && foldKeys.has(r.key));
    const byOrg = new Map<string, Row[]>();
    for (const r of fold) {
      const org = r.orgNames?.[0] ?? (r.orgIds.length ? r.orgIds[0]! : 'No organization');
      byOrg.set(org, [...(byOrg.get(org) ?? []), r]);
    }
    const visibleSugg = sugg.filter((q) => foldKeys.has(q.issueKey));
    return { fold, gate, scored, mine, byOrg, orgs: new Set(fold.flatMap((r) => r.orgIds)).size, foldKeys, visibleSugg };
  }, [p, s, excluded, sugg]);

  const approve = async () => {
    if (!p || !view) return;
    setBusy(true);
    setErr(null);
    try {
      const keys = view.fold.map((r) => r.key);
      const orgs = new Set(view.fold.flatMap((r) => r.orgIds));
      const vs = Object.fromEntries(Object.entries(variants).filter(([org, body]) => orgs.has(org) && body.trim()));
      await call('approveFold', {
        previewId: p.previewId,
        sFold: s,
        keySetHash: await keySetHash(keys),
        replyCanonical: reply,
        excludedKeys: [...excluded].filter((k) => view.foldKeys.has(k)),
        variants: vs,
        ...(p.proposal ? { proposalJobId: p.proposal.jobId } : {}),
      });
      await onDone();
    } catch (e) {
      setErr(errText(e));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  if (err && !p) return <p className="fg-alert" role="alert">{err}</p>;
  if (!p || !view) return <p className="muted" role="status">Reading the storm window and scoring every request…</p>;
  const others = gauges.filter((g) => g.serviceKey !== storm.serviceKey);
  const refusedN = view.gate.length + view.scored.length + view.mine.length;
  const codeOnlyN = view.scored.filter((r) => r.codeOnly).length;
  const weakest = [...view.fold].sort((a, b) => a.score - b.score || compareKeys(a.key, b.key)).slice(0, WEAKEST);
  const firstOrg = view.byOrg.keys().next().value as string | undefined;
  const canApprove = reply.trim().length > 0 && view.fold.length > 0;
  const exclude = (key: string) => setExcluded((cur) => new Set([...cur, key]));

  const foldRow = (r: Row, evidence: boolean) => (
    <li key={r.key} className="row" title={r.matched.length ? `Matched: ${r.matched.join(' · ')}` : undefined}>
      <code className="key">{r.key}</code>
      <span className="sum">{r.summary}</span>
      <code className="score">{r.score.toFixed(2)}</code>
      <button className="row-act" aria-label={`Exclude ${r.key}`} onClick={() => exclude(r.key)}>
        Exclude
      </button>
      {evidence && r.matched.length > 0 && <span className="row-note muted">matched {r.matched.slice(0, 5).join(' · ')}</span>}
      {sugg
        .filter((q) => q.issueKey === r.key && q.state === 'PENDING')
        .map((q) => (
          <span key={q.issueKey} className="row-note rovo-note">
            Rovo suggests excluding: {q.reason}{' '}
            <button className="link" aria-label={`Accept Rovo's suggestion: exclude ${r.key}`} onClick={() => void decide(r.key, true)}>
              Accept
            </button>{' '}
            <button className="link" aria-label={`Keep ${r.key} in the fold`} onClick={() => void decide(r.key, false)}>
              Keep
            </button>
          </span>
        ))}
      {sugg.some((q) => q.issueKey === r.key && q.state === 'KEPT') && <span className="row-note muted">Rovo suggested excluding this; you kept it</span>}
    </li>
  );

  return (
    <div className="review">
      <div className="review-head">
        <h3 className="headline">
          <span>{view.fold.length} fold</span> <span className="dot">·</span> <span className="refused-ink">{refusedN} refused</span>
        </h3>
        <label className="slider">
          <span>
            Similarity threshold <strong>{s.toFixed(2)}</strong>
          </span>
          <input type="range" min={p.sFoldFloor} max={SLIDER_MAX} step={0.01} value={s} onChange={(e) => setS(Number(e.target.value))} />
          <span className="muted">The gate never moves: the score can only refuse inside it.</span>
        </label>
      </div>
      <p className="muted review-sum">
        {plural(view.fold.length + refusedN, 'request')} reviewed: the gate refused {view.gate.length}, the similarity score refused {view.scored.length}{' '}
        {codeOnlyN ? `(${view.scored.length - codeOnlyN} below ${s.toFixed(2)}, ${codeOnlyN} matching only on an error code)` : `below ${s.toFixed(2)}`}
        {view.mine.length ? `, you excluded ${view.mine.length}` : ''}.
      </p>
      {p.proposal && (
        <p className="proposal" role="status">
          <strong>Rovo proposed this fold{p.proposal.atMs ? ` at ${new Date(p.proposal.atMs).toISOString().slice(11, 16)} UTC` : ''}.</strong> It drafted the reply below and flagged {view.visibleSugg.length} request{view.visibleSugg.length === 1 ? '' : 's'} in this fold to take out. It can only remove requests,
          never add one, and nothing is linked or sent until you press Approve.
        </p>
      )}
      {p.truncated && <p className="fg-alert">More than 500 requests in the window: the storm&apos;s own requests are kept first, the oldest other requests are not shown.</p>}
      {view.fold.length === 0 && p.rows.some((r) => r.code === 'NOT_CUSTOMER') && (
        <p className="fg-alert" role="status">
          Requests raised by Jira users (agents, admins) are never folded, only customers&apos; requests are. To try Floodgate, use
          &ldquo;Seed a demo storm&rdquo; in the first-run checklist (labelled demo data), or raise requests from the customer portal as a customer.
        </p>
      )}
      {others.length > 0 && (
        <fieldset className="sigma">
          <legend>Possibly the same incident, filed under another request type. Include?</legend>
          {others.map((g) => (
            <label key={g.serviceKey}>
              <input
                type="checkbox"
                checked={sigma.includes(g.serviceKey)}
                onChange={(e) => setSigma(e.target.checked ? [...sigma, g.serviceKey] : sigma.filter((x) => x !== g.serviceKey))}
              />{' '}
              {service(g.serviceKey)} ({g.count})
            </label>
          ))}
        </fieldset>
      )}

      <div className="cols">
        <section aria-labelledby="fold-h">
          <h4 id="fold-h" className="col-h">
            Fold <span className="count">{view.fold.length}</span>
          </h4>
          {weakest.length > 0 && (
            <details className="group" open>
              <summary>
                Lowest scores <span className="muted">· check these first</span>
              </summary>
              <ul className="rows">{weakest.map((r) => foldRow(r, true))}</ul>
            </details>
          )}
          {[...view.byOrg.entries()].map(([org, rows]) => {
            const sc = rows.map((r) => r.score);
            return (
              <details key={org} className="group">
                <summary>
                  {org} <span className="muted">· {plural(rows.length, 'request')} · scores {Math.min(...sc).toFixed(2)}–{Math.max(...sc).toFixed(2)}</span>
                </summary>
                <ul className="rows">{[...rows].sort((a, b) => compareKeys(a.key, b.key)).map((r) => foldRow(r, false))}</ul>
              </details>
            );
          })}
        </section>
        <section aria-labelledby="refused-h">
          <h4 id="refused-h" className="col-h">
            Refused <span className="count refused-ink">{refusedN}</span>
          </h4>
          <p className="col-sub">Gate · fixed</p>
          <RefusedGroups rows={view.gate} t0Ms={storm.t0Ms} />
          <p className="col-sub">Similarity score · moves with the threshold</p>
          <RefusedGroups rows={view.scored.map((r) => ({ ...r, chip: r.chip ?? `Not similar enough (${r.score.toFixed(2)} < ${s.toFixed(2)})` }))} t0Ms={storm.t0Ms} threshold={s} />
          {view.mine.length > 0 && (
            <>
              <p className="col-sub">Excluded by you</p>
              <ul className="rows">
                {view.mine.map((r) => (
                  <li key={r.key} className="row">
                    <code className="key">{r.key}</code>
                    <span className="sum">{r.summary}</span>
                    <span />
                    <button
                      className="row-act"
                      aria-label={`Put ${r.key} back in the fold`}
                      onClick={() => (sugg.some((q) => q.issueKey === r.key) ? void decide(r.key, false) : setExcluded(new Set([...excluded].filter((k) => k !== r.key))))}
                    >
                      Put back
                    </button>
                    {sugg.some((q) => q.issueKey === r.key && q.state === 'ACCEPTED') && <span className="row-note muted">on Rovo&apos;s suggestion, accepted by you</span>}
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      </div>

      <section className="composer" aria-labelledby="reply-h">
        <h4 id="reply-h" className="col-h">
          Reply every folded customer gets, on their own request
        </h4>
        <div className="composer-grid">
          <textarea
            rows={5}
            aria-labelledby="reply-h"
            value={reply}
            onChange={(e) => {
              replyTouched.current = true;
              setReply(e.target.value);
            }}
          />
          <div className="portal-card" aria-label="What one customer sees">
            <div className="portal-who">What a customer{firstOrg ? ` at ${firstOrg}` : ''} sees on their own request</div>
            <p>{reply.trim() || 'Write the reply first.'}</p>
            <p className="portal-ref">
              <code>Ref FG-…</code> <em>Each reply ends with this job reference; its id is set when you approve.</em>
            </p>
          </div>
        </div>
        {Object.keys(variants).some((org) => view.fold.some((r) => r.orgIds.includes(org))) && (
          <div className="variants">
            <p className="col-sub">Replies written for one organization</p>
            {Object.keys(variants).filter((org) => view.fold.some((r) => r.orgIds.includes(org))).map((org) => (
              <label key={org}>
                {(() => {
                  const own = p.rows.find((r) => r.orgIds.includes(org));
                  return own?.orgNames?.[own.orgIds.indexOf(org)] ?? org;
                })()}
                <textarea rows={2} value={variants[org]} onChange={(e) => setVariants({ ...variants, [org]: e.target.value })} />
              </label>
            ))}
            <span className="muted">Each goes only to requests of that one organization. Everyone else gets the reply above.</span>
          </div>
        )}
      </section>
      {err && <p className="fg-alert" role="alert">{err}</p>}
      {!confirming ? (
        <div className="decide">
          <p className="decide-sum">
            {plural(view.fold.length, 'request')} from {plural(view.orgs, 'organization')} get your reply on their own request. {refusedN} refused stay in your queue, untouched.
          </p>
          <div className="actions">
            <button className="primary" disabled={!canApprove} onClick={() => setConfirming(true)}>
              Approve fold…
            </button>
            <button className="subtle" onClick={() => void onDone()}>
              Cancel
            </button>
            {!reply.trim() && view.fold.length > 0 && <span className="muted">Write the reply first.</span>}
          </div>
        </div>
      ) : (
        <div className="confirm" role="group" aria-labelledby="confirm-q">
          <p id="confirm-q">
            Fold {view.fold.length} requests under a new internal incident? {view.fold.length} requests from {view.orgs} organization{view.orgs === 1 ? '' : 's'} get the reply below on their own request. {refusedN}{' '}
            refused stay in your queue.
          </p>
          <blockquote>{reply}</blockquote>
          <div className="actions">
            <button ref={confirmRef} className="primary" disabled={busy} onClick={approve}>
              {busy ? 'Approving…' : 'Approve fold'}
            </button>
            <button className="subtle" onClick={() => setConfirming(false)}>
              Back
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const REASON: Record<string, string> = {
  BEFORE_STORM: 'Opened before the storm began',
  LINKED: 'Already linked to an issue',
  CLOSED: 'Already resolved',
  SERVICE: 'Another request type',
  OPTED_OUT: 'Marked do-not-fold by an agent',
  NOT_CUSTOMER: "Internal request, not a customer's",
  NOT_SIMILAR: 'Not similar enough',
};

/** Refusals grouped by their reason: each group is one stamp with a count; open it to see every request and its own stamp. */
function RefusedGroups({ rows, t0Ms, threshold }: { rows: Row[]; t0Ms: number; threshold?: number }) {
  if (!rows.length) return <p className="muted none">None.</p>;
  const groups = new Map<string, Row[]>();
  for (const r of [...rows].sort((a, b) => compareKeys(a.key, b.key))) {
    const code = r.code ?? 'NOT_SIMILAR';
    groups.set(code, [...(groups.get(code) ?? []), r]);
  }
  const label = (code: string) =>
    code === 'BEFORE_STORM' ? `${REASON[code]} (${hhmm(t0Ms)})` : code === 'NOT_SIMILAR' && threshold !== undefined ? `${REASON[code]} (below ${threshold.toFixed(2)}${rows.some((r) => r.codeOnly) ? ' or code-only match' : ''})` : (REASON[code] ?? code);
  // A request's own stamp: the server's chip, except times, which read in the viewer's own clock like the rest of the page.
  const stamp = (r: Row) => (r.code === 'BEFORE_STORM' ? label('BEFORE_STORM') : (r.chip ?? r.code ?? ''));
  return (
    <div className="refused">
      {[...groups.entries()].map(([code, rs]) => (
        <details key={code} className="group">
          <summary>
            <span className="stamp">{label(code)}</span> <span className="muted">· {rs.length}</span>
          </summary>
          <ul className="rows">
            {rs.map((r) => (
              <li key={r.key} className="row refused-row">
                <code className="key">{r.key}</code>
                <span className="sum">{r.summary}</span>
                {code !== 'BEFORE_STORM' && code !== 'CLOSED' && <span className="row-note stamp">{stamp(r)}</span>}
              </li>
            ))}
          </ul>
        </details>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ S5/S7: keeper's log
/** One ruled line of the keeper's log: what has happened to this request so far, in the order the executor does it. */
function logStep(i: LogItem, kind: JobView['kind'], parentKey: string | null): string {
  const fold: Record<string, string> = {
    PENDING: 'queued',
    LINKED: 'linked',
    REPLIED: 'linked · replied',
    TRANSITIONED: 'linked · replied · waiting',
    DONE: `linked · replied · waiting on ${parentKey ?? 'the incident'}`,
  };
  const close: Record<string, string> = { PENDING: 'queued', REPLIED: 'fix note posted', TRANSITIONED: 'fix note posted · resolved', DONE: 'fix note posted · resolved' };
  if (i.step === 'HELD_UNKNOWN') return 'confirming with Jira';
  if (i.step === 'SKIPPED') return `skipped${i.skipReason ? ` — ${skipText(i.skipReason)}` : ''}`;
  const replied = kind === 'CASCADE' ? closeStepText(i.step, i.skipReason) : null;
  if (replied) return replied;
  if (i.step === 'FAILED') return `failed${i.error ? ` — ${i.error}` : ''}`;
  return (kind === 'FOLD' ? fold : close)[i.step] ?? i.step.toLowerCase().replace('_', ' ');
}

function KeeperLog({ job, title, live, canAct, onChange, parentKey }: { job: JobView; title: string; live: boolean; canAct: boolean; onChange: () => Promise<unknown>; parentKey: string | null }) {
  const [items, setItems] = useState<LogItem[]>([]);
  const [j, setJ] = useState(job);
  const [err, setErr] = useState<string | null>(null);
  const reload = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    let alive = true;
    const load = () =>
      call<{ job: JobView; items: LogItem[] }>('jobLog', { jobId: job.jobId })
        .then((r) => {
          if (!alive) return;
          setItems(r.items);
          setJ(r.job);
          if (r.job.terminal && live) void onChange();
        })
        .catch((e: unknown) => alive && setErr(errText(e)));
    reload.current = async () => {
      await load();
    };
    void load();
    const t = live ? setInterval(load, LOG_POLL_MS) : undefined;
    return () => {
      alive = false;
      if (t) clearInterval(t);
    };
  }, [job.jobId, live, onChange]);

  const control = (op: string) =>
    call('jobControl', { jobId: j.jobId, op })
      .then(() => Promise.all([onChange(), reload.current()])) // the button flips now, not at the next poll
      .catch((e: unknown) => setErr(errText(e)));
  const pct = j.total ? Math.round((100 * (j.done + j.skipped + j.failed)) / j.total) : 0;
  const lines = logOrder(items).slice(0, 40); // exceptions first: a lead never scrolls 164 lines to find them
  const waiting = j.total - j.done;
  // a close item the customer wrote back on got the fix note but is still open: it is not "closed"
  const leftOpen = j.kind === 'CASCADE' ? items.filter((i) => closeStepText(i.step, i.skipReason) !== null).length : 0;
  const closed = Math.max(0, j.done - leftOpen);
  return (
    <div className="log">
      <div className="log-head">
        <span className="log-title">
          {title} · {isPaused(j) ? 'paused' : j.status.toLowerCase()}
        </span>
        {j.kind === 'FOLD' ? (
          <span className="log-count">
            Awaiting first reply <b>{j.total}</b> → <b className={waiting === 0 ? 'after-ink' : undefined}>{waiting}</b>
          </span>
        ) : (
          <span className="log-count">
            Closed <b className={closed === j.total ? 'after-ink' : undefined}>{closed}</b> of <b>{j.total}</b>
          </span>
        )}
        <span className="muted">
          {j.kind === 'CASCADE' ? `${closed} closed · ${leftOpen} left open · ` : `${j.done} done · `}
          {j.skipped} skipped · {j.failed} failed
        </span>
      </div>
      <div className="bar" role="progressbar" aria-label={`${title} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <div style={{ transform: `scaleX(${pct / 100})` }} />
      </div>
      {err && <p className="fg-alert">{err}</p>}
      <ol className="log-lines">
        {lines.map((i) => (
          <li key={i.key}>
            <span className="t">{hhmmss(i.atMs)}</span>
            <span className="k">{i.key}</span>
            <span className={i.step === 'DONE' ? 'v done' : i.step === 'FAILED' ? 'v failed' : 'v'}>{logStep(i, j.kind, parentKey)}</span>
          </li>
        ))}
      </ol>
      {canAct && !j.terminal && (
        <div className="actions">
          {j.pausedBy === 'floodgate' && (
            <span className="fg-alert" role="status">
              Stopped: {j.blockedReason ?? 'Floodgate needs something it cannot fix itself.'} Fix it, then Resume, or Cancel to end this job.
            </span>
          )}
          {isPaused(j) ? <button onClick={() => control('resume')}>Resume</button> : <button onClick={() => control('pause')}>Pause</button>}
          <button className="subtle" onClick={() => control('cancel')}>
            Cancel the rest
          </button>
        </div>
      )}
      {canAct && j.terminal && j.failed > 0 && <button onClick={() => control('retry')}>Retry {j.failed} failed</button>}
    </div>
  );
}

// ------------------------------------------------------------------ S6/S7: resolve and proposed close
function ResolveIncident({ storm, act, secondary }: { storm: Storm; act: (fn: () => Promise<unknown>) => Promise<void>; secondary?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('The incident behind your request is fixed. Please try again; if anything still looks wrong, reply here and we will pick it up.');
  if (!open)
    return (
      <div className="actions">
        <button className="primary" onClick={() => setOpen(true)}>
          Resolve incident…
        </button>
        {secondary}
      </div>
    );
  return (
    <div className="dialog" role="dialog" aria-label="Resolve incident">
      <p>
        Resolve {storm.parentKey} and close every folded request that is still linked and open. Each customer gets this note on their own request:
      </p>
      <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="actions">
        <button className="primary" disabled={!note.trim()} onClick={() => act(() => call('resolveIncident', { stormId: storm.stormId, fixNote: note }))}>
          Approve close
        </button>
        <button className="subtle" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function ProposedClose({ storm, job, canAct, act }: { storm: Storm; job: JobView; canAct: boolean; act: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [note, setNote] = useState(job.reply);
  return (
    <div className="proposal" role="status">
      <p>
        <strong>{storm.parentKey} was resolved in Jira.</strong> Review the fix note, then close the folded requests. Nothing has been posted to customers.
      </p>
      <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} disabled={!canAct} />
      {canAct && (
        <div className="actions">
          <button className="primary" disabled={!note.trim()} onClick={() => act(() => call('resolveIncident', { stormId: storm.stormId, fixNote: note }))}>
            Approve close
          </button>
          <button className="subtle" onClick={() => act(() => call('dismiss', { stormId: storm.stormId, what: 'cascade' }))}>
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ S8: history and report
interface HistoryRow {
  stormId: string;
  serviceKey: string;
  t0Ms: number;
  phase: string;
  peakV: number;
  isDemo: boolean;
  folded: number;
  parentKey: string | null;
}
interface Report {
  storm: Storm;
  fold: { approvedMs: number | null; finishedMs: number | null; durationMs: number | null; total: number; done: number; skipped: number; failed: number; status: string }[];
  cascade: { status: string; done: number; skipped: number; failed: number; customerReplied: number } | null;
  refusals: Record<string, number>;
  skips: Record<string, number>;
  estimate: { label: string; minutesPerRequest: number; minutes: number };
}

function HistoryTab() {
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    call<{ history: HistoryRow[] }>('getReport', {})
      .then((r) => setRows(r.history))
      .catch((e: unknown) => setErr(errText(e)));
  }, []);
  if (err) return <p className="fg-alert">{err}</p>;
  if (!rows) return <p className="muted">Loading…</p>;
  if (!rows.length) return <p>No storms yet.</p>;
  return (
    <section>
      <table className="table">
        <thead>
          <tr>
            <th>Started</th>
            <th>Request type</th>
            <th>Peak</th>
            <th>Folded</th>
            <th>State</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.stormId}>
              <td>
                {new Date(r.t0Ms).toLocaleDateString([], { month: 'short', day: 'numeric' })} {hhmm(r.t0Ms)}
              </td>
              <td>
                {service(r.serviceKey)}
                {r.isDemo ? ' (demo)' : ''}
              </td>
              <td>{r.peakV}</td>
              <td>{r.folded}</td>
              <td>{r.phase.toLowerCase()}</td>
              <td>
                <button className="link" onClick={() => setOpen(open === r.stormId ? null : r.stormId)}>
                  {open === r.stormId ? 'Hide' : 'Report'}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {open && <ReportView stormId={open} />}
    </section>
  );
}

function ReportView({ stormId }: { stormId: string }) {
  const [r, setR] = useState<Report | null>(null);
  useEffect(() => {
    call<{ report: Report }>('getReport', { stormId }).then((x) => setR(x.report));
  }, [stormId]);
  if (!r) return <p className="muted">Loading report…</p>;
  const secs = (ms: number | null) => (ms === null ? '—' : `${Math.round(ms / 1000)} s`);
  return (
    <div className="report">
      <h3>Storm report</h3>
      <ul>
        <li>
          Detected {new Date(r.storm.detectedMs).toLocaleDateString([], { month: 'short', day: 'numeric' })} {hhmmss(r.storm.detectedMs)} (started {hhmmss(r.storm.t0Ms)})
        </li>
        {r.fold.map((f, i) => (
          <li key={i}>
            Fold {i + 1}: {f.done} folded, {f.skipped} skipped, {f.failed} failed · approve → done in {secs(f.durationMs)} {PREVIEW ? '(simulated clock, not a measurement)' : '(measured)'}
          </li>
        ))}
        {r.cascade && (
          <li>
            Close: {r.cascade.done - r.cascade.customerReplied} closed, {r.cascade.customerReplied} left open (the customer wrote back), {r.cascade.skipped} skipped, {r.cascade.failed} failed ({r.cascade.status.toLowerCase()})
          </li>
        )}
        <li>
          Refused by reason:{' '}
          {Object.entries(r.refusals)
            .map(([k, n]) => `${k.toLowerCase().replace('_', ' ')} ${n}`)
            .join(' · ') || 'none'}
        </li>
      </ul>
      <p>
        <strong>Agent time saved (estimate): {r.estimate.minutes} min</strong> — {r.estimate.label}. Change the per-request minutes in Settings.
      </p>
    </div>
  );
}

// ------------------------------------------------------------------ settings
interface Settings {
  windowMin: number;
  kMult: number;
  nMin: number;
  sFold: number;
  sFoldFloor: number;
  minutesPerRequest: number;
  linkTypeName: string;
  pendingTransition: string | null;
  doneTransition: string | null;
  parentIssueTypeId: string | null;
}

function SettingsTab() {
  const [s, setS] = useState<Settings | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    call<Settings>('getSettings')
      .then(setS)
      .catch((e: unknown) => setMsg(errText(e)));
  }, []);
  if (!s) return <p className="muted">{msg ?? 'Loading…'}</p>;
  const num = (k: keyof Settings, label: string, step = 1) => (
    <label>
      {label} <input type="number" step={step} value={Number(s[k])} onChange={(e) => setS({ ...s, [k]: Number(e.target.value) })} />
    </label>
  );
  const text = (k: keyof Settings, label: string) => (
    <label>
      {label} <input value={(s[k] as string | null) ?? ''} onChange={(e) => setS({ ...s, [k]: e.target.value || null })} />
    </label>
  );
  const save = () =>
    call<Settings>('saveSettings', {
      windowMin: s.windowMin,
      kMult: s.kMult,
      nMin: s.nMin,
      sFold: s.sFold,
      minutesPerRequest: s.minutesPerRequest,
      linkTypeName: s.linkTypeName,
      pendingTransition: s.pendingTransition,
      doneTransition: s.doneTransition,
      parentIssueTypeId: s.parentIssueTypeId,
    })
      .then((x) => (setS(x), setMsg('Saved.')))
      .catch((e: unknown) => setMsg(errText(e)));
  return (
    <section className="settings">
      <FirstRun />
      <h3>Settings</h3>
      {num('windowMin', 'Storm window (minutes)')}
      {num('kMult', 'Storm at k × normal, k =')}
      {num('nMin', 'Never below (requests)')}
      {num('sFold', `Default similarity threshold (floor ${s.sFoldFloor})`, 0.01)}
      {num('minutesPerRequest', 'Minutes an agent spends per request (for the time-saved estimate)')}
      {text('linkTypeName', 'Link type')}
      {text('pendingTransition', '"Waiting on incident" transition name (empty = leave status)')}
      {text('doneTransition', 'Close transition name (empty = first into Done)')}
      {text('parentIssueTypeId', 'Issue type id for the internal incident')}
      <div className="actions">
        <button className="primary" onClick={save}>
          Save
        </button>
        {msg && <span className="muted">{msg}</span>}
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ diagnostics (FLOODGATE_DIAGNOSTICS=on only)
interface Step {
  step: string;
  ok: boolean;
  ms: number;
  detail: string;
}

/** Project-admin diagnostics: runs the Forge/JSM spike against one request and shows each step's result. */
function Diagnostics() {
  const [key, setKey] = useState('');
  const [doTransition, setDoTransition] = useState(false);
  const [steps, setSteps] = useState<Step[] | null>(null);
  const [probeId, setProbeId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await call<{ probeId: string; steps: Step[] }>('runSpike', { requestKey: key.trim().toUpperCase(), doTransition });
      setProbeId(r.probeId);
      setSteps(r.steps);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const refresh = async () => {
    if (!probeId) return;
    const r = await call<{ steps: Step[] }>('getSpike', { probeId });
    setSteps(r.steps);
  };

  return (
    <details className="diag">
      <summary>Diagnostics (project admins)</summary>
      <p>Runs each Floodgate API call once against a test request: it creates one internal parent issue, one link and one public test comment.</p>
      <label>
        Test request key <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="SUP-123" />
      </label>{' '}
      <label>
        <input type="checkbox" checked={doTransition} onChange={(e) => setDoTransition(e.target.checked)} /> also transition it
      </label>{' '}
      <button disabled={busy || !key} onClick={run}>
        {busy ? 'Running…' : 'Run spike'}
      </button>{' '}
      {probeId && <button onClick={refresh}>Refresh (async + trigger rows)</button>}
      {err && <p role="alert">{err}</p>}
      {steps && (
        <table className="table">
          <tbody>
            {steps.map((s) => (
              <tr key={s.step}>
                <td>{s.ok ? 'PASS' : 'FAIL'}</td>
                <td>{s.step}</td>
                <td align="right">{s.ms} ms</td>
                <td>{s.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </details>
  );
}
