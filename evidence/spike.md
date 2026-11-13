# Forge / JSM spike evidence

Status on 2026-11-14: **not yet run on a live site.** The Atlassian API token was not available yet, so nothing below
has been called against Jira. Every row is filled from a real run on the dev site, never by hand.

How to reproduce (after `forge deploy` + `forge install`): open **Floodgate** in a service project's Queues sidebar →
**Diagnostics (project admins)** → enter a test request key → **Run spike** → **Refresh** after ~30 s for the async and
trigger rows. Each step writes one `spike_probe` row (ids and timings only, no customer text).

| Step | Call | Result | ms | Detail |
|---|---|---|---|---|
| sql-write-read | Forge SQL insert + select | not run | | |
| jsm-get-request | `GET /rest/servicedeskapi/request/{key}` | not run | | |
| jsm-participants | `GET /rest/servicedeskapi/request/{key}/participant` | not run | | |
| jira-organizations | `GET /rest/api/3/field` + issue Organizations field | not run | | |
| jira-link-types | `GET /rest/api/3/issueLinkType` | not run | | |
| jira-create-parent | `POST /rest/api/3/issue` | not run | | |
| jira-create-link | `POST /rest/api/3/issueLink` + read-back (link direction) | not run | | |
| jsm-public-comment | `POST /rest/servicedeskapi/request/{key}/comment` (public) | not run | | |
| jira-property | `PUT` + `GET /rest/api/3/issue/{key}/properties/floodgate` | not run | | |
| jira-transitions | `GET …/transitions?expand=transitions.fields` (+ optional `POST`) | not run | | |
| async-push / async-consume | `@forge/events` Queue push → `fold-queue` consumer | not run | | |
| trigger-created | `avi:jira:created:issue` for the app-created parent | not run | | |
| queue page | `jiraServiceManagement:queuePage` renders `getState` | not run | | |
| Rovo `get-storm` | agent action round-trip in Rovo chat | not run | | |

Offline coverage of the same calls (paths, bodies, paging, retry classification): `test/jira-client.test.ts`.
