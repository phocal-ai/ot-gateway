# TLA+ models

Specifications of the parts of OT Gateway where several actors, retries and restarts meet, checked with TLC (RULES.md R9.7). `check.sh` runs every model and requires each config's verdict: the design passes, and each planted bug breaks the rule it names. CI's `tla` job runs it when a change touches `test/tla`: with `--quick` on a pull request into `dev`, in full on the merge into `dev`, and in full on every pull request into `main` and every manual start.

| Folder    | What it models                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Configs                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `outbox/` | The store-and-forward outbox between "sent" and "marked sent" (`packages/buffer/src/BufferedPublisher.ts`): appends, batches sent side by side, answers lost with the connection, failed sends and deletes, stale rows, the floor, overflow, unreadable rows, the third strike, QoS 0 rows, and a restart or a reopened file at any step. No QoS 1 value is lost (`NoLoss`), no unsent QoS 1 row falls under the floor (`NoSkip`), a delivered row is not sent again while the drainer keeps its memory (`DeliveredNotResent`), overflow spares the batch in flight (`OverflowSparesInFlight`), and the drainer always has a next step until the table is empty (no deadlock). The `pending` counter is not modeled: the model counts the table exactly. | `outbox.cfg` passes; `outbox-deep.cfg` (five values, two failed deletes; about three minutes, skipped by `--quick`) passes. Five planted bugs each break their rule: the floor moving past the whole batch (`NoSkip`), a failed delete forgotten (`DeliveredNotResent`), a row deleted when it is sent (`NoLoss`), overflow that ignores the batch (`OverflowSparesInFlight`), a batch that cannot end after a failed send (deadlock). |

## Running

```bash
mkdir -p ~/.local/share/tla
curl -fsSL -o ~/.local/share/tla/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
test/tla/check.sh                     # every model, about four minutes
test/tla/check.sh --quick             # without the deep configs, under a minute: what a pull request runs
test/tla/check.sh outbox              # one config
```

It needs Java 11 or newer.

## When to change a model

- A change to behaviour a model describes updates the model in the same pull request, and `check.sh` still passes.
- A new state machine with two actors, retries or crash recovery lands with a model. Plant at least one bug as a `*-mutation-*.cfg` that the checker must catch, so the model is known to see what it claims to.

A model describes the design, not the code: nothing yet walks the code along it, so a model and its code can drift. The simulation (`apps/gateway/test/sim`) checks the code against the same rules under faults.
