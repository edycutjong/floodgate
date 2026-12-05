# Images and code on the Floodgate pages

- `lab.js`: the repository's own `src/core` (storm math, gate, scorer, `foldAt`), `src/flow/preview.ts` (`notSimilarChip`),
  `fixtures/generate.ts`, `scripts/sim-decoy-storm.ts` (`toReqs`, `simulate`) and the queue page's `gaugeScale()`, bundled with
  esbuild for the browser. The page build runs it in Node and checks it reproduces `evidence/sim-seed-a.json` (seed A, demo
  profile, 5 request types, background 24): 187 requests reviewed, 164 fold, 23 refused, detection at
  13.5 s, peak 129. It reads no network and writes nowhere.
- `screens/*.webp`: the shipped queue page rendered by `npm run preview` (the real resolvers over the in-memory Jira double
  used by the tests, demo fixture seeded by the in-app seeder), captured 2026-12-05. Not a Jira site: one viewer with every
  permission, no network, a simulated clock, so no time in these images is a measurement.
  `fold-01` … `fold-07` are seven captures of one run after Approve (awaiting first reply 164 → 150 → 120 → 90 → 60 → 35 → 5 → 0).
- `og.png`: the link-preview card, rendered headless from these pages' own recorder and tokens.
- Fonts: Barlow and Barlow Condensed, SIL Open Font License 1.1 (`fonts/OFL.txt`).
