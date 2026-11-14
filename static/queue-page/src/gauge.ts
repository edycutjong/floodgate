// Pure helpers for the staff gauge (no React), unit-tested from the root test suite.

/** Staff-gauge scale: headroom above both the level and the flood line, numbered in 1-2-5 steps (at most 7 numerals, 0 included). */
export function gaugeScale(count: number, line: number) {
  const want = Math.max(line * 2, count * 1.15, 4);
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000].find((x) => want / x <= 6) ?? 10_000;
  const top = Math.ceil(want / step) * step;
  const minor = step >= 5 ? step / 5 : step >= 2 ? step / 2 : 0;
  const numerals = Array.from({ length: top / step + 1 }, (_, i) => i * step);
  const minors = minor ? Array.from({ length: top / minor + 1 }, (_, i) => i * minor).filter((n) => n % step !== 0) : [];
  return { top, numerals, minors };
}
