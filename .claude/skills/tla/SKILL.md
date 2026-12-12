---
name: tla
description: Keep OT Gateway's TLA+ models in step with the code. Use for "/tla drift" when pnpm rules says code between tla anchors changed, "/tla new <name>" to model a new state machine with two actors, retries or crash recovery, and "/tla check" to run the models.
---

The models live in `test/tla/<name>/`, the map from each model to its code and rules in `test/tla/models.json`, and the reader's view in `docs/verification.md` (RULES.md R9.7, R9.8). The checker is `test/tla/check.sh` (Java 11 and `tla2tools.jar`, see `test/tla/README.md`); `pnpm rules` holds the map, the anchors and the hashes together.

Every answer here is a verdict with its evidence, never "looks fine". When you cannot decide, say INCONCLUSIVE and what would decide it.

## /tla drift

`pnpm rules` failed with "code the <model> model describes changed", or a diff touches code between `// tla:<model> begin` and `end`.

1. Get the diff inside the anchors: `git diff origin/dev -- <file>` for each file the message names, read only the hunks between the anchors.
2. Read the model's `.tla` header and the actions the changed code implements (the anchor's note names them), and the rules for that model in `models.json`.
3. For each changed hunk, decide one of:
   - **MODEL UPDATED**: the behaviour the model describes changed. Change the `.tla` (and a `*-mutation-*.cfg` if a planted bug no longer applies; a change that closes a known gap makes its `*-gap-*.cfg` stop breaking its rule: delete that config and its verdict, and move the fault into the passing config), run `test/tla/check.sh <config>…` for the model's configs, and quote the verdict lines.
   - **MODEL HOLDS**: the change is below the model's level (a rename, a log line, a metric, an error message, a refactor that keeps every step and its order). Name the action it maps to and why that action is unchanged, in one sentence.
   - **NOT MODELLED**: the change adds behaviour the model leaves out on purpose (its header lists what is not modelled). Say whether it should be, by the rule in R9.7: two actors, retries or crash recovery.
4. If the anchors no longer cover the modelled code (code moved, a function split), move them, and update `models.json` and `.claude/rules/tla.md`'s `paths:` when a file joins or leaves.
5. `pnpm rules --write`, then `pnpm rules`.
6. Put the verdict per model in the pull request description, so the reviewer can check it (REVIEW.md).

A model that fails after a code change it should allow, or a TLC trace that shows a real bug in the design: stop and report the trace. Fix the code in its own pull request with a failing test first (R9.2). Never bend a model or a planted bug to make it pass (R0.2).

## /tla new <name>

A new state machine where two actors, retries or crash recovery meet (R9.7).

1. **Claims first.** Write the rules as invariants a counterexample could break: "a value accepted is at the broker, in the outbox or dropped and counted", not "the outbox works". Each in one plain sentence; these become the map's `rule` and the docs row.
2. **Actors and faults.** Model each actor that acts on its own (a fiber, a process, the device, the broker, the person pressing Ctrl-C) and every fault that can strike between their steps: a lost or late message, a restart that loses memory, a failed write, a timeout. Keep constants small (three ids, two devices); TLC checks every interleaving, so small is thorough.
3. **Known gaps.** A fault the design does not handle yet stays in the model: a constant that turns it on, a `<name>-gap-<fault>.cfg` that checks `TypeOK` and the rule it breaks, its verdict in `check.sh`, and a line in the header. Report each with its TLC trace as a design question; do not fix the code in the same pull request. A gap does not count as the planted bug for its rule.
4. **One planted bug per rule.** A `Bug` constant, and per rule a `<name>-mutation-<bug>.cfg` that checks only `TypeOK` and the rule it must break, so the verdict does not depend on which broken rule TLC reports first. A deadlock counts as the rule `NoDeadlock`.
5. **Configs and verdicts.** `<name>.cfg` passes and checks every rule (and deadlock, unless the model ends on purpose); a slow one is `<name>-deep.cfg` with `deep` after its verdict. Add every config's line to `verdicts` in `test/tla/check.sh`, and run it.
6. **Tie it to the code.** Put `// tla:<name> begin (<the actions this implements>)` and `// tla:<name> end` around the code each part describes. Add the model to `test/tla/models.json` (`folder`, `spec`, `guarantee`, `sources` with `"sourcesHash": ""`, `invariants` with `checkedInCode`: the tests or simulation checks of the same rule on the real code, or `notCheckedInCode` with the reason), the files to `.claude/rules/tla.md`'s `paths:`, and a row to `test/tla/README.md`'s table.
7. `pnpm rules --write` writes the hashes and `docs/verification.md`'s tables; add a sentence there if the model leaves something out a reader would expect. Then `pnpm rules` and `test/tla/check.sh`.
8. Read the model against the code once, action by action, before you trust it. A difference is either a bug in the model (fix it) or in the code (report it, as above).

## /tla check

`test/tla/check.sh --quick` (what a pull request runs), `test/tla/check.sh` (everything, a few minutes), or `test/tla/check.sh <config>…`. Report each line it prints; a `FAIL` with its trace is the answer, not something to retry.
