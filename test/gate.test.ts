import { describe, expect, it } from 'vitest';
import { GATE_ORDER, gateCheck, gateChip, OPT_OUT_LABEL } from '../src/core/gate';
import type { Req } from '../src/core/types';

const base: Req = {
  key: 'SUP-1',
  service: 'login',
  createdMs: 1000,
  summary: 'SSO login fails',
  description: '',
  statusCategory: 'new',
  linked: false,
  labels: [],
  isCustomer: true,
  orgId: 'acme',
};
const g = { sigma: new Set(['login']), t0: 500 };

describe('deterministic gate', () => {
  it('passes a clean in-window customer request', () => expect(gateCheck(base, g)).toBeNull());
  it.each([
    ['SERVICE', { service: 'billing' }],
    ['BEFORE_STORM', { createdMs: 499 }],
    ['CLOSED', { statusCategory: 'done' as const }],
    ['LINKED', { linked: true }],
    ['OPTED_OUT', { labels: [OPT_OUT_LABEL] }],
    ['NOT_CUSTOMER', { isCustomer: false }],
  ])('refuses %s', (code, patch) => expect(gateCheck({ ...base, ...patch }, g)).toBe(code));

  it('refuses by the FIRST failing rule in order', () => {
    const all: Req = { ...base, service: 'billing', createdMs: 1, statusCategory: 'done', linked: true, labels: [OPT_OUT_LABEL], isCustomer: false };
    expect(gateCheck(all, g)).toBe('SERVICE');
    expect(gateCheck({ ...all, service: 'login' }, g)).toBe('BEFORE_STORM');
    expect(gateCheck({ ...all, service: 'login', createdMs: 600 }, g)).toBe('CLOSED');
    expect(GATE_ORDER).toEqual(['SERVICE', 'BEFORE_STORM', 'CLOSED', 'LINKED', 'OPTED_OUT', 'NOT_CUSTOMER']);
  });
  it('a lead-ticked service joins Σ', () => {
    expect(gateCheck({ ...base, service: 'billing' }, { sigma: new Set(['login', 'billing']), t0: 500 })).toBeNull();
  });
  it('t0 is inclusive', () => expect(gateCheck({ ...base, createdMs: 500 }, g)).toBeNull());
  it('chips carry the reason a human can check', () => {
    const ctx = { serviceName: (id: string) => (id === 'billing' ? 'Billing' : id), formatTime: () => '13:52' };
    expect(gateChip('SERVICE', { ...base, service: 'billing' }, ctx, 500)).toBe("Filed under Billing, not this storm's request type");
    expect(gateChip('BEFORE_STORM', base, ctx, 500)).toBe('Opened before the storm began (13:52)');
    expect(gateChip('LINKED', { ...base, linkedTo: 'SUP-120' }, ctx, 500)).toBe('Already linked to SUP-120');
  });
});
