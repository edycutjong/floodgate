# Security policy

## Reporting a vulnerability

Please report privately through GitHub's **Report a vulnerability** button (Security → Advisories) on this repository. Do not open a public issue. Expect an acknowledgement within a few days.

## Scope and design notes

- Floodgate is an Atlassian Forge app. It has **no egress** (`permissions.external` is not declared) and no remote backend; all data lives in Forge SQL, per installation.
- The deterministic gate, not the similarity scorer, decides what may be linked. Nothing is linked without a human approval, and replies are posted only on each customer's own request (organization boundary).
- Requested scopes and why: `read/write:jira-work` (issues, links, comments), `read:jira-user`, `manage:jira-configuration` (create the "is caused by" link type, admin-only), `read/write:servicedesk-request` and `manage:servicedesk-customer` (customer-visible replies and participants), `storage:app` (Forge SQL/KVS).
- CI runs CodeQL, gitleaks over full history, `npm audit` on runtime dependencies, and Dependabot weekly.
