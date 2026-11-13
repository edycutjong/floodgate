# Forge developer-experience log

Friction met while building Floodgate, kept from day one. Dates are when it was hit.

| Date | Area | What happened | Workaround |
|---|---|---|---|
| 2026-11-14 | CLI name clash | `forge` on this machine's PATH is Foundry (the Ethereum toolkit), not the Atlassian CLI. | Install `@forge/cli` under nvm's Node and call it by absolute path: `$(dirname "$(nvm which 22.23.5)")/forge`. Never call bare `forge`. |
| 2026-11-14 | Node floor | `@forge/cli` 15.1.0 needs Node 22.x ≥ 22.23.4 (or 24.x ≥ 24.22.1); the system Node was 22.22.0. | `nvm install 22` gave 22.23.5. |
| 2026-11-14 | Offline lint | `forge lint --non-interactive` without a login prints `Error: Not logged in. If a local keychain is available, run forge login, otherwise set environment variables before trying again.` — although manifest validation is a local schema check. | `npm run manifest:check` calls `@forge/manifest`'s `validate()` directly (same JSON schema the CLI ships), so CI checks the manifest with no credentials. On a copy with `actionVerb: FROB` and `interval: everySecond` it printed `action property actionVerb 'FROB' allowed values are 'CREATE', 'UPDATE', 'DELETE', 'TRIGGER', 'GET'` and `scheduledTrigger property interval 'everySecond' allowed values are 'fiveMinute', 'hour', 'day', 'week'`. |
| 2026-11-14 | `forge create` | Not run: per the Forge getting-started docs it registers an app id under the logged-in account, and no login exists yet. | Hand-wrote `manifest.yml`; `app.id` stays a placeholder until `forge register`. |
| 2026-11-14 | Custom UI `invoke` typing | `@forge/bridge` types `invoke()` as `T \| { body: T; metadata }`, so `invoke<State>()` does not type-check as `State`. | A one-line `call<T>()` cast in the UI. |
| 2026-11-14 | Consumers | Current manifest schema wants `consumer.resolver: { function, method }` (a `Resolver` with `define(method)`), not a bare `function`. | Each queue has its own `Resolver`. |
