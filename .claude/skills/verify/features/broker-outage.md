# Broker outage

The broker goes away for longer than a publish interval and comes back. The gateway says so at once (status, events, the status page), keeps reading its devices, queues every value in its outbox on disk, and when the broker returns delivers them all, in order for each point, before it says the buffer is drained. Nothing is lost and nothing is sent twice.

**TLA+ rules:** `Outbox.tla` `NoLoss`, `DeliveredNotResent`, `NoDeadlock` (see the [map](./README.md#invariants)).

**Budget:** 176 s (`$S journey broker-outage`, from launch: the first minute of values, a 75 s outage, the drain and the checks); a Claude Code cloud container (Linux x86_64, 4 vCPUs), slowest of three runs on 2026-12-13.

## Sub-features

- `outage-reported`: `broker-disconnected` event, `status` exit 1, the Broker card not connected.
- `outage-queued`: the outbox holds rows; the Buffer card says values wait.
- `outage-drained`: `broker-connected` with the rows waiting, `buffer-drained` delivering those and the rows queued behind them while it ran, 0 rows left.
- `outage-no-loss`: every queued value is in the broker's log, dropped 0.

## How to get to it (user POV)

- A broker restart, an uplink that drops, a firewall change: the person sees it in `ot-gateway status`, `ot-gateway events` and the status page, and later in `messages`.

## Driving it with control.sh

Preconditions: the baseline, at least a minute after launch.

- **The journey:** `$S journey broker-outage` (about 3 minutes from launch, the first minute of values included) runs every step below. A step that fails while the broker is down does not stop it: the broker is started again, the drain and the checks run, and the journey fails at its end.
- **Before:** `check broker-outage-0-before` all ok; `evidence/broker-outage-1-status-before.json`.
- **Stop the broker:** journal `fault: stop broker`, then `the gateway reports the broker disconnected` within 30 s.
- **Values queue:** `/api/status` buffer rows above 0; after 75 s `evidence/broker-outage-2-status-during.json`, the `status --all` transcript with the broker not connected and journal `ok status exits 1 while the broker is down: broker not connected`, and `$S page broker-outage-2-page-during --expect broker-down`: Broker card not connected, Buffer card waiting.
- **Start the broker:** journal `fault over: start broker`, then `the broker is back and the outbox is empty` within 60 s.
- **Nothing lost:** `scripts/outbox.mjs` → `ok the gateway reported the broker gone`, `ok values waited in the outbox: N row(s)`, `ok the outbox drained: N delivered from the outbox (B waiting at reconnect, Q queued behind them), 0 left`, `ok nothing dropped`, `ok the broker received every queued value: N value message(s) stamped between the outage and the end of the drain reached the broker, N went through the outbox`; `evidence/broker-outage-5-no-loss.json`.
- **After:** `check broker-outage-4-after --caused broker` all ok; `$S page broker-outage-6-page-after` all ok.

## Gotchas

- An outage shorter than the minute between aggregated values may queue only the breaker's changes; keep `VERIFY_OUTAGE_SECONDS` at 75 or more.
- The test broker loses retained messages on restart; it is not a failure of the gateway.
- Health is not buffered: the health messages of the outage count as not sent, and the check after it allows that for health only.
- A full disk during the outage is `SOAK_DISK_FAULT=1 scripts/soak.sh`, not this journey.
