# Events

A person asks what broke: `ot-gateway events` lists what happened since the gateway started, when a device or the broker failed, why, what to check, and when it came back. In the baseline only the start, the broker connecting and the bench's breaker alarm appear; after a fault, exactly the failures the fault explains.

**TLA+ rules:** none directly; the events are how [Broker outage](./broker-outage.md) and [Device outage](./device-outage.md) see the gateway notice a fault.

**Budget:** 9 s (`$S check` on a run at least a minute old: before that it first waits for the first minute of values); a Claude Code cloud container (Linux x86_64, 4 vCPUs), slowest of three runs on 2026-12-13.

## Sub-features

- `events-start`: `gateway-started`, `broker-connected`.
- `events-failures`: `broker-disconnected`, `device-failing` (with `reason`, `error` and the hint), `buffer-drained`, `device-recovered`.
- `events-alarms`: `alarm-raised`, `alarm-cleared`, then `alarm-flapping` and `alarm-settled` of the breaker point.
- `events-since`: `--since 1h`, `--follow`.
- `events-dialog`: on the status page, Recent events' "Show all (N)" opens every event, with a search and a filter by kind (driven by `$S page`, see [Status page](./status-page.md)).

## How to get to it (user POV)

- `pnpm ot-gateway events --since 1h` (`--json`, `--follow`).
- The status page's Recent events, on the Status tab and in a device's dialog; "Show all" opens the Events dialog with search and a filter.

## Driving it with control.sh

Preconditions: the baseline.

- **No failure we did not cause:** `$S check` → `ok no failure we did not cause: N event(s) since <launch>`. Transcripts: `evidence/check-events.txt` and `.json`.
- **On the page:** `$S page` → `ok page events dialog: N event(s), N row(s) drawn, a search with no match says so`; `evidence/<label>-1d-events.png`.
- **After a fault:** the journeys call `check --caused broker`, `--caused devices --since <fault>` or `--caused config` (config-save: `config-applied` and `config-apply-failed`); any other failure type fails the check with its time, device and error.

## Gotchas

- `alarm-raised` and `alarm-cleared` are the bench flipping the breaker every 30 s, not failures; after six changes in 15 minutes the gateway records `alarm-flapping` (and later `alarm-settled`), expected too.
- The simulator device runs inside the gateway, so a device outage never fails `pv-inverter-1`; a `device-failing` for it is a real failure.
