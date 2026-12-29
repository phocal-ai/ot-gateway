# OT Gateway — Vision

As of 2026-12-28. The living version of this document, with diagrams, is kept alongside the project; this file is the copy that ships with the code.

## Elevator pitch

OT Gateway is a source-available edge gateway for operational technology: the controllers, meters and field buses of buildings and industrial sites. It reads their protocols, such as Modbus TCP, BACnet/IP and BACnet/SC, and forwards the data as standardized MQTT, without losing values when the connection drops. It runs as one container wherever Docker runs, for example on a Raspberry Pi or a small industrial PC, so a site does not need an industrial controller to deliver its data.

It is AI-native: an AI agent sets it up with you, from finding the devices to the first values, and helps debug it, because every command speaks plain text and JSON and the gateway reports its own health. Debugging and telemetry are built in, from the local status page to OpenTelemetry, and the experience of setting it up and running it, for people and agents alike, is meant to be the best in its class.

It is built on Effect for TypeScript, and it is Effect-native throughout. Polling, retries, timeouts, resource cleanup and failures are explicit, typed and testable. OT Gateway is both a library you compose in code and a ready-to-run gateway you configure with one file.

## Problem

Getting data out of a building or a plant is still harder than it should be. Field devices speak Modbus and BACnet, while modern platforms expect MQTT and structured data. The glue in between is usually fragile, expensive, or both.

- **Flow tools hide failure.** Visual flow tools are fast to start but hard to test, version and reason about. When a device goes quiet, it is often unclear why.
- **Vendor gateways are closed.** They are expensive, hard to extend, and lock the point mapping inside a proprietary UI.
- **Industrial controllers are the safe default, and an expensive one.** Collecting a site's data with a programmable controller costs thousands per site in hardware, licences and programming, and needs a specialist for every change. That does not scale to many sites with a few hundred points each.
- **Lost data on bad links.** Sites hang off cellular routers and shared networks. A gateway that drops values while the uplink is down leaves holes in every report.
- **Nothing is AI-ready.** Engineering tools, closed configuration formats and silent failures leave an AI agent nothing to read or run, so setup and fault-finding stay manual.
- **Security is a requirement, not an extra.** Operators segment their OT networks (NIS2 in the EU asks for it): a gateway must fit its own VLAN, send out over TLS and not open the field network to the office.
- **Hand-written scripts don't survive.** One-off scripts work until the first network drop, socket leak or SD card failure.
- **Field reality is messy.** Timeouts, CRC errors, rebooting devices, brokers going offline and inconsistent register maps are normal. Most tools treat them as exceptions.
- **BACnet tooling in the JavaScript ecosystem is thin.** Mature, maintained BACnet/IP support for modern runtimes is hard to find.

## Vision statement

**OT Gateway makes OT data boring, in the best sense: predictable, observable and correct, from the field bus to the broker, at every site, for a fraction of the usual cost.**

The goal behind every decision: **the easiest way to get data out of field protocols and into standard MQTT.** "Easiest" is measured, not claimed: a from-scratch setup on the target hardware, recorded step by step, is repeated for each release, and what cost time is what gets fixed next (see "Experience: people and agents").

An operator with many sites should be able to put the same small gateway into every plant room or control cabinet, next to the controllers already there, and trust it to run unattended for months in its own network segment. A technician, with an AI agent, should get a site from nothing to its first values in minutes. When something goes wrong, the gateway should say exactly what, where and since when, to the person and to their agent. A developer should be able to add a protocol driver without understanding the whole codebase, and test it against a simulated device on a laptop.

## Users and use cases

| User                                                           | What they need from OT Gateway                                                                                   |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Operator of many sites (buildings, plant rooms, process lines) | Every site's data in one standard shape, the same small install everywhere, at a fraction of a controller's cost |
| Integrator or technician                                       | A site set up quickly, with an AI agent, from a points list; clear diagnostics on site                           |
| Data or platform team                                          | Reliable, normalized telemetry with names and units, without gaps, for dashboards, reporting or a data lake      |
| IT and security                                                | One container in its own VLAN, outbound MQTT over TLS, read-only unless writes are allowed, open code to audit   |
| Developer                                                      | A typed library to build a custom gateway or add a protocol driver                                               |

Typical use cases:

1. Poll energy meters over Modbus TCP and publish readings every few seconds.
2. Discover BACnet/IP devices, subscribe to change-of-value on key points and stream them to a broker.
3. Accept setpoint changes from MQTT and write them to the field device, inside strict limits.
4. Buffer data during a broker or uplink outage and replay it when the connection returns.
5. Roll the same gateway out to many sites with a few hundred points each, behind a cellular router, each in its own VLAN.
6. Find out why a device stopped answering, from the status page or by asking an AI agent that reads the gateway's status and logs.

## Design principles

1. **Failure is a first-class value.** Every expected field failure is a typed error, handled on purpose, never swallowed.
2. **Unattended by default.** Retries with backoff, reconnects, supervised fibers, store-and-forward. A reboot is never the fix.
3. **Config is checked.** The point map is validated with Effect Schema at startup. A bad register address fails loudly at boot, not silently at runtime.
4. **Drivers are swappable.** Each protocol sits behind a common interface. Real devices and simulators are interchangeable.
5. **Observable out of the box.** Health, per-point freshness, error counts and traces are built in, including over MQTT.
6. **Safe writes.** Writing is opt-in, allowlisted, range-checked and logged. Reading is the default.
7. **Effect-native, small footprint.** Built on the Effect 4 ecosystem and nothing else where possible; protocol stacks are our own. Runs comfortably on a Raspberry Pi 4/5 and is gentle on SD cards.
8. **Library first, product second.** The core is a composable library; the gateway is a thin, opinionated assembly of it.
9. **One CLI for people and agents.** One `ot-gateway` command, from npm, sets up, checks and diagnoses the gateway. Every command has plain-text output for people, `--json` for agents and flags in place of questions, so an AI agent uses the same commands a person would.
10. **AI translates, the CLI decides.** An AI agent turns whatever the user has into the standard points list. Checking it, turning it into a config and running it are deterministic, so the AI's work passes the same checks as a list made by hand.
11. **Cheap per site.** A site's data should not need an industrial controller: small hardware, source you can read and run for free, and a setup that takes minutes, not a programming project.
12. **Secure in a segmented network.** It runs in its own network segment, connects out to the broker over TLS, keeps its status page on the machine itself, and only writes where a point allows it.
13. **Familiar tools over our own.** Setting up is `npx`, running is Docker Compose: the tools integrators, IT and coding agents already know. The gateway does not reimplement a service manager or an installer.

## Scope

**Goals**

- Modbus TCP first, then BACnet/IP, then BACnet/SC, all implemented in-house on Effect
- MQTT 5 northbound (3.1.1 where the broker needs it) with an in-house client and `v1/site/building/device/point` topics
- A documented, versioned MQTT contract: the topics, the value payload, the retained `$meta` and health messages and the command topics, each with a JSON Schema the CLI prints, so a consumer or an agent knows what arrives without reading the code
- Polling and BACnet change-of-value in; per point, scaling, and a publish mode out: each read, the latest per interval, clock-aligned aggregates (min, max, time-weighted average) or on change with a deadband
- Command write-back from MQTT with safety controls
- Store-and-forward in SQLite during outages
- JSON config validated with Effect Schema, loadable from a file or a database
- Built-in health, metrics and tracing
- A simulator for each driver
- A local status page in v1.0, where a technician without AI can also set the gateway up: the page edits the config file and the gateway applies it without a restart (see "Decisions")
- A public project and docs site, rendered from `docs/` so there is one source of truth
- The `ot-gateway` CLI on npm, the gateway bundled inside, so `npx ot-gateway` works without a checkout; Docker Compose as the way to run it unattended, systemd for hosts without Docker
- A standard points list as the input format for setting up without AI, with BACnet EDE import and device profiles for common Modbus devices

**Non-goals (for now)**

- Serial protocols such as Modbus RTU or BACnet MS/TP (possible later through USB adapters)
- A visual flow editor
- Dashboards, historians or long-term storage
- Being a BACnet controller or a building management system
- Running on microcontrollers

## Conceptual architecture

Field protocols plug in as drivers. One typed core handles scheduling, normalization and write safety, and MQTT is the only way out.

- **Drivers:** Modbus driver, BACnet driver, simulators
- **Core:** point map (Schema-checked config), scheduler (polling, COV, retry schedules), normalizer (scale, units), publish modes (sample, aggregate, change), command guard (allowlist, range limits)
- **Northbound:** store and forward (local SQLite buffer), MQTT 5 client (publish, last will, commands)
- **Observability** across all layers: health topics, point freshness, error counts, traces

Telemetry flows down from devices to the broker. Commands travel back up and must pass the command guard before they reach a device.

## Setup: one CLI, one points list

Most projects start with a points list: what to read, from which device, how often. Setting up a gateway should take that list and nothing else, with or without AI.

```
ot-gateway points template   (fill it in) ───────────┐
BACnet network      ── ot-gateway discover ──────────┤
BACnet EDE file     ── ot-gateway import ────────────┼─▶ standard points list ─▶ ot-gateway init ─▶ ot-gateway.json ─▶ ot-gateway up
any other list, PDF ── AI agent ─────────────────────┘   (a CSV you can read,     (checks every row,   compose.yaml
                                                           fix and run again)       writes nothing       ot-gateway.env
                                                                                    until valid)
```

On the machine on the building network:

```bash
npx ot-gateway init site-1   # a folder, as create-next-app makes one: broker and site from a few questions (or a points list), checks everything
cd site-1
npx ot-gateway up               # docker compose up -d, then waits until every point has a value
npx ot-gateway status           # one line per device
```

- **Two jobs, two familiar tools.** Setting up happens where the person and their AI agent work, so the CLI ships on npm: `npx` is how people already run Vercel's or Cloudflare's CLIs, and every coding agent can run it. Running the gateway around the clock is Docker Compose's job: restarts, updates and logs, on a Pi as on an industrial PC. `ot-gateway up`, `restart` and `upgrade` drive Compose and wait until values flow, and `upgrade` goes back to the old release when they do not. Neither needs a checkout, git or a build.
- **The package.** esbuild bundles the CLI and the gateway into one ES module with no dependencies, next to the built status page; Node 22.18 or newer runs it. SQLite is Node's built-in `node:sqlite`, so there is nothing native to install. The container image carries the same CLI, so a Pi without Node runs `docker run --rm -it --network host -v "$PWD:/work" -w /work ghcr.io/phocal-ai/ot-gateway init`. A single executable with Node inside was tried and dropped: about 45 MB per platform, to spare Node where Docker already does.
- **The folder.** One folder per gateway holds `compose.yaml` and, in `config/` (the only part the container may write), `ot-gateway.json` and `ot-gateway.env`; `init` writes all three, and `ot-gateway up` (or `docker compose up -d`) in it is the whole install. On macOS, where Docker Desktop reaches no device on the LAN, `init` writes no `compose.yaml` and `ot-gateway start` runs the gateway in the background instead. systemd (`packaging/install.sh`) stays documented for hosts without Docker.
- **The points list is the public input format.** Its columns are versioned and documented, and `ot-gateway points schema` prints them, so an agent learns the format from the CLI rather than from the repository. Commas, semicolons or tabs, column names in any order and case. The same columns also read as JSON, an array with one object per point, which a program writes without CSV's quoting traps; `points schema --json-schema` prints its JSON Schema. No `.xlsx`: reading it would need a non-Effect dependency, so Excel lists are saved as CSV.
- **BACnet often needs no AI.** `discover` writes a draft points list to trim, and EDE files, the CSV export most BACnet engineering tools produce, import directly.
- **Device profiles for Modbus.** Modbus register maps are vendor PDFs in vendor layouts, which is where AI helps most. To avoid parsing the same meter twice, a profile describes one device model's registers, and a row in the points list names the profile and picks points by name. An AI agent writes a profile from a datasheet once; reviewed profiles go into a shared library, so the common meters need no AI over time. Profiles need a format and a review process before they are accepted from outside.
- **With AI.** The agent translates the user's list into the standard one and checks it with `npx ot-gateway import --dry-run` until it is clean, then `init` writes the folder and `ot-gateway up` starts it. The prompt to paste is short (read `npx ot-gateway points schema`, translate, check, start) and works in any agent that runs commands. The setup guide is the fuller version, one file for every agent: `/setup` in Claude Code, `ot-gateway guide setup` on the command line, and the `setup` prompt of `ot-gateway mcp`, which offers the same commands as MCP tools ([docs/agents.md](agents.md)).
- **Writes stay a decision.** No list, profile or discovery makes a point writable, and no agent on its own: a person allows commands on one named point, with limits for a number, through `points allow-commands`, the status page or the config. An agent runs that command when the person asks for that point, so it can help with everything a person can, and the decision stays the person's.

## Experience: people and agents

Most setups will be done by a person together with an AI agent, often over SSH on a headless box in a plant room. The agent's loop is always the same: read what the CLI says the format is, run a command, read its JSON, fix, run again. The experience is as good as that loop is short, and as good as what arrives at the broker is unsurprising.

### What two recorded setups showed

On 2026-11-11 a Raspberry Pi was wiped and set up from scratch twice, by an agent following `/setup`, against simulated devices, and every command was recorded with its output and time. Both runs went from an empty machine to a gateway under Compose with every device ok in about 7 minutes, with about 2 minutes of that spent in commands. Nothing in the product failed outright; the time and the risk sat in the edges:

- **The network during setup.** A registry timeout and a resolver that failed for a few seconds each broke the first command. Everything the setup downloads now retries, or should.
- **Things that work but surprise.** A health message that said `starting` for a minute after the devices were up, a status page that refused a tunnel on another local port, a demo that could not be stopped by name, discovered points without units or readable names. Each was fixed after the first run; none would have shown up in a test that only checks success.
- **Values as the device meant them.** A float32 register published with float64 noise (`50.130001068115234` for 50.13), and change-of-value notifications that publish more often than the poll interval the user chose. Both are correct by some definition and wrong to the person reading the broker.
- **Glue the agent had to write.** Combining a discovered list with hand-written rows took a shell script; an error was printed as a log line with a timestamp and a fiber id.

### Principles

1. **One loop, short.** Every command answers in a couple of seconds, says what it did, and names the next command, in its text and in its JSON. An agent should never need `awk` to move data between two of our commands.
2. **Say why the data looks the way it does.** Rates, units, names and rounding follow what the user chose and what the device sent; where the gateway adds anything (change-of-value, aggregation, a scaled value), `check`, the status page and `$meta` say so.
3. **The broker is the product.** What a consumer sees on the broker is the contract: topics, payloads, metadata and health are documented and versioned, values carry the precision the device has, and nothing changes shape between releases without a version.
4. **Hostile networks are normal, also during setup.** Every download, pull and connection in the setup path retries with a short backoff and says, in one line, what it is waiting for.
5. **Headless first.** The target is a box without a screen: every URL the CLI prints works from the laptop the person is sitting at, through the tunnel it names.
6. **Measure it on the hardware.** Each release is set up from scratch on a Pi, recorded, and its findings become the next fixes. Unreleased builds reach the Pi through a preview image, so a fix is tried where it matters before it ships.

### What came of it

Each finding of those runs became a release (v0.13 to v0.20), and all of these shipped:

- The MQTT contract as JSON Schemas, printed by the CLI (`ot-gateway contract`) and checked against what arrives (`watch --check`).
- Values published at the device's precision; change-of-value and its rate shown in `check` and on the status page.
- `discover` adding to an existing points list (`--append`), so one list stays the single source.
- Every `--json` result carrying the next commands, failures with a `code` that `ot-gateway explain` describes, and CLI errors printed as errors, not log lines.
- A `dev` preview image published from every merge, for testing on hardware.
- The MCP server, `ot-gateway mcp`: the same commands as tools, a running gateway's status, events, logs and history among them, and the setup guide as its `setup` prompt, for agents that do not run a shell.
- One loop from folder to values without a hand-written step: `read` before running, `up` until values flow, `doctor` when something is off, `diff` before a change, `config` and `points allow-commands` instead of editing JSON.

What is next is on the path to v1.0 below: a first run measured by someone new, and a first real site.

## Positioning

OT Gateway aims at the gap between visual flow tools on one side and closed vendor gateways and industrial controllers on the other: code-first, typed and testable, yet usable from a config file, and set up and debugged with an AI agent.

| Kind of tool            | Strength                             | Where OT Gateway differs                                     |
| ----------------------- | ------------------------------------ | ------------------------------------------------------------ |
| Visual flow tools       | Fast prototyping, big ecosystems     | A typed config in version control, testable without hardware |
| Protocol gateways       | Many industrial protocols            | Open, small, with debugging and telemetry built in           |
| IoT platform connectors | Tight fit with their platform        | Standard MQTT to any broker, tied to no platform             |
| Metrics agents          | Excellent at collecting metrics      | Two-way, with guarded writes and point metadata              |
| Industrial controllers  | Proven hardware, programmed per site | A fraction of the cost per site; set up from a file, with AI |
| Vendor gateways         | Supported, certified                 | Source available, extensible, no lock-in                     |

## Open core and platform

OT Gateway's source is open to read, run and change, and a paid platform may one day be built around it, as a managed service that we host. Where one ends and the other begins follows from what each is for:

- **The open core** is everything needed to run one gateway securely and completely.
- **A platform** is everything needed to run many gateways, as a team, without effort, and to show an auditor that it is done right.

In other words, the gateway and its MQTT topics are the **data plane**, and the platform would be the **control plane**:

|               | Data plane                                                                                                 | Control plane                                                                                                 |
| ------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| What it does  | Reads the devices, sends values, stores them during an outage, takes commands to a point within its limits | Knows the gateways, the people and their roles, watches, warns and keeps a record, and later changes settings |
| Where it runs | At the site and on a broker, yours or one we host                                                          | With us, and in a small separate program beside each gateway                                                  |
| How it talks  | MQTT, by [the contract](mqtt-contract.md)                                                                  | HTTPS, opened from the site                                                                                   |
| When it fails | Broker away: values wait at the site, as far as the buffer holds                                           | Values keep flowing; nothing can be changed from a distance                                                   |
| Price         | The software is free, in the open core                                                                     | Paid                                                                                                          |

This is a working version. Nothing of the platform is built yet, and field tests decide what it becomes.

**Who each is for.** The open core is for one site, or for a team that wants to run its gateways, broker and updates itself, also for its clients. The platform would be for a company with many sites that wants somebody else to look after that.

**How they would fit together.** The gateway stays on the site's own machine and sends the same MQTT topics in both cases. The program beside it would only report to the platform at first: how the gateway and its devices are, not the values. It would be separate from the gateway, and removing it would change nothing for the gateway. The broker stays the company's own. For a company without one, we would host one as a service of its own.

**Changing a gateway from a distance** would come later. The gateway would check each change and go back when it does not start with it. Risky changes, such as the broker's address or which points take commands, would need somebody's approval at the site.

Three rules keep that line where it is.

1. **Keeping a site safe is never a paid feature.** Whatever one site needs to be safe stays in the open core: the command guard, TLS to the broker with your own CA and client certificates, the status page's sign-in and the edit guard, secrets kept out of the config, the [audit log](audit-log.md) every gateway keeps of itself, and signed releases ([security](security.md)). What a company needs on top to prove it to others, such as exports for an auditor and accounts for each person, is for the platform.
2. **The core never depends on a platform.** A gateway needs no account, shows no sign-in prompt and sends no usage data to anyone. The one question an installed CLI asks, whether a newer release is out, goes to the public package registry and can be turned off ([security](security.md#what-it-opens-on-the-network)). A platform may use only the core's public interfaces: the CLI and its `--json` results, the config file and its schema ([configuration](configuration.md)), the local HTTP API and [the MQTT contract](mqtt-contract.md). They are the same interfaces anyone can use to build management for their own gateways, and the MQTT contract's JSON Schemas and the HTTP API's contract are under the Apache License 2.0 for that reason.
3. **Nothing moves backwards.** A feature in the open core stays there. A platform adds to the core; it never takes a feature out of it.

**No lock-in.** Running the open core in production, on your own broker and your own network, is fully supported and stays that way. Its license is the Functional Source License (FSL-1.1-ALv2): anyone may use, change and run it, also to manage their own gateways or a client's, but not make it available to others in a commercial product or service that competes with it or with another product or service we offer that is built on it. Two years after a release is published, that release becomes Apache 2.0 ([license](../LICENSE)).

**Moving in both directions.** A gateway would join the platform by installing the platform's program beside it at the site, and leave by removing it. Its devices, points and topics stay as they are, and so does its broker. Only a company that takes a broker we host would change the broker's address and login, and change them back to leave. A company could always export what the platform keeps for it.

**AI on both sides.** Setting up and debugging a gateway with an AI agent is part of the open core and stays free, without an account. On the platform, people would sign in, and its record would show who did something and whether they used an AI. An AI would never have more rights than the person using it.

**Who self-hosting suits.** One site, or a team that wants to run its own broker, certificates, VPN and updates. For many gateways, keeping track of them, rolling out releases and managing access is then your own work. The public interfaces above are what you build it on.

**The platform would be a managed service only.** We would host and run it, and there would be no edition of it to install yourself. Whoever wants to host that part too runs the open core and builds around it, for their own gateways or a client's.

**Two interfaces carry a version.** The MQTT contract has a version of its own: a minor version only adds what a consumer can ignore, and anything else is a new major version, announced in the release notes and on [the contract's page](mqtt-contract.md#versioning). The points list carries a version that changes only when a list that worked stops working or means something else. Until v1.0 a release can still change the config, and the [changelog](../CHANGELOG.md) says so when one does.

What stays in the open core, for example:

- The Modbus TCP, BACnet/IP, BACnet/SC and MQTT stacks, their simulators, store-and-forward and the history of reads.
- Guarded writes, the status page with setup in the browser, and the CLI and MCP server for people and agents.
- `ot-gateway upgrade` with its rollback, and the read-only view of every gateway on a broker from its retained health and `$meta` ([fleet](fleet.md)).

What a platform adds, for example:

- Enrollment and identity for many gateways, and accounts for each person, with roles and single sign-on, and a record of what people and their AI agents do on the platform.
- What regulations and audits ask of a company: exports of the audit log for an auditor, a copy of it away from the gateway that shows every gap, keeping it for longer, and guides to the rules.
- Rollouts of a release or a config change across a fleet, in stages.
- Every site on one page, with alerts when a gateway or a device goes silent, and later diagnosis from a distance.

Beside the platform, for a company without a broker: one that we host and watch, as a paid service of its own.

## Roadmap

Modbus TCP to MQTT shipped end to end first, because it is the simplest protocol and proves the core. BACnet followed once the core was reliable. Write-back came after the read paths had run unattended.

| Version              | Focus                                                                                            | Status  |
| -------------------- | ------------------------------------------------------------------------------------------------ | ------- |
| v0.1 Foundation      | Core + Schema, Modbus TCP, MQTT publish                                                          | Shipped |
| v0.2 Reliability     | Buffering, health topics, simulators + CI                                                        | Shipped |
| v0.3 BACnet/IP       | Discovery, ReadProperty, COV subscribe                                                           | Shipped |
| v0.4 Write-back      | MQTT commands, range limits, BACnet priority; brought forward: status page, packaging, `/setup`  | Shipped |
| v0.5 Field hardening | Modbus field quirks, shared connections, host telemetry, the Pi test plan                        | Shipped |
| v0.6 OT Gateway      | Renamed from Plenum, Pi power monitoring, install from a blank SD card, security audit fixes     | Shipped |
| v0.7 CLI             | The `ot-gateway` CLI: a one-command demo, `init`, `import`, `watch`, `status`                    | Shipped |
| v0.8 Setup input     | The CLI on npm, points list, EDE import, device profiles, the Compose folder, a history of reads | Shipped |
| v0.9 Brokers         | MQTT 3.1.1 next to 5, `broker` and `publish` commands, `discover --address`, setup without Node  | Shipped |
| v0.10 Install        | An installed `ot-gateway` command for Docker hosts, the bundled image, a cheaper hot path        | Shipped |
| v0.11 Status page    | Points, Messages and Settings tabs; cards open their details                                     | Shipped |
| v0.12 Audit fixes    | Fixes from a code audit: aggregate windows, BACnet batching, command bounds, MQTT edge cases     | Shipped |
| v0.13 Operate        | Set up in the browser, edit settings on the status page, history and events in the CLI           | Shipped |
| v0.14 Hardening      | A status page on the network answers only its own names, local time in container logs            | Shipped |
| v0.15 Contract       | The MQTT contract as versioned JSON Schemas, points lists as JSON, structured `check --json`     | Shipped |
| v0.16 One loop       | `read`, `write`, `doctor`, `diff`, `explain`, `support`, `up`/`upgrade`, `discover modbus`, MCP  | Shipped |
| v0.17 Fleet          | Every gateway on a broker from its retained health and `$meta`, an update notice                 | Shipped |
| v0.18 Edit           | `config`, `secret`, `points allow-commands`; `start` on macOS without Docker                     | Shipped |
| v0.19 Any agent      | One setup guide for every agent, served by the MCP server; `report` for bugs                     | Shipped |
| v0.20 Exports        | Points, devices, topics and the broker's gateways as CSV or JSON                                 | Shipped |
| v0.21 to v0.26 Field | Discovery on every network, reads on the clock, `simulate modbus`, `discover modbus --save`      | Shipped |
| v0.27 Models         | TLA+ models of upgrade, config saves and BACnet, and the gaps they found fixed                   | Shipped |
| v0.29 Browser setup  | Setup on the status page, a page password, BACnet routers and BBMDs, MQTT with a private CA      | Shipped |
| v0.30 Contract 2.0   | MQTT contract 2.0 with versioned topics, a calmer status page                                    | Shipped |
| v0.31 Hardening      | The status page over HTTPS, a read-only Compose folder, signed images, audit fixes               | Shipped |
| v0.32 Field tests    | `run --debug` recordings, `debug analyze`, light telemetry to Grafana                            | Shipped |
| v0.33 Docs site      | The docs at ot-gateway.com/docs                                                                  | Shipped |
| v0.34 BACnet/SC      | BACnet/SC devices through the site's hub                                                         | Shipped |
| v0.35 SC demo        | `simulate sc`: a BACnet/SC hub with the demo room on it, and SC in `/setup-demo`                 | Shipped |
| v0.36 Pi field test  | `up --debug`: debug mode under Docker Compose, recordings capped at 2 GB together                | Shipped |
| v1.0 Production      | A measured first run on every release, status page UX, a first real building                     | Next    |

### Where we are (2026-12-29)

v0.47.0 is the latest release. It reads BACnet/SC next to Modbus TCP and BACnet/IP, and `simulate sc` lets anyone try it without a building; points and the equipment they belong to carry Brick and Haystack semantics that `check` validates, and the first field tests in buildings have been recorded with `run --debug` and turned into fixes. A Raspberry Pi has run the gateway for 12 hours in real time against simulated devices with injected broker and device faults, with no errors, flat memory and no data loss. The docs are live at ot-gateway.com/docs, the CLI is on npm and in the image, and an agent sets up a wiped Pi with `/setup` in about 7 minutes (see "Experience: people and agents"). Since v0.19 any agent can, with the same guide through the MCP server. What is missing is a real site running a release unattended, and a first run measured by someone who did not build the gateway.

### The path to v1.0, in order

1. **Project and docs site** (done). A static site, hosted on Cloudflare, that explains what OT Gateway does, how it works, how to set it up with an AI agent and who it is for. The docs pages are rendered from `docs/*.md` and the README rather than copied, so `ConfigDocs.test.ts` keeps guarding the configuration reference.
2. **One CLI** (done; see "Setup: one CLI, one points list"), one step at a time:
   1. the `ot-gateway` npm package, published from CI on each release;
   2. the folder layout for Docker Compose (#98), and `init` writing `compose.yaml` and `ot-gateway.env` next to the config;
   3. `points schema` and `points template`, `--json` output and flags for every question, and `discover` writing a points list;
   4. EDE import;
   5. device profiles, then a reviewed profile library;
   6. `/setup` and the "Set it up with AI" prompt rewritten on top of the CLI, without a clone.
3. **A measured first run** (on a Pi with an agent: about 7 minutes, twice; on a laptop and by a newcomer: still to do). Time the path from "I found the site" to "Modbus readings in MQTT", record every step, and fix what costs the most time. The success criterion is 15 minutes; the measurement says where the minutes go. It is repeated for every release.
4. **The MQTT contract** (done in v0.15). Topics, payloads, `$meta`, health and commands as versioned JSON Schemas the CLI prints, values at the device's precision, and the rate a user chose visible where they look.
5. **Status page UX.** Answer the on-site questions first: is it working, what is broken, since when, and what to do about it. The page stays on `127.0.0.1` by default.
6. **Set up in the browser.** A technician without AI starts the gateway with one command, opens its status page and sets everything up there, without editing a file or opening a terminal. In stages, all done: the gateway and broker settings on the Settings tab, then devices and points, then discovery, points-list import, commands with limits and a guided first run from the page.
7. **A first real site** outside the maintainers' own projects, running a release unattended. Its 30 days are the evidence for the 30-day criterion; the lab Pi does not need to run a soak of its own.

After v1.0: a Brick or 223P exporter generated from the config, and loading the config from a database.

## Success criteria

- A gateway, on a Pi as on an industrial PC, stays up for 30 days with no manual intervention, through broker and network outages.
- No data loss during an outage that fits in the local buffer.
- A new user gets Modbus readings into MQTT in under 15 minutes from the README.
- Every driver has a simulator, and CI runs end-to-end tests without hardware.
- A new protocol driver can be added without changing the core.
- At least one real site outside the maintainers' own projects.
- A site costs a fraction of an industrial controller, hardware and setup time included.

## Decisions

| Topic            | Decision                                                                   | Notes                                                                      |
| ---------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Runtime          | Node.js (LTS)                                                              | Bun is not a target                                                        |
| Distribution     | The CLI on npm (`npx ot-gateway`), the gateway in the container image      | Docker Compose runs it; no clone needed to set up or run; no single binary |
| Setup input      | A versioned points list (CSV), BACnet EDE files, device profiles           | AI translates into the points list; it never writes the config directly    |
| Effect version   | Latest Effect 4.x                                                          | Stable since late Sep 2026, bug fixes until at least Sep 2029              |
| Dependencies     | Effect-native: `effect` plus `@effect/*` packages                          | Use what Effect offers first; protocol stacks are written in-house         |
| MQTT             | MQTT 5                                                                     | In-house client on Effect sockets                                          |
| Topic convention | `v1/site/building/device/point`                                            | Metadata on retained `.../point/$meta`                                     |
| Config format    | JSON, validated with Effect Schema                                         | Storable in a file or a database                                           |
| Buffer storage   | SQLite via `@effect/sql-sqlite-node`                                       | Uses Node's built-in `node:sqlite`, so no native build on ARM              |
| Monorepo         | pnpm workspaces + Turborepo                                                |                                                                            |
| Web UI           | The local status page sets the gateway up too, before v1.0                 | Edits the config file, which stays the source of truth; applied in-process |
| Project site     | Static site on Cloudflare, docs rendered from `docs/`                      | Free plan                                                                  |
| Platform         | If it is built: paid, a control plane hosted by us as a managed service    | No edition to install; self-hosting is the open core                       |
| License          | FSL-1.1-ALv2, Apache 2.0 two years after each release                      | The API and contract schemas under Apache 2.0                              |
| Semantic model   | Ontology-neutral core, optional Brick class and Haystack tags per point    | See below                                                                  |
| Commands         | Live only on `.../point/$set`, one result each, never retained or replayed | Limits required on writable numeric points; BACnet priority 8              |

**Configuration in the status page (2026-11).** The configuration web app no longer waits for v1.0 or a package of its own: the status page the gateway already serves edits the config, because a technician without AI should be able to set a gateway up with nothing but a browser. The config file stays the source of truth: the page reads it with an ETag, the gateway checks a change with the same schema as `ot-gateway check`, writes the file whole (the previous one kept as `.bak`) and applies it in the running process, rolling back to the previous config when the new one does not start. Secrets stay in `ot-gateway.env`; the page sees only whether a variable is set. Writes come only from the page itself (same origin, a custom header) and, on a page bound to the LAN, only with a token. It ships in stages: the gateway and broker settings first, then devices and points, then discovery and import.

## Semantic model

The core stays ontology-neutral, and each point can carry an optional Brick class and Haystack tags. The field is converging on RDF graphs with validation, but the formal standard (ASHRAE 223P) is not published yet.

| Model              | What it is                                                                               | Status (Nov 2026)                                                         |
| ------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| ASHRAE 223P        | RDF/SHACL standard for detailed system topology, connections and points                  | Second public review Apr to Jun 2026; publication expected by end of 2026 |
| Brick 1.4          | RDF/OWL class hierarchy for equipment, points and spaces, harmonized with RealEstateCore | Stable                                                                    |
| Project Haystack 5 | Tag-based model; v5 adds Xeto typed specs, validation and RDF export                     | Haystack 4 widely deployed; v5 specs still being built out                |

The three are moving toward each other: Haystack 5 exports to RDF and its Xeto tool translates Haystack to Brick, and Brick aligns with 223P. The likely end state is 223P for detailed engineering models, Brick as the lighter query layer, and Haystack tags as the vocabulary people use in the field.

What OT Gateway does:

1. The core point model stays neutral: id, name, unit, data type, writable, plus device context.
2. Each point can carry an optional `semantics` block with a Brick class (primary) and Haystack tags.
3. Units use QUDT identifiers, which Brick also uses.
4. Metadata is published on the retained `$meta` topic.
5. Later, an exporter generates Brick or 223P Turtle from the config as plain text, with no RDF library in the core.
