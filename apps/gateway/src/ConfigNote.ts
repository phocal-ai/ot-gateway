/**
 * What saved the config file, for the gateway's audit log. Every save leaves a line about itself in `<file>.changed-by`:
 * the ETag and the time of the file it writes, and whether an AI agent, the command line or the status page wrote it.
 * Never a name: the gateway has no users. It is what the command said of itself, not a proof.
 *
 * A line counts for the one file it describes: a file edited by hand, or the same text put back later, has another time.
 * So a save that failed after its line, and a look between the line and the file, need no care. The last few lines are
 * kept, since a second save may come before the gateway looked. ConfigWatch.ts and the gateway's start read them.
 */
import { Context, Effect, FileSystem, Option, Schema } from "effect"
import { ThroughMcp } from "./Output.ts"
import { ownFilesOnly } from "./SafeFile.ts"

/** Whether this process was started by a coding agent (`runsUnderAgent`): set by `main.ts`. */
export const UnderAgent = Context.Reference<boolean>("@ot-gateway/gateway/UnderAgent", { defaultValue: () => false })

/** What saved a config, as `via` in the audit log has it; `file` is anything that left no line. */
const savers = ["ai-agent", "command-line", "status-page"] as const

/** The file as it was written: its text's ETag and its modification time in milliseconds. */
export interface SavedFile {
  readonly etag: string
  readonly mtime: number
}

const Notes = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ etag: Schema.String, mtime: Schema.Finite, by: Schema.Literals(savers) }))
)
const encodeNotes = Schema.encodeSync(Notes)
const decodeNotes = Schema.decodeUnknownOption(Notes)

/** More saves than this within one look of the gateway are one entry there anyway. */
const KEPT = 10

export const notePath = (path: string) => `${path}.changed-by`

const readNotes = Effect.fnUntraced(function* (path: string) {
  const fs = ownFilesOnly(yield* FileSystem.FileSystem)
  return yield* fs.readFileString(notePath(path)).pipe(
    Effect.map((text) => Option.getOrElse(decodeNotes(text), () => [])),
    Effect.orElseSucceed(() => [])
  )
})

/** The lines beside the config at `path` with one more: this process writes `file`, for the status page or a command. */
export const notesWith = Effect.fnUntraced(function* (path: string, file: SavedFile, fromPage: boolean) {
  const agent = (yield* ThroughMcp) || (yield* UnderAgent)
  const by = fromPage ? "status-page" : agent ? "ai-agent" : "command-line"
  return encodeNotes([...(yield* readNotes(path)), { ...file, by } as const].slice(-KEPT))
})

/** What wrote `file`, the config at `path` as it is now. */
export const writerOf = (path: string, file: SavedFile) =>
  Effect.map(
    readNotes(path),
    (notes) => notes.findLast(({ etag, mtime }) => etag === file.etag && mtime === file.mtime)?.by ?? "file"
  )
