/**
 * A release moves its tag (scripts/release-pins.sh) in compose.yaml, the packaging/ot-gateway wrapper, the docs and the
 * Claude Code plugin. The compose pin is the reference: every other pin must carry the same tag, so a missed one fails
 * here instead of on a user's machine.
 */
import { describe, expect, it } from "@effect/vitest"
import { Schema } from "effect"
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const repoFile = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url))
const read = (path: string) => readFileSync(repoFile(path), "utf8")

const tagShape = String.raw`v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`
const composePin = new RegExp(String.raw`OT_GATEWAY_TAG:-(${tagShape})`)
const wrapperPin = new RegExp(String.raw`^release=(${tagShape})\s*$`, "m")
const docPins = [
  new RegExp(String.raw`ghcr\.io/phocal-ai/ot-gateway:(${tagShape})`, "g"),
  new RegExp(String.raw`phocal-ai/ot-gateway/(${tagShape})/`, "g"),
  new RegExp(String.raw`git checkout (${tagShape})`, "g"),
  new RegExp(String.raw`OT_GATEWAY_TAG:-(${tagShape})`, "g")
]
const docs = ["docs/operations.md", "docs/raspberry-pi-testing.md"]

const McpJson = Schema.Struct({
  mcpServers: Schema.Record(Schema.String, Schema.Struct({ args: Schema.Array(Schema.String) }))
})
const Plugin = Schema.Struct({ version: Schema.optional(Schema.String) })
const Marketplace = Schema.Struct({ plugins: Schema.Array(Schema.Struct({ version: Schema.optional(Schema.String) })) })
const decodeMcpJson = Schema.decodeUnknownSync(Schema.fromJsonString(McpJson))
const decodePlugin = Schema.decodeUnknownSync(Schema.fromJsonString(Plugin))
const decodeMarketplace = Schema.decodeUnknownSync(Schema.fromJsonString(Marketplace))

interface Pin {
  readonly location: string
  readonly tag: string
}

const pinsIn = (path: string): ReadonlyArray<Pin> =>
  read(path)
    .split("\n")
    .flatMap((line, index) =>
      docPins.flatMap((shape) =>
        [...line.matchAll(shape)].map((match) => ({ location: `${path}:${index + 1}`, tag: match[1] ?? "" }))
      )
    )

const releaseTag = (() => {
  const tag = composePin.exec(read("packaging/compose.yaml"))?.[1]
  if (tag === undefined) throw new Error("packaging/compose.yaml has no OT_GATEWAY_TAG:-vX.Y.Z default")
  return tag
})()

describe("release pins", () => {
  it("packaging/ot-gateway runs the image compose.yaml pins", () => {
    const lines = read("packaging/ot-gateway").split("\n")
    const index = lines.findIndex((line) => wrapperPin.test(line))
    const tag = wrapperPin.exec(lines[index] ?? "")?.[1]
    const found = tag === undefined ? "no release=vX.Y.Z line" : `packaging/ot-gateway:${index + 1}: ${tag}`
    expect(tag, `${found}, compose.yaml pins ${releaseTag}`).toBe(releaseTag)
  })

  it("the Claude Code plugin runs the npm release compose.yaml pins, and carries its version", () => {
    // A prerelease stays off the plugin (scripts/release-pins.sh): it keeps the last release.
    const prerelease = releaseTag.includes("-")
    const version = prerelease
      ? (/"version": "(\d+\.\d+\.\d+)"/.exec(read("plugins/ot-gateway/.claude-plugin/plugin.json"))?.[1] ?? "")
      : releaseTag.slice(1)
    expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    const mcp = decodeMcpJson(read("plugins/ot-gateway/.mcp.json"))
    // An exact version: a bare `ot-gateway` (or `@latest`) lets npx run an older release it has cached.
    expect(mcp.mcpServers["ot-gateway"]?.args, "plugins/ot-gateway/.mcp.json").toEqual([
      "-y",
      `ot-gateway@${version}`,
      "mcp"
    ])
    const plugin = decodePlugin(read("plugins/ot-gateway/.claude-plugin/plugin.json"))
    expect(plugin.version, "plugins/ot-gateway/.claude-plugin/plugin.json").toBe(version)
    // The version lives in plugin.json only: a second one in the marketplace entry would be one more pin to miss.
    const marketplace = decodeMarketplace(read(".claude-plugin/marketplace.json"))
    expect(marketplace.plugins.map((entry) => entry.version)).toEqual(marketplace.plugins.map(() => undefined))
  })

  it.each(docs)("%s pins the tag compose.yaml pins, everywhere", (path) => {
    const pins = pinsIn(path)
    expect(pins.length, `${path} holds no release pin`).toBeGreaterThan(0)
    const stale = pins.filter((pin) => pin.tag !== releaseTag).map((pin) => `${pin.location}: ${pin.tag}`)
    expect(stale, `pins other than ${releaseTag} (compose.yaml)`).toEqual([])
  })

  it("scripts/release-pins.sh moves every pin above, and only the pins, and keeps a prerelease off the plugin", () => {
    const files = [
      "packaging/compose.yaml",
      "packaging/ot-gateway",
      ...docs,
      "plugins/ot-gateway/.mcp.json",
      "plugins/ot-gateway/.claude-plugin/plugin.json",
      ".claude-plugin/marketplace.json"
    ]
    const copy = mkdtempSync(join(tmpdir(), "release-pins-"))
    try {
      for (const file of ["scripts/release-pins.sh", ...files]) cpSync(repoFile(file), join(copy, file))
      execFileSync("bash", [join(copy, "scripts/release-pins.sh"), "v99.0.0"], { stdio: "pipe" })
      const moved = (file: string) => readFileSync(join(copy, file), "utf8")
      for (const file of files) {
        expect(moved(file).includes(releaseTag), `${file} still names ${releaseTag}`).toBe(false)
        // Nothing but the tag changes: put the old tag back and the file is what it was.
        expect(moved(file).replaceAll("v99.0.0", releaseTag).replaceAll("99.0.0", releaseTag.slice(1))).toBe(read(file))
      }
      expect(moved("plugins/ot-gateway/.mcp.json")).toContain(`"ot-gateway@99.0.0"`)
      expect(moved("plugins/ot-gateway/.claude-plugin/plugin.json")).toContain(`"version": "99.0.0"`)
      const plugin = moved("plugins/ot-gateway/.mcp.json")
      execFileSync("bash", [join(copy, "scripts/release-pins.sh"), "v99.1.0-rc.1"], { stdio: "pipe" })
      expect(moved("packaging/compose.yaml")).toContain("v99.1.0-rc.1")
      expect(moved("plugins/ot-gateway/.mcp.json")).toBe(plugin)
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  })

  it("CHANGELOG.md has an entry for the release compose.yaml pins, which the Release notes workflow publishes", () => {
    // A prerelease may go out without notes of its own; a release needs its entry, or upgrade links an empty page.
    if (releaseTag.includes("-")) return
    const notes = execFileSync("bash", [repoFile("scripts/release-notes.sh"), releaseTag], { encoding: "utf8" })
    expect(notes.trim().length).toBeGreaterThan(0)
    expect(notes).not.toMatch(/^## /m)
  })

  it("scripts/release-notes.sh finds a tag among several patch releases, and fails without an entry", () => {
    const copy = mkdtempSync(join(tmpdir(), "release-notes-"))
    try {
      const changelog = join(copy, "CHANGELOG.md")
      writeFileSync(
        changelog,
        "# Changelog\n\n## v2.1.0 (2027-01-02)\n\n- Two\n\n```md\n## not a heading\n```\n\n## v2.0.2, v2.0.1 (2027-01-01)\n\n- One\n\n## v2.0.0\n\n- Zero\n"
      )
      const notes = (tag: string) =>
        execFileSync("bash", [repoFile("scripts/release-notes.sh"), tag, changelog], {
          encoding: "utf8",
          stdio: "pipe"
        })
      expect(notes("v2.1.0")).toBe("- Two\n\n```md\n## not a heading\n```\n")
      expect(notes("v2.0.1")).toBe("- One\n")
      expect(notes("v2.0.0")).toBe("- Zero\n")
      expect(() => notes("v2.0.10")).toThrow("Command failed")
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  })
})

describe("the hand upgrade in compose.yaml's comment", () => {
  // Unanchored, the sed also matched its own text in the comment and wrote the tag there
  // (`OT_GATEWAY_TAG:-v0.38.0@sha256:…}]*/`): it must change the image line and nothing else.
  it("changes only the image line, also when run twice", () => {
    const template = read("packaging/compose.yaml")
    const script = /sed -i '([^']+)' compose\.yaml/.exec(template)?.[1]
    expect(script, "packaging/compose.yaml names the hand-upgrade sed").toBeDefined()
    const directory = mkdtempSync(join(tmpdir(), "compose-sed-"))
    try {
      const file = join(directory, "compose.yaml")
      writeFileSync(file, template)
      const run = (tag: string) => {
        const next = execFileSync("sed", [(script ?? "").replace("<new tag>", tag), file], { encoding: "utf8" })
        writeFileSync(file, next)
        return next
      }
      run("v9.9.9@sha256:abc")
      const after = run("v9.9.8")
      const changed = template
        .split("\n")
        .flatMap((line, index) => (after.split("\n")[index] === line ? [] : [line.trim()]))
      expect(changed).toEqual([`image: ghcr.io/phocal-ai/ot-gateway:\${OT_GATEWAY_TAG:-${releaseTag}}`])
      expect(after).toContain("image: ghcr.io/phocal-ai/ot-gateway:${OT_GATEWAY_TAG:-v9.9.8}")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
