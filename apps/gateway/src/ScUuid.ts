/**
 * The gateway's BACnet/SC device UUID when the config names none: drawn at random the first time and kept in
 * `ot-gateway-sc-uuid` next to the outbox (or the history), so it stays the same for the gateway's life (AB.1.5.3) and
 * is no other node's: a hub keeps one connection per UUID.
 *
 * Without a data folder, or with one that cannot be read or written, the UUID is made from the site, building and
 * gateway id: a warning says to set `bacnet.sc.uuid`.
 */
import { randomUUID } from "node:crypto"
import { formatUuid, scUuidFor } from "@ot-gateway/bacnet"
import { Effect, FileSystem, Path } from "effect"
import type { GatewayConfig } from "@ot-gateway/core"
import { runFilePath } from "./PreviousRun.ts"

export const SC_UUID_FILE = "ot-gateway-sc-uuid"

/** How long reading and writing the file may take before the gateway goes on without it. */
const DEADLINE = "5 seconds"

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** The UUID kept in `file`; drawn and written there when it holds none. */
const keptUuid = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const kept = yield* fs.readFileString(file).pipe(
    Effect.map((text) => text.trim()),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(""))
  )
  if (uuidPattern.test(kept)) return kept
  const uuid = randomUUID()
  // Written beside the file and renamed over it: a power cut leaves the old file or the new one, never half of one.
  const pending = `${file}.tmp`
  yield* fs.remove(pending, { force: true })
  yield* fs.writeFileString(pending, `${uuid}\n`, { flag: "wx", mode: 0o600 })
  yield* fs.rename(pending, file)
  return uuid
})

/** The device UUID of `config`'s gateway: the configured one, else the kept one, else one made from its names. */
export const gatewayScUuid = Effect.fn("gatewayScUuid")(function* (config: GatewayConfig) {
  const configured = config.bacnet.sc?.uuid
  if (configured !== undefined) return configured
  const path = yield* Path.Path
  const beside = runFilePath(config, path)
  const made = formatUuid(scUuidFor(undefined, { site: config.site, building: config.building, gateway: config.id }))
  const fallBack = (why: string) =>
    Effect.logWarning(
      "the BACnet/SC device UUID is made from the site's names, which others can work out; set bacnet.sc.uuid"
    ).pipe(Effect.annotateLogs({ why }), Effect.as(made))
  if (beside === undefined) return yield* fallBack("the config has neither a buffer nor a history to keep one beside")
  const file = path.join(path.dirname(beside), SC_UUID_FILE)
  return yield* keptUuid(file).pipe(
    Effect.catchTag("PlatformError", (error) => fallBack(error.message)),
    Effect.timeoutOrElse({ duration: DEADLINE, orElse: () => fallBack(`${file} did not answer within ${DEADLINE}`) })
  )
})
