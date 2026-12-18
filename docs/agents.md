# Set it up with any agent

OT Gateway is set up and debugged with an AI agent, and it does not care which one. Everything an agent needs ships with the `ot-gateway` command itself, so any agent gets the same steps and the same safety rules, at the version you run:

- **The MCP server**, `ot-gateway mcp`: every command as a tool, and the setup guide as the `setup` prompt and the `setup_guide` tool ([As MCP tools](headless.md#as-mcp-tools)). Claude, Cursor, VS Code, Codex, Gemini CLI and most other agents speak MCP.
- **The setup guide**: the steps from nothing to values on your broker. It is one text, and every way below reads it: the MCP server serves it, `ot-gateway guide setup` prints it, the docs site has it as the [Setup guide](../.claude/skills/setup/SKILL.md) (and as Markdown at `https://ot-gateway.com/docs/setup-guide.md`), and it is an [Agent Skill](https://agentskills.io) in the repository.

The packages for each agent below are a few lines each that point at those two. None holds setup steps of its own, so a copied prompt or an old plugin does not go stale; only the Claude Code plugin's demo skills add demo-only steps (finding the Modbus demo room, adding a protocol to a running demo, cleaning up). The Claude Code plugin runs the release it came with (`npx -y ot-gateway@<version> mcp`), so npx never starts an older copy it has cached, and `claude plugin marketplace update ot-gateway && claude plugin update ot-gateway@ot-gateway` moves it to the latest release (then restart Claude Code).

## The prompt

Install the MCP server for your agent (below), then say what you want and what you know about the site:

```text
Set up OT Gateway for my site with the ot-gateway MCP server: follow its setup guide.
My devices: BACnet/IP on this network. Broker: mqtts://broker.example:8883, user gateway.
```

Without the MCP server, any agent that can run commands and read the web does the same from the guide's address:

```text
Set up OT Gateway for my site: follow https://ot-gateway.com/docs/setup-guide.md
My devices: BACnet/IP on this network. Broker: mqtts://broker.example:8883, user gateway.
```

Put what you know on the second line (the devices and how they are reached, the broker, the site and building names, a points list or EDE file and where it is, "on my Mac"): the guide asks only for what is missing. It discovers BACnet devices by broadcast and asks which ones you want, never makes a point writable unless you name it with its limits, and keeps the broker password out of the config and out of the chat (you type it into `ot-gateway secret set broker-password` yourself).

### Try it first

For a demo or a first use case, this prompt runs the whole path in a few minutes, with or without the MCP server: it finds every BACnet device on the machine's networks, publishes their points to a broker on the same machine, checks that each point sends a value, then stops the test gateway and suggests how to go on.

```text
Set up OT Gateway on this machine: follow https://ot-gateway.com/docs/setup-guide.md. Discover all BACnet devices and points, publish them to mqtt://localhost:1883, and verify every point sends a value.
```

No BACnet device at hand? `ot-gateway simulate bacnet` runs one on another machine on the LAN ([Try BACnet](try-bacnet.md)), and `ot-gateway simulate modbus` the same room as a Modbus TCP device ([Try Modbus](try-modbus.md)), and any MQTT broker on port 1883 (Mosquitto, say) does for the broker.

## Install for your agent

Each of these starts the same server, `npx -y ot-gateway mcp` (Node.js 22.18 or newer). With `ot-gateway` installed globally (`npm i -g ot-gateway` or `pnpm add -g ot-gateway`), use `ot-gateway mcp` instead: it starts faster and works without the network.

### Claude Code

The plugin brings the MCP server, a `setup` skill that reads the server's guide, `setup-demo` and `teardown-demo` for a demo on your own devices, and `debug` for a field-test session:

```text
/plugin marketplace add phocal-ai/ot-gateway
/plugin install ot-gateway@ot-gateway
```

Then `/ot-gateway:setup`, or the prompt above. `/ot-gateway:setup-demo` is the demo prompt with the gateway kept running: in the current folder, every BACnet device, every Modbus device whose model has a profile, as the demo room of `ot-gateway simulate modbus` has ([Try Modbus](try-modbus.md)), and the BACnet/SC demo room of `ot-gateway simulate sc` when its hub answers ([Try BACnet](try-bacnet.md#bacnetsc-a-hub-and-the-room-on-it)), to `mqtt://localhost:1883`, every point checked, and the status page link at the end. For Modbus it scans this machine's own networks, read-only. Name a protocol to take only that one: `/ot-gateway:setup-demo bacnet` or `/ot-gateway:setup-demo modbus`; run again with the other, it adds that one to the running demo. `/ot-gateway:teardown-demo` stops that gateway and, after you confirm the list, removes the files it wrote in the folder; the broker is left alone. `/ot-gateway:debug` runs a field-test session: the gateway in debug mode on this machine, watched while you are on site (and in Grafana when a Grafana tool is connected), what you did noted in the recording, and at the end the findings sorted into site actions, gateway bugs and noise, with a shareable copy of the recording for the bugs. The prompt each one runs is in its `SKILL.md` under [plugins/ot-gateway/skills](../plugins/ot-gateway/skills). Without the plugin, the server alone:

```bash
claude mcp add ot-gateway -- npx -y ot-gateway mcp
```

### Cursor

[Add the ot-gateway MCP server to Cursor](cursor://anysphere.cursor-deeplink/mcp/install?name=ot-gateway&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIm90LWdhdGV3YXkiLCJtY3AiXX0=) (a link that opens Cursor; GitHub does not show it as one), or add it to `.cursor/mcp.json` in the project, or `~/.cursor/mcp.json` for every project:

```json
{
  "mcpServers": {
    "ot-gateway": { "command": "npx", "args": ["-y", "ot-gateway", "mcp"] }
  }
}
```

### VS Code

```bash
code --add-mcp '{"name":"ot-gateway","type":"stdio","command":"npx","args":["-y","ot-gateway","mcp"]}'
```

Or in `.vscode/mcp.json`:

```json
{
  "servers": {
    "ot-gateway": { "type": "stdio", "command": "npx", "args": ["-y", "ot-gateway", "mcp"] }
  }
}
```

### Codex, Gemini CLI and others

```bash
codex mcp add ot-gateway -- npx -y ot-gateway mcp
```

Gemini CLI and any other client take the command `npx` with the arguments `-y ot-gateway mcp`, usually under `mcpServers` in their JSON settings (`~/.gemini/settings.json` for Gemini CLI), as in Cursor's above. A client that offers MCP prompts shows the guide as `setup`; in one that does not, ask for the `setup_guide` tool.

### As a skill

The guide is also an [Agent Skill](https://agentskills.io) (`.claude/skills/setup/SKILL.md`), the open format that Claude, Codex, Cursor and others load from a skills folder. The [skills CLI](https://github.com/vercel-labs/skills) copies it, as of the latest release, into your agent's:

```bash
npx skills add https://github.com/phocal-ai/ot-gateway/tree/main/.claude/skills/setup
```

A copied skill stays at the version you copied. The MCP server's guide always matches the `ot-gateway` it runs, so prefer the server when your agent has MCP.

## Where the agent works

The MCP server runs in whatever folder your agent starts it in, and finds `config/ot-gateway.json` there as the CLI does. The guide it serves tells the agent to give `init` the gateway's folder and every tool after it that folder's config as an absolute path, so it works from any folder.

On a Raspberry Pi or another Linux box without Node.js, the guide uses the Docker wrapper instead of `npx` ([The CLI](../.claude/skills/setup/SKILL.md#the-cli)). Run the agent on that machine, or over SSH from it, so it reaches the devices on the building network.

## For your agent's instructions

So an agent reaches for the CLI on its own in later sessions, add one line to its instructions (`AGENTS.md`, `CLAUDE.md`, Cursor rules):

```text
For OT Gateway configs, points lists and folders, use `npx ot-gateway` (or its MCP server, `ot-gateway mcp`); start with `npx ot-gateway --help`.
```
