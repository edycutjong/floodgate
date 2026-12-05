# Contributing to Floodgate

Thanks for your interest in improving Floodgate.

## Getting started
1. Fork the repo and branch from `main`: `git checkout -b feat/your-change`
2. Use Node 22 (the Forge runtime is `nodejs22.x`): `nvm use 22`
3. Install: `npm ci`
4. See the queue page without a Jira site: `npm run preview` (real UI and resolvers over the in-memory Jira double; not a Jira site)
5. On a Jira Service Management site: `npx -y @forge/cli@latest register`, then `forge deploy` and `forge install` (see README → Installation)

## Before you open a PR
- `npm run ci` passes: typecheck, lint, 287 unit/property tests, seeder plan, the decoy-storm suite (fails on any false fold), Custom UI build, manifest check.
- `npm run e2e` passes (Playwright on the local preview).
- A change to the gate or the scorer must keep **0 false folds** in `npm run sim -- --check`; name a regression test after the defect it pins.
- Commits follow the Angular convention (`feat:`, `fix:`, `perf:`, `docs:`, `chore:`, `test:`, `refactor:`, `ci:`). Releases are cut automatically from them: `fix`/`perf` → patch, `feat` → minor, `feat!` or `BREAKING CHANGE:` → major.

## Reporting bugs and requesting features
Open an issue with the templates. For security issues, see [SECURITY.md](../SECURITY.md) and do not open a public issue.
