# Status

A person asks the running gateway how it is: `ot-gateway status` names the gateway, its broker and buffer, and one line per device with what to check first for one that fails; `ot-gateway doctor` runs every check in order. In the baseline every device is ok, the broker connected and nothing waits in the buffer.

**TLA+ rules:** none directly; after a fault, [Broker outage](./broker-outage.md) and [Device outage](./device-outage.md) read the same status.

**Budget:** 9 s (`$S check` on a run at least a minute old: before that it first waits for the first minute of values); a Claude Code cloud container (Linux x86_64, 4 vCPUs), slowest of three runs on 2026-12-13.

## Sub-features

- `status-devices`: one line per device of the config, each `ok`.
- `status-broker`: the broker URL and `connected since …`.
- `status-buffer`: `N of 1,000,000 messages waiting`, near 0.
- `status-exit`: exit 0 when all is well, 1 when a device fails or the broker is not connected.
- `status-json`: `--json` for agents, the same facts.

## How to get to it (user POV)

- `pnpm ot-gateway status` in the gateway's folder, or `status <config>`, or `status --url <status page>`.
- `pnpm ot-gateway status --json` (or `OT_GATEWAY_JSON=1`).
- The status page's Status cards show the same (see [Status page](./status-page.md)).

## Driving it with control.sh

Preconditions: the baseline (`$S launch`, `$S doctor`).

- **All ok:** `$S check` → `ok status exits 0`, `ok status lists every device ok: pv-inverter-1, pv-inverter-2, energy-meter-1, heat-pump-1, ahu-controller`, `ok broker connected`, `ok buffer near empty`. Transcripts: `evidence/check-status.txt` and `.json`.
- **One device, by hand:** `$S cli status --all` → three device lines with `ok`, `[exit 0]` at the end of the transcript.
- **Failing exit:** during `$S journey device-outage` the transcript of `$S cli status --all` shows `energy-meter-1` and `heat-pump-1` failing and `[exit 1]`.

## Gotchas

- In a terminal `status` lists only the devices that need a look; `--all` (as `check` passes) lists every one.
- The breaker point's alarm flips with the bench every 30 s; an active alarm does not fail `status` unless `--fail-on-alarm`.
