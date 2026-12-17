# RULES.md

Every change to OT Gateway keeps these rules. They win over `CLAUDE.md`, `REVIEW.md` and the skills. Cite the IDs in plans, reviews and pull requests.

A rule that a check enforces names it in parentheses. `pnpm rules` runs the checks in `tools/rules`, and `pnpm check` runs it, so CI checks every pull request. A rule without a check is for review.

## 0. This file

- **R0.1** Change this file only when the maintainer asks. A pull request that changes it asks for the maintainer's review (`.github/CODEOWNERS`).
- **R0.2** Never weaken or skip a rule or its check to make a change pass. Propose the change to the rule in its own pull request.

## 1. Effect and dependencies

- **R1.1** Effect-native: Effect 4 (`effect` and `@effect/*`) for everything it offers: sockets, SQL, Schema, Schedule, CLI, HTTP, observability.
- **R1.2** What runs on the Pi (every package under `packages/`, and `apps/gateway`) depends on Effect, Node and our own packages only. A new dependency is asked for first and wrapped in a Layer. The status page and the docs site are static exports and may use React and Next. (`runtime-deps`)
- **R1.3** Modbus, BACnet (BACnet/IP and BACnet/SC) and MQTT are implemented here: no third-party protocol library. Each is pure codecs plus one scoped transport. (`runtime-deps`, `codec-purity`)
- **R1.4** Expected failures are `Schema.TaggedError` classes handled by tag. Never throw an expected failure and never swallow one.
- **R1.5** Sockets, files and SQLite handles are acquired in a Scope and released on every exit path, interruption included.
- **R1.6** Nothing imports from `repos/`. The subtrees there are read-only reference. (`reference-repos`)

## 2. Module boundaries

- **R2.1** Codecs are pure. A codec file imports `effect`'s data modules, `@ot-gateway/core` and other codecs, never a socket, Node, a clock or a driver. The codec files are listed in `tools/rules/src/checks/Boundaries.ts`, and a new codec joins the list. (`codec-purity`)
- **R2.2** A workspace package imports another only by its name, only an entry the other's `package.json` exports, and only when its own `package.json` lists it. No relative import leaves a package's folder. (`workspace-imports`)
- **R2.3** The status page reaches the gateway only through `@ot-gateway/api`, the HTTP API's contract. (`workspace-imports`)

## 3. Time and waits

- **R3.1** The wall clock on a Pi starts wrong and NTP steps it, backwards too. Timers, timeouts, ordering, backoff and "heard from within N" use `monotonicMillis` or `Clock.monotonicTimeNanos`. Wall time is only for a message's `ts`, read through `Clock`. Packages never call `Date.now()`, `new Date()`, `performance.now()`, `setTimeout` or `setInterval`. (`wall-clock`)
- **R3.2** Every wait has a deadline: for a slot, a permit, a reply or a whole poll cycle, not only the I/O inside it. A hung peer turns into a typed error and a stale health status.
- **R3.3** Retry only transient failures, cap every retry, and never multiply retries across layers.

## 4. Bytes from outside

- **R4.1** Every length read off the wire is bounded before it is allocated, and bytes accumulate linearly.
- **R4.2** Every decoder of outside bytes returns a result and never throws on any input. Its package's `test/chaos` fuzz test covers it, and an input that once broke it is kept in the package's `test/corpus`, which every test run replays (`tools/fuzz`).
- **R4.3** A codec cites the spec section it implements and is tested against spec examples or captured traffic.
- **R4.4** Answers and notifications are accepted only from the address a request went to, and forwarded traffic only from a configured BBMD.
- **R4.5** A non-finite reading is a read failure, never a published value or a deadband reference.

## 5. Values and storage

- **R5.1** A value is never published wrong (scale, byte order, unit, topic), late without saying so, or lost. Interruption between "sent" and "marked sent" neither resends a batch nor loses a row (`test/tla/outbox`).
- **R5.2** Every SQLite call can fail with disk full, busy or corrupt. Disk full loses no values while the broker is up, busy never blocks the event loop, and a corrupt file never crash-loops the gateway.
- **R5.3** Nothing blocks a rollback: no config field an older release rejects, no buffer or history migration without a way back.
- **R5.4** One device cannot take down the others, and one message the broker keeps refusing cannot block the queue.

## 6. Commands and config

- **R6.1** Writes go only to points with `writable: true`, only through the command guard, and are always logged.
- **R6.2** The config editor writes only through the edit guard (`apps/gateway/src/EditGuard.ts`) and never sees a secret.
- **R6.3** Every config field is defined in `packages/core/src/Config.ts` or `Point.ts`, with its default set by `withDecodingDefaultKey`, and is documented in `docs/configuration.md` (`ConfigDocs.test.ts`). IDs are slugs.
- **R6.4** Unknown keys, duplicate ids and out-of-range values are decode errors, not silent defaults.
- **R6.5** Topics are `v1/site/building/device/point`, metadata is on the retained `.../$meta` topic, and health is on `v1/site/building/$gateway/<id>/health`. The MQTT contract is checked against its JSON Schemas (`Contract.test.ts`).

## 7. Observability

- **R7.1** New behaviour that can fail or stall gets a metric in `packages/core/src/Telemetry.ts` (with a `unit` attribute when it is not a count) or a span, and the dashboard script is updated.
- **R7.2** Logs record transitions (failing, recovered), not states, at the coarsest level that is true.
- **R7.3** Telemetry is configured by the standard `OTEL_*` variables only.

## 8. Public surface

- **R8.1** Public text names no controller or router brand, employer or customer: the README, docs, the site, the status page and log messages (checked), and commit messages and pull requests (for review). The checked terms are SHA-256 hashes in `tools/rules/public-terms.json`, so the list names nobody either. Add one with `pnpm rules hash "<term>"`. (`public-surface`)
- **R8.2** No personal home folder or personal email outside test fixtures. Use `/Users/example` and `example.com`. (`public-surface`)

## 9. Tests

- **R9.1** Every driver has a simulator, and tests run without hardware, network or credentials.
- **R9.2** A bug fix lands with a test that fails before the fix. A feature lands with its tests.
- **R9.3** A test waits on a signal or the TestClock, never on a real sleep. The number of real sleeps in tests only goes down: `tools/rules/test-sleeps.json` holds it, and `pnpm rules --write` lowers it. A sleep a test must have raises its file's count by hand, with the reason in the pull request. (`test-sleeps`)
- **R9.4** Never skip, delete or loosen a test to make a change pass. A flaky test is a bug.
- **R9.5** A test that reads a file outside its package lists that file in the package's `turbo.json` inputs.
- **R9.6** Code with a platform branch is tested on each platform. A file that reads `process.platform`, names `"darwin"` or lists the machine's network interfaces is listed with its tests in `tools/rules/platform-tests.json`, and CI runs them on macOS when a pull request changes them. Every pull request runs the tests on Linux x64 and arm64. (`platform-tests`)
- **R9.7** A change to behaviour a TLA+ model in `test/tla` describes updates the model. A new state machine with two actors, retries or crash recovery lands with a model and a planted bug the checker must catch. Every model has an entry in `test/tla/models.json`, a row in `test/tla/README.md` and a verdict in `check.sh` for each config; every rule the map names is defined in the spec, checked by the passing config and broken by at least one planted bug. (`test/tla/check.sh`, CI's `tla` job, `tla-models`)
- **R9.8** Code a model describes sits between `// tla:<model> begin` and `// tla:<model> end` comments, and a hash of those lines is in `test/tla/models.json`. A change there re-reads the model: update it, or say in the pull request why it still holds, then `pnpm rules --write` writes the new hash. `.claude/rules/tla.md` lists exactly the mapped files, and every rule names the tests or simulation checks that hold the code to it, or why none do. `docs/verification.md`'s tables are made from the map. (`tla-models`)

## 10. Changes

- **R10.1** Pull requests go to `dev`. `main` moves only for a release or a hotfix.
- **R10.2** One pull request does one thing, as small as it can be.
- **R10.3** A behaviour or config change updates `README.md` or `docs/`, and the setup guide (`.claude/skills/setup/SKILL.md`) when a command or config changes.
- **R10.4** What ships stays small: a Pi downloads the image and starts the bundle. A change that grows them says in its pull request what the size buys, and stays under the ceilings in `size-budget.json` (CI's size job and the Image workflow).
