/** D5 as a property: any reply that names another organization, another request's key or another reporter is caught. */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { foreignTokens } from '../src/core/replies';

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
