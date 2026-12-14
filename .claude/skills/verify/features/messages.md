# Messages

A person checks what the gateway sent: `ot-gateway messages` lists every topic since the gateway started, how many messages were sent on it and how many reached the broker, which are retained, and the latest payload. In the baseline every point has its value topic and its retained `$meta`, the gateway its retained `<prefix>/$gateway/main/health` (the prefix is `v1/{site}/{building}` unless the config sets `topicPrefix`), and every message sent reached the broker.

**TLA+ rules:** `Outbox.tla` `DeliveredNotResent` (no topic counts more reached than sent; see the [map](./README.md#invariants)).

**Budget:** 9 s (`$S check` on a run at least a minute old: before that it first waits for the first minute of values); a Claude Code cloud container (Linux x86_64, 4 vCPUs), slowest of three runs on 2026-12-13.

## Sub-features

- `messages-values`: one topic per point, `v1/site/building/device/point`.
- `messages-meta`: one retained `…/$meta` per point.
- `messages-health`: the retained `<prefix>/$gateway/main/health` (`v1/demo-site/building-a/$gateway/main/health` in the run config).
- `messages-delivered`: "reached the broker" equal to "sent" on every topic, 0 lost.

## How to get to it (user POV)

- `pnpm ot-gateway messages` (`--json`, `--since 10m`).
- The status page's Messages tab (see [Status page](./status-page.md)).
- At the broker itself: `ot-gateway watch <config>`, or in a run `logs/broker.log`, every message the test broker received.

## Driving it with control.sh

Preconditions: the baseline, at least a minute after launch.

- **Every topic:** `$S check` → `ok every point's value topic: 9 topics`, `ok every point's retained $meta: 9 topics`, `ok retained health`.
- **Delivered:** the same run → `ok "reached the broker" equals "sent": N sent, N reached the broker, 0 lost`. Transcripts: `evidence/check-messages.txt` and `.json`.
- **At the broker:** `grep -c "^v1/demo-site/building-a/" .verify/<run-id>/logs/broker.log` grows with the totals.

## Gotchas

- Aggregated points publish once a minute: `$S check` waits until the run is a minute old before it counts topics.
- After a broker outage, health messages published while it was down count as not sent (health and the retained `$meta` are not buffered: retained messages pass the outbox by); `check --caused broker` allows that for health only.
