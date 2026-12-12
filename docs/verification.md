# How it is verified

A gateway in a plant room runs for months without anyone watching it. The broker goes away, the disk fills up, the power goes and comes back, and a device answers late or not at all. Tests that pass on a laptop say little about that, so OT Gateway is checked in layers, each for what the others cannot reach. This page says what each layer checks, and which parts of the design are model-checked with TLA+.

## Four layers

| Layer             | What it checks                                                                                                                                                                              | Where                   | When it runs                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------- |
| Models            | The design, in every order of events: every interleaving of a few actors and faults, up to a bound. A planted bug per rule shows the model can see what it claims to.                       | `test/tla`              | Every pull request that changes a model or its map (quick), the merge into `dev` (deep)       |
| Simulation        | The real code, the whole gateway, under a seeded schedule of faults and virtual time: no accepted value lost, values in order, duplicates only from messages in flight, the outbox drained. | `apps/gateway/test/sim` | Every test run (three seeds of six hours), five new seeds every night                         |
| Chaos and fuzzing | One part at a time against peers that misbehave: a broker that cuts off, a disk that fills up, bytes that no spec allows.                                                                   | `packages/*/test/chaos` | Every test run; the fuzzers longer every night                                                |
| Soak              | The gateway as it ships, with a real broker, devices and disk faults, faster than real time; and in real time on a Raspberry Pi before a release that needs it.                             | `scripts/soak.sh`       | Before a release, every Sunday, and on a Pi ([Raspberry Pi testing](raspberry-pi-testing.md)) |

A model looks at every order of events but only at the design. The simulation runs the real code but only the orders a seed happens to pick. Together, a rule holds in the design, and the code is caught when it breaks it.

## The models

Each model describes the part of the design where several actors, retries and restarts meet, states its rules as invariants, and is checked by TLC, the TLA+ model checker, over every reachable state. `test/tla/check.sh` requires each config's verdict: the design passes, and each planted bug breaks the rule it names.

| Model                                        | What holds                                                                                                                                                                                                                                                                                                                                                           | The code it describes                                                       |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [`outbox`](../test/tla/outbox/Outbox.tla)    | Every QoS 1 value the gateway accepted reaches the broker or is dropped and counted, through broker outages, lost answers, failed deletes, overflow, unreadable rows and restarts.                                                                                                                                                                                   | `packages/buffer/src/BufferedPublisher.ts`, `packages/buffer/src/Outbox.ts` |
| [`upgrade`](../test/tla/upgrade/Upgrade.tla) | An upgrade changes nothing before the new release passed its checks, ends on the new release with values or the old one back in compose.yaml, and puts compose.yaml back before it restarts, through a bad new release, an old one that does not come back and Ctrl-C; a killed CLI, a failed log fetch before the rollback and two upgrades at once are known gaps. | `apps/gateway/src/Deploy.ts`                                                |

## The rules

Each rule in plain words, and what holds the real code to the same rule. A rule nothing checks on the code says why.

| Model     | Rule                         | In plain words                                                                                                                                                                                                                            | Also checked on the code                                                                        |
| --------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `outbox`  | `NoLoss`                     | Every QoS 1 value appended is in the outbox, at the broker, or dropped and counted.                                                                                                                                                       | `apps/gateway/test/sim/Invariants.ts`, `packages/buffer/test/BufferedPublisher.test.ts`         |
| `outbox`  | `NoSkip`                     | A QoS 1 row below the drainer's floor, which it never reads again, is at the broker or dropped and counted.                                                                                                                               | `apps/gateway/test/sim/Invariants.ts`, `packages/buffer/test/chaos/buffer.chaos.test.ts`        |
| `outbox`  | `DeliveredNotResent`         | A row the broker answered is not sent again while the drainer keeps its memory, also when its delete failed.                                                                                                                              | `apps/gateway/test/sim/Invariants.ts`, `packages/buffer/test/chaos/buffer.chaos.test.ts`        |
| `outbox`  | `OverflowSparesInFlight`     | Overflow past maxRows never drops a row of the batch being delivered.                                                                                                                                                                     | Not yet: the overflow test drops rows while no batch is out.                                    |
| `outbox`  | `NoDeadlock`                 | The drainer always has a next step until every row has left the outbox.                                                                                                                                                                   | `apps/gateway/test/sim/Invariants.ts`, `scripts/soak.sh`                                        |
| `upgrade` | `FileNamesWhatRuns`          | When no upgrade is running, compose.yaml names the release that runs.                                                                                                                                                                     | Not yet: no test interrupts an upgrade.                                                         |
| `upgrade` | `NothingChangedBeforeChecks` | compose.yaml and the container change only after the pull and the new release's config check passed.                                                                                                                                      | `apps/gateway/test/Deploy.test.ts`                                                              |
| `upgrade` | `EndsOldOrNew`               | An upgrade that reports success leaves its release in compose.yaml and running with values; one that rolled back leaves the old release there with values; one rejected or stopped wrote nothing but the old tag (Ctrl-C not tested yet). | `apps/gateway/test/Deploy.test.ts`                                                              |
| `upgrade` | `RollbackFileFirst`          | A rollback, or the Ctrl-C handler, starts the container only once compose.yaml names the old release again.                                                                                                                               | Not yet: the rollback test checks the file and the number of compose up calls, not their order. |
| `upgrade` | `NoUncheckedRelease`         | When no upgrade is running, what runs is the release that ran before or one whose values an upgrade saw.                                                                                                                                  | Not yet: no test stops an upgrade between compose up and the values.                            |

## What is not modelled

A model pays off where actors interleave. Where they do not, tests and the simulation are the better check:

- **The MQTT client** (packet ids, inflight, reconnect): a clean session resends nothing behind the caller, and the part that can lose a value, an answer lost with the connection, is in the outbox model.
- **The command guard**: a sequence of checks and one write that is never retried. Property tests and the simulation's "written at most once" check fit it better.
- **The Modbus client**: one request at a time, one pending slot, writes never resent.
- **Pipeline windows and timers**: time arithmetic, covered by tests under the test clock.
- **The device supervisor, health and last will, history rollups, discovery, init and import**: one actor each, or the broker's semantics decide, or the stakes are low.

## How a model stays in step with its code

A model describes the design, not the code, so the two could drift apart. Three things keep them together (RULES.md R9.7, R9.8):

1. **Anchors.** The code a model describes sits between comments, `// tla:<model> begin` and `// tla:<model> end`.
2. **A hash.** `test/tla/models.json` maps each model to its spec, its anchored files and a SHA-256 of their anchored lines. `pnpm rules`, part of `pnpm check` and CI, fails when the code between the anchors changed and the hash did not, and names the model to read again. Once the model is updated, or the change is shown not to touch what it describes, `pnpm rules --write` writes the new hash. A pull request that changes the hash changes the `.tla` too, or says why the model still holds.
3. **The map's own checks.** Every folder under `test/tla` has a map entry, a planted bug and a verdict per config; every rule in the map is defined in the spec, checked by the passing config and broken by a planted bug; and the tables on this page are made from the map.

A model can also record what the design does not handle yet. Such a known gap is a config that must break its rule (`*-gap-*.cfg`), so it stays visible and its verdict changes when the design does. The `upgrade` model has five: a Ctrl-C while compose.yaml is renamed into place or right after, before the handler that puts it back is in place; the CLI killed between that write and `compose up` (compose.yaml then names a release that does not run); the CLI killed before the new release's values came (it keeps running unchecked); `docker compose logs` failing at the start of the rollback, which ends the upgrade with that error before anything is put back; and two upgrades of one folder at the same time, which take no lock, so one puts back the compose.yaml it read and undoes what the other reported.

`/tla drift` in Claude Code reads a change inside the anchors and answers per model: model updated, model holds (and why), or not modelled. `/tla new <name>` adds a model the same way the outbox's was made.

## Running the checks

```bash
pnpm rules                    # the map, the anchors, the hashes and this page's tables
test/tla/check.sh --quick     # every model without the deep configs, under a minute
test/tla/check.sh             # every model, a few minutes
pnpm test                     # the unit, chaos and corpus tests and three simulation seeds
SIM_SEEDS=7,8 SIM_HOURS=168 pnpm --filter @ot-gateway/gateway sim   # a week for seeds 7 and 8
SOAK_SPEED=60 scripts/soak.sh 30m   # a day of outages in half an hour
```

The models need Java 11 or newer and `tla2tools.jar`; [test/tla/README.md](../test/tla/README.md) says where to get it.
