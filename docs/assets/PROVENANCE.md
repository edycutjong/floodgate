# Images on the install page

Every product image under `screens/` is the shipped queue page (`static/queue-page`) rendered by `npm run preview`
(scripts/preview.ts): the real resolvers in `src/app.ts` over the in-memory Jira double used by the tests, with the demo
fixture seeded by the in-app seeder. It is not a Jira site: one viewer with every permission, no network, and a simulated
clock, so no time shown in these images is a measurement. Live-site screenshots replace them after the production install.

| File | Screen |
|---|---|
| screens/s3-review.webp | the review after "Review storm" (164 fold · 23 refused) |
| screens/s2-storm.webp | the Storm tab: gauge and storm card |
| screens/s6-folded.webp | after Approve: the folded storm and the keeper's log |
| screens/s3-reply.webp | the reply composer, the customer preview and the decision bar |
| og.png | the link-preview card: this page's hero gauge and the review counts above, composed from this page and rendered headless |

The counts match `evidence/preview-snapshot.json` (`npm run preview -- --snapshot evidence/preview-snapshot.json`).
Fonts: Barlow and Barlow Condensed, SIL Open Font License 1.1 (`fonts/OFL.txt`).
