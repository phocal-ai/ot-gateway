# OT Gateway plugin for Claude Code

The ot-gateway MCP server of the release the plugin comes with (`npx -y ot-gateway@<version> mcp`, moved by each release) and four skills: `setup` follows the setup guide the server ships with, `setup-demo` runs that guide with a demo's answers given (this machine, the current folder, every BACnet device, every Modbus device with a profile (the demo room of `ot-gateway simulate modbus` among them) and the BACnet/SC demo room of `ot-gateway simulate sc` when its hub answers, or only the protocol named, the broker at `mqtt://localhost:1883`, kept running with the status page at http://localhost:8080; run again with a protocol it lacks, it adds that one to the running demo), and `teardown-demo` stops that gateway and, after a yes, removes the files it wrote (it reads the record `setup-demo` leaves in the folder, `.ot-gateway-demo.json`). Every setup step is the guide's, `.claude/skills/setup/SKILL.md`, which the npm package carries, so they never drift from the CLI. Only demo-only steps live in the plugin: `setup-demo` finds the Modbus demo room and adds a protocol to a running demo, and `teardown-demo` cleans up from the record. `debug` is the one skill for a running site: a field-test session with the gateway in debug mode on this machine (`start` with `debug: true`), watched while you are on site (status, events, logs, `debug analyze`, Grafana when a Grafana tool is connected), your notes in the recording (`debug_note`), and at the end the gateway stopped, the findings sorted into site actions, gateway bugs and noise, and a shareable copy (`debug_export`) for the bugs.

```text
/plugin marketplace add phocal-ai/ot-gateway
/plugin install ot-gateway@ot-gateway
/ot-gateway:setup
/ot-gateway:setup-demo
/ot-gateway:setup-demo bacnet
/ot-gateway:setup-demo modbus
/ot-gateway:teardown-demo
/ot-gateway:debug
```

Other agents: [Set it up with any agent](../../docs/agents.md).
