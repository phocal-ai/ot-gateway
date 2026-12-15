# OT Gateway

**An open-source OT gateway for buildings and industrial sites, set up and debugged with your AI agent.**

OT Gateway gets the values you care about out of a site's meters and controllers and into your software. It runs as one container wherever Docker runs (a mini PC, an industrial PC, a server, a Raspberry Pi), reads protocols such as Modbus TCP and BACnet/IP, and forwards clean, named values with units as standard MQTT, without losing values when the connection drops. Debugging and telemetry are built in: a local status page, a health message and OpenTelemetry. [How it works](docs/how-it-works.md) explains it with one example building.

The docs are at [ot-gateway.vercel.app/docs](https://ot-gateway.vercel.app/docs). Start with [Getting started](docs/getting-started.md), then see [which devices and brokers it supports](docs/supported-devices.md), [how it is secured](docs/security.md) and the [FAQ](docs/faq.md).

It is built on [Effect](https://effect.website) 4 for TypeScript. Polling, retries, timeouts, resource cleanup and failures are explicit, typed and testable, not hidden in callbacks or flow graphs. OT Gateway is both a library you compose in code and a ready-to-run gateway you configure with one JSON file.

> OT is operational technology: the controllers, meters and field buses that run a building or a plant, as opposed to its IT. OT Gateway sits between the two, and it was called Plenum until v0.5.0 ([moving from Plenum](docs/operations.md#moving-from-plenum)).

> [!NOTE]
> OT Gateway is early. The core pipeline, config schema, Modbus TCP and BACnet/IP reads, MQTT 5 publishing (3.1.1 for older brokers), BACnet change-of-value subscriptions, health topics, store-and-forward, guarded writes, the `ot-gateway` CLI and its MCP server work. See the [roadmap](#roadmap) and the [changelog](CHANGELOG.md).

## Why

Getting data out of a building or a plant is harder than it should be. Field devices speak Modbus and BACnet; modern platforms expect MQTT and structured data. The glue in between is usually a flow editor that hides failures, a closed vendor box, an industrial controller that costs thousands per site and a specialist per change, or a script nobody wants to touch after the first network drop.

OT Gateway treats field reality as normal: devices time out, brokers go offline, register maps are inconsistent. Each of those is a typed error the gateway handles on purpose, so it can run unattended for months and tell you exactly what went wrong when something does.

## Features

- **Effect-native.** Built on the Effect 4 ecosystem. The Modbus, BACnet/IP and MQTT (5 and 3.1.1) stacks are implemented in-house on Effect, with no third-party protocol libraries.
- **One JSON config**, validated with Effect Schema at startup. It can live in a file or a database and be edited by a web app.
- **Clean topics.** Values go to `v1/site/building/device/point`, and metadata is retained on `.../point/$meta`.
- **Normalization.** Scaling and units (QUDT) are set per point.
- **Read and send on their own schedules.** Poll every 10 seconds and send each read, the latest once a minute, clock-aligned 15-minute aggregates (min, max, time-weighted average), or only changes beyond a deadband: per device or per point.
- **Semantic tagging.** Each point can carry an optional Brick class and Haystack tags.
- **Unattended by default.** Retries with jittered backoff, supervised fibers, store-and-forward in SQLite.
- **Your whole fleet from the broker.** Every gateway keeps its health and its points' metadata retained on MQTT, so `ot-gateway gateways list`, or an AI agent through MCP, shows every gateway, failing device and point from any machine that reaches the broker: no database, no server ([docs/fleet.md](docs/fleet.md)).
- **Safe writes.** Writing is opt-in per point, range-checked, live-only and logged: a command is written once or not at all, never replayed.
- **One CLI for people and agents.** `ot-gateway` sets up a folder, finds devices, reads them once, runs the gateway under Docker Compose and tells you what is wrong and what to run next. Every command answers in `--json`, and `ot-gateway mcp` offers them as MCP tools to any agent.
- **Testable without hardware.** Every driver gets a simulator, and CI runs end to end.

## Quick start

Three steps, each a little closer to your own building.

### 1. See it work

One minute, no devices needed. With [Docker Desktop](https://www.docker.com/products/docker-desktop/) (or any Docker):

```bash
docker run --rm -it -p 127.0.0.1:8080:8080 ghcr.io/phocal-ai/ot-gateway demo
```

Or from a checkout, with Node.js 24 or newer (the version in `.nvmrc`) and pnpm 10 (`sudo npm install -g pnpm@10` on Node 25 or later, which no longer include corepack):

```bash
git clone https://github.com/phocal-ai/ot-gateway
cd ot-gateway
pnpm install
pnpm demo
```

The demo is a small site on your computer: a simulated energy meter (Modbus), a heat pump (BACnet) and a PV inverter, the gateway reading them, and a test MQTT broker receiving what it sends. Nothing leaves your machine. The terminal prints every message the broker receives:

```text
[retained] v1/demo-site/building-a/heat-pump/flow-temp/$meta {"name":"Heat pump flow temperature","unit":"unit:DEG_C",...}
v1/demo-site/building-a/heat-pump/flow-temp {"value":35.44,"ts":1793631666939,"unit":"unit:DEG_C"}
v1/demo-site/building-a/energy-meter/breaker-tripped {"value":true,"ts":1793631666942}
v1/demo-site/building-a/heat-pump/compressor-running {"value":true,"ts":1793638119839}
v1/demo-site/building-a/pv-inverter/ac-power {"value":2.88,"min":1.649,"max":4,"avg":2.88,"last":1.649,"count":6,"from":1793631660000,"to":1793631720000,"ts":1793631720000,"unit":"unit:KiloW"}
v1/demo-site/building-a/energy-meter/energy {"value":49646,"ts":1793631720005,"unit":"unit:KiloW-HR"}
```

Every device is read every 10 seconds, on the clock (:00, :10, :20…). States (the breaker, the compressor) are sent when they change. Measurements are sent on every full minute, the way a building's are usually sent: power and temperatures as that minute's average, minimum and maximum, and the energy counters as their reading at that minute, read only then ([publish](docs/configuration.md#publish)). `discover` drafts real devices the same way.

### 2. Look around

Open the status page at <http://localhost:8080>. It has five tabs, each answering one question:

```mermaid
%% site: status-page-tabs
flowchart LR
  status["<b>Status</b><br/>Is everything working?<br/>alarms, broker, devices, what broke lately"]
  points["<b>Points</b><br/>What is this value now?<br/>every point live, with its history"]
  messages["<b>Messages</b><br/>What reaches the broker?<br/>the latest message on each topic"]
  logs["<b>Logs</b><br/>What did the gateway say?<br/>warnings and errors, searchable, to copy"]
  settings["<b>Settings</b><br/>What do I want to change?<br/>add, find or upload devices, test, save"]
```

Three things worth knowing:

- **Click anything for its details.** A device or a point opens in a side panel; ↑ and ↓ step to the next one.
- **Links keep the view.** The open device, and the Points search with the open point, stay in the URL.
- **Save applies at once.** Settings writes the config file, keeps the previous one as `.bak` and applies devices, broker and site without a restart.

Every tab, card and panel in detail, and the same data as JSON for scripts: [the status page](docs/operations.md#status-page) in operations.

To watch the data arrive on a real broker, `pnpm demo --public` (or `demo --public` in the `docker run` line) publishes the same simulated data to a public test broker: the first of broker.hivemq.com, broker.emqx.io and test.mosquitto.org that answers, under a site id of its own such as `demo-3e15e2`. It prints the `mosquitto_sub` command and the MQTT Explorer settings to watch it with. Anyone can read a public broker, so the gateway refuses one for any device that is not simulated on this machine.

### 3. Your own building

You know which values you want, from which devices, and how often. `ot-gateway init` sets up the project in a few questions, and `ot-gateway discover` finds BACnet devices on its own and saves the points you pick: [Your first building](docs/first-building.md) walks through it, from a points list to values on your broker. Or let a coding agent do it: [Set it up with AI](#set-it-up-with-ai).

The `ot-gateway` command (`npx ot-gateway …` or `pnpm dlx ot-gateway …` with Node.js and nothing installed, `ot-gateway …` after `npm i -g ot-gateway` or `pnpm add -g ot-gateway`, `pnpm ot-gateway …` in a checkout, which also loads secrets from `ot-gateway.env`; `node apps/gateway/src/main.ts …` anywhere):

| Command                                           | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ot-gateway demo`                                 | the demo above                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ot-gateway init [folder]`                        | ask for the broker and the site (devices come next, with `discover`); or take it all as flags with `--yes`. Writes `config/ot-gateway.json` (outbox and history next to it; `--no-history` leaves the history out, `--status-port` moves the status page off 8080) and `config/ot-gateway.env`, and on Linux `compose.yaml` above them, in the folder (asked first, `.` for this one); `--dry-run` only shows them. A bare `ot-gateway` in a terminal with no config here starts it                                                                                                                                                                                                |
| `ot-gateway run [config]`                         | run the gateway with that config: in a terminal an overview (broker, devices, status page) and then each change that matters; elsewhere, or with `--verbose`, its log                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ot-gateway check [config]`                       | validate a config without connecting to anything, listing every mistake with its path (`--json` for agents: `issues: [{path, message}]`, and `next`, the commands to run after it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ot-gateway doctor [config]`                      | every check in order, one line each with what to run next: the config, the broker (a round trip), the running gateway, with BACnet devices whether this machine's networks reach them, each device (from the gateway, or asked once, read-only, when it does not run), the BACnet/IP port, the disk and the clock; exit code 1 when one fails (`--json` for agents: `findings: [{check, status, code, hint, next}]`). `doctor network`: this machine's networks (a link-local one is a direct cable, a VPN carries no broadcast) and how many BACnet devices answer on each, no config needed                                                                                      |
| `ot-gateway up [config]`                          | start the gateway of the config's folder with Docker Compose and wait until every point has a value: checks the config, writes `compose.yaml` when there is none, `docker compose up -d`; exit code 1 with `code`, `hint` and `next` when values do not flow (`down` stops it, `restart` recreates it, `--json` for agents)                                                                                                                                                                                                                                                                                                                                                        |
| `ot-gateway start [config]`                       | start the gateway of the config's folder in the background on this machine and wait until every point has a value: the way on macOS, where Docker Desktop reaches no device on the LAN; `stop` stops it. It runs until `stop`, a crash or a reboot (`--json` for agents)                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ot-gateway upgrade [config]`                     | move the folder's gateway to the newest release (or `--to <tag>`): pull it, check the config with it, write its tag into `compose.yaml`, wait until the points that had a value have one again, and go back to the old release when they do not; `--check` only says whether one is out                                                                                                                                                                                                                                                                                                                                                                                            |
| `ot-gateway discover [config]`                    | in a terminal: choose BACnet/IP or a Modbus TCP scan, pick the points, see the diff and save them into the config. Without one (or with `--json`): the BACnet devices found by a Who-Is to every network of the machine (`--interface <name>` for one), no address needed, as an overview (`found`: name, instance, address, the network it answered on, point count) and a draft of their config (no config needed), and `moved`: devices of the config that answer at another address now, with the `config set` command that updates each; `--save all` or `--save <id>,<id>` saves the chosen ones without asking, or write them as a points list with `--points-list` (below) |
| `ot-gateway discover modbus <range>`              | find Modbus TCP devices and their unit ids on a range (`192.168.1.0/24`, `192.168.1.10-40`, an address), read-only (one register read per unit) and rate-limited (`--rate`, 20 requests a second), and draft their points list rows with `--points-list` (`--unit-ids 1-247` behind a Modbus gateway, `--port`, `--append`, `--json`); a unit whose model has a profile is recognized by what it says it is (Read Device Identification) and `--save all` saves it into the config as `discover --save` does for BACnet, `--profile <id or file.json>` gives the others a register map, and with no range it scans this machine's networks                                         |
| `ot-gateway import <csv> [config]`                | add the devices of a points list to a config that exists ([the columns](docs/first-building.md#3-add-your-modbus-points)); `--dry-run` only checks it, on its own when no config is named or here                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ot-gateway points schema\|template`              | the points list's columns (short in a terminal, `--all` in full; `--json` for agents, `--brief --json` in short, `--json-schema` for its JSON form), or a list to fill in (`template --protocol modbus` or `bacnet`: only its columns); `points from-ede` turns a BACnet EDE file into one                                                                                                                                                                                                                                                                                                                                                                                         |
| `ot-gateway points export [config]`               | the config's devices as a points list again (`--format json`), so the list follows edits made in the config or on the status page; what a list cannot carry (writable points, semantics, a register's bit) is named. `--protocol bacnet\|modbus`, `--columns all` (topic, writable, limits too) or `common` (every protocol, shared columns only), `--output ~/Downloads/points.csv`                                                                                                                                                                                                                                                                                               |
| `ot-gateway devices export [config]`              | the config's devices, one row each (protocol, address, poll interval, points, how many writable, their topics), and `topics export` its topic map: each MQTT topic with its point, unit, value type, writable and publish mode. CSV or `--format json`, `--output`, no values ([docs/operations.md](docs/operations.md))                                                                                                                                                                                                                                                                                                                                                           |
| `ot-gateway points allow-commands <device/point>` | let one point take commands: `writable` and, for a number, `--min` and `--max` into the config, checked first (`points read-only` undoes it; `--dry-run`, `--json`). One point per call, on purpose: [Commands](#commands)                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ot-gateway profiles list\|show`                  | the device profiles: one model's register map each, shipped with every release, which a points list names in its `profile` column and `discover modbus` recognizes a device by (`--json` for agents)                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ot-gateway read [pt] [config]`                   | read every point of the config (or `<device>`, `<device>/<point>`, comma-separated) once through the gateway's drivers and exit, without a running gateway or broker: in a terminal how many were read and what failed (`--all` or a `<device>`: a line per point, its value and unit), a pipe every line; exit code 1 when one failed (`--json`, `--timeout`; `--publish` also sends the values to the broker once)                                                                                                                                                                                                                                                               |
| `ot-gateway probe <host> <register>`              | read Modbus registers once, read-only, and show every type and byte order they read as, the likeliest marked, with a points list row to copy (`--table`, `--unit-id`, `--count 4` for 64-bit types, `--json`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ot-gateway simulate bacnet`                      | a simulated BACnet/IP device on this machine's network (a room: temperature, writable setpoint, heating), to discover, read and write from another machine: [Try BACnet with two machines](docs/try-bacnet.md) (`--port`, `--instance`; `--read-property-only`: an older device, no ReadPropertyMultiple or COV)                                                                                                                                                                                                                                                                                                                                                                   |
| `ot-gateway simulate modbus`                      | the same room as a simulated Modbus TCP device (fixed registers, unit 1 on TCP 502), to find, read and write from another machine; `--points-list <ip[:port]> --output points.csv` writes its points list for `import`: [Try Modbus with two machines](docs/try-modbus.md) (`--port`, `--unit-id`, `--listen`)                                                                                                                                                                                                                                                                                                                                                                     |
| `ot-gateway watch [config]`                       | print every message under the config's site and building as it reaches the broker, until Ctrl-C or for `--seconds N` (which fails when the broker cannot be reached); marks retained ones left by another gateway or an older config. `--until-values` stops once every point sent a value and fails naming the ones that did not; `--check` prints only messages off the MQTT contract                                                                                                                                                                                                                                                                                            |
| `ot-gateway contract [message]`                   | the MQTT contract: every topic the gateway publishes or listens on and each message's fields, no config needed (`--json` for agents with the JSON Schemas, `contract value --json` for one); `watch --check` checks what arrives against it                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ot-gateway broker [config]`                      | connect to the config's broker: the MQTT it speaks (5 or 3.1.1), what it allows, and a message there and back, failing (exit code 1) when it does not come back (`--json` for agents)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ot-gateway publish <topic> [msg]`                | send one message as the gateway's user; `--retain` with no message clears what the broker keeps on a topic (`--config`, `--qos 0\|1`, `--json`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ot-gateway config get\|set\|unset\|remove\|undo` | read and change the config key by key, without editing JSON: `config set mqtt.url mqtts://broker:8883`, `config set devices.heat-pump.pollIntervalMs 10000` (devices and points by id), `config remove heat-pump/return-temp`, `config undo` for the previous file. Checked with the gateway's schema before it is written; `--dry-run`, `--json`. It never makes a point writable: [Commands](#commands)                                                                                                                                                                                                                                                                          |
| `ot-gateway secret set\|list`                     | put the broker password (`secret set broker-password`), the status page's password (`secret set page-password`) or its edit token (`secret set edit-token --generate`) into `ot-gateway.env`: asked without echo in a terminal, read from stdin in a script, never an argument, never printed. `secret list` says which the config needs and which are set, by name only                                                                                                                                                                                                                                                                                                           |
| `ot-gateway diff [config]`                        | what a config change does on the broker before it is applied, against the running gateway or `--against` an older file: topics new, silent and moved (renames), points that take commands now, `$meta` that changes, and the retained messages left behind with the command that clears each                                                                                                                                                                                                                                                                                                                                                                                       |
| `ot-gateway write <dev/pt> <value>`               | write a point through the gateway as a consumer would: a guarded command on its `$set` topic, then its result; exit code 1 with a `code` (the guard's or the driver's reason, or `no-result`) and a `hint` when not written (`--timeout`, `--json`)                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ot-gateway gateways list`                        | every gateway the broker keeps health of, from any machine and without a config (`--broker <url>`, or the config's broker): online or offline, its devices by status; `gateways status <v1/site/building/id>` one gateway device by device (exit 1 when it is offline or a device fails), `gateways points <gateway>` its points from their retained `$meta`, `gateways export` the list as CSV                                                                                                                                                                                                                                                                                    |
| `ot-gateway status [config]`                      | the running gateway of the config (the folder's `config/ot-gateway.json` or `--config`, at its status block's address; `--url` asks elsewhere), named first: broker, buffer and devices, a line each, how often read, since when, why one fails and what to check first; exit code 1 when a device fails or is late, the broker is lost or refuses (not while starting), or another gateway than the config's answers (`--json` adds `hints` per failing device)                                                                                                                                                                                                                   |
| `ot-gateway events [config]`                      | what changed lately, one line each: the gateway started, a device failing (and why, with what to check and a shared cause when several, or several and the broker on their host, failed together) or ok again, the broker lost or back, the buffer drained, alarms raised or cleared (`--since 10m\|2h\|all`, `--follow` for new ones as they come, `--json`)                                                                                                                                                                                                                                                                                                                      |
| `ot-gateway messages [pt] [config]`               | how many messages went out per topic since the gateway started (or in the last `--since 10m`, up to an hour) and reached the broker, with the last one and a total (`[device/point]` to pick, `--json`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ot-gateway logs [config]`                        | the running gateway's recent log lines from memory, without `docker logs`: the warnings and errors behind `status` and `events` in detail, secrets redacted (`--level warn`, `--since 10m\|all`, `--follow`, `--json`)                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ot-gateway history <device/point>`               | what a point did lately, from the gateway's history: per bucket in local time the average with its unit, minimum, maximum and reads (on or off for a switch, and when it switched), and the gaps (`--since 10m`, `--buckets N`, a device alone for all its points, `--json`)                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ot-gateway explain [code]`                       | what a code means (any `code` a command prints, a `doctor` finding, a device's `reason`, a command's result), what to do and the command to run next; with no code, every code (`--json`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ot-gateway support [config]`                     | one file for an issue report: versions and host, the config, which settings variables are set, and the running gateway's status, last day's events and log lines, secrets redacted (`--output -` prints it, `--json`)                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ot-gateway report draft`, `report send <draft>`  | a bug in ot-gateway itself as a public issue, written up by the agent that hit it: `draft` writes the text to a file with site, device and point names, addresses and secrets replaced by placeholders, and says which issues report the same already; `send` files it once you have read it (`--yes`, with the GitHub CLI signed in), or prints a link to the issue form filled in. Nothing is sent without `--yes` ([operations](docs/operations.md#report-a-bug))                                                                                                                                                                                                               |
| `ot-gateway mcp`                                  | these commands as MCP tools over stdio, for an agent that does not run a shell: each tool's result is the command's `--json`, and the setup guide as a prompt ([As MCP tools](docs/headless.md#as-mcp-tools)); `guide setup` prints the guide                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ot-gateway --help`                               | every command and flag; `--log-level debug` works with all of them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

For scripts and AI agents ([Headless setup](docs/headless.md) walks the whole path, with each command's JSON and what to do when one fails): nothing asks without a terminal (a pipe gets every row a terminal sums up; `--all` shows them there too), `OT_GATEWAY_JSON=1` adds `--json` to every command that takes it, and `--json` (on every command but `demo`, `run` and `simulate`) prints the result as JSON on stdout, a failure too (`{"ok": false, "error": …}`, exit code 1); logs go to stderr. A points list can be CSV or the same columns as JSON (`[{"device": …, "point": …}]`, its JSON Schema from `points schema --json-schema`). A points list with mistakes (`import`, `init --points`) names all of them at once, each in `issues` with its `line`, `column` and `value`, and a unit that looks like a typo gets a `suggestion`. Without a terminal, `init` asks nothing and needs its answers as flags (the folder, `--site`, `--broker`, `--points` or `--devices`) or `--yes` for the defaults; without them it writes nothing and exits with 2, naming the flags in `missing`. Each time in it is Unix ms with the local time next to it (`"atLocal": "2026-11-24T14:21:03.109+01:00"`, the zone in `timeZone`). Without `--json`, a command that fails says why in one line on stderr, `error: …`, and exits with 1 (2 for a usage mistake). A mistyped command gets the one you probably meant.

### Working on the gateway

To work on the gateway itself, run the bench and the gateway as two processes instead: `pnpm bench` in one terminal (the broker and the simulated devices, printing every message) and `pnpm gateway` in another (the gateway with `examples/gateway.json`, after building the status page; Turborepo replays that build from its cache unless the page changed). Point `mqtt.url` at your own broker to publish there instead; the gateway keeps polling while the broker is down and reconnects on its own. Stop the bench for a few seconds and start it again: the values read in between arrive from the buffer. `pnpm check` runs the format check, lint, typecheck and every test (about 30 s).

OT Gateway runs TypeScript directly on Node's built-in type stripping, so there is no build step during development.

## Set it up with AI

The fastest way to your own building is to let an AI agent do it, any agent. The `ot-gateway` command carries what it needs: an MCP server with every command as a tool, and the setup guide, the steps from nothing to values on your broker. Install the server for your agent ([Claude Code, Cursor, VS Code, Codex, Gemini CLI and others](docs/agents.md)), for example:

```text
/plugin marketplace add phocal-ai/ot-gateway
/plugin install ot-gateway@ot-gateway
```

in Claude Code, or `codex mcp add ot-gateway -- npx -y ot-gateway mcp`. Then tell it what you want and what you know:

```text
Set up OT Gateway for my site with the ot-gateway MCP server: follow its setup guide.
My devices: BACnet/IP on this network. Broker: mqtts://broker.example:8883, user gateway.
```

An agent without MCP that can run commands and read the web follows the same guide from its address: `Set up OT Gateway for my site: follow https://ot-gateway.vercel.app/docs/setup-guide.md`, and your site on the next line.

To try it for a demo or a first use case, with BACnet devices on the network and a broker on the same machine:

```text
Set up OT Gateway on this machine: follow https://ot-gateway.vercel.app/docs/setup-guide.md. Discover all BACnet devices and points, publish them to mqtt://localhost:1883, and verify every point sends a value.
```

With the Claude Code plugin, `/ot-gateway:setup-demo` runs this prompt in the current folder and keeps the gateway running with its status page at http://localhost:8080 (with every BACnet device and every Modbus device with a profile, the demo room of `ot-gateway simulate modbus` among them; `/ot-gateway:setup-demo bacnet` or `/ot-gateway:setup-demo modbus` takes only that one, and the other later adds it to the running demo), and `/ot-gateway:teardown-demo` stops it and removes the files it wrote; both prompts are in [plugins/ot-gateway/skills](plugins/ot-gateway/skills).

The guide checks Node, shows the demo, asks about your devices and broker in one round, writes the gateway's folder with `ot-gateway init`, turns BACnet discovery, an EDE file, your points list or Modbus datasheets into the standard points list, and checks it with the CLI. Then it runs the gateway until values flow and, on request, starts it for good. It never makes a point writable unless you ask, and keeps the broker password out of the config and out of the chat. In a checkout of this repository, Claude Code has it as `/setup`.

To have your agent reach for the CLI on its own, add one line to its instructions (`AGENTS.md`, `CLAUDE.md`):

```text
For OT Gateway configs, points lists and folders, use `npx ot-gateway`; start with `npx ot-gateway --help`.
```

## Running it for real

Once values flow, the gateway belongs on a machine that stays on in the building: any Linux machine with Docker (a mini PC, an industrial PC, a NAS, a server, a VM) or a Raspberry Pi. [docs/operations.md](docs/operations.md) covers installing, upgrading, the outbox, logs and the status page in full; [docs/raspberry-pi-install.md](docs/raspberry-pi-install.md) takes a Raspberry Pi from a blank SD card to a running gateway; [docs/troubleshooting.md](docs/troubleshooting.md) goes from symptom to cause.

The recommended way is the container, with Docker Compose: one image (`ghcr.io/phocal-ai/ot-gateway`, amd64 and arm64, published for releases) for an industrial PC as much as for a Raspberry Pi on the 64-bit OS.

```bash
curl -fsSLO --retry 4 --retry-all-errors --retry-delay 2 https://raw.githubusercontent.com/phocal-ai/ot-gateway/main/packaging/compose.yaml
docker compose up -d
```

Run both in a folder with your config in `config/ot-gateway.json` (and `config/ot-gateway.env` for secrets, if the config names any). `ot-gateway up` in that folder does the same, writes `compose.yaml` when it is missing, and returns once every point has a value, or says why not. No `sudo` and no folders to make: the outbox and the history go to a Docker volume, and relative paths in the config land in it. [`packaging/compose.yaml`](packaging/compose.yaml) pins a release tag (`ot-gateway upgrade` moves it to the newest release and back again when values stop, or write another into it and `docker compose up -d`, [docs/operations.md](docs/operations.md#upgrade)), uses host networking so BACnet discovery hears broadcast I-Ams, restarts on failure, caps Docker's log files and mounts only `config/` so the status page can save the config while the gateway can never change `compose.yaml`; it runs read-only, with no Linux capabilities. The image includes the status page. An install from v0.7.0 or earlier, with the config in `/etc/ot-gateway`, moves over as [docs/operations.md](docs/operations.md#from-the-etcot-gateway-layout-v070-and-earlier) shows; one whose `compose.yaml` mounts `ot-gateway.json` alone (v0.12.0 and earlier) runs on read-only until the folder is mounted ([docs/operations.md](docs/operations.md#from-a-composeyaml-that-mounts-the-config-file-v0120-and-earlier)).

On a machine without Docker, with systemd and Node.js 22.18 or newer, from a checkout owned by you or root (the script refuses one that others can write to):

```bash
sudo packaging/install.sh path/to/gateway.json
```

It installs the gateway to `/opt/ot-gateway` with its production dependencies, creates the `ot-gateway` user, validates the config into `/etc/ot-gateway/gateway.json` (with the outbox in `/var/lib/ot-gateway`), and starts the `ot-gateway` service, which restarts on failure and is held to 512 MB. Run it again to upgrade. Logs: `journalctl -u ot-gateway -f`. Secrets (`passwordEnv`) and `OTEL_*` variables go in `/etc/ot-gateway/gateway.env`. Build the status page first (`pnpm --filter @ot-gateway/web build`, on any machine) and the script installs it too.

Either way, the gateway watches the machine it runs on (memory, event-loop lag, temperature, Raspberry Pi under-voltage and throttling, though only under-voltage on Raspberry Pi kernel 6.12 and later, disk, clock steps) and reports it on the status page, in the health message and in telemetry. [docs/raspberry-pi-testing.md](docs/raspberry-pi-testing.md) is how to test it on a Pi before it goes into a building.

Once there are several, see them all from your laptop: every gateway keeps its health and its points' metadata retained on the broker, so one command reads the whole fleet back, with no database or server, and an agent does the same through `ot-gateway mcp` ([docs/fleet.md](docs/fleet.md)):

```bash
export OT_GATEWAY_BROKER_URL=mqtts://broker.example:8883 OT_GATEWAY_BROKER_PASSWORD=…   # the password goes to that broker only
npx ot-gateway gateways list --broker mqtts://broker.example:8883 --username viewer
```

The status page listens on `127.0.0.1` only, by default, and then answers only requests addressed to a loopback name, so a web page cannot reach it through DNS rebinding. From another machine, use an SSH tunnel (`ssh -L 8080:127.0.0.1:8080 pi@gateway`), or, to open it from a phone, set `status.bindAddress` to `0.0.0.0` and a page password (`ot-gateway secret set page-password`): another machine must sign in with it, and without one the page is closed to the network. Give it a certificate with `status.tls` and the network gets it over HTTPS on port 8443, plain HTTP then staying on `127.0.0.1`; without one it is plain HTTP, so use it only on a network you trust. Its Settings tab saves nothing from there unless `OT_GATEWAY_EDIT_TOKEN` is set in `ot-gateway.env` (then the page asks for it). Every save must come from the page itself: same origin and an `X-OT-Gateway` header.

## Configuration

A gateway is described by one JSON document; [docs/configuration.md](docs/configuration.md) lists every key with its default.

```json
{
  "site": "site-1",
  "building": "building-a",
  "id": "main",
  "mqtt": { "url": "mqtts://broker.local:8883", "passwordEnv": "OT_GATEWAY_MQTT_PASSWORD" },
  "buffer": { "path": "/var/lib/ot-gateway/buffer.sqlite" },
  "history": { "path": "/var/lib/ot-gateway/history.sqlite" },
  "devices": [
    {
      "protocol": "modbus-tcp",
      "id": "energy-meter",
      "host": "192.168.1.50",
      "pollIntervalMs": 5000,
      "publish": { "mode": "aggregate", "intervalMs": 900000 },
      "points": [
        {
          "id": "active-power",
          "name": "Energy meter active power",
          "unit": "unit:KiloW",
          "table": "holding",
          "address": 100,
          "dataType": "float32",
          "semantics": { "brick": "Active_Power_Sensor", "haystack": ["elec", "power", "active", "sensor"] }
        }
      ]
    },
    {
      "protocol": "bacnet-ip",
      "id": "heat-pump",
      "deviceInstance": 2001,
      "points": [
        {
          "id": "flow-temp",
          "name": "Heat pump flow temperature",
          "objectType": "analog-input",
          "instance": 1,
          "deadband": 0.2
        }
      ]
    }
  ],
  "bacnet": { "broadcastAddress": "192.168.1.255" }
}
```

`publish` decides what goes out, apart from how often the device is read. Without it, every read is sent. `{ "mode": "sample", "intervalMs": 60000 }` sends the latest value once a minute; `{ "mode": "aggregate", "intervalMs": 900000 }` sends minimum, maximum, time-weighted average, last value and count for each 15 minutes, in windows aligned to the clock; `{ "mode": "change", "deadband": 0.2, "maxSilenceMs": 3600000 }` sends when the value moves at least 0.2 and at least hourly. A point's own `publish` or `deadband` (short for change mode) overrides its device's. Above, the meter sends 15-minute aggregates and the heat pump's flow temperature its changes. See [publish](docs/configuration.md#publish), with what each mode costs in traffic and buffer.

With `history`, every read is kept on the gateway, each one for a day and per minute for `retentionDays` (7), for the status page's charts and `GET /api/history`. See [history](docs/configuration.md#history).

With `buffer`, values read while the broker is unreachable are kept in that SQLite file (up to `maxRows`, default 1,000,000, oldest dropped first) and delivered in order once it is back, also after a gateway restart. Without it, they are lost. See [`@ot-gateway/buffer`](packages/buffer).

A Modbus point's `dataType` is `int16`, `uint16`, `int32`, `uint32`, `float32`, `int64`, `uint64`, `float64` or `bool`; 32-bit values take two registers and 64-bit ones four. Modbus fixes the byte order only within a register, so devices differ in how they spread a wider value: `byteOrder` is `ABCD` (high word first, the default), `CDAB` (low word first, common on meters), `BADC` (bytes swapped in each register) or `DCBA` (little-endian). A float32 that reads as something like `1.4e-41` where `21.5` belongs means the byte order is wrong. A float32 is published as the shortest decimal that is the same float (`6.73`, not `6.730000019073486`). A 64-bit integer is exact up to 2^53. A point with `bit` (0–15) is one flag of a status register, `true` or `false`. Several devices behind one Modbus TCP gateway (RS-485 meters, say) are one device each with the gateway's `host` and `port` and their own `unitId`; they share one connection. For awkward devices, a Modbus device takes `requestGapMs` (a pause between requests, for gateways and serial bridges that drop requests sent back to back) and `maxRegistersPerRead` / `maxBitsPerRead` (shorter reads).

BACnet devices are found by `deviceInstance` with Who-Is, or reached directly at `address` (`ip` or `ip:port`). A point reads `present-value` of its object unless it names another `property`. With `cov` (default `true`) the gateway subscribes to change-of-value notifications for present values, except points that publish on a timer (once a minute, say: those are read every `pollIntervalMs`), and polls only what they do not cover: those points arrive when the device notifies a change, which can be more often than `pollIntervalMs`, and `check` says which they are ([configuration.md](docs/configuration.md#bacnetip-devices) has how to limit the rate). Every BACnet device shares one UDP socket, set in the optional `bacnet` block: `bindAddress` (default `0.0.0.0`; on Linux, binding one address stops broadcasts from arriving), `port` (47808; devices broadcast I-Am there), `broadcastAddress` (`255.255.255.255`, port 47808 unless given; set your subnet's, since the default leaves through one interface only; `discover` asks every network, and the default, with the default), `requestTimeoutMs` (3000), `retries` (2), `covLifetimeSeconds` (300, the lifetime requested for change-of-value subscriptions, renewed at half of it) and `bbmdAddress` (`ip` or `ip:port` of the subnet's BBMD; only it may forward answers to the gateway, and without it only the device itself may). See [`@ot-gateway/bacnet`](packages/bacnet).

With `status`, the gateway serves its local status page and `GET /api/status` on `bindAddress` (default `127.0.0.1`) and `port` (default `8080`). `webRoot` points at another build of the page; by default it is `apps/web/out`. The page sends no commands by itself. For a point that takes commands, its panel on the Points tab can send one value after a confirmation, as a test: it goes through the command guard like a command from MQTT, and needs what editing needs (this machine, or the edit token). It can edit the gateway, broker, buffer, history and device settings, undo the last change to the config, and test a device or the broker with settings not saved yet (see above). If the port is taken, the gateway logs it and runs on without the page. Leave `status` out to serve nothing.

Every device has an optional `cycleTimeoutMs`: how long one polling cycle (the read with its retries, and publishing the values) may take before it is abandoned as hung, counted as `timed_out` and reported as `cycle-timeout` in the health topic. It defaults to twice `pollIntervalMs` and at least `pollIntervalMs` plus 30 seconds; raise it for a slow device with many points.

IDs must be lowercase slugs of at most 64 characters, so they are always valid MQTT topic segments. Device ids are unique within the gateway and point ids within their device, since each names a topic. The config is checked strictly: a key the schema does not know (a typo such as `intervall`) fails the start with its path instead of being ignored, every device needs at least one point, `host` and the broker `url` must not be empty, a `deadband` cannot be negative, a publish interval must divide a day and be no shorter than the device's poll interval, and a scaling `factor` cannot be 0. A JSON syntax error reports its position. Defaults such as gateway ID `main`, port 502, unit ID 1 and a 5-second poll interval are applied when the config is decoded. See [`examples/gateway.json`](examples/gateway.json) and [`packages/core/src/Config.ts`](packages/core/src/Config.ts) for the full schema.

More examples in [`examples/`](examples/):

- [`gateway.json`](examples/gateway.json): the demo, an energy meter, a PV inverter and a heat pump.
- [`building.json`](examples/building.json): a building on BACnet/IP, with a heating plant, ventilation and a meeting room.
- [`industrial.json`](examples/industrial.json): a hall on Modbus TCP, with an air compressor, a water tank and a machine's meter, publishing under a topic prefix of its own (`factory/plant-1/hall-a/…`).
- [`points.csv`](examples/points.csv) and [`building.ede.csv`](examples/building.ede.csv): a points list and a BACnet EDE file to import.

## Topics

Every topic starts with the gateway's topic prefix, `v1/{site}/{building}` unless the config's `topicPrefix` names another (`acme/ot/{site}`, [Topic prefix](docs/configuration.md#topic-prefix)); everything after it keeps the shape below.

| Topic                                       | Retained | Payload                                                                                                                                                                                                                                                                                           |
| ------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v1/site/building/device/point`             | no       | `{"value":21.5,"ts":1793631666939,"unit":"unit:DEG_C"}`, when the point's publish mode says; `quality` (`["fault"]`) when a BACnet device says the value is not to be trusted, `text` with a multi-state point's state by name; aggregates add `min`, `max`, `avg`, `last`, `count`, `from`, `to` |
| `v1/site/building/device/point/$meta`       | yes      | name, unit, writability, publish mode, `"cov": true` for a BACnet point asked for by change of value, Brick/Haystack semantics, `alarmWhen` (`on` or `off`) for an alarm point, and `gateway`: the id of the gateway that published it                                                            |
| `v1/site/building/$gateway/<id>/health`     | yes      | `online` with per-device status, or `offline` (see below)                                                                                                                                                                                                                                         |
| `v1/site/building/device/point/$set`        | never    | a command to the gateway: `{"value":21.5}` (see Commands)                                                                                                                                                                                                                                         |
| `v1/site/building/device/point/$set/result` | no       | the command's result, with the command's correlation data                                                                                                                                                                                                                                         |

The health topic says `{"status":"online","contract":"2.0","prefix":"v1/site/building","since":…,"ts":…,"devices":{…}}` (`contract` is the [MQTT contract](docs/mqtt-contract.md) version the gateway speaks) on every connect, every `healthIntervalMs` (default 60 s) and within a second of a device changing status (changes in that second go out as one message, so a flapping device cannot flood the broker), with each device `starting`, `ok` or `failing` (plus `lastSuccess`, `failingSince` and the failure `reason`: the driver's `timeout`, `connection`, `protocol`, …, `cycle-timeout` when a polling cycle hung past its deadline, or `crashed` when the device's pipeline hit a bug and is being restarted). The gateway registers `{"status":"offline","reason":"connection-lost"}` as its MQTT last will, so the broker announces a crash or a lost network on its own, and publishes `"reason":"shutdown"` itself when it stops cleanly. After a reconnect the gateway publishes its retained messages again, so a broker that restarted without persistence gets them back. A point renamed or removed from the config would leave its retained `$meta` behind, describing a point that no longer exists: on every connect the gateway reads the retained `$meta` of its own devices and clears those of points it no longer has, but only the ones it published itself (their `gateway` is its `id`). Other gateways' devices in the same building are never touched, nor their metadata under a device id two gateways happen to share, nor `$meta` without a `gateway` (published before that field existed), nor the metadata of a device removed from the config: clear that with `mosquitto_pub -r -n -t 'v1/site/building/device/point/$meta'`. The gateway also reads the health of the other gateways in its building: when one that is online runs a device of the same id, or has its own `id`, both publish into the same topics, and the gateway says so with a warning and a `gateway-conflict` event (the status page's Events card, `ot-gateway events`).

## Commands

A point takes commands only after you allow it, one point at a time:

```bash
ot-gateway points allow-commands heat-pump/setpoint --min=15 --max=25   # a number: the lowest and highest value a command may set
ot-gateway points allow-commands plant/pump-enable                      # a switch: on or off
ot-gateway points read-only heat-pump/setpoint                          # no more commands
ot-gateway restart                                                      # the running gateway reads the config again
```

It writes `"writable": true` and the `limits` into `ot-gateway.json` (the previous file is kept as `.bak`) after checking the result, and sends nothing to the device. "Allow commands…" on the status page and editing the file do the same. An AI agent can run it too, through the CLI or the `points_allow_commands` MCP tool, which only checks until it is told to write: it is for when you name the point and its limits, never for an agent to decide on its own. No points list, profile or discovery makes a point writable.

A point with `"writable": true` takes commands on `v1/site/building/device/point/$set`, as `{"value": 21.5}` and nothing else beside it (a number, `true`/`false` for a coil, bool register or binary object, a whole number from 1 for a BACnet multi-state object, or `null` to release a BACnet point). The gateway subscribes only when some point is writable, with No Local, so nothing it publishes itself is ever taken for a command. A command is written only if all of these hold, and otherwise refused without touching the device:

- it is live: a retained command is refused every time it is seen (the gateway subscribes with Retain As Published, so it sees the flag even when it is online), since it would otherwise be applied again after every reconnect;
- the point exists and is writable (a BACnet device with writable points needs a fixed `address`, so a spoofed I-Am cannot redirect its writes);
- the value has the point's type, and a number lies within the point's `limits` (`{"min": 15, "max": 25}`, in engineering units, required on every writable numeric point);
- the session is clean: a command sent while the gateway was offline is never delivered later;
- it is fresh: a command that waited more than 10 s for its turn (or longer than its MQTT message expiry) is refused as `expired` rather than applied late. Each device has its own queue, so a device that stops answering delays only its own commands. Up to 16 commands wait per device; more are dropped and counted.

The value is unscaled into device units (19.9 at a scaling factor of 0.1 is register value 199) and written once, with a 10 s deadline: Modbus with FC 05 (coil), FC 06 (one register) or FC 16 (32-bit values, both halves in one request), never resent; BACnet with WriteProperty at the point's `priority` (default 8, manual operator; 1 to 16, not 6). A BACnet client resends a request whose answer was lost, as the standard has it, so a device may apply the same value at the same priority twice in a row, which leaves the same state; another BACnet client writing the same priority slot within those seconds could be overwritten.

Every command whose device and point levels are slugs (ids, at most 64 characters) gets one result, `{"status":"written","value":21.5,"ts":…}`, or `rejected` / `failed` with a `reason` (`retained`, `unknown-point`, `not-writable`, `invalid-payload`, `wrong-type`, `out-of-range`, `expired`; `device-unavailable`, `timeout`, or the driver's reason) and a `message`. It goes to `…/$set/result`, with the command's MQTT 5 Correlation Data. A Response Topic in the command is ignored: answering wherever a sender asks would let it make the gateway publish on topics it may not publish on itself. Results are not buffered: delivered now or not at all. Every command is counted in `ot_gateway_commands_total{outcome,reason}`, dropped ones as `outcome="dropped"`, and logged; rejections are logged when a run of them starts, then as a count at most once a minute (one run for unknown and read-only points, one per writable point). Who may publish to `$set` topics is the broker's business: restrict it with the broker's ACLs. To send one by hand, `ot-gateway write <device/point> <value>` finds the topic in the config, sends the command with correlation data of its own, waits for its result and exits 0 only when it was written.

## Observability

The gateway exports traces, metrics and logs over OTLP when the standard OpenTelemetry environment variables are set (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_<SIGNAL>_EXPORTER=otlp`). Every polling cycle is a trace; metrics cover cycle outcomes and duration, read and publish failures, device and broker connections, and how long ago each device was last read successfully. Without the variables nothing is exported. See [`observability/README.md`](observability/README.md).

## Packages

| Package                                       | What it does                                                                                                  | Status  |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------- |
| [`@ot-gateway/core`](packages/core)           | Point model, config schema, normalization, topics, polling pipeline, health, `Publisher` service              | Working |
| [`@ot-gateway/simulator`](packages/simulator) | Simulated devices (sine, ramp, daily, constant) for tests and demos                                           | Working |
| [`@ot-gateway/modbus`](packages/modbus)       | Modbus TCP: codec, read planner, client, driver and simulator server, with writes                             | Working |
| [`@ot-gateway/buffer`](packages/buffer)       | Store-and-forward: SQLite outbox that keeps values during broker outages and delivers them in order           | Working |
| [`@ot-gateway/history`](packages/history)     | SQLite history of every read (a day raw, per minute for `retentionDays`) behind `/api/history`                | Working |
| [`@ot-gateway/mqtt`](packages/mqtt)           | MQTT 5 and 3.1.1: codecs, client with reconnect, keep alive and subscriptions, `Publisher` layer, test broker | Working |
| [`@ot-gateway/bacnet`](packages/bacnet)       | BACnet/IP: codecs, Who-Is discovery, ReadProperty(Multiple), COV and WriteProperty, simulator server          | Working |
| [`@ot-gateway/api`](packages/api)             | The local HTTP API's contract (Effect `HttpApi`), shared by the gateway and the status page                   | Working |
| [`@ot-gateway/gateway`](apps/gateway)         | Ready-to-run gateway, plus a local bench (test broker, Modbus and BACnet simulators)                          | Working |
| [`@ot-gateway/web`](apps/web)                 | The local status page: Next.js and shadcn/ui, a static export the gateway serves                              | Working |
| [`@ot-gateway/site`](apps/site)               | The project and docs site: Fumadocs, a static export on Vercel, with the docs rendered from `docs/`           | Working |

## Architecture

```mermaid
flowchart TB
  subgraph Field
    M[Modbus TCP devices]
    B[BACnet/IP devices]
  end
  subgraph Drivers["Drivers (Effect Layers)"]
    MD[Modbus driver]
    BD[BACnet driver]
    SD[Simulators]
  end
  subgraph Core["Core (typed, supervised)"]
    PM[Point map / Schema config]
    SC[Scheduler: polling, COV, retries]
    NO[Normalizer: scale, units, publish mode]
    CG[Command guard: allowlist, limits]
  end
  subgraph North[Northbound]
    BU[Store and forward: SQLite]
    MQ[MQTT client: 5 and 3.1.1]
  end
  M --> MD
  B --> BD
  MD & BD & SD --> Core
  Core --> North
  North --> BR[(MQTT broker)]
```

Telemetry flows down from devices to the broker. Commands travel back up and must pass the command guard before they reach a device. The full picture is in [docs/VISION.md](docs/VISION.md).

## Roadmap

| Version              | Focus                                                                                                                                           |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| v0.1 Foundation      | Core, Schema config, Modbus TCP, MQTT publish                                                                                                   |
| v0.2 Reliability     | SQLite store-and-forward, health topics, simulators and CI                                                                                      |
| v0.3 BACnet/IP       | Discovery, ReadProperty, COV subscriptions                                                                                                      |
| v0.4 Write-back      | MQTT commands, range limits, BACnet priority; brought forward from v1.0: local status page, packaging (container, systemd), `/setup` quickstart |
| v0.5 Field hardening | Modbus field quirks, shared connections, host telemetry, the Pi test plan                                                                       |
| v0.6 OT Gateway      | Renamed from Plenum, Pi power monitoring, install from a blank SD card, security audit fixes                                                    |
| v0.7–v0.12 CLI       | The `ot-gateway` CLI on npm, points lists, EDE import, device profiles, MQTT 3.1.1, the Docker wrapper, the status page's four tabs             |
| v0.13–v0.15 Operate  | Set up in the browser, events, logs, `probe`, local times in `--json`, the MQTT contract as versioned schemas                                   |
| v0.16–v0.17 Agents   | `read`, `write`, `doctor`, `diff`, `up`/`upgrade`, Modbus discovery, `ot-gateway mcp`, the fleet from the broker                                |
| v0.18–v0.20 Edit     | `config`, `secret`, `points allow-commands`, `start` on macOS, one setup guide for every agent, `report`, exports                               |
| v1.0 Production      | A measured first run on every release, status page UX, a first real building                                                                    |

What each release changed is in [CHANGELOG.md](CHANGELOG.md). After v1.0: a Brick or 223P exporter generated from the config, and loading the config from a database. [docs/VISION.md](docs/VISION.md#the-path-to-v10-in-order) has the path to v1.0 in order.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first, and [CLAUDE.md](CLAUDE.md) if you work with an AI coding assistant. [docs/verification.md](docs/verification.md) says how the gateway is checked: TLA+ models of the design, a simulation of the whole gateway under faults, chaos tests and soaks.

## License

[MIT](LICENSE)
