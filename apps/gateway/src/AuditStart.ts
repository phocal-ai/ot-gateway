/**
 * What the audit log says when the gateway starts: which release, how the run before ended, whether an upgrade or a
 * rollback started it, and what changed in the config since it last ran. The status page's saves are entries of their
 * own when they are made; everything else (`ot-gateway config set`, `import`, an editor) changes the file while the
 * gateway runs the old one, so it is noted when it is made (ConfigWatch.ts) and again here, when it starts to count.
 */
import { GatewayConfig } from "@ot-gateway/core"
import { Effect, Option, Schema } from "effect"
import type { AuditLog } from "./Audit.ts"
import { auditDetail, describeConfigChange } from "./ConfigChange.ts"
import type { DeployRecord } from "./DeployRecord.ts"
import type { PreviousRun } from "./PreviousRun.ts"

const ConfigJson = Schema.fromJsonString(GatewayConfig)
const decodeConfig = Schema.decodeUnknownOption(ConfigJson)

/** A config as the audit log keeps it, to compare the next one with. It names no secret (R6.2). */
export const configText = Schema.encodeSync(ConfigJson)

const deployText: Readonly<Record<DeployRecord["by"], (deploy: DeployRecord) => string>> = {
  upgrade: (deploy) => `upgraded from ${deploy.from}`,
  rollback: (deploy) => `rolled back from ${deploy.from}`,
  recovery: (deploy) => `put back after an upgrade that was cut off (${deploy.from})`
}

export const recordStart = Effect.fnUntraced(function* (
  audit: AuditLog,
  config: GatewayConfig,
  run: {
    readonly version: string
    readonly previousRun: PreviousRun | undefined
    readonly deploy: DeployRecord | undefined
    readonly recovered: string | undefined
    /** What saved the config file last (`ConfigWatch.savedVia`). */
    readonly savedVia: string
  }
) {
  const started = [
    `version ${run.version}`,
    ...(run.deploy === undefined ? [] : [deployText[run.deploy.by](run.deploy)]),
    ...(run.previousRun !== undefined && run.previousRun.stopped === undefined
      ? ["the run before did not stop cleanly (a crash or a power cut)"]
      : []),
    ...(run.recovered === undefined ? [] : ["a config save that was cut off was taken back"])
  ]
  audit.record({
    category: "system",
    type: "gateway-started",
    result: "ok",
    source: { via: "gateway" },
    detail: started.join("; ")
  })
  const text = configText(config)
  const previous = yield* audit.previousConfig
  if (previous === text) return
  if (previous !== undefined) {
    const change = Option.map(decodeConfig(previous), (before) => describeConfigChange(before, config).changes)
    // Nothing named: only how the file is written, or a default a new release fills in.
    if (Option.isNone(change) || change.value.length > 0) {
      const detail = Option.match(change, {
        onNone: () => "what changed is not known: the config before is one this release does not read",
        onSome: auditDetail
      })
      audit.record({ category: "config", type: "config-changed", result: "ok", source: { via: run.savedVia }, detail })
      yield* Effect.logInfo("the config changed outside the status page since the last run").pipe(
        Effect.annotateLogs({ changes: detail })
      )
    }
  }
  yield* audit.keepConfig(text)
})
