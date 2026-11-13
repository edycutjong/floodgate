/** D5 as a property: any reply that names another organization, another request's key or another reporter is caught. */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { foreignTokens, withRef } from '../src/core/replies';

const word = fc.stringMatching(/^[A-Z][a-z]{3,9}$/);
const party = fc.record({
  key: fc.integer({ min: 1, max: 9999 }).map((n) => `SUP-${n}`),
  orgId: fc.integer({ min: 1, max: 999 }).map(String),
  orgName: fc.tuple(word, word).map(([a, b]) => `${a} ${b}`),
  reporterName: fc.tuple(word, word).map(([a, b]) => `${a} ${b}`),
});
const filler = fc.array(fc.constantFrom('We', 'are', 'working', 'on', 'the', 'sign-in', 'fix', 'thanks', 'for', 'waiting'), { maxLength: 8 }).map((w) => w.join(' '));

describe('D5 boundary property', () => {
  it('a token from another party is always found; the own party never is', () => {
    fc.assert(
      fc.property(party, fc.array(party, { minLength: 1, maxLength: 4 }), fc.nat(), fc.constantFrom('key', 'orgName', 'reporterName'), filler, filler, (self, others, pick, field, pre, post) => {
        const distinct = others.filter((o) => o.key !== self.key && o.orgId !== self.orgId && o.orgName !== self.orgName && o.reporterName !== self.reporterName);
        fc.pre(distinct.length > 0);
        const other = distinct[pick % distinct.length]!;
        const ctx = {
          self: { key: self.key, orgIds: [self.orgId], orgNames: [self.orgName], reporterName: self.reporterName },
          others: [self, ...distinct].map((o) => ({ key: o.key, orgIds: [o.orgId], orgNames: [o.orgName], reporterName: o.reporterName })),
        };
        const leak = other[field as 'key' | 'orgName' | 'reporterName'];
        expect(foreignTokens(`${pre} ${leak} ${post}`, ctx).length).toBeGreaterThan(0);
        expect(foreignTokens(`${pre} ${self.orgName}, ${self.reporterName}, ${self.key} ${post}`, ctx)).toEqual([]);
      }),
      { numRuns: 300 },
    );
  });
});

describe('boundary hardening (a2a r03)', () => {
  const others = [{ key: 'SUP-601', orgIds: ['o2'], orgNames: ['AB'], reporterName: 'Li' }];
  const self = { key: 'SUP-600', orgIds: ['o1'], orgNames: ['Acme Freight'], reporterName: 'Dana Reyes' };
  const ctx = { self, others, projectKey: 'SUP', internalKeys: ['SUP-1'] };
  it('another request key in any case is refused, listed or not; the request\'s own key and error codes are fine', () => {
    expect(foreignTokens('see sup-601 for details', ctx)).toContain('SUP-601');
    expect(foreignTokens('same as SUP-777', ctx)).toEqual(['SUP-777']);
    expect(foreignTokens('Your request SUP-600: AUTH-502 is fixed', ctx)).toEqual([]);
  });
  it('a two-letter organization or reporter is refused as a whole word with its case; the common word is not', () => {
    expect(foreignTokens('AB is affected too', ctx)).toEqual(['AB']);
    expect(foreignTokens('Li reported it first', ctx)).toEqual(['Li']);
    expect(foreignTokens('the lab and a li element', ctx)).toEqual([]);
  });
  it('the Ref line is ours and never trips the key rule', () => {
    expect(foreignTokens(withRef('We are on it.', '3f9a1b2c-0000'), ctx)).toEqual([]);
  });

  it('an org id is matched only as a bare number, never inside a request key or an error code', () => {
    const ctx = {
      self: { key: 'SUP-597', orgIds: ['11'], orgNames: ['Acme Freight'] },
      others: [{ key: 'SUP-600', orgIds: ['597'], orgNames: ['Birchwood Dental'] }, { key: 'SUP-601', orgIds: ['502'], orgNames: ['Cobalt Labs'] }],
    };
    expect(foreignTokens('Your request SUP-597 is linked; the AUTH-502 sign-in error is being fixed.', ctx)).toEqual([]);
    expect(foreignTokens('Organization 502 is affected too.', ctx)).toEqual(['502']);
    expect(foreignTokens('Updates go through org-597 and organization-502.', ctx).sort()).toEqual(['502', '597']);
  });
});

describe('the ref-line exemption', () => {
  const ctx = { self: { key: 'SUP-1', orgIds: ['11'], orgNames: ['Birchwood Dental'] }, others: [{ key: 'SUP-999', orgIds: ['12'], orgNames: ['Acme Freight'] }], projectKey: 'SUP' };
  it('covers only the generated last line; a lookalike in the text is scanned', () => {
    expect(foreignTokens(withRef('We are fixing sign-in.', '0f3a9c2e-1111-2222-3333-444455556666'), ctx)).toEqual([]);
    expect(foreignTokens(withRef('We are fixing sign-in.', 'cascade-9b8a7c6d-1111'), ctx)).toEqual([]);
    expect(foreignTokens('Please see Ref FG-SUP-999 for details.', ctx)).toEqual(['SUP-999']);
    expect(foreignTokens('Please see Ref FG-Acme Freight.', ctx)).toEqual(['Acme Freight']);
  });
});
