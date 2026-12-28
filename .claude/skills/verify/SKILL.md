---
name: verify
description: Prove a change works in the running OT Gateway, not just in the gate. Launches the MQTT test broker, the simulated devices and the gateway as three processes on ports this run owns, checks status, messages, events and the status page (Playwright) as a person sees them, and drives broker and device outages. Use after a change to drivers, the pipeline, MQTT, the buffer, the HTTP API, the CLI or the status page, or for "verify", "does it work", "check it in the real app", "prove it".
---

Unit tests use our own broker and simulators in one process; this runs the gateway as it runs in the field, beside a broker and devices that can go away, and checks it the way a person would: the CLI, the status page and the broker's own log. Everything goes through `scripts/control.sh`, which starts processes, records their PIDs and keeps the evidence.

```bash
S=.claude/skills/verify/scripts/control.sh
$S launch                    # broker, devices and gateway; waits until every device is ok
$S doctor                    # is this run's instance worth driving?
$S check                     # status, messages, events, with verdicts
$S page                      # the status page with Playwright
$S journey broker-outage     # or device-outage, command, config-save
$S cleanup                   # always, also after a failure
```

Read [features/README.md](features/README.md) before driving: it maps each user-facing feature to its drive, its proof and the TLA+ rules it shows in the running app.

## Launch

`$S launch` does what `scripts/soak.sh` does, at speed 1 and without its timers:

- writes `.verify/<run-id>/gateway.json`: `examples/gateway.json` with the MQTT broker, the Modbus device, each BACnet device (the heat pump and the air handler controller), the gateway's own BACnet port and the status page on free ports the kernel gave this run, the buffer and history in `.verify/<run-id>/data/`, `cov` on for the BACnet devices, and a writable `heat-pump-1/setpoint` (15 to 25 °C) for commands (`scripts/config.mjs`);
- starts three processes from it: `bench.ts --only broker`, `bench.ts --only devices` and `main.ts` (the gateway), logs in `.verify/<run-id>/logs/`, PIDs and ports in `.verify/<run-id>/run.env`. The gateway and every CLI call run from the run's directory without `OT_GATEWAY_ENV_FILE`, so they load no `ot-gateway.env` from the checkout (`./` or `config/`) or the developer's shell, only what the run's `gateway.json` says;
- builds the status page first (`turbo run build --filter=@ot-gateway/web`): a cache hit when its sources did not change, a rebuild after a pull that changed them, so the page is never older than the checkout;
- passes `VERIFY_GATEWAY_ARGS` to the gateway after its config (`VERIFY_GATEWAY_ARGS="--debug --verbose"` proves debug mode), and the shell's `OTEL_*` variables with it;
- is ready when `/api/status` answers, the broker is connected and every device reports `ok` (90 s at most, usually 2 s).

**Budgets:** launch 16 s with the status page to build, 3 s with it built; cleanup 6 s (a Claude Code cloud container (Linux x86_64, 4 vCPUs), slowest of three runs on 2026-12-13). Each drive's budget is at the top of its feature file. `/verify:maintain` times runs against them on the same kind of machine.

It refuses to start while the run in `.verify/current` still has processes: run `$S cleanup` first. Do not use `pnpm demo` for verification: it runs everything in one process, so the broker and the devices cannot go away on their own.

## Doctor

`$S doctor` is read-only: the three recorded PIDs alive, `/api/status` answering, its broker URL and buffer path this run's (so the status page on that port is ours, not another gateway's), the broker connected, every device `ok` and the buffer near empty. Run it first and again whenever something looks off; it exits 1 when one line fails.

## Drive

- `$S check [label] [--caused broker,devices,config] [--since <unix-ms>]` runs `status`, `messages` and `events` against this run, keeps each transcript (text and `--json`) and checks:
  - `status` exits 0 and lists `pv-inverter-1`, `pv-inverter-2`, `energy-meter-1`, `heat-pump-1` and `ahu-controller` as `ok`, the broker connected, the buffer near empty;
  - `messages` has every point's value topic and its retained `$meta`, plus the retained `$gateway/main/health`, with "reached the broker" equal to "sent". The aggregated points publish once a minute, so `check` first waits until the run is a minute old;
  - `events` since the start shows no failure the run did not cause; `--caused` names the faults it caused.
- `$S page [label] [--expect ok|broker-down]` drives the status page with Playwright (`scripts/page.mjs`): the Status cards (Broker, Devices, Buffer, one row per device), the Alarms, Devices and Events dialogs, the heat-pump-1 dialog, the Points table and the Messages table, by ARIA role and accessible name, after checking that `/` and `/api/status` send the page's security headers (CSP `frame-ancestors 'none'`, `X-Frame-Options`, `nosniff`, `no-referrer`, COOP and CORP). Not the Chrome tools: a script any session can run.
- `$S cli <command> [args…]` runs any `ot-gateway` command with `--url` set to this run's gateway, keeps the transcript and exits with the command's exit code: use it to exercise the change itself. Both run from `.verify/<run-id>/`, so give file arguments (`import`, `--output`, `--against`) as absolute paths.
- `$S cfg <command> [args…]` does the same with `--config` set to this run's `gateway.json`, for the commands that read or edit the config rather than ask the gateway: `write`, `publish`, `read`, `config set|undo`.
- `$S stop broker|devices` and `$S start broker|devices` are the faults, by recorded PID only; `start` refuses while that process still runs.
- `$S journey broker-outage`: waits for the first minute of values after launch, then before (check), stop the broker, the gateway reports it gone, values wait in the outbox (status page shows it), start it, the outbox drains, then nothing lost: the rows the drain delivered equal the value messages stamped from the outage to the end of the drain that the broker's log received (`scripts/outbox.mjs`), and the check after it. About 3 minutes with the wait for the first minute (`VERIFY_OUTAGE_SECONDS`, default 75: longer than the one-minute publish interval, so values queue).
- `$S journey command`: a guarded command on the setpoint: `write` with its result and the new value at the broker and on the device, `write` refusing out of range and not writable, raw `$set` messages the gateway's guard rejects with their reason, and `events` listing them ([features/commands.md](features/commands.md)). About 10 s.
- `$S journey config-save`: the Settings page saves and applies, refuses a save over a `config set` edit, `config undo` brings the `.bak` back, and a save that cannot start rolls back (`scripts/settings.mjs`, [features/config-save.md](features/config-save.md)), then a check a minute later. About 75 s.
- `$S journey device-outage`: stop the devices, the Modbus and BACnet devices go failing with their reasons in `status --all` (connection refused, no reply within 3 s) and exit 1 (the simulator runs inside the gateway and stays ok), start them, every device is ok again, the restarted BACnet device holds COV subscriptions again (the bench logs `COV subscription(s) held` in `logs/devices.log`), then the check. About 30 s.

Disk faults (a full disk under the buffer) are not driven here: they need a size-limited filesystem, which `SOAK_DISK_FAULT=1 scripts/soak.sh` sets up (a tmpfs with root on Linux, a disk image on macOS). Say so when a change touches the buffer's disk handling, and run that instead.

## Evidence

Everything a run proves stays in `.verify/<run-id>/` (gitignored), and cleanup leaves it:

- `evidence/journal.log`: each step with its time (launch, faults, what the gateway reported);
- `evidence/<label>-{status,messages,events}.{txt,json}` and `<label>-check.json`: the CLI transcripts and the verdicts;
- `evidence/<label>-*.png` and `*.aria.yml`: each status page step, screenshot and ARIA snapshot, and `<label>-page.json`;
- `evidence/broker-outage-*`: the status before, during and after, and `broker-outage-5-no-loss.json`; `evidence/device-outage-cov.txt`;
- `logs/`: the gateway's, the broker's (every message it received) and the devices' output.

Proof standards: drive the real user path (the CLI, the page, the broker), never an internal setter or a test-only endpoint; keep the action and the state it led to; check the side effect at the broker, not only what the gateway says about it. Report the commands you ran and what each showed, with the evidence paths. A check that could not run is inconclusive, not passed.

## Cleanup

`$S cleanup` stops the gateway (SIGINT, so it publishes offline, cancels its COV subscriptions and closes the buffer), waits up to 3 s for the BACnet device to log its subscriptions cleared (`evidence/cleanup-cov.txt`), then stops the devices and the broker, removes `data/` and fails if anything still listens on the run's TCP ports. It never kills by name, and signals a recorded PID only while that process's command line still names this run's `gateway.json`, so a PID the system gave to another process since is left alone. Run it after every run, failed ones too.

## Gotchas

- Free ports are taken from the kernel at launch and released before the processes bind them; another program can take one in between. The launch then times out with the bind error in `logs/`: clean up and launch again.
- While the broker is down, health messages are published on their schedule and not buffered (the next one replaces them), so `messages` counts them as not sent; the check after a broker outage allows that for health only. Values and `$meta` are QoS 1 and must all arrive.
- The test broker keeps no retained messages across its restart; the gateway publishes health again on reconnect.
- The bench's breaker point flips every 30 s, so `alarm-raised` and `alarm-cleared` events are expected, not failures, and so are `alarm-flapping` and `alarm-settled` once it changed six times in 15 minutes.
- Playwright is not a dependency of this repository. A cloud session has it installed globally; on a laptop, `pnpm add -g playwright && pnpm dlx playwright install chromium` once (pnpm 10 and 11+ global layouts are both found), or point `PLAYWRIGHT_MODULE` at a `…/node_modules/playwright` folder, and set `PLAYWRIGHT_CHROMIUM` for a Chromium binary of your own. Proven on macOS 26 with bash 3.2 and Playwright 1.66.
