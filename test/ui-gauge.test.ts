/** The staff gauge's scale (static/queue-page/src/gauge.ts): the water never fills the staff, the flood line is visible. */
import { describe, expect, it } from 'vitest';
import { gaugeScale } from '../static/queue-page/src/gauge';

describe('staff gauge scale', () => {
  it('leaves headroom above the level, keeps the flood line at or below half the staff, numbers it 0 to top', () => {
    for (const [count, line] of [[0, 12], [5, 12], [22, 12], [129, 12], [3, 40], [1000, 60], [0, 1]] as const) {
      const g = gaugeScale(count, line);
      expect(g.top).toBeGreaterThanOrEqual(count * 1.15);
      expect(line / g.top).toBeLessThanOrEqual(0.5);
      expect(g.numerals[0]).toBe(0);
      expect(g.numerals.at(-1)).toBe(g.top);
      expect(g.numerals.length).toBeLessThanOrEqual(7);
      for (const m of g.minors) expect(g.numerals).not.toContain(m);
    }
  });
});
