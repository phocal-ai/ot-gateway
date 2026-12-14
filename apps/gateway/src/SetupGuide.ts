/**
 * The setup guide, for agents that have the CLI or the MCP server but not the repository: `.claude/skills/setup/
 * SKILL.md`, the steps from nothing to a running gateway. `ot-gateway guide setup` prints it, and `ot-gateway mcp`
 * serves it as the `setup` prompt and the `setup_guide` tool, so an agent set up through either gets the same steps
 * as Claude Code's `/setup`.
 *
 * The skill is the one text: the npm package and the image carry a copy as `guides/setup.md` next to the bundle
 * (scripts/build-package.sh, the Dockerfile), and a checkout reads the skill itself.
 */
import { Effect, FileSystem, Option, Schema } from "effect"
import { fileURLToPath } from "node:url"

/** Where the guide is: the copy an installation carries, then the skill in a checkout. */
export const setupGuidePaths = [
  fileURLToPath(new URL("../../../guides/setup.md", import.meta.url)),
  fileURLToPath(new URL("../../../.claude/skills/setup/SKILL.md", import.meta.url))
]

/** The guide could not be found next to this installation. */
export class SetupGuideMissing extends Schema.TaggedError<SetupGuideMissing>()("SetupGuideMissing", {
  message: Schema.String,
  code: Schema.Literal("guide-missing")
}) {}

/** The skill's text without its frontmatter (name and description, which say when Claude Code loads it). */
export const withoutFrontmatter = (text: string) => text.replace(/^---\n[\s\S]*?\n---\n+/, "")

/**
 * What an agent reads first when the guide comes over MCP: the guide names CLI commands (`otg init`), and each of
 * them is the `otg` tool (a command that only reads) or a tool of its own (one that changes something).
 */
export const mcpPreface = [
  "You are talking to the ot-gateway MCP server. The guide below names CLI commands as `otg <command>`. One that",
  'only reads is the otg tool with that command line as args (otg status is args ["status"], otg discover',
  '--address 10.0.0.5 is ["discover", "--address", "10.0.0.5"]). One that changes something is a tool of its',
  "own: otg init the init tool, otg import the import tool, otg discover --save the discover_save tool, otg config",
  "set the config_set tool, otg points allow-commands the points_allow_commands tool, otg start the start tool,",
  "otg points export --output the points_export tool. Where the guide writes discovered devices into a points list",
  "(discover --points-list, --append), discover_save puts them straight into the config instead, and points_export",
  "then gives the list. Use the tools; where a step needs something no tool does (a",
  "shell command such as uname or docker compose version), run it only if you can, and otherwise ask the user.",
  "Steps about the repository checkout or `pnpm` do not apply. This server runs in the folder your client started",
  "it in, which need not be the gateway's: give init a directory as an absolute path (the user's choice, or an",
  "ot-gateway folder in their home), and every command after it that folder's config/ot-gateway.json (the path init",
  "returns) as config, also as an absolute path.",
  ""
].join("\n")

/**
 * The guide's text, read from this installation. Only a missing file moves on to the next place: one that is there
 * but cannot be read fails with its own error.
 */
export const readSetupGuide = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  for (const path of setupGuidePaths) {
    const text = yield* fs.readFileString(path).pipe(
      Effect.map(Option.some),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone)
    )
    if (Option.isSome(text)) return withoutFrontmatter(text.value)
  }
  return yield* new SetupGuideMissing({
    code: "guide-missing",
    message: `the setup guide is not part of this installation (looked for ${setupGuidePaths.join(", ")})`
  })
})
