# Guarded commands

A consumer sets a writable point: `ot-gateway write`, or any MQTT client with `{"value": …}` on the point's `$set` topic. The gateway's command guard lets through only a point the config makes writable, with a value of its type inside its `limits`, writes it to the device and answers on `…/$set/result`; everything else is refused before a device sees it, with a reason. The device's value shows what reached it, and `events` lists every command.

**TLA+ rules:** none (the guard is RULES.md R6.1, checked by the command tests in `packages/core` and `apps/gateway/test`).

**Budget:** 10 s (`$S journey command`); a Claude Code cloud container (Linux x86_64, 4 vCPUs), slowest of three runs on 2026-12-13.

## Sub-features

- `command-written`: `write heat-pump-1/setpoint <value>` exits 0; the broker receives `$set/result` `written` and then the new value on the point's topic; `read` finds the device holding it.
- `command-refused-cli`: `write` checks the value first and refuses one out of range (`30 is outside 15 to 25`) or a point that is not writable, exit 1 with a hint, nothing sent.
- `command-refused-guard`: a raw message on `$set` gets `rejected` with `out-of-range` or `not-writable` on `$set/result`, and the device keeps its value.
- `command-events`: `events` lists the commands, written and rejected with their reason.

## How to get to it (user POV)

- `ot-gateway write <device/point> <value>` (`--json` for scripts and agents): the command, its result and exit 1 with a code when not written.
- Any MQTT client: `v1/site/building/device/point/$set` with `{"value": …}`, the answer on `…/$set/result`.
- `ot-gateway events`: the commands the gateway keeps, below the events.

## Driving it with control.sh

Preconditions: the baseline. `scripts/config.mjs` adds `heat-pump-1/setpoint` to the run's config: an analog value, writable, limits 15 to 25 °C, published on change. The bench leaves a writable point alone, so a value written stays.

- **The journey:** `$S journey command` (about 10 s; repeatable on one run, it writes a value the device does not hold yet) runs every step below and fails at its end when one did.
- **Written:** `$S cfg write heat-pump-1/setpoint <16.5…24.5>` → `✓ heat-pump-1/setpoint = … °C (written in … ms)` `[exit 0]`; `ok the broker received the result: …/setpoint/$set/result {"status":"written",…}`; `ok the broker received the new value: …/setpoint {"value":…}`; `ok the device holds … (read)` (`$S cfg read heat-pump-1/setpoint` reads the device itself, not the gateway).
- **Refused by the CLI:** `$S cfg write heat-pump-1/setpoint 30` → `error: heat-pump-1/setpoint: 30 is outside 15 to 25` `[exit 1]`; `$S cfg write heat-pump-1/flow-temp 30` → `error: heat-pump-1/flow-temp is not writable in the config` `[exit 1]`.
- **Refused by the guard:** `$S cfg publish 'v1/<site>/<building>/heat-pump-1/setpoint/$set' '{"value":30}'` and the same on `flow-temp/$set` → `ok the gateway refused: …/setpoint/$set/result {"status":"rejected","reason":"out-of-range",…}` and `…/flow-temp/$set/result {"status":"rejected","reason":"not-writable",…}` in `logs/broker.log`; `ok the device still holds …`.
- **Events:** `ok events lists the commands` (`evidence/command-events.txt`: `heat-pump-1/setpoint written`, `rejected: out-of-range`, `heat-pump-1/flow-temp rejected: not-writable`).

## Gotchas

- `$S cli` adds `--url`, which `write`, `publish`, `read` and `config` do not take: use `$S cfg`, which names the run's config.
- `write` refuses locally what its config refuses, so it never reaches the guard: drive the guard with `publish` on the `$set` topic.
- The status page's only command form is "Send a value" in the panel of a writable point (Points tab): one confirmed value through the same guard (`POST /api/test/write`). This journey drives the CLI and MQTT.
- A point made writable with `points allow-commands` on a running run is not written by the bench as a writable point: it started from the config before. Drive the setpoint `config.mjs` adds.
