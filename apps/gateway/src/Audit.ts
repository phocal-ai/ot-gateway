/**
 * The audit log on the gateway's disk: who signed in, what changed the config, every command and every start and
 * stop. On by default, in a file of its own in the data folder (`auditFilePath`), so it outlives a restart and an
 * upgrade; `OT_GATEWAY_AUDIT=off` turns it off, which is the last thing it then records.
 *
 * - `record` is synchronous and only queues, so nothing it is called from waits for the disk or fails with it. What
 *   waits is written once a second in one transaction, and the file is made to reach the disk 5 s after a write, as the
 *   outbox is: a power cut takes up to about the last 7 seconds.
 * - While the file cannot be written (a full disk) the latest `MAX_PENDING` entries of each log wait in memory. It is logged when it
 *   starts and when it ends, counted, and what did not fit is an entry of its own (`entries-lost`).
 * - Bounded by entries, never by age: a wall clock that jumps ahead on a Pi must not delete the record. The oldest go.
 * - Bounded in what a stranger can write: entries of one kind from one place (`every`) are one entry at first and
 *   then one a minute with how many more came.
 * - Each log is a chain (packages/api/src/Audit.ts). It shows a change made to the file afterwards, not one by
 *   somebody who can write the file and works out every hash after it again: for that, entries have to leave the
 *   machine as they come, which the gateway's log lines do with telemetry on.
 *
 * A corrupt file is moved aside at the start and a new one begun, which the new one says. One that goes corrupt while the
 * gateway runs fails its writes until the next start.
 */
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node"
import {
  AUDIT_PAGE_ENTRIES,
  type AuditEntry,
  type AuditLogName,
  auditLogs,
  type AuditPage,
  type AuditRecord,
  type AuditSource,
  AuditUnavailable
} from "@ot-gateway/api"
import { withoutSpans } from "@ot-gateway/buffer"
import {
  auditDisabled,
  auditDropped,
  auditFailures,
  keepDatabasePrivate,
  monotonicMillis,
  peerText
} from "@ot-gateway/core"
import type { CommandOutcome, InboundCommand } from "@ot-gateway/core"
import {
  Array as Arr,
  Clock,
  Config,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Metric,
  Option,
  Path,
  Result,
  Schedule,
  Schema,
  Scope,
  Semaphore
} from "effect"
import { Migrator, SqlClient, SqlSchema } from "effect/sql"
import { isSqlError, type SqlError } from "effect/sql/SqlError"
import { createHash } from "node:crypto"
import { isLinkSync } from "./SafeFile.ts"

/** The file's name for a config of the usual name, `ot-gateway.json`. */
export const AUDIT_FILE = "ot-gateway-audit.sqlite"

/** `off` keeps no audit log. An environment variable, not a config field: whoever may edit the config on the page cannot turn it off there. */
export const AUDIT_VARIABLE = "OT_GATEWAY_AUDIT"

export const auditOff = Config.String(AUDIT_VARIABLE).pipe(
  Config.option,
  Config.map(Option.exists((value) => ["off", "false", "0", "no"].includes(value.trim().toLowerCase())))
)

/** Entries kept per log. Commands come far more often on a site that writes; about 70 MB with all of them full. */
export const AUDIT_LIMITS: Readonly<Record<AuditLogName, number>> = {
  changes: 10_000,
  runs: 10_000,
  access: 10_000,
  refused: 10_000,
  commands: 100_000
}

/** Entries of one log waiting for the file, at most. */
export const MAX_PENDING = 2_000
/** Places of one kind of entry whose repeats are counted at once; past it the rest of the kind share one count. */
const MAX_REPEATS = 200
const REPEAT_MS = 60_000
const TICK = "1 second"
/** After a failed write the next try waits this long: a full disk does not get better within a second. */
const RETRY_MS = 30_000
/** How long after a write the file is made to reach the disk. */
const FLUSH_MS = 5_000
const MAX_DETAIL = 2_000

/**
 * Where the file goes: into `folder` (the data folder), under the config's name. Never beside the outbox: a changed
 * `buffer.path`, which the status page can save, would start an empty record.
 */
export const auditFilePath = (configPath: string, path: Path.Path, folder: string) =>
  path.join(folder, `${path.basename(configPath, ".json")}-audit.sqlite`)

/**
 * The folder for it: `OT_GATEWAY_DATA_DIR`, else the one systemd made for the service (its `StateDirectory`: the
 * config's folder is read-only there), else the config's.
 */
export const auditFolder = (dataFolder: Option.Option<string>, configFolder: string) =>
  Effect.gen(function* () {
    if (Option.isSome(dataFolder)) return dataFolder.value
    const state = yield* Config.String("STATE_DIRECTORY").pipe(
      Config.option,
      Effect.orElseSucceed(() => Option.none<string>())
    )
    // systemd separates several with a colon.
    const first = Option.getOrElse(state, () => "").split(":")[0]
    return first === undefined || first === "" ? configFolder : first
  })

/** Who asks, while one of the status page's requests is answered; the gateway itself otherwise. */
export const RequestSource = Context.Reference<AuditSource>("@ot-gateway/gateway/RequestSource", {
  defaultValue: () => ({ via: "gateway" })
})

/** What a caller says about an entry; the log adds `seq` and `at`. */
export interface AuditInput {
  readonly category: "access" | "config" | "command" | "system"
  readonly type: string
  readonly result: "ok" | "refused" | "failed"
  readonly source: AuditSource
  readonly target?: string
  readonly detail?: string
  /** Entries with this key are one entry, and then at most one every `ms` (default a minute) with how many came. */
  readonly every?: { readonly key: string; readonly ms?: number }
}

export interface AuditLog {
  readonly record: (entry: AuditInput) => void
  /**
   * The config that runs now, as text. `previousConfig` answers the one the last call kept, also from an earlier run, so a
   * change made while the gateway was stopped, or in the file, is found when it starts to count. Kept in one transaction
   * with the entries recorded before it: a crash right after loses the entry and the config, so the change is found again.
   */
  readonly keepConfig: (text: string) => Effect.Effect<void>
  readonly previousConfig: Effect.Effect<string | undefined>
  readonly page: (query: {
    readonly log: AuditLogName
    readonly since?: number | undefined
    readonly after?: number | undefined
  }) => Effect.Effect<AuditPage, AuditUnavailable>
}

/** Without a file: nothing is kept, and asking says why. */
export const noAuditLog = (reason: string): AuditLog => ({
  record: () => {},
  keepConfig: () => Effect.void,
  previousConfig: Effect.succeed(undefined),
  page: () => Effect.fail(new AuditUnavailable({ message: `the gateway keeps no audit log: ${reason}` }))
})

/** The hash of an entry: SHA-256, in hex, over the hash before it, a line feed and its text. */
export const auditHash = (prev: string, record: string) =>
  createHash("sha256").update(`${prev}\n${record}`).digest("hex")

const migrations = Migrator.fromRecord({
  "0001_create_audit": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE entries (
        log TEXT NOT NULL,
        seq INTEGER NOT NULL,
        at INTEGER NOT NULL,
        record TEXT NOT NULL,
        prev TEXT NOT NULL,
        hash TEXT NOT NULL,
        PRIMARY KEY (log, seq)
      )
    `
    yield* sql`CREATE INDEX entries_at ON entries (log, at)`
    yield* sql`CREATE TABLE kept (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID`
  })
})

const HeadRow = Schema.Struct({ log: Schema.String, seq: Schema.Int, hash: Schema.String })
const RecordRow = Schema.Struct({ record: Schema.String, prev: Schema.String, hash: Schema.String })
const KeptRow = Schema.Struct({ value: Schema.String })
const SeqRow = Schema.Struct({ seq: Schema.NullOr(Schema.Int) })

interface Head {
  readonly seq: number
  readonly hash: string
}

type Row = {
  readonly log: AuditLogName
  readonly seq: number
  readonly at: number
  readonly record: string
  readonly prev: string
  readonly hash: string
}

const makeStore = (sql: SqlClient.SqlClient) => {
  const heads = SqlSchema.findAll({
    Request: Schema.Void,
    Result: HeadRow,
    execute: () =>
      sql`SELECT log, seq, hash FROM entries e WHERE seq = (SELECT MAX(seq) FROM entries WHERE log = e.log)`
  })
  const records = SqlSchema.findAll({
    Request: Schema.Struct({ log: Schema.String, from: Schema.Finite, limit: Schema.Int }),
    Result: RecordRow,
    execute: ({ log, from, limit }) =>
      sql`SELECT record, prev, hash FROM entries WHERE log = ${log} AND seq >= ${from} ORDER BY seq LIMIT ${limit}`
  })
  const firstSince = SqlSchema.findAll({
    Request: Schema.Struct({ log: Schema.String, since: Schema.Finite }),
    Result: SeqRow,
    execute: ({ log, since }) => sql`SELECT MIN(seq) AS seq FROM entries WHERE log = ${log} AND at >= ${since}`
  })
  const kept = SqlSchema.findAll({
    Request: Schema.String,
    Result: KeptRow,
    execute: (name) => sql`SELECT value FROM kept WHERE name = ${name}`
  })
  return {
    heads: heads(undefined).pipe(withoutSpans),
    records: (request: { readonly log: AuditLogName; readonly from: number; readonly limit: number }) =>
      records(request).pipe(withoutSpans),
    firstSince: (request: { readonly log: AuditLogName; readonly since: number }) =>
      firstSince(request).pipe(
        Effect.map((rows) => rows[0]?.seq ?? undefined),
        withoutSpans
      ),
    kept: (name: string) =>
      kept(name).pipe(
        Effect.map((rows) => rows[0]?.value),
        withoutSpans
      ),
    /** The entries, the config to keep, and the oldest past the limit gone, in one transaction. */
    write: (rows: ReadonlyArray<Row>, limits: Readonly<Record<AuditLogName, number>>, config: string | undefined) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            // Six bound values a row, well under SQLite's limit of 32,766.
            for (const chunk of Arr.chunksOf(rows, 500)) yield* sql`INSERT INTO entries ${sql.insert(chunk)}`
            if (config !== undefined)
              yield* sql`INSERT INTO kept (name, value) VALUES ('config', ${config}) ON CONFLICT (name) DO UPDATE SET value = excluded.value`
            for (const log of auditLogs) {
              const last = rows.findLast((row) => row.log === log)
              if (last !== undefined)
                yield* sql`DELETE FROM entries WHERE log = ${log} AND seq <= ${last.seq - limits[log]}`
            }
          })
        )
        .pipe(withoutSpans)
  }
}

export type AuditStore = ReturnType<typeof makeStore>

/** SQLITE_CORRUPT (11) or SQLITE_NOTADB (26), read from the `node:sqlite` error. */
const isCorrupt = (error: SqlError) => {
  const cause: unknown = error.reason.cause
  if (typeof cause !== "object" || cause === null || !("errcode" in cause) || typeof cause.errcode !== "number") {
    return false
  }
  const code = cause.errcode & 0xff
  return code === 11 || code === 26
}

/** Opens the file in `scope`: exclusively, so two gateways on one folder cannot weave two chains into one. */
const openStore = (file: string, scope: Scope.Scope) =>
  Effect.gen(function* () {
    const own = yield* Scope.fork(scope)
    return yield* Effect.gen(function* () {
      yield* keepDatabasePrivate(file)
      const context = yield* Layer.buildWithScope(
        Layer.fresh(SqliteClient.layer({ filename: file, busyTimeout: "200 millis", disableWAL: true })),
        own
      )
      const sql = Context.get(context, SqliteClient.SqliteClient)
      yield* sql`PRAGMA locking_mode = EXCLUSIVE`
      yield* sql`PRAGMA journal_mode = WAL`
      yield* sql`PRAGMA synchronous = NORMAL`
      yield* sql.withTransaction(Effect.void)
      yield* SqliteMigrator.run({ loader: migrations }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
      const store = makeStore(sql)
      return { store, heads: yield* store.heads }
    }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(own, exit) : Effect.void)))
  }).pipe(
    Effect.catchTags({
      SqlError: (error) =>
        Effect.fail({
          corrupt: isCorrupt(error),
          message:
            error.reason._tag === "LockTimeoutError"
              ? "another process holds it (a second gateway in the same folder?)"
              : error.message
        }),
      // A full disk or a lock can fail a migration too, and the record before it is then intact.
      MigrationError: (error) =>
        Effect.fail({
          corrupt: isSqlError(error.cause) && isCorrupt(error.cause),
          message: `migrations failed: ${error.message}`
        }),
      SchemaError: (error) => Effect.fail({ corrupt: true, message: error.message })
    }),
    withoutSpans
  )

const moveAside = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const stamp = new Date(yield* Clock.currentTimeMillis).toISOString().replace(/[:.]/g, "-")
  const aside = `${file}.corrupt-${stamp}`
  for (const suffix of ["", "-wal", "-shm"]) {
    if (yield* fs.exists(file + suffix)) yield* fs.rename(file + suffix, aside + suffix)
  }
  return aside
})

const clip = (text: string) => (text.length <= MAX_DETAIL ? text : `${text.slice(0, MAX_DETAIL)}…`)

const runTypes: ReadonlySet<string> = new Set(["gateway-started", "gateway-stopped", "audit-log-off"])

const logOf = (entry: AuditInput): AuditLogName => {
  if (entry.category === "command") return "commands"
  if (entry.category === "access") return entry.result === "ok" ? "access" : "refused"
  return runTypes.has(entry.type) ? "runs" : "changes"
}

/** Two details as one: the text, or the reason before the first colon, as far as both have it. */
const commonDetail = (one: string | undefined, other: string | undefined) => {
  if (one === other) return one
  // Of three or more, `one` may be the bare reason already.
  const reason = one?.split(": ", 1)[0]
  return reason !== undefined && reason === other?.split(": ", 1)[0] ? reason : undefined
}

/** What two entries counted as one have in common: a count names no address, point or reason that only one of them had. */
const common = (one: AuditInput, other: AuditInput): AuditInput => {
  const via = one.source.via === other.source.via ? one.source.via : "several"
  const address = one.source.address === other.source.address ? one.source.address : undefined
  const forwardedFor = one.source.forwardedFor === other.source.forwardedFor ? one.source.forwardedFor : undefined
  const target = one.target === other.target ? one.target : undefined
  const detail = commonDetail(one.detail, other.detail)
  return {
    category: one.category,
    type: one.type,
    result: one.result,
    source: {
      via,
      ...(address === undefined ? {} : { address }),
      ...(forwardedFor === undefined ? {} : { forwardedFor })
    },
    ...(target === undefined ? {} : { target }),
    ...(detail === undefined ? {} : { detail })
  }
}

interface Waiting extends AuditInput {
  readonly at: number
  readonly repeated?: number
}

/** An entry's text as it is stored and hashed. */
const recordText = (seq: number, entry: Waiting) =>
  JSON.stringify({
    seq,
    at: entry.at,
    category: entry.category,
    type: entry.type,
    result: entry.result,
    source: entry.source,
    ...(entry.target === undefined ? {} : { target: entry.target }),
    ...(entry.detail === undefined ? {} : { detail: clip(entry.detail) }),
    ...(entry.repeated === undefined ? {} : { repeated: entry.repeated })
  } satisfies AuditEntry)

const nothingWaiting = (): Record<AuditLogName, Array<Waiting>> => ({
  changes: [],
  runs: [],
  access: [],
  refused: [],
  commands: []
})

export interface AuditOptions {
  readonly limits?: Readonly<Record<AuditLogName, number>>
  /** Test only: wraps the store, so that a test can make a write fail as a full disk does. */
  readonly wrapStore?: (store: AuditStore) => AuditStore
}

const unreadable = (error: { readonly message: string }) =>
  Metric.update(Metric.withAttributes(auditFailures, { operation: "read" }), 1).pipe(
    Effect.andThen(Effect.fail(new AuditUnavailable({ message: `the audit log could not be read: ${error.message}` })))
  )

/**
 * The audit log at `file` for as long as the scope is open. One that cannot be opened is said once in the log and by
 * `ot_gateway_audit_disabled`, and the gateway runs without it: a record that fails never costs the readings.
 */
export const openAuditLog = Effect.fn("openAuditLog")(function* (file: string, options: AuditOptions = {}) {
  const limits = options.limits ?? AUDIT_LIMITS
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const scope = yield* Effect.scope
  const clock = yield* Clock.clockWith(Effect.succeed)
  const nowMs = () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n)

  const without = Effect.fnUntraced(function* (reason: string) {
    yield* Metric.update(auditDisabled, 1)
    yield* Effect.logError("no audit log: its file could not be opened; the gateway runs on without it").pipe(
      Effect.annotateLogs({ file, error: reason })
    )
    return noAuditLog(`${file} could not be opened (${reason})`)
  })

  // Nobody names this path, so a link there is not a person's wish: it could lead the gateway to another's file.
  const linked = ["", "-wal", "-shm", "-journal"].find((suffix) => isLinkSync(`${file}${suffix}`))
  if (linked !== undefined) return yield* without(`${file}${linked} is a link, which the gateway does not follow`)
  const made = yield* Effect.result(fs.makeDirectory(paths.dirname(file), { recursive: true }))
  if (Result.isFailure(made)) return yield* without(made.failure.message)
  let opened = yield* Effect.result(openStore(file, scope))
  let movedTo: string | undefined
  if (Result.isFailure(opened) && opened.failure.corrupt) {
    const aside = yield* Effect.result(moveAside(file))
    if (Result.isFailure(aside)) return yield* without(`${opened.failure.message}; ${aside.failure.message}`)
    movedTo = aside.success
    yield* Effect.logError("the audit log's file was unusable, moved it aside and started a new one").pipe(
      Effect.annotateLogs({ file, movedTo, error: opened.failure.message })
    )
    opened = yield* Effect.result(openStore(file, scope))
  }
  if (Result.isFailure(opened)) return yield* without(opened.failure.message)
  yield* Metric.update(auditDisabled, 0)

  const store = options.wrapStore?.(opened.success.store) ?? opened.success.store
  const heads = new Map<string, Head>(opened.success.heads.map(({ log, seq, hash }) => [log, { seq, hash }]))
  const permit = yield* Semaphore.make(1)
  let pending = nothingWaiting()
  let lost = 0
  /** The config to keep with the next write. */
  let unkept: string | undefined
  let failing = false
  let retryAt = 0
  /** When the file last got entries that may not be on the disk yet. */
  let unflushedSince: number | undefined
  /** Per key, what the entries since the last one told have in common, and how many they are. */
  const repeats = new Map<string, { readonly ms: number; more: AuditInput | undefined; since: number; count: number }>()

  const push = (entry: AuditInput, repeated?: number) => {
    const waiting = pending[logOf(entry)]
    if (waiting.length >= MAX_PENDING) {
      waiting.shift()
      lost++
    }
    waiting.push({
      ...entry,
      at: clock.currentTimeMillisUnsafe(),
      ...(repeated === undefined ? {} : { repeated })
    })
  }

  /** Counted per kind: a flood of wrong passwords does not cost a sign-in its address. */
  const keysOf = (kind: string) => {
    let keys = 0
    for (const key of repeats.keys()) if (key.startsWith(kind)) keys++
    return keys
  }

  const record = (entry: AuditInput) => {
    if (entry.every === undefined) return push(entry)
    const kind = `${entry.type} ${entry.result}\u0000`
    const wanted = `${kind}${entry.every.key}`
    const key = repeats.has(wanted) || keysOf(kind) < MAX_REPEATS ? wanted : kind
    const known = repeats.get(key)
    if (known === undefined) {
      repeats.set(key, { ms: entry.every.ms ?? REPEAT_MS, more: undefined, since: nowMs(), count: 0 })
      return push(entry)
    }
    known.count++
    known.more = known.more === undefined ? entry : common(known.more, entry)
  }

  /** What came again since its first entry: one entry with the number, then the count starts over. */
  const tellRepeats = (all: boolean) => {
    const now = nowMs()
    for (const [key, repeat] of repeats) {
      if (!all && now - repeat.since < repeat.ms) continue
      if (repeat.more === undefined) {
        repeats.delete(key)
        continue
      }
      push(repeat.more, repeat.count)
      repeat.more = undefined
      repeat.count = 0
      repeat.since = now
    }
  }

  const write = Effect.gen(function* () {
    const batch = pending
    const config = unkept
    const waiting = auditLogs.flatMap((log) => batch[log])
    if (waiting.length === 0 && config === undefined) return
    pending = nothingWaiting()
    unkept = undefined
    const withLost: ReadonlyArray<Waiting> =
      lost === 0
        ? waiting
        : [
            {
              category: "system",
              type: "entries-lost",
              result: "failed",
              source: { via: "gateway" },
              detail: `${lost} entries came while the file could not be written and did not fit in memory`,
              at: clock.currentTimeMillisUnsafe()
            },
            ...waiting
          ]
    const next = new Map(heads)
    const rows = withLost.map((entry): Row => {
      const log = logOf(entry)
      const head = next.get(log) ?? { seq: 0, hash: "" }
      const seq = head.seq + 1
      const text = recordText(seq, entry)
      const hash = auditHash(head.hash, text)
      next.set(log, { seq, hash })
      return { log, seq, at: Math.floor(entry.at), record: text, prev: head.hash, hash }
    })
    const written = yield* Effect.result(store.write(rows, limits, config))
    if (Result.isSuccess(written)) {
      for (const [log, head] of next) heads.set(log, head)
      if (lost > 0) yield* Metric.update(auditDropped, lost)
      lost = 0
      unflushedSince ??= nowMs()
      if (failing) {
        failing = false
        yield* Effect.logInfo("the audit log is written again").pipe(Effect.annotateLogs({ file }))
      }
      return
    }
    unkept ??= config
    for (const log of auditLogs) {
      const both = [...batch[log], ...pending[log]]
      lost += Math.max(0, both.length - MAX_PENDING)
      pending[log] = both.slice(-MAX_PENDING)
    }
    retryAt = nowMs() + RETRY_MS
    yield* Metric.update(Metric.withAttributes(auditFailures, { operation: "write" }), 1)
    if (!failing) {
      failing = true
      yield* Effect.logWarning("the audit log cannot be written; its latest entries wait in memory until it can").pipe(
        Effect.annotateLogs({ file, error: written.failure.message })
      )
    }
  }).pipe(Effect.uninterruptible, Semaphore.withPermit(permit))

  /** An fsync of the WAL on Node's thread pool: a slow card holds up neither the event loop nor SQLite. */
  let flushing = false
  const flush = Effect.gen(function* () {
    flushing = true
    unflushedSince = undefined
    const wal = `${yield* fs.realPath(file).pipe(Effect.orElseSucceed(() => file))}-wal`
    yield* Effect.scoped(Effect.flatMap(fs.open(wal, { flag: "r+" }), (handle) => handle.sync))
  }).pipe(
    withoutSpans,
    Effect.catchTag("PlatformError", (error) =>
      Metric.update(Metric.withAttributes(auditFailures, { operation: "flush" }), 1).pipe(
        Effect.andThen(Effect.logDebug(`the audit log did not reach the disk: ${error.message}`))
      )
    ),
    Effect.ensuring(
      Effect.sync(() => {
        flushing = false
      })
    )
  )

  const tick = Effect.gen(function* () {
    tellRepeats(false)
    const now = yield* monotonicMillis
    if (!failing || now >= retryAt) yield* write
    // Beside the ticks: a card that hangs in an fsync does not hold up what comes in.
    if (!flushing && unflushedSince !== undefined && now - unflushedSince >= FLUSH_MS)
      yield* Effect.forkIn(flush, scope)
  })
  yield* tick.pipe(Effect.repeat(Schedule.spaced(TICK)), Effect.delay(TICK), Effect.forkScoped)
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      tellRepeats(true)
      return write
    }).pipe(Effect.timeout("5 seconds"), Effect.ignore)
  )

  if (movedTo !== undefined) {
    record({
      category: "system",
      type: "audit-log-replaced",
      result: "failed",
      source: { via: "gateway" },
      detail: `the file before was unusable and is now ${paths.basename(movedTo)}`
    })
  }

  return {
    record,
    keepConfig: (text) =>
      Effect.suspend(() => {
        unkept = text
        return write
      }),
    previousConfig: store.kept("config").pipe(
      Effect.catchTags({
        SqlError: () => Effect.succeed(undefined),
        SchemaError: () => Effect.succeed(undefined)
      })
    ),
    page: ({ log, since, after }) =>
      Effect.gen(function* () {
        // What was done a moment ago is in the answer.
        if (!failing) yield* write
        const now = clock.currentTimeMillisUnsafe()
        const first = since === undefined ? 0 : yield* store.firstSince({ log, since })
        if (first === undefined) return { now, entries: [], more: false }
        const from = Math.max(first, (after ?? -1) + 1)
        const found = yield* store.records({ log, from, limit: AUDIT_PAGE_ENTRIES + 1 })
        return { now, entries: found.slice(0, AUDIT_PAGE_ENTRIES), more: found.length > AUDIT_PAGE_ENTRIES }
      }).pipe(Effect.catchTags({ SqlError: unreadable, SchemaError: unreadable }))
  } satisfies AuditLog
})

/** Notes in an audit log that is there that it was turned off, so that what is missing after it has a reason. */
export const recordAuditOff = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) return
  const audit = yield* openAuditLog(file)
  audit.record({
    category: "system",
    type: "audit-log-off",
    result: "ok",
    source: { via: "gateway" },
    detail: `started with ${AUDIT_VARIABLE} set to off: nothing is recorded until it starts without`
  })
}, Effect.scoped)

const reasonsOfNoPoint: ReadonlySet<string> = new Set(["unknown-point", "not-writable"])

/** What became of a command. Refusals and writes never sent are counted by the minute; every write that was is an entry. */
export const commandEntry = (
  target: { readonly device: string; readonly point: string },
  outcome: CommandOutcome,
  command: InboundCommand
): AuditInput => {
  const point = peerText(`${target.device}/${target.point}`, 200)
  const shared = {
    category: "command",
    type: "command",
    source: command.sender ?? { via: "mqtt" },
    target: point
  } as const
  if (outcome.status === "written") return { ...shared, result: "ok", detail: `wrote ${String(outcome.value)}` }
  const detail = `${outcome.reason}: ${outcome.message}; sent ${peerText(command.payload, 200)}`
  const from = shared.source.address ?? shared.source.via
  if (outcome.status === "rejected") {
    return {
      ...shared,
      result: "refused",
      detail,
      every: { key: reasonsOfNoPoint.has(outcome.reason) ? from : `${from} ${point} ${outcome.reason}` }
    }
  }
  return {
    ...shared,
    result: "failed",
    detail,
    ...(outcome.reason === "device-unavailable" ? { every: { key: `${from} ${point} ${outcome.reason}` } } : {})
  }
}

/** Whether entries follow on one another with nothing changed or left out; the first thing that does not, in words. */
export const verifyAudit = (entries: ReadonlyArray<AuditRecord>): string | undefined => {
  let before: { readonly seq: number; readonly hash: string } | undefined
  for (const { record, prev, hash } of entries) {
    const seq = seqOf(record)
    if (seq === undefined) return `an entry after number ${before?.seq ?? 0} cannot be read`
    if (auditHash(prev, record) !== hash) return `entry ${seq} was changed after it was written`
    if (before !== undefined && seq !== before.seq + 1) return `entries are missing between ${before.seq} and ${seq}`
    if (before !== undefined && prev !== before.hash) return `entry ${before.seq} was changed after it was written`
    before = { seq, hash }
  }
  return undefined
}

const decodeSeq = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ seq: Schema.Int })))
const seqOf = (record: string) => Option.getOrUndefined(decodeSeq(record))?.seq
