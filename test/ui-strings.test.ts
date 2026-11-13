/** D3 and D7 on the judged surface: the queue page never says "merge"; the time saved is labelled an estimate. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ui = readFileSync(join(__dirname, '../static/queue-page/src/App.tsx'), 'utf8');
const customerText = ['../src/flow/cascade.ts', '../src/flow/executor.ts', '../src/core/replies.ts'].map((p) => readFileSync(join(__dirname, p), 'utf8')).join('\n');
const s0 = readFileSync(join(__dirname, '../static/queue-page/src/Onboarding.tsx'), 'utf8');
const agent = readFileSync(join(__dirname, '../manifest.yml'), 'utf8');

describe('judge-facing strings', () => {
  it('D3: no "merge" in the queue page or the agent prompt; fold and link are the words', () => {
    expect(ui).not.toMatch(/\bmerg(e|es|ed|ing)\b/i);
    expect(agent).not.toMatch(/\bmerg(e|es|ed|ing)\b/i);
    expect(customerText).not.toMatch(/\bmerg(e|es|ed|ing)\b/i); // fix notes, parent text, replies
    expect(ui).toMatch(/Approve fold/);
  });
  it('D7: handle-time saved is labelled an estimate and points at the editable minutes', () => {
    expect(ui).toMatch(/Agent time saved \(estimate\)/);
    expect(ui).toMatch(/Minutes an agent spends per request/);
  });
  it('D1: the queue page is the only place a fold or close is approved, and it asks first', () => {
    expect(ui).toMatch(/Fold \{view\.fold\.length\} requests under a new internal incident\?/);
    expect(ui).toMatch(/Nothing has been posted to customers/);
  });
  it('agent: the page says Rovo only proposes, hints with a copyable prompt (never assumes chat), and errors are retryable', () => {
    expect(ui).toMatch(/Copy prompt/);
    expect(ui).toMatch(/it cannot approve, post to customers or add a request/);
    expect(ui).toMatch(/Rovo proposed this fold/);
    expect(ui).toMatch(/Nothing was changed\./);
    expect(ui).toMatch(/Try again/);
  });
  it('S0: the seeder discloses what it creates, labels it demo data, and says customer accounts remain', () => {
    expect(s0).not.toMatch(/\bmerg(e|es|ed|ing)\b/i);
    expect(s0).toMatch(/3 demo customer organizations, 56 demo customers on @example.com/);
    expect(s0).toMatch(/floodgate-demo/);
    expect(s0).toMatch(/Demo customer accounts stay: Jira has no API to delete them/);
    expect(s0).toMatch(/plus-addresses, one per company/);
    expect(s0).toMatch(/nothing is created twice/);
  });
});
