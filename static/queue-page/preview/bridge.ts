/**
 * Local preview only (`npm run preview`): stands in for @forge/bridge so the real queue page talks to
 * scripts/preview.ts over HTTP. Aliased in vite.preview.config.ts; the Forge build never sees this file.
 */
export async function invoke(key: string, payload?: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`/__invoke/${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  });
  const body = (await res.json()) as { ok: boolean; value?: unknown; error?: string };
  if (!body.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body.value;
}

/** No host theme outside Jira: the page uses its light-mode fallbacks (the same values as the ADS light tokens). */
export const view = { theme: { enable: async () => undefined } };
