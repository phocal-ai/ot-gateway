# CLAUDE.md

Guidance for AI coding assistants (and humans) working in this repo. Read [docs/VISION.md](docs/VISION.md) for the why; this file is the how.

Before building or changing UI, read DESIGN.md.

## What OT Gateway is

An Effect-native OT gateway for buildings and industrial sites: Modbus TCP, BACnet/IP and BACnet/SC in, standard MQTT out, safe commands back. It runs unattended in Docker on small hardware (a Raspberry Pi, an industrial PC), set up and debugged with an AI agent, so reliability and a clear experience for people and agents beat features. Public copy names no controller or router brands and no customer.

## Commands

```bash
pnpm install
pnpm check            # format:check, then turbo: lint, the rule checks, and typecheck + test in every package, side by side
pnpm format           # oxfmt --write .
pnpm lint             # oxlint, type-aware (lint:fix to autofix)
pnpm typecheck
pnpm test
pnpm rules            # the checks behind RULES.md (tools/rules); --write lowers the test-sleep baseline and writes the TLA+ hashes and docs tables, hash "<term>" adds a public term
pnpm demo             # the gateway, a test broker and simulated devices in one process (status page on :8080)
pnpm gateway          # build the status page (cached), then run apps/gateway with examples/gateway.json (with pnpm bench)
pnpm ot-gateway init .                     # questions in (init <folder> makes a folder, as create-next-app does), config/ot-gateway.json, config/ot-gateway.env and, on Linux, compose.yaml out (Compose mounts config/ alone) (the CLI: apps/gateway/src/Cli.ts)
pnpm ot-gateway init . --yes --site s --broker mqtt://host:1883 --points points.csv   # the same without questions
pnpm ot-gateway check config/ot-gateway.json   # validate a config without connecting
pnpm ot-gateway doctor ot-gateway.json     # every check in order (config, broker, gateway, network (bacnet.broadcastAddress against this machine's networks), devices, BACnet port (another ot-gateway holding it is a warning), disk, clock), one line each and the next command (--json: findings with code, hint, next; exit 1 when one fails)
pnpm ot-gateway doctor network             # this machine's networks (LAN, link-local = a direct cable, VPN = no broadcast), one Who-Is to each and the BACnet devices that answered; no config needed, with one its bacnet block too (apps/gateway/src/NetworkDoctor.ts)
pnpm ot-gateway up                         # the folder's gateway under Docker Compose (compose.yaml written when missing), until every point has a value (down, restart; exit 1 with code, hint, next)
pnpm ot-gateway upgrade --check            # is a newer release out (upgrade: pull, check the config with it, switch compose.yaml's tag, wait for values, roll back when they do not come)
pnpm ot-gateway start                      # the folder's gateway in the background on this machine (macOS: Docker Desktop reaches no LAN device), until every point has a value; stop stops it, restart stops and starts it (.ot-gateway.pid; apps/gateway/src/Background.ts)
pnpm ot-gateway discover ot-gateway.json   # find devices (BACnet: Who-Is to every network of the machine, --interface <name> for one, --bbmd <ip> registers with a BBMD on another subnet as a foreign device first); in a terminal choose BACnet/IP or a Modbus scan, pick points, see the diff, save into the config, then the commands to read once or start, otherwise (--json, a pipe, no config yet) print an overview (found) and a draft; --save all|<ids> saves without asking (--points-list points.csv writes a list to trim, --append adds to one)
pnpm ot-gateway discover sc               # the BACnet/SC devices on the hub of bacnet.sc, by Who-Is through it, as a node of its own (--save all|<ids> saves them, found by Who-Is through the hub; leftOut: devices that answered from two VMACs or could not be read; --json; apps/gateway/src/DiscoverSc.ts)
pnpm ot-gateway discover modbus 192.168.1.0/24   # find Modbus TCP devices and unit ids on a range (none: this machine's networks), read-only and rate-limited (--unit-ids 1-247 behind a gateway, --points-list writes draft rows, a unit is recognized by its library profile (FC 43 identification) or given one with --profile <id|file.json>, --save all|<ids> saves the units with a profile into the config as discover --save does for BACnet; discover bacnet is plain discover by name)
pnpm ot-gateway import points.csv          # add a points list's devices to ot-gateway.json (examples/points.csv; --replace: a changed list again, its devices take the place of theirs)
pnpm ot-gateway points schema              # the points list's columns (--json; --brief --json in short); points template prints a list to fill in (--protocol modbus|bacnet: only that protocol's columns)
pnpm ot-gateway points from-ede examples/building.ede.csv   # a BACnet EDE file as a points list (import reads EDE directly too)
pnpm ot-gateway points export > points.csv   # the config's devices as a points list again, for import (--format json; what a list cannot carry is named on stderr; --protocol bacnet|modbus, --columns all|common for people, --output ~/Downloads/points.csv)
pnpm ot-gateway devices export             # the config's devices, one row each; topics export: its topic map (topic, point, unit, value type, writable); gateways export: the broker's gateways (CSV or --format json, --output, --force; apps/gateway/src/Exports.ts)
pnpm ot-gateway points match found.csv mapping.csv > points.csv   # a site's mapping (object name, AKS key, description) joined to discover --points-list's objects by object name: the key as the point, the device and object from discovery (apps/gateway/src/PointsMatch.ts)
pnpm ot-gateway points vocabulary hot water temperature   # the Brick classes holding every word and the Haystack tags holding one, to tag by hand with names that exist (--json)
pnpm ot-gateway points tag --dry-run        # Brick classes and Haystack tags for the config's untagged points, from their names, units and object types (without --dry-run: written into the config; import, init --points, discover --save and points from-ede do the same on the way in; apps/gateway/src/AutoTag.ts)
pnpm ot-gateway points allow-commands heat-pump-1/setpoint --min=15 --max=25   # one point takes commands on its $set topic: writable and limits into the config, checked first (points read-only undoes it; --dry-run, --json; apps/gateway/src/PointCommands.ts)
pnpm ot-gateway config set devices.heat-pump-1.pollIntervalMs 10000   # one key of the config by its path, devices and points by id, checked before it is written (config get|unset, config remove <device[/point]>, config undo: the .bak back; --dry-run, --json; never makes a point writable; apps/gateway/src/ConfigEdit.ts)
pnpm ot-gateway secret set broker-password   # the broker password into ot-gateway.env: asked without echo, or read from stdin, never an argument and never printed (secret set edit-token --generate; secret list: which are set, by name; apps/gateway/src/Secret.ts)
pnpm ot-gateway telemetry grafana --endpoint https://otlp-gateway-prod-eu-west-2.grafana.net/otlp --instance 123456   # metrics, logs and traces to Grafana Cloud: the OTLP variables into ot-gateway.env, the token asked without echo or read from stdin (telemetry test: one log line sent there, taken or why not; doctor names where telemetry goes; apps/gateway/src/TelemetrySetup.ts)
pnpm ot-gateway diff                       # what ./ot-gateway.json changes on the broker against the running gateway: topics new, silent, moved, writable, stale $meta (--against <old.json>, --json)
pnpm ot-gateway contract                   # the MQTT contract: topics and each message's fields (--json: the JSON Schemas; contract value --json: one)
pnpm ot-gateway watch ot-gateway.json      # print what arrives at the config's broker (--check: only what is off the contract)
pnpm ot-gateway broker ot-gateway.json     # the broker's MQTT version and limits, and a round trip
pnpm ot-gateway read                       # every point of ./ot-gateway.json read once, without a running gateway or broker (read <device>[/<point>], --json, --publish also sends them to the broker once; exit 1 when one fails)
pnpm ot-gateway probe 127.0.0.1:5020 100   # read Modbus registers once (read-only): every type and byte order they read as, a points list row
pnpm ot-gateway simulate bacnet            # a simulated BACnet/IP device on the LAN (a room: temperature, writable setpoint, heating) to try from another machine (--plant heat-pump: a heat pump plant's controller with plant-key object names, --mapping <file> its mapping file, apps/gateway/src/SimulateHeatPump.ts; --network 2001 --mac 12: as a controller behind a BACnet router; --bbmd: also a BBMD that takes foreign devices; docs/try-bacnet.md)
pnpm ot-gateway simulate modbus --port 1502   # the same room as a Modbus TCP device at fixed registers (502 by default; --points-list <ip[:port]> --output points.csv writes its points list; docs/try-modbus.md, apps/gateway/src/SimulateModbus.ts)
pnpm ot-gateway simulate sc                # a BACnet/SC hub on TCP 47443 with the same room on it as device 1003 (--certs config/sc writes the demo CA and a gateway certificate for bacnet.sc, the same in every copy: scripts/sc-demo-certificates.sh; docs/try-bacnet.md, apps/gateway/src/SimulateSc.ts)
pnpm ot-gateway debug analyze              # what the newest run --debug recording (debug/ next to the config) says went wrong (debug note "…": a note with the time into it; debug export: a copy without the site's names, addresses and BACnet text, the key kept in the recording; simulate bacnet --replay <recording>: its devices again; debug fixture <recording> --name <what>: its shared copy as a regression test in apps/gateway/test/recordings/, replayed by every test run; apps/gateway/src/DebugAnalyze.ts, DebugExport.ts, SimulateReplay.ts, RecordingFixture.ts; /field-test)
pnpm ot-gateway publish <topic> [payload]  # one message (--retain with no payload clears a retained topic)
pnpm ot-gateway write <device/point> <value>   # a guarded command on the point's $set topic and its result (exit 1 with code and hint when not written)
pnpm ot-gateway gateways list --broker mqtt://host:1883   # every gateway the broker keeps health of, from any machine (gateways status|points <prefix/id>; gateways forget <gateway> clears the retained health and $meta of one that is gone; no config needed)
pnpm ot-gateway status                     # the running gateway of ./ot-gateway.json (or a config named): its devices, one line each, what to check (exit 1 when one fails)
pnpm ot-gateway events --since 1h          # what broke, since when and why, and when it came back, then the commands of that time (/api/events; --follow for what comes)
pnpm ot-gateway history meter/power        # a point's last 10 minutes from the gateway's history: min, max, average per minute, gaps (on/off and switch times for a bool)
pnpm ot-gateway messages                   # messages per topic since the gateway started, and how many reached the broker
pnpm ot-gateway logs --level warn          # the running gateway's recent log lines from memory, without docker logs (/api/logs; --follow, --json)
pnpm ot-gateway audit                      # who signed in, what changed the config, the commands, every start, stop and upgrade, from the gateway's disk (--output audit.csv for an auditor, audit.json for --verify; on by default, OT_GATEWAY_AUDIT=off; apps/gateway/src/Audit.ts, AuditReport.ts, docs/audit-log.md)
pnpm ot-gateway explain broker-unreachable # what a code means, what to do, the next command (no code: all of them; --json; the table is apps/gateway/src/Codes.ts, docs/troubleshooting.md's "Codes" is checked against it)
pnpm ot-gateway support                    # one redacted file for an issue report: versions, host, config, status, a day of events, the logs (--output -, --json)
pnpm ot-gateway report draft --title "…" --what "…"   # a bug in ot-gateway as a public issue text in a file: names, addresses and secrets replaced by placeholders, existing issues with the same fingerprint (report send <draft> --yes files it with gh, else prints the link; apps/gateway/src/Report.ts)
pnpm ot-gateway mcp                        # the commands as MCP tools over stdio, each result the command's --json (the tools: apps/gateway/src/McpTools.ts), and the setup guide as the setup prompt and the setup_guide tool
pnpm ot-gateway guide setup                # the setup guide (.claude/skills/setup/SKILL.md, shipped as guides/setup.md; apps/gateway/src/SetupGuide.ts)
OT_GATEWAY_JSON=1 pnpm ot-gateway status    # --json on every command that takes it; a terminal gets the short view, a pipe the full text, --all expands (docs/check-a-gateway.md, "People and agents")
pnpm --filter @ot-gateway/core test   # one package
pnpm --filter @ot-gateway/gateway sim   # the whole gateway on an in-memory network under virtual time (SIM_SEEDS, SIM_HOURS)
SOAK_SPEED=60 scripts/soak.sh 30m   # accelerated soak with broker, device and disk faults (see the script header)
scripts/interop.sh [mqtt|bacnet|bacnet-sc|modbus]   # against Mosquitto, EMQX, the BACnet Stack server, its BACnet/SC hub and pymodbus (Docker, Python)
evals/field/run.sh   # the field eval: debug analyze on recorded field-test cases against a person's verdicts (recall, noise share; --check against baseline.json, as CI does; new-case.sh makes a case from a session's shared copy; chaos.sh --seed N breaks the bench itself and holds the analysis to what it broke, as the Soak workflow does every night; evals/field/README.md)
evals/setup/run.sh --runs 3   # the setup eval: an agent sets up a gateway from a request through the MCP server, graded by the CLI (--set train|held-out, a third held out; test.sh proves the tasks and the grader without a model, as CI does; evals/setup/README.md; on GitHub: the Setup eval workflow, by hand)
test/tla/check.sh   # the TLA+ models (the outbox between sent and marked sent, upgrade with rollback, the config save and apply, BACnet invoke IDs, change of value and the foreign device registration) with TLC: each design passes, each planted bug is caught, each known gap (*-gap-*.cfg) still breaks its rule (Java, tla2tools.jar; test/tla/README.md; the map to the code: test/tla/models.json, docs/verification.md; /tla new|drift|check)
scripts/field-review.sh install   # on a Mac: /field-review every Monday (a week of the sites' telemetry in Grafana: a private report in plans/field-review/, up to two fix pull requests against dev; run, status, uninstall; session [<recording>]: the same right after a field-test session, from its run --debug recording and that session's telemetry; observability/README.md)
scripts/size.sh measure   # what ships: the bundle in bytes and gzipped, and its start time (report <base.json> <head.json>: the change, against size-budget.json's ceilings)
scripts/build-package.sh   # the ot-gateway npm package (the CLI bundled, with the status page) in dist/
```

Turborepo caches `lint` (one task for the whole repository; any change but Markdown reruns it), `typecheck` (the site's with the files `pnpm content` generates, so a hit restores them for lint), `test` and the status page's `build` locally and in a remote cache on Vercel (team `wimluks-projects`; `pnpm exec turbo login` and `turbo link` once per machine, `TURBO_TOKEN` in CI). A cached task is replayed only when none of its declared inputs changed, so **a test that reads a file outside its package must list that file in the package's `turbo.json` inputs**, as `packages/core` does for `docs/configuration.md`. Otherwise a change to that file replays a stale pass. Tests do not wait for a typecheck; the `sources` task (no script) only carries a change in a package to the tests of the packages that depend on it. Before changing Turborepo config, read `AGENTS.md`: turbo keeps a block there that points at the docs bundled with the installed version.

There is no build step. Node runs `.ts` files directly through type stripping (Node >= 22.18; a checkout uses 24, as `.nvmrc` and the root `engines` say), and packages export `./src/index.ts`. What ships is a bundle: the npm package and the container image's entrypoint run `apps/gateway/src/main.mjs`, built by `scripts/bundle.sh` (esbuild), because one file starts about three times faster on a Pi and a running gateway keeps a third less heap. Code that finds a file through `import.meta.url` must work from that bundle too (the image smoke test checks the profiles and the version, and `check` of `examples/gateway.json`, which has semantics, the Brick and Haystack vocabularies).

`tsc` is TypeScript 7 (the Go-native compiler), patched by `@effect/tsgo` on `pnpm install` (the root `prepare` script) so that `pnpm typecheck` also reports Effect language-service diagnostics. Their severities are set in `tsconfig.base.json`; the ones set to `error` fail the build. If typecheck stops reporting Effect diagnostics, run `pnpm exec effect-tsgo patch`.

Linting is oxlint (`.oxlintrc.json`, type-aware through `oxlint-tsgolint`) and formatting is oxfmt (`.oxfmtrc.json`: no semicolons, double quotes, 120 columns, no trailing commas). There is no ESLint or Prettier; don't add them. Both skip `repos/`, and oxlint needs `--disable-nested-config` so it does not load `repos/effect/.oxlintrc.json`.

## Repo layout

- `packages/core`: point model, `GatewayConfig` schema, `Driver` interface, `Publisher` service, normalization, topics, `runDevice` pipeline
- `packages/simulator`: simulated devices
- `packages/modbus`, `packages/mqtt`, `packages/bacnet`: in-house protocol stacks
- `packages/buffer`: SQLite store-and-forward, a `Publisher` that wraps the MQTT one
- `packages/history`: SQLite history of every read (a day raw, `retentionDays` per minute) behind `/api/history`
- `packages/api`: the local HTTP API's contract (`HttpApi`), shared by the gateway and the status page
- `apps/gateway`: the runnable gateway
- `apps/web`: the status page, Next.js and shadcn/ui as a static export (`pnpm --filter @ot-gateway/web build`) that the gateway serves; no Next server at runtime
- `apps/site`: the docs site, Fumadocs as a static export hosted on Vercel and served at https://ot-gateway.com/docs. The landing page at ot-gateway.com is in the private `phocal-ai/ot-gateway-platform` (`apps/site/README.md`, "ot-gateway.com"). Its docs pages are generated from `docs/*.md` and `CHANGELOG.md` at build time, so edit those, never `apps/site/content/`
- `tools/rules`: the checks behind `RULES.md`, never shipped
- `tools/fuzz`: the codec fuzzers' shared parts: the corpus replay (`packages/*/test/corpus`, every test run) and the nightly run (`FUZZ_SECONDS`, `.github/workflows/fuzz.yml`)
- `examples/`: sample configs
- `packaging/`: `compose.yaml` (the recommended install), the systemd unit and `install.sh`; the container image is the root `Dockerfile`
- `docs/`: vision, the configuration reference (`configuration.md`, kept in step with the schema by `packages/core/test/ConfigDocs.test.ts`), operations and troubleshooting
- `observability/`: Grafana dashboards as code and the telemetry setup for the gateway and for Claude Code (see `observability/README.md`)
- `repos/`: read-only reference subtrees (see below)

## Branches

Work happens on `dev`: branch off it and open pull requests against it. `main` is for releases only and is updated by merging `dev` (see CONTRIBUTING.md). Never commit straight to `main`.

## Rules

[RULES.md](RULES.md) holds every rule with an ID, and wins over this file. Cite the IDs in plans, reviews and pull requests. The ones a script can check are checked by `tools/rules` (`pnpm rules`, part of `pnpm check`): runtime dependencies, imports from `repos/`, codec purity, workspace boundaries, wall-clock time in packages, brands and personal data in public text, real sleeps in tests, and TLA+ models tied to the code they describe. When a rule check fails, fix the code, never the check (R0.2). The ones that matter most day to day:

- Effect-native, no non-Effect runtime dependency, no third-party protocol library (R1.1 to R1.3).
- Expected failures are `Schema.TaggedError`, resources live in a Scope (R1.4, R1.5).
- Config through Schema in `Config.ts` or `Point.ts`, topics as `v1/site/building/device/point` (R6.3, R6.5).
- Writes only through the command guard, config edits only through the edit guard (`apps/gateway/src/EditGuard.ts`: same origin, the `X-OT-Gateway` header, loopback or `OT_GATEWAY_EDIT_TOKEN`) (R6.1, R6.2).
- Every driver has a simulator, tests need no hardware and never sleep on a real timer (R9.1, R9.3).
- New behaviour that can fail or stall is observable (R7.1).

## Reference repos

External sources live under `repos/` as squashed git subtrees, so they are always available without extra clones. They are read-only: never edit them and never import from `repos/` in our code.

| Ref            | Path                          | Pinned to                                                                                               |
| -------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| Effect         | `repos/effect/`               | the `effect@<version>` tag of `https://github.com/Effect-TS/effect.git` for the version in our lockfile |
| Security audit | `repos/security-audit-skill/` | commit `c1c8a8c14710` of `https://github.com/cloudflare/security-audit-skill.git` (MIT)                 |
| Improve        | `repos/improve-skill/`        | commit `cac56e1ebd3c` of `https://github.com/shadcn/improve.git` (MIT)                                  |

Keep the subtree on the same version as the installed `effect` package. After bumping it in the lockfile:

```bash
git subtree pull --prefix=repos/effect https://github.com/Effect-TS/effect.git effect@<version> --squash
```

`repos/security-audit-skill/` is the workflow behind `/security-audit` (`.claude/skills/security-audit/SKILL.md`, which adds this repo's rules: findings stay out of the public repo, source-only, an agent budget). Update it after reading the upstream diff:

```bash
git subtree pull --prefix=repos/security-audit-skill https://github.com/cloudflare/security-audit-skill.git main --squash
```

`repos/improve-skill/` is the workflow behind `/improve` (`.claude/skills/improve/SKILL.md`, which adds this repo's rules: plans stay in the git-ignored `plans/`, decided trade-offs, a cheaper executor that never merges). It audits and writes plans; it never edits source itself. Update it after reading the upstream diff:

```bash
git subtree pull --prefix=repos/improve-skill https://github.com/shadcn/improve.git main --squash
```

**Before writing Effect code**, read the reference in this order:

1. `repos/effect/LLMS.md`: how to write Effect code (generators, `Effect.fn`, services and layers, errors, Schema).
2. `repos/effect/ai-docs/src/`: worked examples by topic (streams, observability, testing, SQL, HTTP, CLI).
3. `repos/effect/MIGRATION.md` and `repos/effect/migration/`: v3 → v4 guides; `migration/v3-to-v4.md` maps every import and API rename.
4. `repos/effect/packages/*/src`: the implementation, when the docs are not enough. `effect/socket` and `effect/sql` live under `packages/effect/src/`.

## Effect 4 conventions

- Services: `class X extends Context.Service<X, Shape>()("@ot-gateway/pkg/X") {}`; provide them with `Layer.succeed` or `Layer.effect`.
- Errors: `class E extends Schema.TaggedError<E>()("E", { ...fields }) {}`; inside a generator, fail with `return yield* new E({...})`.
- Named, traced functions: `Effect.fn("name")(function*(...) { ... })`.
- Retries: `Effect.retry({ schedule: Schedule.exponential("200 millis").pipe(Schedule.jittered), times: 4 })`.
- Tests: `@effect/vitest` with `it.effect`; control time with `TestClock` from `effect/testing`. Vitest runs files side by side and the tests of one file in turn, so a slow suite is split over files (the simulation: one seed per file). Each file gets a fresh process, which the metrics registry and the simulation's reproducible seeds rely on; only `apps/web`, pure functions over data, shares workers (`--no-isolate`).
- Modules that used to live in `effect/unstable/*` in the betas are now top-level subpaths such as `effect/socket/Socket` and `effect/sql/SqlClient`. When unsure, check `repos/effect/` (above) rather than examples online, which are often Effect 3 and wrong for 4.
- `.claude/rules/effect.md` (loaded when you touch `packages/` or `apps/`) covers type evidence, tagged-error translation, `gen` vs `pipe`, v4 spellings and the v4 traps. `/review-effect` reviews a change against it. `.claude/rules/edge.md` is the Raspberry Pi checklist: monotonic time, deadlines, misbehaving peers, isolation, storage faults and log budget.

## TypeScript style

- Strict mode, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `erasableSyntaxOnly` (so no enums or namespaces; use `as const` objects).
- Relative imports use the `.ts` extension.
- Keep codecs pure and well tested against spec examples; cite the spec section in a comment.

## Before you finish a change

Run `pnpm check`. Add or update tests for new behaviour. Update `README.md` or `docs/` when behaviour or config changes.

The tooling follows the phocal-ai engineering standard, the `standard` plugin of [phocal-ai/claude-plugins](https://github.com/phocal-ai/claude-plugins), which `.claude/settings.json` enables (install it once: `claude plugin install standard@phocal-engineering --scope project`, and the same for `verify@phocal-engineering`, which `/verify:create` and `/verify:maintain` come from). The standard's recommended setup also enables `design@phocal-engineering` (for the status page and the site: `frontend-design`, `emil-design-eng`, `break-ui`, `review-animations`, `fix-layout-shift`, `polish-pass`, `declutter`, `learn-taste`, `shadcn`, `ui-sdk` and `migrate-radix-to-base`; new UI starts on UI SDK, and the design rules are in `DESIGN.md`, with the latest review in `docs/design/`), `vercel@phocal-engineering` (React, Next.js and Turborepo guidance) and `vercel@claude-plugins-official` (the Vercel CLI skills and MCP server, for the site), with `VERCEL_PLUGIN_TELEMETRY` off, and the shadcn MCP server in `.mcp.json` (run from `apps/web`). The standard's security setup adds `security-guidance@claude-plugins-official` (pattern warnings on each edit, a diff review at the end of each turn, an agentic review and a live-key search on each commit; it needs Python 3.8+ and Claude credentials, and its model reviews count against the budget) and `security@phocal-engineering` (the diff review inside `/standard:review`, in observe mode: `review.security` in `.claude/standard.json`); `claude-security` is left out because the repository has no CodeQL, Semgrep or Snyk config. The React, Next.js and Tailwind profiles' lint and formatting rules are overrides until their findings are fixed (`.claude/standard.json` has the counts and the review date). The `standard` hooks back this up:

- After every Write or Edit, oxfmt formats the file and oxlint's findings for it come back to you. Fix them while the file is still in view.
- At the end of a turn with uncommitted changes, `pnpm check` runs and blocks the stop if it fails. When it passes, the hook asks once for proof in the running app with `/verify` (`proofOnStop`).
- A cloud session with no `node_modules` runs `pnpm install --frozen-lockfile` at its start (`installOnStart`).
- Commits this session made without a `Verified-by:` trailer are logged to `standard-hooks.log` in the git dir, not blocked (`stampCommits: "observe"` in `.claude/standard.json`): add one anyway, `/verify` with its evidence path or the commands that ran.
- `npm` and `yarn` commands are denied (`permissions.deny`, not a hook: a `PreToolUse` hook on Bash stops `/ship` and `/steward` from watching a pull request); use pnpm.

`pnpm check` also runs `pnpm standard` (`.claude/standard.mjs check`), which compares the config with the standard this repository applied (`.claude/standard.lock.json`). A difference fails it: fix the config, or record a deliberate one with its reason under `overrides` in `.claude/standard.json` (`/standard:override`). `.claude/standard.mjs` and the lock are generated by `/standard:apply`; never edit them by hand.

## Pull requests

- `/code-review` before pushing. `REVIEW.md` holds the review rules for Code Review and PR Steward; local `/code-review` reads only this file, so keep the two in step.
- `/steward` watches an open pull request (failing checks, conflicts, review comments) until it is merged or closed. `.claude/skills/steward/SKILL.md` says how pull requests here are kept. `/ship` does not commit in a public repository, so commit and open the pull request yourself, then run `/steward` from a separate worktree.
- `.claude/skills/verify/SKILL.md` (`/verify`) proves a change in the running app: the MQTT test broker, the simulated devices and the gateway as three processes on ports a run owns, the status, messages and events checks, the status page with Playwright, and broker and device outages (`scripts/control.sh`; evidence in the gitignored `.verify/`). Its feature map (`features/`) links each feature to the TLA+ rules it shows; `/verify:maintain` keeps the map honest.
- Code between `// tla:<model> begin` and `end` is described by a TLA+ model (`.claude/rules/tla.md`). When `pnpm rules` says it changed, `/tla drift` reads the model against the diff; the pull request changes the `.tla` or says why the model still holds, and `pnpm rules --write` writes the hash (R9.8). A new state machine with two actors, retries or crash recovery gets a model with `/tla new` (R9.7).
- A pattern becomes a rule in one of these files after it shows up on two pull requests, committed by hand.
- Rules learned from review (REVIEW.md has them in full, with their sources):
  - A pid read from a file or an earlier run is signalled only after its command line confirms it is still that process; one that cannot be confirmed is neither signalled nor taken as stopped.
  - A next command or hint keeps what the person gave this command (a config other than `./ot-gateway.json`, `--url`, `--bbmd`, `--profile`, the folder) and names one that works for that setup (`run`, or `start` on macOS, rather than `up` where Compose cannot run it).
  - Secrets stay out of log lines, span attributes, support and report files and posted text: leave the value out, or redact it with `redactJson` and `redactText` with `secretsOf` (`apps/gateway/src/Support.ts`), including a URL password and a whole value under a secret key.

## Quickstart

`/setup` (`.claude/skills/setup/SKILL.md`, which the npm package and the image carry as `guides/setup.md` for `guide setup` and the MCP server's `setup` prompt) takes a user from nothing to a running gateway through the CLI (`npx ot-gateway`, or `pnpm ot-gateway` in a checkout): `init` writes the folder, everything else becomes the standard points list, Docker Compose runs it. Every other agent gets the same file: the docs site serves it as `/docs/setup-guide` (and in `llms.txt`), `docs/agents.md` installs the MCP server in each client, and the Claude Code plugin (`.claude-plugin/marketplace.json`, `plugins/ot-gateway/`) is the server plus four skills. `setup` only points at the server's guide. `setup-demo` is the guide with a demo's answers (BACnet, the Modbus demo room that `discover modbus` recognizes and the BACnet/SC demo room of `simulate sc` when its hub answers, or the protocols named) plus the demo-only steps the guide has no place for: finding the Modbus and BACnet/SC demo rooms, adding a protocol to a running demo, and the record it leaves in the folder. `teardown-demo` undoes `setup-demo` from that record, with steps of its own. `debug` is a field-test session, which the setup guide has no place for either: `start` with `debug: true`, a look at status, events, logs and `debug analyze` while the user is on site, `debug_note` for what they did, and at the end `stop`, the findings sorted into site actions, gateway bugs and noise, and `debug_export` (in a checkout, `scripts/field-review.sh session` takes it from there). Every other step stays in the guide, so keep the steps there, never in a plugin skill, keep it agent-neutral, and update it when config or commands change. Measure a change to the guide or the MCP tools with the setup eval (`evals/setup/`) before and after. `AGENTS.md` sends agents here, or to the guide.

## Health and budget

`/health` checks the gateway, Claude Code sessions in this repo and the Grafana Cloud free-plan quotas through the Grafana MCP. The stack is on the free plan: before adding telemetry, dashboards, CI or scheduled agents, estimate what they add (see "Free-plan budget" in `observability/README.md`). If the projection gets close to a quota, optimize first. The `Health` workflow (`.github/workflows/health.yml`, prompt in `.github/prompts/health.md`) runs the budget and gateway checks daily and tracks findings as `health` issues. Everything it writes is public.
