/**
 * The packages that give an agent the gateway (the Claude Code plugin, the MCP install lines in docs/agents.md, the
 * skills) are thin: each starts the same MCP server or points at the same setup guide. These checks keep them so,
 * and keep each skill within the Agent Skills format (https://agentskills.io/specification), which other agents load.
 */
import { describe, expect, it } from "@effect/vitest"
import { Schema } from "effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { mcpTools, refuseCommandLine } from "../src/McpTools.ts"

const root = join(import.meta.dirname, "..", "..", "..")
const read = (path: string) => readFileSync(join(root, path), "utf8")

const Marketplace = Schema.Struct({
  name: Schema.String,
  owner: Schema.Struct({ name: Schema.String }),
  plugins: Schema.Array(Schema.Struct({ name: Schema.String, source: Schema.String }))
})
const Plugin = Schema.Struct({ name: Schema.String })
const Server = Schema.Struct({ command: Schema.String, args: Schema.Array(Schema.String) })
const McpJson = Schema.Struct({ mcpServers: Schema.Record(Schema.String, Server) })
const decodeMarketplace = Schema.decodeUnknownSync(Schema.fromJsonString(Marketplace))
const decodePlugin = Schema.decodeUnknownSync(Schema.fromJsonString(Plugin))
const decodeMcpJson = Schema.decodeUnknownSync(Schema.fromJsonString(McpJson))

/** What every package starts: the server of the published CLI. */
const serverArgs = ["-y", "ot-gateway", "mcp"]

/** A skill's frontmatter fields, one `key: value` per line (the skills here keep to that). */
const frontmatterOf = (text: string): ReadonlyMap<string, string> => {
  const block = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1]
  expect(block).toBeDefined()
  return new Map(
    (block ?? "").split("\n").flatMap((line) => {
      const match = /^([a-z-]+): (.+)$/.exec(line)
      return match?.[1] === undefined || match[2] === undefined ? [] : [[match[1], match[2]] as const]
    })
  )
}

describe("the agent packages", () => {
  it("the marketplace lists the plugin from a folder that holds it, under the same name", () => {
    const marketplace = decodeMarketplace(read(".claude-plugin/marketplace.json"))
    expect(marketplace.plugins.length).toBeGreaterThan(0)
    for (const entry of marketplace.plugins) {
      expect(entry.source.startsWith("./")).toBe(true)
      expect(decodePlugin(read(join(entry.source, ".claude-plugin", "plugin.json"))).name).toBe(entry.name)
    }
  })

  it("the plugin starts the published CLI's MCP server, and docs/agents.md gives every client the same command", () => {
    // The plugin pins the release it ships with (ReleasePins.test.ts checks which); the install lines take the latest.
    const server = decodeMcpJson(read("plugins/ot-gateway/.mcp.json")).mcpServers["ot-gateway"]
    expect(server?.command).toBe("npx")
    expect(server?.args.map((arg) => arg.replace(/^ot-gateway@.+$/, "ot-gateway"))).toEqual(serverArgs)
    const agents = read("docs/agents.md")
    expect(agents).toContain(`"args": ["-y", "ot-gateway", "mcp"]`)
    expect(agents).toContain("claude mcp add ot-gateway -- npx -y ot-gateway mcp")
    expect(agents).toContain("codex mcp add ot-gateway -- npx -y ot-gateway mcp")
    // The Cursor link carries the same server, base64-encoded as Cursor's install links take it.
    const config = /mcp\/install\?name=ot-gateway&config=([A-Za-z0-9+/=]+)/.exec(agents)?.[1] ?? ""
    expect(JSON.parse(Buffer.from(config, "base64").toString("utf8"))).toEqual({ command: "npx", args: serverArgs })
  })

  it("the plugin's skill holds no steps: it sends the agent to the server's guide, a tool the server has", () => {
    const skill = read("plugins/ot-gateway/skills/setup/SKILL.md")
    expect(skill).toContain("`setup_guide`")
    expect(mcpTools.map((tool) => tool.name)).toContain("setup_guide")
    expect(skill).toContain("npx -y ot-gateway guide setup")
    expect(skill.split("\n").length).toBeLessThan(25)
  })

  it("the plugin's setup-demo skill is the setup guide with a demo's answers, and points at teardown-demo", () => {
    const skill = read("plugins/ot-gateway/skills/setup-demo/SKILL.md")
    expect(skill).toContain("`setup_guide`")
    expect(skill).toContain("npx -y ot-gateway guide setup")
    expect(skill).toContain("mqtt://localhost:1883")
    expect(skill).toContain("teardown-demo")
    expect(skill).toContain(".ot-gateway-demo.json")
    expect(skill.split("\n").length).toBeLessThan(30)
  })

  it("the plugin's setup-demo skill takes every protocol, or the ones named, and adds one to a running demo", () => {
    const skill = read("plugins/ot-gateway/skills/setup-demo/SKILL.md")
    const description = frontmatterOf(skill).get("description") ?? ""
    const tools = mcpTools.map((tool) => tool.name)
    for (const asked of ["/setup-demo bacnet", "/setup-demo modbus", "/setup-demo sc", "add Modbus to the demo"]) {
      expect(description).toContain(asked)
    }
    // Plain /setup-demo is all three (BACnet/SC when a demo hub answers); a protocol named is that one only.
    expect(skill).toContain("BACnet, Modbus and BACnet/SC when they name none")
    // BACnet/SC: the simulator's demo certificates only, for its hub only, and saved by discover_save; a hub that is
    // not there leaves no bacnet.sc behind.
    expect(skill).toContain("simulate sc --certs config/sc")
    expect(skill).toContain("never use them for any other hub")
    expect(skill).toContain("`protocol` `bacnet-sc`, `save` `all`")
    expect(skill).toContain("`unset` true")
    expect(tools).toContain("config_set")
    // Modbus: the real path (a profile recognized), the machine's own networks only, saved by discover_save as BACnet is,
    // and what it left out named.
    expect(skill).toContain("`ot-gateway-demo-room`")
    expect(skill).toContain("`protocol` `modbus`, `save` `all`")
    expect(skill).toContain("`leftOut`")
    expect(skill).toContain("`none-to-save`")
    for (const tool of ["discover_save", "stop"]) {
      expect(skill).toContain(`\`${tool}\``)
      expect(tools).toContain(tool)
    }
    // The record says which protocols the demo has, so adding one later leaves the others alone.
    expect(skill).toContain('"protocols"')
    expect(skill).toContain("ot-gateway-run.json")
    // The guide: a Modbus device's points come from a profile, recognized or named, a site's own map never in the library.
    expect(read(".claude/skills/setup/SKILL.md")).toContain("`leftOut`")
    expect(read(".claude/skills/setup/SKILL.md")).toContain("--profile ./<name>.json")
    expect(read(".claude/skills/setup/SKILL.md")).toContain("--save all")
    // The simulator's port without root, a pid only once it is the gateway, nothing stopped with nothing to add.
    expect(skill).toContain("`port` 1502")
    expect(skill).toContain("`ps` shows that process is `ot-gateway run` (never `pkill -f`")
    expect(skill).toContain("from 0.25.0, is BACnet")
    expect(skill).toContain("Nothing left")
  })

  it("CLAUDE.md and the plugin's README say which plugin skills hold steps: only the demo's", () => {
    for (const path of ["CLAUDE.md", "plugins/ot-gateway/README.md"]) {
      const text = read(path)
      expect(text).toContain("demo-only steps")
      expect(text).not.toContain("the only plugin skill with steps of its own")
    }
  })

  it("the plugin's teardown-demo skill stops the gateway with the server's tools before it removes a file", () => {
    const skill = read("plugins/ot-gateway/skills/teardown-demo/SKILL.md")
    const tools = mcpTools.map((tool) => tool.name)
    expect(skill).toContain(".ot-gateway-demo.json")
    expect(skill).toContain("Never `otg down`")
    for (const tool of ["stop", "otg"]) {
      expect(skill).toContain(`the \`${tool}\` tool`)
      expect(tools).toContain(tool)
    }
    expect(skill).toContain("setup-demo")
    // A record of 0.25.0 lists neither: the gateway's own files are taken whenever its config is.
    expect(skill).toContain("`ot-gateway-run.json`")
    expect(skill).toContain("`.ot-gateway.pid`")
    expect(skill.split("\n").length).toBeLessThan(30)
  })

  it("the plugin's debug skill runs a session with the server's tools and keeps the recording on the machine", () => {
    const skill = read("plugins/ot-gateway/skills/debug/SKILL.md")
    const tools = mcpTools.map((tool) => tool.name)
    for (const tool of ["start", "stop", "debug_note", "debug_export", "report_draft"]) {
      expect(skill).toContain(`the \`${tool}\` tool`)
      expect(tools).toContain(tool)
    }
    expect(skill).toContain("`debug: true`")
    // Every otg command it names is one the otg tool takes.
    for (const command of ["status", "events", "logs", "doctor", "debug analyze"]) {
      expect(skill).toContain(`\`otg ${command}`)
      expect(refuseCommandLine(command.split(" "))).toBeUndefined()
    }
    expect(skill).toContain("never the site")
  })

  it.each([
    ".claude/skills/setup",
    "plugins/ot-gateway/skills/setup",
    "plugins/ot-gateway/skills/setup-demo",
    "plugins/ot-gateway/skills/teardown-demo",
    "plugins/ot-gateway/skills/debug"
  ])("%s is an Agent Skill", (folder) => {
    const fields = frontmatterOf(read(join(folder, "SKILL.md")))
    const name = fields.get("name") ?? ""
    expect(name).toBe(folder.split("/").at(-1))
    expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/)
    expect(name.length).toBeLessThanOrEqual(64)
    const description = fields.get("description") ?? ""
    expect(description.length).toBeGreaterThan(0)
    expect(description.length).toBeLessThanOrEqual(1024)
  })

  it("AGENTS.md sends an agent to the guide and to the contributor guide", () => {
    const agents = read("AGENTS.md")
    expect(agents).toContain(".claude/skills/setup/SKILL.md")
    expect(agents).toContain("CLAUDE.md")
  })
})
