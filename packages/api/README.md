# @ot-gateway/api

The contract of the gateway's local HTTP API (`/api/*`), as Effect `HttpApi` and Schema, shared by the gateway that serves it and the status page (`apps/web`) that reads it, so both encode and decode the same shapes. The CLI's `status`, `events`, `history`, `messages` and `logs` read the same API.

- `Status.ts`: one read-only snapshot of the gateway (`GET /api/status`), its events and its history. Commands are not here on purpose: they go through MQTT and the command guard
- `Editor.ts`: editing the config from the status page, behind the edit guard: the file with its ETag, a check of a candidate (the same `parseConfig` as `ot-gateway check`) and a save that applies it without a restart
- `Setup.ts`: testing the broker or a device with settings not saved yet, and adding the devices of a points list or EDE file
- `Logs.ts`: the recent log lines the gateway keeps in memory (`GET /api/logs`), secrets redacted
- Pure rules both sides share, so the page and the CLI say the same thing: which points are alarms and when one is active (`Alarm.ts`), what to check for a failing device (`Hints.ts`), devices that failed together (`SharedCause.ts`) and units as people write them (`Units.ts`)

The API answers times in Unix ms only; the CLI adds local times in its `--json`. [docs/status-page.md](../../docs/status-page.md) describes the page, and [docs/check-a-gateway.md](../../docs/check-a-gateway.md#the-apis-answers) the API.

Part of [OT Gateway](../../README.md). Unlike the rest of the repository, this package is under the [Apache License 2.0](LICENSE), so anyone can build a client of the API on it. It depends on Effect alone, not on the rest of OT Gateway, which is under the [FSL-1.1-ALv2](../../LICENSE). `Topics.ts` holds the MQTT contract's topic rules (which message a topic carries), and the core imports them from here.
