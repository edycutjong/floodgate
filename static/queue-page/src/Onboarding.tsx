/**
 * S0 first run: the onboarding checklist (one fix per failed check), "Seed a demo storm" with the optional portal-check
 * email, the seeding progress plate (every step with a count, Retry on a failure) and "Remove demo data".
 */
import { invoke } from '@forge/bridge';
import { Mark, type MarkKind } from './Mark';
import { useCallback, useEffect, useState } from 'react';

export interface SeedView {
  seedJobId: string;
  step: 'PREFLIGHT' | 'ORGS' | 'CUSTOMERS' | 'PROBE' | 'PHASE1' | 'GAP' | 'PHASE2' | 'DONE' | 'FAILED' | 'REMOVING' | 'REMOVED';
  failedStep: string | null;
  lastError: string | null;
  startedMs: number;
  clockStartMs: number | null;
  setup: { orgs: number; orgsTotal: number; customers: number; customersTotal: number; probe: boolean };
  arrivals: { posted: number; total: number; phase1: number; gap: number; phase2: number; durationSec: number };
  mapping: Record<string, string> | null;
  skippedTypes: string[];
  dropped: number;
  portal: { acme: string; birchwood: string } | null;
  removed: number;
  compression: number;
}
interface Check {
  id: string;
  ok: boolean | null;
  title: string;
  detail: string;
  fix: 'createLinkType' | 'settings' | 'projectRoles' | null;
}
interface Onboarding {
  checks: Check[];
  ready: boolean;
  demoReady: boolean;
  canAdminProject: boolean;
  canAdminJira: boolean;
  seed: SeedView | null;
}

const call = <T,>(key: string, payload?: Record<string, unknown>) => invoke(key, payload) as Promise<T>;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error:\s*/, '');
export const SEEDING: SeedView['step'][] = ['PREFLIGHT', 'ORGS', 'CUSTOMERS', 'PROBE', 'PHASE1', 'GAP', 'PHASE2'];
const mmss = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export function FirstRun() {
  const [o, setO] = useState<Onboarding | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState('');
  const load = useCallback(
    () =>
      call<Onboarding>('getOnboarding')
        .then((x) => (setO(x), setErr(null)))
        .catch((e: unknown) => setErr(errText(e))),
    [],
  );
  useEffect(() => void load(), [load]);
  const running = o?.seed ? SEEDING.includes(o.seed.step) || o.seed.step === 'REMOVING' : false;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => {
      call<SeedView | null>('getSeed')
        .then((seed) => setO((cur) => (cur ? { ...cur, seed } : cur)))
        .catch(() => {});
    }, 3000);
    return () => clearInterval(t);
  }, [running]);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await load();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  if (!o) return <p className="muted">{err ?? 'Checking this project…'}</p>;
  const seed = o.seed;
  const canSeed = o.demoReady && o.canAdminProject && !running && (!seed || seed.step === 'REMOVED');
  const hasDemo = seed && seed.step !== 'REMOVED';
  return (
    <section className="first-run" aria-labelledby="fr-h">
      <h3 id="fr-h">First run</h3>
      <ul className="checks">
        {o.checks.map((c) => (
          <li key={c.id}>
            <span className={c.ok === true ? 'tick ok' : c.ok === false ? 'tick bad' : 'tick wait'} aria-label={c.ok === true ? 'passed' : c.ok === false ? 'needs a fix' : 'not checked yet'}>
              <Mark kind={c.ok === true ? 'ok' : c.ok === false ? 'bad' : 'wait'} />
            </span>
            <div>
              <strong>{c.title}</strong>
              <div className="muted">{c.detail}</div>
              {c.fix === 'createLinkType' &&
                (o.canAdminJira ? (
                  <button disabled={busy} onClick={() => act(() => call('createLinkType'))}>
                    Create it
                  </button>
                ) : (
                  <span className="muted"> Ask a Jira admin to open Floodgate and press “Create it”.</span>
                ))}
              {c.fix === 'settings' && <span className="muted"> Fix it in the settings below.</span>}
              {c.fix === 'projectRoles' && <span className="muted"> Ask a project admin to add you to a role with these permissions.</span>}
            </div>
          </li>
        ))}
      </ul>

      <h3>Demo storm</h3>
      {!seed || seed.step === 'REMOVED' ? (
        <div className="seed-form">
          <p>
            Creates 3 demo customer organizations, 56 demo customers on @example.com and about 200 requests (213 in the fixture), labelled{' '}
            <code>floodgate-demo</code>. Arrivals are replayed 10× faster, so the storm builds in minutes: watch the gauge on the Storm tab.
          </p>
          <label className="field">
            Portal-check email (optional)
            <input type="email" value={email} placeholder="you@company.com" onChange={(e) => setEmail(e.target.value)} />
            <span className="muted">We create 2 of the demo customers as your plus-addresses, one per company, so you can log in to the portal and see exactly what each company sees.</span>
          </label>
          <div className="actions">
            <button className="primary" disabled={!canSeed || busy} onClick={() => act(() => call('seedDemoStorm', { portalEmail: email.trim() || null }))}>
              Seed a demo storm
            </button>
            {!o.canAdminProject && <span className="muted">Project admins can seed demo data.</span>}
            {o.canAdminProject && !o.demoReady && <span className="muted">Fix the checklist first (the demo needs at least two request types).</span>}
          </div>
        </div>
      ) : (
        <SeedPlate seed={seed} />
      )}
      {seed?.step === 'FAILED' && (
        <div className="actions">
          <button className="primary" disabled={busy || !o.canAdminProject} onClick={() => act(() => call('retrySeed'))}>
            Retry
          </button>
          <span className="muted">Seeding resumes from the last completed step; nothing is created twice.</span>
        </div>
      )}
      {hasDemo && seed.step !== 'REMOVING' && (
        <div className="actions">
          <button disabled={busy || running || !o.canAdminProject} onClick={() => act(() => call('removeDemoData'))}>
            Remove demo data
          </button>
          <span className="muted">Deletes the demo requests and the 3 organizations. Demo customer accounts stay: Jira has no API to delete them.</span>
        </div>
      )}
      {err && (
        <p className="fg-alert" role="alert">
          {err}
        </p>
      )}
    </section>
  );
}

/** The progress plate: every step with a count and a mark — never a spinner without a number. */
export function SeedPlate({ seed, compact }: { seed: SeedView; compact?: boolean }) {
  const order = ['PREFLIGHT', 'ORGS', 'CUSTOMERS', 'PROBE', 'PHASE1', 'GAP', 'PHASE2', 'DONE'];
  const at = seed.step === 'FAILED' ? order.indexOf(seed.failedStep ?? 'PREFLIGHT') : order.indexOf(seed.step);
  const done = (s: string) => seed.step === 'DONE' || (at > order.indexOf(s) && at >= 0);
  const { phase1, gap, phase2, posted } = seed.arrivals;
  const p1 = Math.min(posted, phase1);
  const g = Math.min(Math.max(0, posted - phase1), gap);
  const p2 = Math.max(0, posted - phase1 - gap);
  const elapsed = Date.now() - seed.startedMs;
  const kind = (s: string): MarkKind => (done(s) ? 'ok' : seed.step === 'FAILED' && order[at] === s ? 'bad' : order[at] === s ? 'now' : 'wait');
  const mark = (s: string) => <Mark kind={kind(s)} />;
  if (seed.step === 'REMOVING') return <p className="plate-line">Removing demo data… {seed.removed} demo issues deleted so far.</p>;
  return (
    <div className={compact ? 'seed-plate compact' : 'seed-plate'} aria-live="polite">
      <div className="seed-head">
        <span className="plate plate-demo">{seed.step === 'DONE' ? 'Demo storm seeded' : seed.step === 'FAILED' ? 'Seeding stopped' : 'Seeding demo storm'}</span>
        <span className="muted">
          {mmss(elapsed)} since Seed · arrivals {seed.compression}× faster
        </span>
      </div>
      <ol className="seed-steps">
        <li>
          <span className={`tick ${kind('CUSTOMERS')}`}>{mark('CUSTOMERS')}</span> Setup: organizations {seed.setup.orgs}/{seed.setup.orgsTotal} · customers {seed.setup.customers}/{seed.setup.customersTotal}
        </li>
        <li>
          <span className={`tick ${kind('PROBE')}`}>{mark('PROBE')}</span> Identity probe: a request raised as a demo customer {seed.setup.probe ? 'reads back as that customer' : ''}
        </li>
        <li>
          <span className={`tick ${kind('PHASE1')}`}>{mark('PHASE1')}</span> Phase 1, a normal day: {p1}/{phase1} requests
        </li>
        <li>
          <span className={`tick ${kind('GAP')}`}>{mark('GAP')}</span> The gap, the gauge sits calm: {g}/{gap}
        </li>
        <li>
          <span className={`tick ${kind('PHASE2')}`}>{mark('PHASE2')}</span> Phase 2, the storm: {p2}/{phase2} requests{seed.step === 'PHASE2' ? ', the gauge climbs toward the flood line' : ''}
        </li>
      </ol>
      {!compact && seed.mapping && (
        <p className="muted">
          Storm service: <strong>{seed.mapping.login}</strong>; other services: {[...new Set(Object.entries(seed.mapping).filter(([k]) => k !== 'login').map(([, v]) => v))].join(', ')}.
          {seed.dropped > 0 && ` ${seed.dropped} background requests left out so no other request type looks like a storm.`}
          {seed.skippedTypes.length > 0 && ` Not used (required fields without a default): ${seed.skippedTypes.join(', ')}.`}
        </p>
      )}
      {!compact && seed.portal && (
        <p className="muted">
          Portal check: log in as <code>{seed.portal.acme}</code> (Acme Freight) and <code>{seed.portal.birchwood}</code> (Birchwood Dental).
        </p>
      )}
      {seed.step === 'FAILED' && seed.lastError && (
        <p className="fg-alert" role="alert">
          {seed.lastError}
        </p>
      )}
      {seed.step !== 'FAILED' && seed.lastError && <p className="muted">{seed.lastError}</p>}
    </div>
  );
}
