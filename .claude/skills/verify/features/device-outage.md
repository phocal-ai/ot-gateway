# Device outage

The Modbus and BACnet devices go away and come back, as when a controller loses power. The gateway notices within a cycle, says which devices fail, why and what to check, keeps the others running, and when the devices answer again reads them and subscribes to change of value on the BACnet device anew.

**TLA+ rules:** `Cov.tla` `PolledOrPushed`, `StopClears`, `BacksOff`; `InvokeId.tla` `EndsByDeadline`, `IdsReturned` (see the [map](./README.md#invariants)).

**Budget:** 29 s (`$S journey device-outage`); a Claude Code cloud container (Linux x86_64, 4 vCPUs), slowest of three runs on 2026-12-13; re-timed on 2026-12-14 at 41 s slowest of three after the `status --all` assertions (under 2× the budget, so it stands).

## Sub-features

- `devices-failing`: `device-failing` for `energy-meter` (connection refused) and `heat-pump` (no reply within 3 s); `pv-inverter` stays ok. The drive asserts each line of `status --all` and its `[exit 1]`.
- `devices-recovered`: `device-recovered` for both, every device ok.
- `cov-resubscribed`: the restarted BACnet device holds its COV subscriptions again.
- `cov-cancelled`: `$S cleanup` stops the gateway first and waits up to 3 s for the device to log `0 COV subscription(s) held (was 2)`: the gateway cancelled it (`evidence/cleanup-cov.txt`, and a journal line).

## How to get to it (user POV)

- A device that loses power, a cable pulled, a switch that reboots: `ot-gateway status`, `ot-gateway events` and the status page's device cards.

## Driving it with control.sh

Preconditions: the baseline.

- **The journey:** `$S journey device-outage` (about 30 s).
- **Stop the devices:** journal `fault: stop devices`, then `the gateway reports the Modbus and BACnet devices failing`; the `status --all` transcript must show `energy-meter failing … connection refused`, `heat-pump failing … no reply from device <n> at … within 3 s`, `pv-inverter ok` and `[exit 1]`, or the journey dies.
- **Start them:** journal `fault over: start devices`, then `every device is ok again`.
- **COV again:** journal `COV resubscribed: BACnet simulator for heat-pump: 2 COV subscription(s) held (was 0)` (two: `compressor-running` and the run's `setpoint` publish on change, so they take change of value; the aggregated temperatures are polled); `evidence/device-outage-cov.txt` has every subscription count the bench logged.
- **After:** `check device-outage-after --caused devices --since <fault>` all ok.

## Gotchas

- The simulator device runs inside the gateway, so it never fails here; a failure of `pv-inverter` is real.
- No shared-cause line ("both stopped together on one host") appears in this setup, although both devices run on 127.0.0.1. The two failures are detected about 15 s apart (Modbus at once, BACnet after its retries), more than the 10 s window of `packages/api/src/SharedCause.ts`, and the status view's shared cause also needs every device on the host failing, while the in-gateway simulator never fails. This is a product gap (reported in the run's evidence), not a harness one, so the drive does not assert it.
- Values keep flowing after recovery whether or not COV subscribed again (a point without a live subscription is polled), so values are no proof of COV: the device's log is.
