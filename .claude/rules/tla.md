---
description: Code that a TLA+ model in test/tla describes, between tla anchors
paths:
  - "apps/gateway/src/Deploy.ts"
  - "packages/buffer/src/BufferedPublisher.ts"
  - "packages/buffer/src/Outbox.ts"
  - "apps/gateway/src/ConfigStore.ts"
  - "apps/gateway/src/ConfigEditor.ts"
  - "apps/gateway/src/Gateway.ts"
  - "apps/gateway/src/ConfigFileEdit.ts"
  - "apps/gateway/src/Import.ts"
  - "apps/gateway/src/DiscoverSave.ts"
  - "apps/gateway/src/ConfigEdit.ts"
  - "packages/bacnet/src/Driver.ts"
  - "packages/bacnet/src/ScHubConnector.ts"
  - "packages/core/src/Pipeline.ts"
  - "apps/gateway/src/Cli.ts"
  - "packages/bacnet/src/Client.ts"
  - "packages/bacnet/src/RouterTurns.ts"
  - "packages/history/src/Checkpoint.ts"
---

This file holds code that a TLA+ model describes (RULES.md R9.7, R9.8). The model's code sits between `// tla:<model> begin` and `// tla:<model> end`; `test/tla/models.json` names the spec and keeps a hash of those lines.

- Before you change a line inside the anchors, read the model's `.tla` and the rules `models.json` lists for it.
- If the behaviour the model describes changed, change the model in the same pull request and run `test/tla/check.sh <model>` (the design passes, each planted bug still breaks its rule). If it did not, say in the pull request why the model still holds.
- Then `pnpm rules --write` writes the new hash; `pnpm rules` fails until it does. `/tla drift` walks you through it.
- Moving code in or out of a model's scope moves the anchors with it; a new file with anchors joins `models.json` and the `paths:` above.
