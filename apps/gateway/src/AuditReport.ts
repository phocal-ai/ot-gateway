/**
 * `ot-gateway audit`: the running gateway's audit log (Audit.ts, `/api/audit`), read for a person or, with `--json`, for
 * an agent. Checked on the way: every entry against its hash and the one before it, so a record that was changed says so
 * rather than looking complete.
 */
import {
  AuditEntry,
  type AuditLogName,
  auditLogs,
  AuditPage,
  type AuditRecord,
  type AuditSource
} from "@ot-gateway/api"
import { Effect, type FileSystem, Option, Schema } from "effect"
import { verifyAudit } from "./Audit.ts"
import { commandFor } from "./Doctor.ts"
import { defaultConfigPath } from "./Import.ts"
import { withoutControls } from "./Discover.ts"
import { checkIdentity, gatewayName, type GatewayTarget } from "./GatewayTarget.ts"
import { printJsonWithLocalTimes } from "./JsonTimes.ts"
import { notServed } from "./LogsReport.ts"
import { localTime, printResult, shellArgument } from "./Output.ts"
import {
  askGateway,
  fetchGatewayStatus,
  type GatewayAnswerUnreadable,
  type GatewayUnreachable
} from "./StatusReport.ts"
import { plural } from "./Words.ts"

/** The gateway keeps no audit log (`audit-off`), or it is older than the command (`audit-unsupported`). */
export class AuditNotKept extends Schema.TaggedError<AuditNotKept>()("AuditNotKept", {
  code: Schema.Literals(["audit-off", "audit-unsupported"]),
  message: Schema.String,
  hint: Schema.optionalKey(Schema.String),
  next: Schema.optionalKey(Schema.String)
}) {}

/** The audit log does not hold together: an entry was changed or taken out after it was written. */
export class AuditBroken extends Schema.TaggedError<AuditBroken>()("AuditBroken", {
  code: Schema.Literal("audit-broken"),
  message: Schema.String,
  hint: Schema.String
}) {}

const decodePage = Schema.decodeUnknownEffect(AuditPage)
const decodeRefusal = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }))
const decodeEntry = Schema.decodeUnknownEffect(Schema.fromJsonString(AuditEntry))

/** How the person named the gateway: the next command must ask the same one. */
export interface Asked {
  readonly config?: string | undefined
  readonly url?: string | undefined
}

const sameGateway =
  (asked: Asked = {}) =>
  (command: string, rest: string) => {
    const url = asked.url === undefined ? "" : ` --url ${shellArgument(asked.url)}`
    return `${commandFor("ot-gateway", asked.config ?? defaultConfigPath)(command, rest)}${url}`
  }

const askPage = (
  url: string,
  asked: Asked | undefined,
  query: { readonly log: AuditLogName; readonly since?: number; readonly after?: number }
): Effect.Effect<AuditPage, GatewayUnreachable | GatewayAnswerUnreadable | AuditNotKept, FileSystem.FileSystem> =>
  askGateway(url, (client) =>
    Effect.gen(function* () {
      const response = yield* client.audit.audit({ query, responseMode: "response-only" })
      if (notServed(response)) {
        return new AuditNotKept({
          code: "audit-unsupported",
          message: `the gateway at ${url} is older than the audit log and keeps none`,
          hint: "upgrade it: the audit log starts with the first run of the new release",
          // `upgrade` works on a folder of this machine, which only the default says for sure.
          ...(asked?.config === undefined && asked?.url === undefined ? { next: "ot-gateway upgrade" } : {})
        })
      }
      if (response.status === 503) {
        const { message } = Option.getOrElse(decodeRefusal(yield* response.json), () => ({
          message: "the gateway keeps no audit log"
        }))
        return new AuditNotKept({
          code: "audit-off",
          message,
          hint: "with OT_GATEWAY_AUDIT=off in ot-gateway.env, take the line out and restart; otherwise the gateway's log says why its file could not be opened",
          next: sameGateway(asked)("logs", "--level warn --since all")
        })
      }
      return yield* decodePage(yield* response.json)
    })
  ).pipe(Effect.flatMap((answer) => (answer instanceof AuditNotKept ? Effect.fail(answer) : Effect.succeed(answer))))

/** One log from `since` to its end, page by page. */
const fetchLog = Effect.fnUntraced(function* (
  url: string,
  log: AuditLogName,
  since: number | undefined,
  asked: Asked | undefined
) {
  const entries: Array<AuditRecord> = []
  let after: number | undefined
  while (true) {
    const page: AuditPage = yield* askPage(url, asked, {
      log,
      ...(after === undefined ? (since === undefined ? {} : { since }) : { after })
    })
    entries.push(...page.entries)
    const last = page.entries.at(-1)
    if (!page.more || last === undefined) return entries
    after = (yield* decodeEntry(last.record)).seq
  }
})

const sourceNames: Readonly<Record<string, string>> = {
  network: "from the network",
  "this-machine": "from this machine",
  mqtt: "over MQTT",
  file: "in the config file",
  "command-line": "on the command line",
  "ai-agent": "by an AI agent",
  "status-page": "on the status page",
  gateway: "the gateway",
  several: "from several places"
}

const sourceText = (source: AuditSource) => {
  const name = sourceNames[source.via] ?? source.via
  const address = source.via === "network" && source.address !== undefined ? ` ${source.address}` : ""
  return `${name}${address}${source.forwardedFor === undefined ? "" : ` (forwarded for ${source.forwardedFor})`}`
}

export const formatAuditEntry = (entry: AuditEntry, now: number) =>
  withoutControls(
    [
      localTime(entry.at, now).padEnd(19),
      entry.result.padEnd(7),
      entry.type.padEnd(18),
      [
        ...(entry.target === undefined ? [] : [entry.target]),
        sourceText(entry.source),
        ...(entry.repeated === undefined ? [] : [`${entry.repeated} more like it`]),
        ...(entry.detail === undefined ? [] : [entry.detail])
      ].join(", ")
    ].join("  ")
  )

const broken = (log: AuditLogName, problem: string) =>
  new AuditBroken({
    code: "audit-broken",
    message: `the audit log does not hold together: in ${log}, ${problem}`,
    hint: "somebody or something changed the record after it was written. Keep a copy of the audit log's file (its name ends in -audit.sqlite) and compare it with what your log system received"
  })

const checkAll = (logs: Readonly<Record<AuditLogName, ReadonlyArray<AuditRecord>>>) =>
  Effect.forEach(
    auditLogs,
    (log) => {
      const problem = verifyAudit(logs[log])
      return problem === undefined ? Effect.void : Effect.fail(broken(log, problem))
    },
    { discard: true }
  )

export interface AuditOptions {
  readonly since: string
  readonly sinceMs: number
  readonly json: boolean
  readonly asked?: Asked | undefined
}

export const auditReport = Effect.fn("auditReport")(function* (target: GatewayTarget, options: AuditOptions) {
  const status = yield* fetchGatewayStatus(target.url, "none")
  yield* checkIdentity(target, status)
  const gateway = { site: status.site, building: status.building, id: status.id }
  const since = Number.isFinite(options.sinceMs) ? status.now - options.sinceMs : undefined
  const fetched = (log: AuditLogName) => fetchLog(target.url, log, since, options.asked)
  const logs = yield* Effect.all({
    changes: fetched("changes"),
    runs: fetched("runs"),
    access: fetched("access"),
    refused: fetched("refused"),
    commands: fetched("commands")
  })
  yield* checkAll(logs)
  const kept = (yield* Effect.forEach(auditLogs, (log) =>
    Effect.forEach(logs[log], (stored) => Effect.map(decodeEntry(stored.record), (entry) => ({ log, entry })))
  ))
    .flat()
    .toSorted((left, right) => left.entry.at - right.entry.at)
  const window = options.since === "all" ? "everything it keeps" : `the last ${options.since}`
  if (options.json) {
    return yield* printJsonWithLocalTimes({
      ok: true,
      gateway,
      now: status.now,
      intact: true,
      entries: kept.map(({ log, entry }) => ({ log, ...entry }))
    })
  }
  yield* printResult(`${gatewayName(gateway)} at ${target.url}: audit log, ${window}`)
  yield* printResult(
    kept.length === 0
      ? "  no entries"
      : [
          ...kept.map(({ entry }) => formatAuditEntry(entry, status.now)),
          "",
          `${plural(kept.length, "entry", "entries")}, none changed and none missing in between`
        ].join("\n")
  )
})
