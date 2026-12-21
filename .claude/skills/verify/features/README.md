# OT Gateway verification map

This directory is the maintained source for verifying what a person sees of OT Gateway: the CLI against a running gateway, the status page, and the broker the values reach. Read this index before driving, then use the matching feature file as the recipe. `S` below is `.claude/skills/verify/scripts/control.sh`.

## Baseline preconditions

- A run started with `$S launch` from `examples/gateway.json` (plus a writable `heat-pump-1/setpoint` for commands): the MQTT test broker, the simulated devices and the gateway as three processes on ports and a data dir this run owns (`.verify/<run-id>/run.env` names them).
- `$S doctor` passes: the three PIDs alive, the status page on this run's port answering as this run's gateway, the broker connected, `pv-inverter-1`, `pv-inverter-2`, `energy-meter-1`, `heat-pump-1` and `ahu-controller` ok.
- A minute after launch for anything that counts value topics: the aggregated points publish once a minute.
- Never drive a gateway this run did not start, and never stop a process by name.

## Driving conventions

- Start every recipe from the baseline. A journey that ends with a fault undone (`$S start …`) leaves the baseline again; check with `$S doctor`.
- CLI steps go through `$S cli <command>` (or `$S check`), which point at this run's gateway with `--url` and keep the transcript; commands that take a config (`write`, `publish`, `read`, `config`) go through `$S cfg <command>`, which names the run's config.
- Status page steps go through `$S page` (Playwright, `scripts/page.mjs`): ARIA roles and accessible names (`button "Broker: connected…"`, `dialog "heat-pump-1"`, `searchbox "Search points"`), never coordinates or CSS classes. Not the Chrome tools.
- Faults only through `$S stop|start broker|devices`, which use the recorded PIDs.
- `$S cleanup` at the end, also after a failure. It keeps `evidence/` and `logs/`.

## Proof and skip reporting

- Keep the action and the state it led to: the journal line of the fault, then the CLI transcript, the status page screenshot and ARIA snapshot, or the broker log that shows its effect.
- A side effect is checked where it lands: a value the gateway says it delivered is looked up in the broker's log (`logs/broker.log`), a COV subscription in the device's (`logs/devices.log`).
- Report each check with the command, what it showed and the evidence path. A check that could not run is inconclusive; never report it as passed through another path.
- Disk faults are not driven here: report them as covered by `SOAK_DISK_FAULT=1 scripts/soak.sh`, not as verified.

## Feature entry contract

Each feature file starts with an H1 title, one paragraph on the user-visible behavior and a **TLA+ rules** line naming the rules of `test/tla/` it shows in the running app (spec and rule name, as in `test/tla/models.json`), or none. It then has a **Budget** line: the slowest of the measured runs of its drive, on the machine it names. `/verify:maintain` re-times a run over twice its budget, so the budget is a measurement, not a limit with a margin. It then has exactly four H2 sections in this order:

1. `Sub-features`: short IDs, one line each.
2. `How to get to it (user POV)`: every entry point a person uses.
3. `Driving it with control.sh`: `Preconditions:` first, then labeled bullets pairing each action with its exact command and the observable result.
4. `Gotchas`: traps that waste or invalidate a run.

Keep implementation details out: user paths, stable handles, required state, commands and observable proof only.

## Features

- [Status](./status.md): `ot-gateway status` and `doctor`, every device ok, the broker connected, the buffer near empty.
- [Messages](./messages.md): every topic with "reached the broker" equal to "sent", the retained `$meta` and health.
- [Events](./events.md): what broke, since when and why, with no failure the run did not cause.
- [Status page](./status-page.md): the Status cards, a device's dialog, the Points and Messages tables.
- [Broker outage](./broker-outage.md): the broker goes away and comes back; the outbox fills, drains and loses nothing.
- [Device outage](./device-outage.md): the devices go away and come back; reads fail and recover, COV subscribes again.
- [Guarded commands](./commands.md): `write` and the `$set` topic, a write the device takes and writes the guard refuses.
- [Config save](./config-save.md): saves from the Settings page and `config set`, a conflict, `config undo` and a rollback.

## Invariants

The TLA+ models in `test/tla/<model>/<Spec>.tla` (`test/tla/models.json` maps each to its code, `docs/verification.md` explains them) prove rules about designs; the simulation and the chaos tests check them in code. A verification run shows some of them in the running app, through the user's path. Rules are named `<Spec>.<rule>` after their spec file.

| Spec                | Rule                                                                          | Shown by                                                       | What the run observes                                                                                                                                                                                                                                                     |
| ------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Outbox.tla`        | `NoLoss`                                                                      | [Broker outage](./broker-outage.md)                            | Every value that went through the outbox reaches the broker's log: the rows the drain delivered equal the value messages (each topic and timestamp once) stamped from the stop to the end of the drain, dropped 0.                                                        |
| `Outbox.tla`        | `DeliveredNotResent`                                                          | [Broker outage](./broker-outage.md), [Messages](./messages.md) | After the drain, `buffer.written` equals `buffer.delivered` and each topic's "reached the broker" equals "sent", no more. Duplicates after a lost answer need the simulation (`apps/gateway/test/sim`).                                                                   |
| `Outbox.tla`        | `NoDeadlock` (TLC's deadlock check, as `models.json` names it)                | [Broker outage](./broker-outage.md)                            | The outbox drains to 0 rows within a minute of the broker returning.                                                                                                                                                                                                      |
| `Outbox.tla`        | `NoSkip`, `OverflowSparesInFlight`                                            | not shown                                                      | Need lost answers, failed deletes or `maxRows` overflow: the buffer's chaos tests and the simulation.                                                                                                                                                                     |
| `Cov.tla`           | `PolledOrPushed`                                                              | [Device outage](./device-outage.md)                            | A BACnet device with COV on that stops answering goes failing within a cycle.                                                                                                                                                                                             |
| `Cov.tla`           | `StopClears`                                                                  | [Device outage](./device-outage.md)                            | `$S cleanup` stops the gateway first and waits for the device to log `0 COV subscription(s) held (was 2)`: the gateway cancelled what it held (`evidence/cleanup-cov.txt`).                                                                                               |
| `Cov.tla`           | `BacksOff`                                                                    | [Device outage](./device-outage.md)                            | Only its outcome: after the restart the device holds one subscription per change-of-value point again (`2 COV subscription(s) held (was 0)`), not several. The waits between attempts while it was gone are not visible from outside; the BACnet driver tests check them. |
| `Cov.tla`           | `BlindBounded`, `RefusedIsPolled`, `MovedNotLive`, `NewestWins`, `PolledKept` | not shown                                                      | Need refusals, a moved device or reordered notifications: the BACnet driver tests and the simulation.                                                                                                                                                                     |
| `InvokeId.tla`      | `EndsByDeadline`                                                              | [Device outage](./device-outage.md)                            | A read of the silent BACnet device ends at its deadline: `device-failing` with `no reply … within 3 s`, never a hang.                                                                                                                                                     |
| `InvokeId.tla`      | `IdsReturned`                                                                 | [Device outage](./device-outage.md)                            | After the timeouts, the device's reads succeed again: no invoke ID stayed taken.                                                                                                                                                                                          |
| `InvokeId.tla`      | `NoMisdelivery`, `NoWrongAnswer`, `OneAnswer`                                 | not shown                                                      | Need late, repeated or foreign answers: the BACnet client tests and the simulation.                                                                                                                                                                                       |
| `ConfigSave.tla`    | `NoSilentOverwrite`                                                           | [Config save](./config-save.md)                                | A Settings page save over a file `config set` changed after the form opened is refused ("changed since this form opened"), and the file keeps the CLI's edit.                                                                                                             |
| `ConfigSave.tla`    | `PreviousInBak`                                                               | [Config save](./config-save.md)                                | After a page save, `.bak` holds the text before; after a `config set`, `config undo` brings its `.bak` back.                                                                                                                                                              |
| `ConfigSave.tla`    | `RolledBackKeepsBak`                                                          | [Config save](./config-save.md)                                | After a page save the gateway cannot start, `.bak` is as it was before that save (the power cuts in between: the model and the store's tests).                                                                                                                            |
| `ConfigSave.tla`    | `FileSaysWhatRuns`                                                            | [Config save](./config-save.md)                                | After a page save `/api/config` runs what the file holds; a `config set` edit waits for a restart, and after `config undo` the file holds what runs again.                                                                                                                |
| `ConfigSave.tla`    | `PreviousRunsAgain`                                                           | [Config save](./config-save.md)                                | A page save with a BACnet port another process holds is not applied: the page says the previous config runs again, the file and `/api/config` keep the port before, every device ok.                                                                                      |
| `ConfigSave.tla`    | `FileIsWhole`, `OneApplyAtATime`, `StartsAfterRestart`                        | not shown                                                      | Need a power cut, two saves in one apply or a process killed mid-apply: the ConfigStore tests check `FileIsWhole` and `StartsAfterRestart`; no test checks `OneApplyAtATime` yet (`docs/verification.md`).                                                                |
| `ForeignDevice.tla` | `ClaimedIsHeld`, `RestartNoticed`                                             | not shown                                                      | Need a BBMD that drops, loses or delays registrations, or restarts: the BACnet routing tests (`packages/bacnet/test/Routing.test.ts`). The run's devices sit on the gateway's own subnet, so it registers with no BBMD.                                                   |
| `Upgrade.tla`       | all                                                                           | not shown                                                      | `upgrade` needs Docker and a published release; covered by the model and `apps/gateway/test` Deploy tests.                                                                                                                                                                |

When a change touches code between `// tla:<model> begin` and `end`, drive the features of that model's rows as well as the change's own.
