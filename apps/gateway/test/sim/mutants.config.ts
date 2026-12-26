/**
 * Bugs planted on purpose, to see that the simulation finds them:
 *
 *   pnpm --filter @ot-gateway/gateway sim:mutants            # all of them
 *   pnpm --filter @ot-gateway/gateway sim:mutants --project resend-writes
 *
 * Each is one change to the gateway's source, made in memory as Vitest loads the file: nothing on disk changes. The
 * simulation runs on it, seed after seed, until an invariant breaks (`mutants/Mutant.check.ts`). A bug that no seed
 * finds fails the run: the simulation then looks where the bug is not. `no-bug` runs every seed on the code as it is,
 * so nothing is found for the wrong reason.
 *
 * Not here: a full outbox that drops rows being delivered (`OverflowSparesInFlight` of the outbox model). Nothing is
 * lost by it that the outbox does not count, so only `BufferedPublisher.test.ts` sees it. Nor a primary BACnet/SC hub
 * that is forgotten when the failover's session ends in the very step in which the primary takes over: no seed of
 * hundreds brings the two into one step.
 *
 * The TLA+ models have the same, a planted bug per rule (test/tla/README.md); this is the check on the real code.
 * When the code a bug is planted in changes, `find` no longer matches and the run says so: plant it again.
 */
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

interface Mutant {
  /** What is wrong with it, and what in the simulation should notice. */
  readonly bug: string
  /** Edits to files under the repository's root; each `find` occurs exactly once. */
  readonly edits: ReadonlyArray<{ readonly file: string; readonly find: string; readonly replace: string }>
  /** A part of the violation it must cause. */
  readonly breaks: string
  /** The simulation that must find it; the whole gateway's unless named. */
  readonly simulation?: "config-saves" | "upgrades" | "hub-connection"
}

const publisher = "packages/buffer/src/BufferedPublisher.ts"
const database = "packages/buffer/src/Database.ts"
const store = "apps/gateway/src/ConfigStore.ts"
const deploy = "apps/gateway/src/Deploy.ts"
const hub = "packages/bacnet/src/ScHubConnector.ts"

const mutants: Readonly<Record<string, Mutant>> = {
  "delete-undelivered": {
    bug: "a row is deleted although its delivery failed",
    edits: [
      {
        file: publisher,
        find: "failures.push({ id: row.id, inFlight: outcome.inFlight })",
        replace: "failures.push({ id: row.id, inFlight: outcome.inFlight }); delivered.push(row.id)"
      }
    ],
    breaks: "never reached the broker"
  },
  "skip-undelivered": {
    bug: "the floor moves past rows that were not delivered",
    edits: [{ file: publisher, find: "if (!handled.has(id) && !target.stale.has(id)) break", replace: "" }],
    breaks: "never reached the broker"
  },
  "forget-failed-deletes": {
    bug: "rows a full disk could not delete are forgotten, so they stay in the outbox",
    edits: [{ file: publisher, find: "for (const id of ids) target.stale.add(id)", replace: "" }],
    breaks: "left in the outbox"
  },
  "commit-on-close": {
    bug: "stored rows are committed when the database closes: a clean stop keeps them, a kill loses them",
    edits: [
      {
        file: database,
        find: "    const sql = yield* opened\n",
        replace: "    const sql = yield* opened\n    yield* Effect.orDie(sql`BEGIN`)\n"
      },
      {
        file: database,
        find: "close: Scope.close(scope, Exit.void)",
        replace: "close: Effect.andThen(Effect.ignore(sql`COMMIT`), Scope.close(scope, Exit.void))"
      }
    ],
    breaks: "never reached the broker"
  },
  "overtake-the-outbox": {
    bug: "a new value is published at once although older ones wait in the outbox",
    edits: [
      {
        file: publisher,
        find: "if (target.pending > 0) {\n      if (yield* store(",
        replace: "if (target.pending > 1e9) {\n      if (yield* store("
      }
    ],
    breaks: "arrived before older ones"
  },
  "drop-one-too-many": {
    bug: "a full outbox deletes one row more than it counts",
    edits: [
      {
        file: "packages/buffer/src/Outbox.ts",
        find: "ORDER BY id LIMIT ${count}) RETURNING id`",
        replace: "ORDER BY id LIMIT ${count} + 1) RETURNING id`"
      },
      {
        file: "packages/buffer/src/Outbox.ts",
        find: "Effect.map(dropOldestRows({ count, after }), (rows) => rows.length)",
        replace: "Effect.map(dropOldestRows({ count, after }), (rows) => rows.length - 1)"
      }
    ],
    breaks: "never reached the broker"
  },
  "ignore-limits": {
    bug: "a command outside the point's limits is written",
    edits: [
      {
        file: "packages/core/src/Command.ts",
        find: "if (limits === undefined || value < limits.min || value > limits.max) {",
        replace: "if (limits === undefined) {"
      }
    ],
    breaks: "reached the device"
  },
  "apply-retained": {
    bug: "a retained command is applied, so each reconnect writes it again",
    edits: [{ file: "packages/core/src/Command.ts", find: "if (command.retain) return", replace: "if (false) return" }],
    breaks: "(retained,"
  },
  "save-over-a-change": {
    bug: "a save does not look whether the file changed since it was read",
    edits: [{ file: store, find: "if (current.etag !== etag) {", replace: "if (false) {" }],
    breaks: "which it had not read",
    simulation: "config-saves"
  },
  "restore-over-a-change": {
    bug: "a rollback does not look whether the file changed since the save",
    edits: [
      { file: store, find: 'now.etag === etagOf(saved) ? "restored" : "changed"', replace: '"restored" as Restored' }
    ],
    breaks: "which it had not read",
    simulation: "config-saves"
  },
  "save-without-sync": {
    bug: "a new file is renamed into place before it is on the disk",
    edits: [{ file: "apps/gateway/src/TempFile.ts", find: "await file.sync()", replace: "" }],
    breaks: "the gateway does not start",
    simulation: "config-saves"
  },
  "ignore-pending": {
    bug: "the start does not take back a save that was cut off",
    edits: [
      { file: store, find: "if (Option.isSome(found) && found.value.etag === now.etag) {", replace: "if (false) {" }
    ],
    breaks: "a page's config that was not to run",
    simulation: "config-saves"
  },
  "keep-the-backup": {
    bug: "a rollback leaves the text it put back in .bak too",
    edits: [
      { file: store, find: "if (backupBefore === undefined) return\n", replace: "if (backupBefore !== 1) return\n" }
    ],
    breaks: "which the last save replaced",
    simulation: "config-saves"
  },
  // The three this simulation found when it was new, and the first fix of one, which went too far.
  "keep-an-old-pending": {
    bug: "a save the start could not take back is taken back by a later one, although its config runs",
    edits: [
      {
        file: "apps/gateway/src/ConfigEditor.ts",
        find: "onSome: ({ text }) => store.clearPending(text)",
        replace: "onSome: () => Effect.void"
      }
    ],
    breaks: "a .pending is left behind",
    simulation: "config-saves"
  },
  "forget-too-early": {
    bug: "a save the start could not take back is forgotten before its config is known to run",
    edits: [
      {
        file: "apps/gateway/src/ConfigEditor.ts",
        find: "const startedWith = yield* Effect.option(store.read)",
        replace:
          "const startedWith = yield* Effect.option(store.read)\n  if (Option.isSome(startedWith)) yield* store.clearPending(startedWith.value.text)"
      }
    ],
    breaks: "back any more",
    simulation: "config-saves"
  },
  "take-back-another-save": {
    bug: "the start takes a CLI's save of the same text for the page's that was cut off",
    edits: [{ file: store, find: "if (!pending) yield* removeQuietly(pendingPath)", replace: "" }],
    breaks: "but .bak holds",
    simulation: "config-saves"
  },
  "break-a-new-lock": {
    bug: "a new lock without its text yet is taken for the stale one",
    edits: [{ file: store, find: "text === held && written === modified", replace: "text === held" }],
    breaks: "but .bak holds",
    simulation: "config-saves"
  },
  "upgrade-without-a-lock": {
    bug: "a live upgrade lock is taken over like a stale one",
    edits: [
      { file: deploy, find: "if (age <= Duration.toMillis(STALE_AFTER)) {", replace: "if (age < 0) {" },
      {
        file: deploy,
        find: "onSome: (date) => Math.abs(movedAt - date.getTime()) > Duration.toMillis(STALE_AFTER)",
        replace: "onSome: () => true"
      }
    ],
    breaks: "it had not read",
    simulation: "upgrades"
  },
  "no-sign-of-life": {
    bug: "a holder that cannot write its record on a full disk looks gone",
    edits: [
      {
        file: deploy,
        find: "yield* fs.utimes(path, new Date(now.wall), new Date(now.wall)).pipe(Effect.mapError(() => outcome.failure))",
        replace: ""
      }
    ],
    breaks: "it had not read",
    simulation: "upgrades"
  },
  "restart-before-the-file": {
    bug: "Ctrl-C starts the container before compose.yaml names the old release again",
    edits: [
      {
        file: deploy,
        find: "      Effect.gen(function* () {\n        yield* replaceFile(paths.compose, text)\n",
        replace:
          '      Effect.gen(function* () {\n        yield* composeUp(paths, options, false)\n        yield* replaceFile(paths.compose, text)\n        if (text !== "") return\n'
      }
    ],
    breaks: "compose.yaml names",
    simulation: "upgrades"
  },
  "believe-an-answer": {
    bug: "a release that answers without the values there were counts as working",
    edits: [
      {
        file: deploy,
        find: 'if (last._tag === "Flowing") return last',
        replace:
          'if (last._tag === "Flowing") return last\n      if (last._tag === "Partial") return { points: last.total, version: undefined }'
      }
    ],
    breaks: "which brings no values",
    simulation: "upgrades"
  },
  "skip-the-check": {
    bug: "the new release goes into compose.yaml although it does not take the config",
    edits: [{ file: deploy, find: "if (checked.exitCode !== 0) {", replace: "if (checked.exitCode > 1) {" }],
    breaks: "which was not checked first",
    simulation: "upgrades"
  },
  // The three this simulation found when it was new.
  "lock-without-sync": {
    bug: "a power cut empties the upgrade lock, and with it the release to put back",
    edits: [
      {
        file: deploy,
        find: "yield* writeNewFile(temporary, text, { mode: 0o644 })",
        replace: 'yield* fs.writeFileString(temporary, text, { mode: 0o644, flag: "wx" })'
      },
      {
        file: deploy,
        find: "writeNewFile(temporary, encodeLock(record), { mode: 0o644 })",
        replace: 'fs.writeFileString(temporary, encodeLock(record), { mode: 0o644, flag: "wx" })'
      }
    ],
    breaks: "which a stopped upgrade left",
    simulation: "upgrades"
  },
  "forget-the-lock-aside": {
    bug: "a command killed while it took a stale lock over leaves nothing to put back",
    edits: [{ file: deploy, find: "if (from !== undefined && newer) {", replace: 'if (from === "") {' }],
    breaks: "which a stopped upgrade left",
    simulation: "upgrades"
  },
  "let-go-of-the-lock": {
    bug: "an upgrade that could not put the old release back lets go of its lock",
    edits: [{ file: deploy, find: "(yield* Ref.get(owes))", replace: "false" }],
    breaks: "which a stopped upgrade left",
    simulation: "upgrades"
  },
  "no-heartbeat": {
    bug: "a hub that fell silent is not noticed",
    edits: [{ file: hub, find: "return yield* Effect.raceFirst(reader, heartbeat)", replace: "return yield* reader" }],
    breaks: "which it has not since",
    simulation: "hub-connection"
  },
  "no-disconnect": {
    bug: "the failover is not let go when the primary takes over",
    edits: [{ file: hub, find: "yield* Effect.forkIn(disconnect(running), sessions)", replace: "yield* Effect.void" }],
    breaks: "still holds the gateway",
    simulation: "hub-connection"
  },
  "stay-on-failover": {
    bug: "the primary is not tried again from the failover",
    edits: [
      {
        file: hub,
        find: 'running.hub === "primary"\n            ? yield* runSession(running)',
        replace: "running.hub !== undefined\n            ? yield* runSession(running)"
      }
    ],
    breaks: "and the gateway is on failover",
    simulation: "hub-connection"
  },
  "no-flap-backoff": {
    bug: "a hub that drops the gateway at once is tried again at once",
    edits: [{ file: hub, find: "if (lasted >= heartbeatMillis) {", replace: "if (lasted >= 0) {" }],
    breaks: "too early",
    simulation: "hub-connection"
  },
  "wait-ever-longer": {
    bug: "the wait between two attempts has no longest",
    edits: [
      {
        file: hub,
        find: "yield* Effect.sleep(Duration.millis(millis))\n        delay = Math.min(delay * 2, maximumReconnect)",
        replace: "yield* Effect.sleep(Duration.millis(millis))\n        delay = delay * 2"
      }
    ],
    breaks: "and the gateway is on none",
    simulation: "hub-connection"
  },
  "leave-the-socket": {
    bug: "the connection to a hub that was lost stays open",
    edits: [
      {
        file: hub,
        find: "Effect.logWarning(line)\n      yield* Scope.close(session.scope, Exit.void)",
        replace: "Effect.logWarning(line)"
      }
    ],
    breaks: "connections open at the end",
    simulation: "hub-connection"
  },
  "send-to-the-old-hub": {
    bug: "what is sent still goes to the hub that was left",
    edits: [{ file: hub, find: "current = session\n", replace: "current ??= session\n" }],
    breaks: "connected and does not send",
    simulation: "hub-connection"
  },
  // The two this simulation found when it was new.
  "ask-without-a-deadline": {
    bug: "a hub that takes no bytes holds the connector for ever, away from the failover",
    edits: [
      {
        file: "packages/bacnet/src/WebSocket.ts",
        find: "    Effect.andThen(readHead(pull, decodeUpgradeResponse)),\n    handshakeWithin(",
        replace:
          "    (asked) => Effect.andThen(asked, readHead(pull, decodeUpgradeResponse).pipe(handshakeWithin(options.handshakeTimeout, ''))),\n    ((_: unknown, __: string) => <A>(self: A) => self)("
      }
    ],
    breaks: "and the gateway is on none",
    simulation: "hub-connection"
  },
  "say-connected-too-long": {
    bug: "a hub that was lost still counts as connected until its socket is closed",
    edits: [
      {
        file: hub,
        find: 'status = { _tag: "Connecting", ...(why === "" ? {} : { lastFailure: why }) }',
        replace: ""
      },
      {
        file: hub,
        find: 'yield* lost(running, why ?? "", flapping)\n',
        replace: 'yield* lost(running, why ?? "", flapping)\n          status = { _tag: "Connecting" }\n'
      }
    ],
    breaks: "connected and does not send",
    simulation: "hub-connection"
  },
  "keep-a-taken-vmac": {
    bug: "another node's VMAC is asked for again and again",
    edits: [{ file: hub, find: "vmac = yield* randomVmac\n        yield*", replace: "yield*" }],
    breaks: "and the gateway is on",
    simulation: "hub-connection"
  },
  "stop-without-a-word": {
    bug: "a gateway that stops only closes its socket",
    edits: [{ file: hub, find: "yield* disconnect(session)\n", replace: "yield* Effect.void\n" }],
    breaks: "did not say Disconnect-Request",
    simulation: "hub-connection"
  }
}

const root = fileURLToPath(new URL("../../../../", import.meta.url))
const gateway = fileURLToPath(new URL("../../", import.meta.url))

const project = (name: string, mutant: Mutant | undefined) => ({
  root: gateway,
  plugins:
    mutant === undefined
      ? []
      : [
          {
            name: `mutant-${name}`,
            enforce: "pre" as const,
            transform: (code: string, id: string) => {
              const edits = mutant.edits.filter(({ file }) => id.split("?")[0] === `${root}${file}`)
              return edits.reduce((text, { file, find, replace }) => {
                if (text.split(find).length !== 2) throw new Error(`${name}: ${file} holds "${find}" not exactly once`)
                return text.replace(find, () => replace)
              }, code)
            }
          }
        ],
  test: {
    name,
    include: [`test/sim/mutants/${mutant?.simulation === undefined ? "Mutant" : "Small"}.check.ts`],
    env: {
      MUTANT_BUG: mutant?.bug ?? "",
      MUTANT_BREAKS: mutant?.breaks ?? "",
      MUTANT_SIMULATION: mutant?.simulation ?? ""
    }
  }
})

export default defineConfig({
  test: {
    projects: [project("no-bug", undefined), ...Object.entries(mutants).map(([name, mutant]) => project(name, mutant))]
  }
})
