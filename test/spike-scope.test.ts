import { describe, expect, it } from 'vitest';
import { assertRequestInProject, isRequestKey, probeBelongsTo, spikeProbeId, triggerProbeId } from '../src/spike-scope';

const project = { id: '10001', key: 'SUP' };

describe('spike project scoping', () => {
  it('accepts a request Jira places in this project', () => expect(() => assertRequestInProject('SUP-7', '10001', project)).not.toThrow());
  it('refuses a request in another project, even with a look-alike key', () => {
    expect(() => assertRequestInProject('SUP-7', '10002', project)).toThrow('not in SUP');
    expect(() => assertRequestInProject('OPS-7', '10002', project)).toThrow();
  });
  it('trusts the project Jira reports, not the key prefix (moved issues keep old keys)', () =>
    expect(() => assertRequestInProject('OLD-3', '10001', project)).not.toThrow());
  it('isRequestKey screens input before any REST call', () => {
    expect(isRequestKey('SUP-7')).toBe(true);
    expect(isRequestKey('SUP-7/../x')).toBe(false);
    expect(isRequestKey(undefined)).toBe(false);
  });
  it('refuses malformed keys', () => expect(() => assertRequestInProject('sup-7; DROP', '10001', project)).toThrow('look like'));
  it('probe ids are project-bound with a dash boundary', () => {
    expect(probeBelongsTo(spikeProbeId('10001', '1'), '10001')).toBe(true);
    expect(probeBelongsTo(spikeProbeId('100011', '1'), '10001')).toBe(false);
    expect(probeBelongsTo(spikeProbeId('10001', '1'), '100011')).toBe(false);
    expect(probeBelongsTo('spike-10001-', '10001')).toBe(false);
    expect(probeBelongsTo('trigger-SUP-1', '10001')).toBe(false);
  });
  it('trigger evidence rows are readable by the same project only', () => {
    expect(probeBelongsTo(triggerProbeId('10001', 'SUP-9'), '10001')).toBe(true);
    expect(probeBelongsTo(triggerProbeId('10001', 'SUP-9'), '10002')).toBe(false);
  });
});
