/** Forge adapter for the transport: `requestJira` with `route`, as the app or as the invoking user. */
import api, { route } from '@forge/api';
import { parseRetryAfter, type HttpResult, type Method, type PathT, type Transport } from './client';

export function forgeTransport(as: 'app' | 'user' = 'app'): Transport {
  return {
    async request(method: Method, path: PathT, body?: unknown, extra?: Record<string, string>): Promise<HttpResult> {
      const r = route(path.strings as unknown as TemplateStringsArray, ...path.values);
      const who = as === 'app' ? api.asApp() : api.asUser();
      const res = await who.requestJira(r, {
        method,
        headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(extra ?? {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        /* keep text */
      }
      const ra = res.headers.get('Retry-After');
      return { status: res.status, retryAfterSec: parseRetryAfter(ra), body: parsed };
    },
  };
}
