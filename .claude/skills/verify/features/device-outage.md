# Device outage

The Modbus and BACnet devices go away and come back, as when a controller loses power. The gateway notices within a cycle, says which devices fail, why and what to check, keeps the others running, and when the devices answer again reads them and subscribes to change of value on the BACnet device anew.

**TLA+ rules:** `Cov.tla` `PolledOrPushed`, `StopClears`, `BacksOff`; `InvokeId.tla` `EndsByDeadline`, `IdsReturned` (see the [map](./README.md#invariants)).

**Budget:** 29 s (`$S journey device-outage`); a Claude Code cloud container (Linux x86_64, 4 vCPUs), slowest of three runs on 2026-12-13; re-timed on 2026-12-14 at 41 s slowest of three after the `status --all` assertions (under 2× the budget, so it stands).

## Sub-features

- `devices-failing`: `device-failing` for `energy-meter-1` (connection refused) and `heat-pump-1` (no reply within 3 s); `pv-inverter-1` stays ok. The drive asserts each line of `status --all` and its `[exit 1]`.
- `devices-recovered`: `device-recovered` for both, every device ok.
- `cov-resubscribed`: the restarted BACnet device holds its COV subscriptions again.
- `cov-cancelled`: `$S cleanup` stops the gateway first and waits up to 3 s for the device to log `0 COV subscription(s) held (was 2)`: the gateway cancelled it (`evidence/cleanup-cov.txt`, and a journal line).

## How to get to it (user POV)

- A device that loses power, a cable pulled, a switch that reboots: `ot-gateway status`, `ot-gateway events` and the status page's device cards.

## Driving it with control.sh

Preconditions: the baseline.

- **The journey:** `$S journey device-outage` (about 30 s).
- **Stop the devices:** journal `fault: stop devices`, then `the gateway reports the Modbus and BACnet devices failing`; the `status --all` transcript must show `energy-meter-1 failing … connection refused`, `heat-pump-1 failing … no reply from device <n> at … within 3 s`, `ahu-controller failing`, `pv-inverter-1 ok` and `[exit 1]`, or the journey dies.
- **Start them:** journal `fault over: start devices`, then `every device is ok again`.
- **COV again:** journal `COV resubscribed: BACnet simulator for heat-pump-1: 2 COV subscription(s) held (was 0)` (two: `compressor-running` and the run's `setpoint` publish on change, so they take change of value; the aggregated temperatures are polled); `evidence/device-outage-cov.txt` has every subscription count the bench logged.
- **After:** `check device-outage-after --caused devices --since <fault>` all ok.

## Gotchas

- The simulator device runs inside the gateway, so it never fails here; a failure of `pv-inverter-1` is real.
- The events show one shared-cause line for energy-meter-1, heat-pump-1 and ahu-controller ("3 devices (…) stopped answering within 15 s of each other, all on 127.0.0.1"): they are called failing about 15 s apart (Modbus at once, BACnet after its retries), and `stoppedTogether` in `packages/api/src/SharedCause.ts` groups them by their last good reads. The status view's shared cause needs every device on the host failing, and the in-gateway simulator never fails, so `status` shows none here.
- Values keep flowing after recovery whether or not COV subscribed again (a point without a live subscription is polled), so values are no proof of COV: the device's log is.
