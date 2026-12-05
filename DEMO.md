# Floodgate: judge test script

Status: Floodgate is deployed to Forge production and installed on a Codegeist development site (2026-12-05). This
script has been run **offline** (in-process fakes and the seeded fixture); the timed live run on a Jira site is pending.
Install link: [install Floodgate on your Jira site](https://developer.atlassian.com/console/install/65c47cb0-de85-43b4-9c26-1b781c21895f?signature=AYABeOH4GuOWVmXeTKJUaWn5QG0AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBV6a97bNiXSaFeiWJoJmutwAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDMTGSTKtiPNaBWcNbAIBEIA7AJMdfZ2YOg%2B1rFssZ8vL8hUPvsfdhehys%2FAdororoRdWCS1fJxhCGEhaYjyMk4%2BMqAWfKW4j0M6HE%2F4AB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgGEcsTp2FFRahq4KcjfHw44AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMkf5FMJ7BTaxmoTJUAgEQgDvFWIakrJxev2HVpLy2ZYDn%2BkbD4DShhY0saphfKXwWYhrIYoHEK4MJe5qPev0n4MxAqm%2FoHFdwA%2BY9SQAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAUTMTPVAMVSfDyAyhM7CoPsAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxwnw3v0I%2FkFO56BJ8CARCAOxM7c4BKjjTiz%2Fp1OL2z0Xy70Mvl5pNPiS78yzH69WnqK7639%2B7covsC56HyyK7MxcHBD%2B%2F27i677r7%2FAgAAAAAMAAAQAAAAAAAAAAAAAAAAAEqQtXzux0J4HSppC5W%2FR9%2F%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJXWJBnZKSGa5aDGyb2kO%2BE5wo5pHuqnOUKZtTP%2BOhZreasXenxyjXxWG4D9b%2BfDG%2FV0Im22hC%2BbKeJiqTafGiCdzo%3D&product=jira). Numbers on this page come
from [`evidence/`](evidence/) and `npm run sim`; none is a live measurement.

## What you need

- A Jira Service Management site with at least one service project, and you as a site admin.
- Optional: Rovo enabled, for step 7.

## Steps (about 13 minutes of seeded replay plus setup, setup not yet timed)

1. **Install** from the [installation link](https://developer.atlassian.com/console/install/65c47cb0-de85-43b4-9c26-1b781c21895f?signature=AYABeOH4GuOWVmXeTKJUaWn5QG0AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBV6a97bNiXSaFeiWJoJmutwAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDMTGSTKtiPNaBWcNbAIBEIA7AJMdfZ2YOg%2B1rFssZ8vL8hUPvsfdhehys%2FAdororoRdWCS1fJxhCGEhaYjyMk4%2BMqAWfKW4j0M6HE%2F4AB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgGEcsTp2FFRahq4KcjfHw44AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMkf5FMJ7BTaxmoTJUAgEQgDvFWIakrJxev2HVpLy2ZYDn%2BkbD4DShhY0saphfKXwWYhrIYoHEK4MJe5qPev0n4MxAqm%2FoHFdwA%2BY9SQAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAUTMTPVAMVSfDyAyhM7CoPsAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxwnw3v0I%2FkFO56BJ8CARCAOxM7c4BKjjTiz%2Fp1OL2z0Xy70Mvl5pNPiS78yzH69WnqK7639%2B7covsC56HyyK7MxcHBD%2B%2F27i677r7%2FAgAAAAAMAAAQAAAAAAAAAAAAAAAAAEqQtXzux0J4HSppC5W%2FR9%2F%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJXWJBnZKSGa5aDGyb2kO%2BE5wo5pHuqnOUKZtTP%2BOhZreasXenxyjXxWG4D9b%2BfDG%2FV0Im22hC%2BbKeJiqTafGiCdzo%3D&product=jira) on your test site, choosing Jira.
2. **Open Floodgate once.** In a service project, open the queue page called **Floodgate**. The onboarding checks
   (service project, link type, parent type, transitions, permissions, reply author) run and show pass or fail with a fix
   for each. The link type `Problem/Incident` ("is caused by" / "causes") is the one fix Floodgate can create itself, for
   Jira admins.
3. **Seed a demo storm.** Open the **Settings** tab and press **Seed a demo storm**. It creates 3 demo customer organizations, 56 demo customers on
   `@example.com` and 213 requests, with arrivals replayed 10 times faster than the real timeline. A progress plate shows
   the phases. The storm banner appears about 9 minutes after the replay clock starts (its quiet phase lasts 540 s at 10 times speed); the whole replay takes about 13 minutes. Setup before the clock starts (organizations and customers via Jira REST) is not yet timed.
   Remove everything with **Remove demo data** at any time.
   *Requests raised by Jira users (agents or admins) never fold: only customer requests are eligible. The demo storm
   uses demo customer requests.*
4. **Review.** Open the storm banner. You see the fold set and, separately, the refused requests, each with its reason
   code and score. In the seeded fixture 170 requests belong to the storm; on seed A the run folded 164 (96.5 %) and
   refused 23: 7 `BEFORE_STORM`, 11 `NOT_SIMILAR` (the how-to and error-code-only look-alikes, plus 6 storm members the
   scorer was not sure of), 2 `LINKED`, 2 `SERVICE`, 1 `CLOSED`. Open any refused row and read why.
5. **Approve fold.** Press **Approve fold…**, check the reply text (one variant per organization is available), and
   confirm. Nothing is linked or sent before this press. The job runs in the background; the page shows progress. Each
   folded request is linked to the internal parent and gets the reply as a public comment on its own request.
6. **Check the org boundary.** Open two folded requests from different demo organizations: each carries only its own
   reply. Open a refused request: it is untouched and still in the agent queue.
7. **Ask Rovo (optional).** In Rovo chat choose the **Floodgate** agent and ask: "Is there a request storm in my service
   project right now?", then "Why was SUP-1 not folded?" (use a refused key from step 4), then "Draft the reply for the
   current storm and propose the fold". The agent stores a proposal, which appears as a banner on the queue page. It
   cannot approve. Its action `propose-fold` needs the same Jira permissions as approving.
8. **Resolve the parent.** Resolve the parent request in Jira (or press **Resolve incident…** on the queue page). When
   the page shows that the parent was resolved, review the fix note and press **Approve close**. Every folded request that
   is still linked and open gets the note on its own request and is closed, except one the customer has written back on
   (note posted, request left open) and one an agent has reopened, unlinked or opted out since the fold (skipped).

## What to expect, and what is measured

| Item | Value | Source |
|---|---|---|
| Fixture | 213 requests, 170 storm members | `npm run bench`, `evidence/bench-offline.md` |
| Folded on seed A | 164 (96.5 % of the storm type) | `npm run sim -- --check` |
| False folds | 0 in 24 simulated runs | `npm run sim -- --check` |
| Recall without scorer help | 80.6 % (seed A), 65.3 % (seed B) | `npm run sim -- --check` (`nocode`) |
| Offline compute p50 / p95 | review 89.9 / 115 ms, drain 141.7 / 197.5 ms | `evidence/bench-offline.md` |
| Fold time on a real site | **not measured yet** | to be added after the live run |

## Reproduce the offline numbers

```bash
nvm use 22 && npm ci
npm test                 # 287 tests
npm run sim -- --check   # decoy storm: expect "PASS: 0 false folds in every run"
npm run bench            # writes evidence/bench-offline.{md,json}
```
