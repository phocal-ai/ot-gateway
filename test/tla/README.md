# TLA+ models

Specifications of the parts of OT Gateway where several actors, retries and restarts meet, checked with TLC (RULES.md R9.7). `check.sh` runs every model and requires each config's verdict: the design passes, and each planted bug breaks the rule it names. CI runs it on every pull request (the `tla` job).

| Folder    | What it models                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Configs                                                                                                                                                                                                                                                                                                                        |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `outbox/` | The store-and-forward outbox between "sent" and "marked sent" (`packages/buffer/src/BufferedPublisher.ts`): appends, batches sent side by side, answers lost with the connection, failed deletes remembered as stale, the floor, overflow, and a restart at any step. No value is lost (`NoLoss`), no unsent row falls under the floor (`NoSkip`), a delivered row is not sent again while the gateway lives (`DeliveredNotResent`), and overflow spares the batch in flight (`OverflowSparesInFlight`). | `outbox.cfg` and `outbox-deep.cfg` (two restarts, two failed deletes) pass. Four planted bugs each break their rule: the floor moving past the whole batch (`NoSkip`), a failed delete forgotten (`DeliveredNotResent`), a row deleted when it is sent (`NoLoss`), overflow that ignores the batch (`OverflowSparesInFlight`). |

## Running

```bash
mkdir -p ~/.local/share/tla
curl -fsSL -o ~/.local/share/tla/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
test/tla/check.sh                     # every model, about a minute and a half
test/tla/check.sh outbox              # one config
```

It needs Java 11 or newer.

## When to change a model

- A change to behaviour a model describes updates the model in the same pull request, and `check.sh` still passes.
- A new state machine with two actors, retries or crash recovery lands with a model. Plant at least one bug as a `*-mutation-*.cfg` that the checker must catch, so the model is known to see what it claims to.

A model describes the design, not the code: nothing yet walks the code along it, so a model and its code can drift. The simulation (`apps/gateway/test/sim`) checks the code against the same rules under faults.
