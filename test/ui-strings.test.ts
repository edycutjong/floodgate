/** D3 and D7 on the judged surface: the queue page never says "merge"; the time saved is labelled an estimate. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ui = readFileSync(join(__dirname, '../static/queue-page/src/App.tsx'), 'utf8');
const agent = readFileSync(join(__dirname, '../manifest.yml'), 'utf8');

describe('judge-facing strings', () => {
  it('D3: no "merge" in the queue page or the agent prompt; fold and link are the words', () => {
    expect(ui).not.toMatch(/\bmerg(e|es|ed|ing)\b/i);
    expect(agent).not.toMatch(/\bmerg(e|es|ed|ing)\b/i);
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
});
