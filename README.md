# Floodgate

Storm triage for Jira Service Management, built on Atlassian Forge.

When one incident sends a burst of near-identical customer requests, Floodgate spots the storm, shows which requests
belong to it and which only look like it (each refusal with its reason), and after a support lead approves, links the
true ones under one internal parent and answers each customer on their own request. It proposes; a human approves.

> Work in progress (Codegeist 2026). The full README, demo steps and install link come later.

## Develop

```bash
nvm use 22            # Node 22.x >= 22.23.4
npm ci
npm test              # unit tests + the decoy-storm suite
npm run sim           # offline decoy storm: gate + scorer on both fixture seeds, confusion matrices
npm run manifest:check
npm run ui:build      # Custom UI for the queue page (run before forge deploy: deploy does not build it)
```

License: MIT.
