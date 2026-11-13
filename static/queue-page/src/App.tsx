import { invoke } from '@forge/bridge';
import { useEffect, useState } from 'react';

interface ServiceGauge {
  serviceKey: string;
  count: number;
  threshold: number;
}
interface State {
  project: { id: string; key: string };
  windowMin: number;
  services: ServiceGauge[];
  at: number;
}
interface Step {
  step: string;
  ok: boolean;
  ms: number;
  detail: string;
}

const POLL_MS = 15_000;

/** Resolver calls return the resolver's own object (no metadata wrapper for these keys). */
const call = <T,>(key: string, payload?: Record<string, unknown>) => invoke(key, payload) as Promise<T>;

export function App() {
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      call<State>('getState')
        .then((s) => alive && (setState(s), setError(null)))
        .catch((e: unknown) => alive && setError(String(e)));
    load();
    const t = setInterval(load, POLL_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  return (
    <main style={{ fontFamily: 'var(--ds-font-family-body, system-ui)', padding: 24, maxWidth: 960 }}>
      <h1 style={{ margin: '0 0 4px' }}>Floodgate</h1>
      <p style={{ margin: '0 0 24px', color: 'var(--ds-text-subtle, #44546f)' }}>
        Storm watch for {state?.project.key ?? 'this project'} · requests per request type over the last {state?.windowMin ?? 15} minutes.
      </p>
      {error && <p role="alert">Could not load: {error}</p>}
      {state && state.services.length === 0 && <p>No requests in the window. No storm.</p>}
      {state && state.services.length > 0 && (
        <table>
          <thead>
            <tr>
              <th align="left">Request type</th>
              <th align="right">Last {state.windowMin} min</th>
              <th align="right">Storm at</th>
            </tr>
          </thead>
          <tbody>
            {state.services.map((s) => (
              <tr key={s.serviceKey}>
                <td>{s.serviceKey}</td>
                <td align="right">{s.count}</td>
                <td align="right">{s.threshold}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Diagnostics />
    </main>
  );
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
      setErr(String(e));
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
    <details style={{ marginTop: 32 }}>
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
        <table>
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
