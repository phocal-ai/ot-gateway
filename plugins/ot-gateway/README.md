# OT Gateway plugin for Claude Code

The ot-gateway MCP server of the release the plugin comes with (`npx -y ot-gateway@<version> mcp`, moved by each release) and three skills: `setup` follows the setup guide the server ships with, `setup-demo` runs that guide with a demo's answers given (this machine, the current folder, every BACnet device, the broker at `mqtt://localhost:1883`, kept running with the status page at http://localhost:8080), and `teardown-demo` stops that gateway and, after a yes, removes the files it wrote. It holds no steps of its own, so it never drifts from the CLI: the guide is `.claude/skills/setup/SKILL.md`, which the npm package carries.

```text
/plugin marketplace add phocal-ai/ot-gateway
/plugin install ot-gateway@ot-gateway
/ot-gateway:setup
/ot-gateway:setup-demo
/ot-gateway:teardown-demo
```

Other agents: [Set it up with any agent](../../docs/agents.md).
