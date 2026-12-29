# Contributing to OT Gateway

Thanks for your interest! OT Gateway is early, so issues, design feedback and pull requests are all welcome.

## Setup

```bash
pnpm install
pnpm check
```

You need Node.js 24 or newer (the version in `.nvmrc`) and pnpm 10. The npm package and a systemd install still run on Node.js 22.18 or newer.

`pnpm demo` runs everything in one process. To work on the gateway itself, run the bench and the gateway as two processes: `pnpm bench` in one terminal (the broker and the simulated devices, printing every message) and `pnpm gateway` in another (the gateway with `examples/gateway.json`, after building the status page; Turborepo replays that build from its cache unless the page changed). Point `mqtt.url` at your own broker to publish there instead; the gateway keeps polling while the broker is down and reconnects on its own. Stop the bench for a few seconds and start it again: the values read in between arrive from the buffer. `pnpm check` runs the format check, lint, typecheck and every test (about 30 s).

OT Gateway runs TypeScript directly on Node's built-in type stripping, so there is no build step during development.

## Ground rules

- Read [docs/VISION.md](docs/VISION.md) and [CLAUDE.md](CLAUDE.md). CLAUDE.md lists the coding rules for humans and AI agents alike.
- OT Gateway is Effect-native. Please don't add runtime dependencies outside the Effect ecosystem without opening an issue first.
- Protocol code comes with tests built from spec examples or captured traffic, and a simulator where it makes sense.
- Keep pull requests focused. Explain the field scenario a change addresses if there is one.

## Branches

- `dev` is the integration branch. Branch off `dev` and open pull requests against `dev`.
- `main` holds releases only. It moves forward when `dev` is merged into it for a release, and each release is tagged on `main` (`vX.Y.Z`).
- A release is two pull requests: one into `dev` that moves the pins (below) to the new tag and adds the release's entry to `CHANGELOG.md`, taking in what is under Unreleased (what changed for people running a gateway, and anything in the config or the MQTT contract an existing setup notices), then `dev` into `main`. Merging into `main` tags the release on its own (`.github/workflows/release-tag.yml`): the tag is the one `packaging/compose.yaml` pins, pushed with `ROUTINE_TOKEN` because a tag pushed with the workflow's own token starts no other workflow. A push to `main` whose pinned tag already exists tags nothing. Without `ROUTINE_TOKEN` the job fails, and the tag is pushed by hand.
- Pushing the tag also publishes its GitHub Release (`.github/workflows/release-notes.yml`), with the release's `CHANGELOG.md` entry as its notes (`scripts/release-notes.sh vX.Y.Z` prints them). `ot-gateway upgrade` finds the newest release, and links its notes, through GitHub's releases API, so a tag without a Release is one upgrade cannot see. It waits for the tag's image, since upgrade pulls it once it sees the Release, and marks only the highest stable tag Latest. `ReleasePins.test.ts` fails when the release `compose.yaml` pins has no entry (a prerelease may go without one). A prerelease tag becomes a prerelease, which upgrade skips. For a tag that has none, or notes changed later, run the workflow by hand with the tag.
- Pushing the tag publishes the image (`.github/workflows/image.yml`), only when the tagged commit is on `main`, and builds it from the tagged source without dev's build cache. A plain `vX.Y.Z` also moves `:latest`; a prerelease such as `v0.7.0-rc.1` does not.
- Every push to `dev` that changes the image publishes a preview, `:dev` (it moves) and `:dev-<short sha>` (one build), once both architectures pass their smoke tests, from the build cache that run wrote. It reports `dev-<short sha>` as its version and never moves `:latest` or a `v*` tag. It is for trying a fix on test hardware before a release, not for buildings: [docs/raspberry-pi-testing.md](docs/raspberry-pi-testing.md), "Test an unreleased build". Old `dev-<sha>` tags are not pruned yet; delete them in the package's settings when the list gets long.
- Pushing the tag also publishes the `ot-gateway` npm package (`.github/workflows/package.yml`, `scripts/build-package.sh`), the CLI and the gateway bundled into one file, with npm trusted publishing and provenance. A prerelease tag goes to the `next` dist-tag, so `npx ot-gateway` keeps the last release.
- A release also moves the default tag in `packaging/compose.yaml` (`OT_GATEWAY_TAG`) and in `packaging/ot-gateway` (`release=`), the tag in the commands of `docs/operations.md` and `docs/raspberry-pi-testing.md`, and the Claude Code plugin's version (`plugins/ot-gateway/.claude-plugin/plugin.json`) and the exact npm release its MCP server runs (`npx -y ot-gateway@X.Y.Z mcp` in `plugins/ot-gateway/.mcp.json`) to the new tag: `scripts/release-pins.sh vX.Y.Z` moves them all. The plugin pins a version because npx runs an older `ot-gateway` it has cached when given none, and the new version is what makes `claude plugin update` fetch the plugin again. A prerelease tag leaves the plugin on the last release. The marketplace reads `dev`, so between the pin pull request and the published npm package the plugin names a release npm does not have yet, and its server does not start: merge `dev` into `main` right after it, and the server starts again once the package is published (npx fetches it on the next start). `apps/gateway/test/ReleasePins.test.ts` fails when one of them still names another tag than `compose.yaml`, or when the script misses one, and `scripts/build-package.sh` refuses to build a release whose `compose.yaml` pins another tag.
- A release does not change the docs at ot-gateway.com by itself until the repository variable `CLOUDFLARE_DOCS` is `on`: deploy them from the tag as [apps/site/README.md](apps/site/README.md), "Cloudflare", says.
- The first release under a new image name (v0.6.0, `ghcr.io/phocal-ai/ot-gateway`) creates a new, private package: make it public in the package's settings (the organization must allow public packages for that moment), then check `docker pull` without logging in.
- Every night, the release dry run builds `dev`'s head the way a release would, whatever changed that day: the Image workflow builds and smoke-tests both architectures, and the Package workflow packs the npm package and runs it installed on both Node versions. Neither publishes anything. A break from outside, such as a new base image or a dependency resolved anew, shows up the next morning instead of on release day, and Triage picks up a failure like any failed run on `dev`. Before you open a release's pin pull request, check that last night's Image and Package runs on `dev` passed, or start both by hand on `dev`.
- Urgent fixes for a release branch off `main`, merge back into `main`, then get merged into `dev` so the two don't drift.
- Name working branches by intent, e.g. `feat/modbus-batching`, `fix/mqtt-reconnect`, `docs/topics`.

Branch protection on `dev` and `main` requires one check, **CI passed**, the last job of `ci.yml`: it passes when every other job passed or had nothing to check and was skipped. A new job goes into its `needs`, never into branch protection. What runs depends on where a change goes, so a pull request into `dev` waits only for what it can break:

| Job          | Pull request into `dev`                                                                                                                                          | Merge into `dev` (push)          | Pull request into `main`, manual start |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | -------------------------------------- |
| `quality`    | always: `pnpm check`, the script tests, the status page and docs site                                                                                            | always (fills the remote cache)  | always                                 |
| `test-arm64` | always: the tests on a Raspberry Pi's CPU                                                                                                                        | no                               | always                                 |
| `macos`      | the platform tests it touches (`tools/rules/platform-tests.json`, RULES.md R9.6), all with the `ci:macos` label (from the next push)                             | no                               | all of them                            |
| `size`       | when it changes more than Markdown                                                                                                                               | no                               | always                                 |
| `page`       | when it changes `apps/web`, `apps/gateway`, `packages/`, `examples/gateway.json`, the dependencies, the verify scripts or `ci.yml`: the status page in a browser | no                               | always                                 |
| `tla`        | when it changes `test/tla`, quick                                                                                                                                | when it changed `test/tla`, deep | deep                                   |

- `size`: the bundle's size and start time against the base, in the run's summary (`scripts/size.sh`). It fails only over the ceilings in `size-budget.json`; the Image workflow checks the image sizes the same way (RULES.md R10.4). A pull request that grows them says what the size buys.
- `page`: the verify skill's baseline (`control.sh launch`, `doctor`, `page`): the test broker, the simulated devices and the gateway as three processes, and the status page driven with Playwright. It fails when the Status cards, the heat-pump-1 dialog or the Points and Messages tables do not render, or the page logs an error. When it fails, the screenshots, ARIA snapshots and logs are the run's `status-page-evidence` artifact.
- A pull request into `dev` need not be up to date with `dev` to merge: parallel branches do not wait on each other's reruns, and the run on the merge catches the rare clash (Triage picks up a failure there). A push to `main` runs no CI: the pull request into `main` checked that merge, and the release workflows take over.
- Pushes to a working branch run nothing until its pull request opens; a newer push cancels the run before it.

## Commit messages

Use short, imperative subjects, such as `modbus: group adjacent registers into one read`. Prefix with the package name when a change is scoped to one package.

## Interop

The unit tests and the simulation talk to our own test broker and device simulators, so a spec misread the same way on both sides would pass them. `scripts/interop.sh` runs `apps/gateway/test/interop` against implementations that are not ours: Mosquitto 2 and EMQX 5 (the client, and the whole gateway with commands), the BACnet Stack demo server (discovery, ReadPropertyMultiple, WriteProperty with priority, change of value), the BACnet Stack's BACnet/SC hub with its demo server on it (mutual TLS 1.3, discovery, reads and writes by VMAC) and a pymodbus server (every table and type, writes). It needs Docker and Python 3; `scripts/interop.sh mqtt` runs one peer. The `Interop` workflow runs it on pull requests that touch the code.

## Fuzzing

Bytes from devices and the broker are untrusted, so every decoder returns a result and never throws (RULES.md R4.2). Each protocol package fuzzes its decoders in `test/chaos/Fuzz*.test.ts` with fixed seeds, and replays its corpus, `test/corpus/*.hex`: spec examples, captured traffic and every input that once broke a decoder. Both run in `pnpm test`, so every pull request replays the corpus. A corpus file is hex, and `#` starts a comment that says where the bytes came from.

The `Fuzz` workflow mutates the seeds and the corpus for 20 minutes per protocol every night, with a fresh seed, and for 2 minutes on a pull request that changes the fuzzing setup. When an input breaks a decoder, the run fails, prints the inputs in its summary and keeps them as an artifact, and Triage picks it up. Fix the decoder and check the input into `test/corpus`. To run it locally:

```bash
FUZZ_SECONDS=60 FUZZ_FINDINGS=/tmp/findings pnpm --filter @ot-gateway/bacnet exec vitest run test/chaos/Fuzz
```

`FUZZ_SEED` replays a run's seed. The shared parts are in `tools/fuzz`.

## TLA+ models

`test/tla` holds TLA+ specifications of the parts where several actors, retries and restarts meet, starting with the outbox between "sent" and "marked sent". `test/tla/check.sh` model-checks each with TLC: the design must pass, and each planted bug must break the rule it names, so a model is known to catch what it claims to. CI runs them on every change to a model. A change to behaviour a model describes updates the model (RULES.md R9.7). The code each model describes sits between `// tla:<model> begin` and `end` comments, and `test/tla/models.json` keeps a hash of it, so `pnpm rules` fails when that code changes until someone has read the model again: update it, or say in the pull request why it still holds, then `pnpm rules --write` (R9.8; `/tla drift` in Claude Code). [docs/verification.md](docs/verification.md) lists the models and their rules, and how they divide the work with the simulation, chaos tests and soak; [test/tla/README.md](test/tla/README.md) says how to run them.

## Simulation

`apps/gateway/test/Simulation.test.ts` runs the whole gateway (pipelines, outbox, MQTT client, Modbus and BACnet drivers) against the test broker and device simulators on an in-memory network (`MemoryNetwork` in `@ot-gateway/core`) under the test clock. A seeded schedule crashes and partitions the broker, the devices and the gateway's host, loses datagrams, restarts the gateway, fills the outbox's disk under it and steps its wall clock (as NTP does on a Pi, backwards too). At the end it checks that no accepted value was lost, values arrived in order (except values that skipped a full disk's outbox), duplicates stayed within the in-flight window, the outbox drained, no point went quiet while nothing on its path was failing, every device is ok, no socket leaked and warnings stayed within the log budget. `pnpm test` runs three seeds of six hours (about 30 seconds); a week per seed takes about four minutes:

```bash
SIM_SEEDS=7,8 SIM_HOURS=168 pnpm --filter @ot-gateway/gateway sim
```

A failing run prints its seed, and the same seed replays the same faults. The `Soak` workflow simulates a week for five new seeds every night. Write a regression as a seed and an assertion, not a sleep.

## Soak

What a soak finds depends on how many events happen (poll cycles, outages, COV renewals, buffer fills and drains), not on how many hours pass. Only the target hardware needs real time. So there are two presets, and neither runs all the time:

| Preset   | Command                    | What it is                                                                                                   | When                                                                                                                                    |
| -------- | -------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Quick    | `scripts/soak.sh quick`    | 10 minutes at speed 60, four copies of every device, disk faults: about 10 hours of events, 4 broker outages | Before a release that changes a driver, the pipeline, the buffer or MQTT: locally, or the `Soak` workflow by hand with duration `quick` |
| Extended | `scripts/soak.sh extended` | 12 hours in real time with `SOAK_STRICT_HOST=1`, on a Raspberry Pi                                           | A release that changes a driver, the pipeline, the buffer, MQTT or packaging; before v1.0                                               |

Run the quick preset yourself on a branch that changes a driver, the pipeline, the buffer or MQTT. A preset only sets defaults, so `SOAK_DEVICES=2 scripts/soak.sh quick` still works, and any duration still runs: `SOAK_SPEED=60 SOAK_DEVICES=4 scripts/soak.sh 30m` packs about a day of outages into half an hour.

At speed 60, every interval in `examples/gateway.json` is divided by 60 (polls at least 100 ms apart, COV lifetimes at least 30 s), the broker stops every two minutes and the devices every four. After the first outage the gateway is killed (SIGKILL) while it hands over what it buffered, and started again on the same files. `SOAK_DISK_FAULT=1` also fills the buffer's disk (a disk image on macOS, a tmpfs on Linux, which needs root or passwordless sudo). The run ends without outages so the buffer can drain, and fails if the gateway exits or logs FATAL, a device is not ok in the last health message, rows are left in the buffer, or memory or open files grow from the first half of the run to the second (from the kill on). A run stopped early skips that drain, so it cannot pass the backlog check. The script header lists every setting.

The `Soak` workflow simulates every night, runs the chaos loop every night (`evals/field/chaos.sh`: the bench broken by a new seed, and `debug analyze` held to what was broken; evals/field/README.md, "The chaos loop") and runs the 30-minute soak and an arm64 soak every Sunday. The arm64 one runs inside the container image under QEMU, held to two cores and 1 GB: it shows the ARM build and the memory and CPU headroom, not the SD card or heat.

The extended preset is for the hardware: SD card, CPU, thermal throttling, NTP steps. `SOAK_STRICT_HOST=1` also fails on an event-loop stall or a power or thermal condition (under-voltage only on Raspberry Pi kernel 6.12 and later, see docs/health-and-machine.md, "The machine"). Twelve hours is half a day of SD-card writes, NTP corrections and COV renewals at their real rate, five broker outages, and a sample every ten minutes for the growth checks. [docs/raspberry-pi-testing.md](docs/raspberry-pi-testing.md) has the procedure and the pass criteria. A release that changes none of those paths, such as config validation, docs or CI, needs only the quick preset.

## Device profiles

A profile in [`profiles/`](profiles) describes one Modbus device model's registers, so points lists can name the model instead of copying its register map and `discover modbus` can recognize the device (docs/first-building.md, "Meters with a profile"; [profiles/README.md](profiles/README.md)). The library holds product models only: a site's own register map, such as a BMS controller an integrator programmed, stays a site profile next to that site's config. An AI agent can draft one from a register map; `ot-gateway profiles schema --json` gives the format and `profiles/eastron-sdm630.json` is a complete example. A pull request that adds or changes one:

1. **Names its source.** `source` gives the register map's title, revision and, where public, its URL. A profile from memory or from another project's code alone is not accepted; another project can serve as a cross-check, named in `notes`.
2. **Checks every register against that source.** The reviewer does the same, point by point: address (0-based: 30001 is input register 0), table, type, word order, scale and unit. The tests check the shape, unique names and overlapping registers, not the numbers.
3. **Says whether it was read from a device.** `verified: true` only when someone read the values from a real device and they made sense; the pull request says which device and firmware. Profiles from the register map alone are welcome with `verified: false`, and `profiles list` says so.
4. **Starts small.** The values people use (energy, power, voltages, currents, temperatures, states), not all of a 300-register map; more can follow.
5. **Writes nothing.** A profile has no `writable`; writes stay a decision in the config.
6. **Identifies the model only from evidence.** `identification` (vendor name and product code) is what the device answers to Read Device Identification, FC 43: from the register map where it documents that answer, or read from a device (the pull request shows the answer). A model whose devices answer nothing, or answer the same for several register maps, gets none, and is named with `--profile` instead.
7. **Says how points are sent.** `publish` per point as `discover` drafts it: `aggregate` for a measurement, `sample` for a counter, `change` for a state or a setpoint.

The file name is the profile's `id`, `vendor-model` as a slug. A correction to a verified profile needs the same evidence as a new one.

## Reporting device quirks

Real devices deviate from specs. If you hit one, open an issue with the device make and model, the firmware version, and a packet capture if you can. Those reports are gold.

## Routines

Three scheduled agents keep the repository maintained. Each runs Claude Code in GitHub Actions on the `CLAUDE_CODE_OAUTH_TOKEN` secret, skips with a warning without it, and writes only in public, so none of them handles security-audit findings. Only Deps merges, and only into `dev` when every check is green; none touches `main` or releases.

| Routine | Workflow and prompt                       | When                                                                                  | What it may write                                                                                                                                                                                                                 |
| ------- | ----------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Health  | `health.yml`, `.github/prompts/health.md` | Daily                                                                                 | Issues labelled `health`, through `.github/scripts/health-gh.sh`                                                                                                                                                                  |
| Deps    | `deps.yml`, `.github/prompts/deps.md`     | Mondays, and by hand                                                                  | One pull request against `dev` at a time (`deps/weekly-<date>`): dependency updates within their ranges to releases at least a week old (`minimumReleaseAge` in `pnpm-workspace.yaml`), Effect and `repos/effect` bumped together |
| Triage  | `triage.yml`, `.github/prompts/triage.md` | After CI, Soak, Interop, Image, Package or Fuzz fails on `dev`; by hand with a run ID | A fix as a pull request against `dev` (`fix/ci-triage-<run>`), or one issue labelled `ci-failure` per failing job and test                                                                                                        |

Every routine's prompt ends with the same two sections (`.github/scripts/routine-prompt.sh`):

- **Time.** The agent is told how many minutes it has (15 for Health, 45 for Deps and Triage, the job's limit less its other steps) and sees the minutes used after each tool call (`.github/scripts/routine-clock.sh`, a `PostToolUse` hook). `timeout` stops Claude Code there, so the job's own limit never cuts a run off without a trace.
- **Problem reports.** When the task or its environment looks broken (a missing file, a command that fails without saying why, a guard that denies a command the prompt asks for, a prompt that contradicts the repository), the agent runs `.github/scripts/routine-problem.sh '<what is broken>'`. After the run, even a failed one, the workflow posts the reports as one comment on the open issue labelled `routine-problems` (`.github/scripts/routine-problems-post.sh`), and opens that issue when there is none. Fix the cause and close the issue. These reports show where the routines' setup gets in the agents' way.

`scripts/agent-ledger.sh` prints what became of the routines' work: per routine (and for the field review of `observability/README.md`) the pull requests and issues opened, merged, closed without a merge and still open, the merge rate, the days each took, and what a maintainer said when closing one (`--days 90`, `--loop triage`, `--json`). Triage and the field review read it before they propose a fix, so one that was turned down is not made again; a routine earns more room (merging its own fixes, say) from this record, not from a feeling. When you close a routine's pull request without merging it, say why in a comment: that sentence is what the next run reads.

`/retro` (`.claude/skills/retro/SKILL.md`) is the monthly look at the routines themselves: the ledger, the routines' problem reports, the setup and field eval scores and, where Grafana is connected, the failing tools of Claude Code sessions, turned into at most three edits to a skill or a prompt, one pull request each with its before and after on the eval that covers it. A person starts it and a person merges; it never edits the rules that judge a change, and proposes those in its private report (`plans/retro/`).

Deps and Triage change code, so they hold no write token while the agent runs:

- The agent edits the checkout and runs tests, builds and package scripts only through `.github/scripts/routine-run.sh`, as a sandbox user without the Claude token, git credentials or sudo. `.git/`, `.github/`, `.claude/`, `CLAUDE.md` and `AGENTS.md` are read-only for that user (`.github/scripts/routine-sandbox-perms.sh`).
- Its Bash calls are checked by `.github/scripts/routine-bash-guard.sh`.
- A second job applies its patch, refuses one that touches `.github/`, `.claude/`, `repos/` or `packaging/install.sh`, or the rules that judge a change (`REVIEW.md`, `RULES.md`, `CLAUDE.md`, `size-budget.json`, and `tools/rules/` apart from its `package.json` and a `test-sleeps.json` that only lowers counts) (`.github/scripts/routine-diff-check.sh`), and pushes and opens the pull request or issue. An agent may say in its report that a rule should change; a person changes it.
- `scripts/test-routines.sh` tests those scripts, and CI runs it.

The second job pushes and opens pull requests with `ROUTINE_TOKEN`, a fine-grained token limited to this repository (Contents, Pull requests and Workflows: read and write, one year), so their checks start like a person's. The `Release tag` workflow pushes release tags with it too, so an expired token also stops releases from tagging themselves; Workflows is what lets it push a tag on a commit that changed a workflow. When its update only moves versions forward in `package.json` files and `pnpm-lock.yaml`, with no package the lockfile did not have and no Effect release (`.github/scripts/routine-manifests-only.sh`), Deps then waits for every check and merges it into `dev` when all pass, updating the branch first if `dev` moved. A failed check leaves the pull request open, and any other update waits for a person to review and merge it. Triage fixes always wait for a person, because they change code. Without `ROUTINE_TOKEN` both fall back to the workflow's own token: GitHub then holds the pull request's CI until a person approves it, and nothing merges on its own.

To rotate the token, create a new one with the same permissions under GitHub → Settings → Developer settings → Fine-grained tokens, store it with `pbpaste | gh secret set ROUTINE_TOKEN --repo phocal-ai/ot-gateway`, and delete the old one.
