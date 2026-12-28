# Review instructions

OT Gateway runs unattended for months on a Raspberry Pi next to building and plant equipment. Review against that, not against a laptop. The full rules are in `CLAUDE.md`, `.claude/rules/effect.md` and `.claude/rules/edge.md`; this file says what matters most in a review and how loud to be. Every rule has an ID in `RULES.md`: cite it in a finding, such as "R3.1: wall time for a timeout". What `pnpm rules` checks needs no comment, since CI fails on it.

## What Important means here

- A value published wrong, late without saying so, or lost: a wrong scale, byte order, unit or topic; a NaN or Infinity published; a row lost or resent between "sent" and "marked sent".
- A write to a device that skips the command guard, a point without `writable: true`, or a write that is not logged.
- A config editor path that skips the edit guard (`apps/gateway/src/EditGuard.ts`) or shows a secret.
- A failure that stalls without a deadline, a retry that multiplies across layers, or one device or one message that can block the others.
- A resource (socket, file, SQLite handle) not released on every exit path, including interruption.
- A thrown or swallowed expected failure instead of a `Schema.TaggedError` handled by tag.
- A non-Effect runtime dependency, or a third-party Modbus, BACnet or MQTT library.
- Anything that blocks a rollback: a config field that an older release would reject, or a migration of the buffer or history database with no way back.
- A controller or router brand, an employer or a customer named in public copy (README, docs, the site, the status page, log messages).

Style is Nit at most. Formatting and lint are enforced by `pnpm check`; don't comment on them.

## Always check

- Timers, timeouts and "heard from within N" use monotonic time (`monotonicMillis` or `Clock.monotonicTimeNanos`), never wall time.
- Every length read off the wire is bounded before it is allocated.
- Codecs stay pure, cite the spec section and have tests from spec examples or captured traffic. A new driver path has a simulator-backed test.
- A new config field lives in `packages/core/src/Config.ts` or `Point.ts`, has a default via `withDecodingDefaultKey`, and is documented in `docs/configuration.md`.
- A test that reads a file outside its package lists it in that package's `turbo.json` inputs.
- New behaviour that can fail or stall has a metric in `packages/core/src/Telemetry.ts` (with a `unit` when it is not a count) or a span, and the dashboard script is updated.
- Logs record transitions (failing, recovered), not states, at the coarsest level that is true.
- A behaviour or config change updates `README.md` or `docs/`, and `.claude/skills/setup/SKILL.md` when a command or config changes.
- A diff that changes a `sourcesHash` in `test/tla/models.json` either changes the model's `.tla` in the same pull request or says in its description why the model still holds (R9.8). A new state machine with two actors, retries or crash recovery has a model (R9.7).
- Untrusted input (config, env, HTTP payloads, MQTT messages, frames off the wire, database rows) is decoded once, at the boundary that owns it, and code further in does not re-check it.
- No erased casts (`as unknown as T`). A single `as` in new code carries a `// SAFETY:` comment and a `// Verified by:` line naming a test.
- A bug fix comes with a test that fails without the fix.
- A user-facing change shows evidence from a real run: the verify skill (`.claude/skills/verify/`), the command and its output, or a screenshot.

## Reliability checklist

Check only the items whose trigger the diff matches, and name the items that matched. Each item says when it applies, what to check, and where it came from. `/standard:learn` adds items from incidents, reverts and repeated review comments, and proposes removing items this repository added that stopped catching anything.

- **When** a stored or wire type gains, renames or drops a field: **check** that data written before the change still decodes, with an optional field or a default. (Seeded from the standard.)
- **When** a migration is added: **check** that it can run twice safely and that the pull request says how to roll it back. (Seeded from the standard.)
- **When** a retry is added or changed: **check** that it is capped and jittered, retries only transient failures, and is not doubled at another layer for the same call. (Seeded from the standard.)
- **When** code acquires a socket, file, handle or subscription: **check** that every exit path releases it, interruption included. (Seeded from the standard.)
- **When** a config or environment key is added: **check** that it is decoded at startup, with a default or a clear failure, and documented where the other keys are. (Seeded from the standard.)
- **When** a CI workflow, `REVIEW.md`, `CLAUDE.md` or anything under `.claude/` changes: **check** that the change does not loosen a check, skip a path or lower a severity without saying why in the pull request, since it changes the rules that judge other changes. (Seeded from the standard.)
- **When** code signals or waits on a process by a pid it read from a file or an earlier run (`process.kill`, `kill` in a script): **check** that it first confirms the pid still belongs to that process (its command line names the same config or run), and that a pid it cannot confirm is neither signalled nor taken as stopped. (From the review fixes of #277, #379 and #424.)
- **When** a test moves the `TestClock` while the code under test does real file or socket work: **check** that each move waits for a signal from that code (the fiber sleeping on the test clock, a `Deferred` it completes) or, for file work only, uses `stepUntil` in `apps/gateway/test/support/VirtualTime.ts` (it waits for pending file calls, not for sockets, and moves the clock anyway after 2 s of real time); never a count of event-loop turns, a fixed real wait or a loop paced by real time, since a slow arm64 runner lets a deadline pass before the work it guards has started. (From the flaky-test fixes of #484, #511, #527 and #551.)
- **When** code writes, moves aside or removes what a failed or cut off change is undone from (`.pending`, `.bak`, the upgrade lock that names the release to put back, an outbox moved aside): **check** that a file it writes is synced before the change starts; that it goes once the new state has proven itself (the config runs, the release has its values), the old one is back, or another change has taken the file since, and not before; and that a failure, a full disk, a Ctrl-C or a kill between any two of these steps leaves it where the next start or command looks for it. A value emptied on purpose before the change (the broker password) is put back when the change fails. (From the bugs and review fixes of #592, #593, #613 and #614.)

## Skip

- What the gate already enforces (format, lint, types, `pnpm rules`, the standard's drift check): CI reports it.
- `pnpm-lock.yaml`, `repos/` (vendored sources), `apps/site/content/` (generated from `docs/`) and `apps/gateway/src/main.mjs` (a bundle).

## Keep it quiet

- At most five Nits.
- A claim about behaviour names a file and line.
- Report a problem that repeats once, with every location.
- Start the summary with the count of Important findings, and say plainly when there is nothing to fix.
- A pull request against `main` that is not a release or a hotfix is Important; one against `dev` is normal.

## Rules this repository learned

Add a rule here only when a diff can show the problem and it showed up on at least two pull requests, or caused a revert or an incident. A person approves the pull request that adds the rule. Delete a rule once it stops catching anything. `/standard:learn` proposes both.

- **When** a command prints a next command or a hint that names another command: **check** that it carries what the person gave this one (a config other than `./ot-gateway.json`, `--url`, `--bbmd`, `--profile`, the folder) and names a command that works for that setup (`run`, or `start` on macOS, rather than `up` where Compose cannot run it). (From the review fixes of #225, #263, #272, #277, #390 and #438.)
- **When** a value taken from command arguments, the environment or the config goes into a log line, a span attribute, a support or report file, or text posted outside the gateway: **check** that secrets are left out (a span attribute or log line takes no argument or config value that can hold one) or redacted (support and report files through `redactJson` and `redactText` with `secretsOf` in `apps/gateway/src/Support.ts`), including a URL password and a whole value under a secret key. (From the review fixes of #229, #359 and #361.)
- **When** text a peer chose (a device's names and descriptions, a hub's reason or error text, a broker's reason string, a log line that quotes one) goes into terminal output, a log line or a message: **check** that it passes through `peerText` (`packages/bacnet/src/WebSocketCodec.ts`) where it enters, which turns control, format and line-separator characters into `?` and caps the length. `printable` and `withoutControls` in `apps/gateway/src/Discover.ts` let U+2028 and U+2029 through, and `withoutControls` has no cap, so they are enough only for one line of terminal output; `printable` in `apps/gateway/src/TextInput.ts` is not a peer-text helper. (From #439, #474 and the review fixes of #522.)
- **When** a file or text that leaves the machine is made from a site's data (a debug export, a recording fixture, a support or report file, a field-review or health output that is public): **check** that the site's, building's, device's and gateway's names, addresses and home paths are replaced, that the output is then searched again for the originals (`findLeftovers` in `apps/gateway/src/DebugExport.ts`), and that when one is still there the file is not kept or not offered as shareable. (From the review fixes of #494, #502, #510 and #511.)
