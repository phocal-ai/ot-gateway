/**
 * The audit log: who signed in, what changed the config, every command and every start and stop, kept on the
 * gateway's disk across restarts (`GET /api/audit`, `ot-gateway audit`). Apart from the gateway's log (Logs.ts),
 * which says why something failed and lives in memory.
 *
 * A log for each kind, so that many of one cannot push out another: `changes` (of the config, and what happened to the
 * audit log itself), `runs` (starts and stops, which a restart loop makes many of), `access` (sign-ins and sign-outs),
 * `refused` (wrong passwords and refused changes, which anybody on the network can cause) and `commands`. Each is a
 * chain: an entry's `hash` covers its text and the hash of the one before it, so an entry changed or taken out later
 * shows.
 */
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"

export const auditLogs = ["runs", "changes", "access", "refused", "commands"] as const
export const AuditLogName = Schema.Literals(auditLogs)
export type AuditLogName = typeof AuditLogName.Type

/**
 * Where an action came from. `via`: `network` (the status page or its API from another machine), `this-machine` (the
 * same from the gateway's own), `mqtt` (the broker, which does not say which client), `file` (the config file, edited
 * by hand), `command-line` and `ai-agent` (an `ot-gateway` command that saved it, run by an AI agent or not, as the
 * command itself said), `status-page` (a config saved there that left the running gateway nothing to apply) or `gateway` (the gateway itself).
 */
export const AuditSource = Schema.Struct({
  via: Schema.String,
  /** The address the request came from. */
  address: Schema.optionalKey(Schema.String),
  /** What a proxy said the request came from (`X-Forwarded-For`): a claim, not checked. */
  forwardedFor: Schema.optionalKey(Schema.String)
})
export type AuditSource = typeof AuditSource.Type

/** One entry. Its kinds are text, not literals, so an older CLI reads a newer gateway's. */
export const AuditEntry = Schema.Struct({
  /** Counts up by one in its log, whatever the clock does. */
  seq: Schema.Int,
  /** Unix ms on the gateway's wall clock. */
  at: Schema.Finite,
  /** `access`, `config`, `command` or `system`. */
  category: Schema.String,
  /** What happened: `sign-in`, `config-changed`, `config-edited`, `command`, `gateway-started`, ... */
  type: Schema.String,
  /** `ok`, `refused` or `failed`. */
  result: Schema.String,
  source: AuditSource,
  /** The point a command was for, as `device/point`. */
  target: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  /** How many more like it came in the minute after the first, which has an entry of its own. */
  repeated: Schema.optionalKey(Schema.Int)
})
export type AuditEntry = typeof AuditEntry.Type

/**
 * An entry as it is stored: its JSON text, the hash of the entry before it (empty for the first of all) and its own,
 * the SHA-256 of `prev`, a line feed and `record`, in hex. The text is sent as it is, so the hash can be checked.
 */
export const AuditRecord = Schema.Struct({ record: Schema.String, prev: Schema.String, hash: Schema.String })
export type AuditRecord = typeof AuditRecord.Type

/** Entries in one answer, at most; `more` says there are others after them. */
export const AUDIT_PAGE_ENTRIES = 1_000

export const AuditPage = Schema.Struct({
  now: Schema.Finite,
  /** Oldest first, one after the other with none left out. */
  entries: Schema.Array(AuditRecord),
  more: Schema.Boolean
})
export type AuditPage = typeof AuditPage.Type

/** The gateway keeps no audit log: turned off, nowhere to keep it, or its file could not be opened or read. */
export class AuditUnavailable extends Schema.TaggedError<AuditUnavailable>()(
  "AuditUnavailable",
  { message: Schema.String },
  { httpApiStatus: 503 }
) {}

export class AuditGroup extends HttpApiGroup.make("audit").add(
  HttpApiEndpoint.get("audit", "/api/audit", {
    query: {
      log: AuditLogName,
      /** Unix ms: from the first entry at or after it. */
      since: Schema.optional(Schema.FiniteFromString),
      /** A `seq`: only the entries after it, to ask for the next page. */
      after: Schema.optional(Schema.FiniteFromString)
    },
    success: AuditPage,
    error: AuditUnavailable
  })
) {}
