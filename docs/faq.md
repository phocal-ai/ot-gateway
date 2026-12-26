# FAQ

Short answers to the questions that come up first. Each one links to the page with the full story.

## The basics

### What does OT Gateway do?

It reads values from the devices of a building or a plant over Modbus TCP, BACnet/IP and BACnet/SC, gives each value a name, a unit and a time, and publishes it to your MQTT broker on a topic of the form `v1/site/building/device/point`. It can also write a value back to a device when you allow that for a point. [How it works](how-it-works.md) follows one value through.

### Is it free?

Yes, to use. The whole gateway is in the repository, the status page and the CLI included, under the Functional Source License (FSL-1.1-ALv2): you may use, change and run it for your own sites, and as an integrator who sets it up and runs it for clients. What it excludes is making it available to others in a commercial product or service that competes with it, or with another product or service of ours built on it ([the license](../LICENSE) has the exact terms). Two years after a release is published, that release becomes Apache 2.0. The HTTP API's contract and the MQTT contract's JSON Schemas are under the Apache License 2.0, so tools that read the gateway can be built on them without the FSL code. There is no paid edition, no account and no cloud service behind it. [Open core and platform](VISION.md#open-core-and-platform) says where a hosted platform would begin.

### Is it ready for production?

It is early. The pipeline, both protocols, MQTT, the buffer, guarded writes, the CLI and the status page work and are tested hard, as [How it is verified](verification.md) describes. Version 1.0 waits, among other things, for a first real building. Until then a release can change the config, and the [changelog](../CHANGELOG.md) says so when one does. Try it next to what you run today before you depend on it.

### Do I need an AI agent to use it?

No. The CLI and the status page do everything an agent does. The agent is the fastest way through setup because the CLI answers every command in JSON and names the next command, but [Your first building](first-building.md) takes the same path by hand.

### Which agents work?

Any agent that speaks MCP or can run shell commands: Claude Code, Cursor, VS Code, Codex, Gemini CLI and others. [Set it up with any agent](agents.md) has the install line for each.

### How is this different from a flow editor or a vendor box?

A flow editor makes you draw the retry, the buffer and the error handling yourself, per site. A vendor box hides them. Here they are part of the program and the same on every site. You write down which points you want, and a failing device shows up with a reason on the status page, in the health message and in `ot-gateway status`.

## Devices

### Which devices does it support?

Anything that speaks Modbus TCP or BACnet/IP on the network. [Supported devices and brokers](supported-devices.md) lists the function codes, data types, BACnet services and the limits.

### Does it read Modbus RTU or BACnet MS/TP?

Not on a serial port. A Modbus RTU device behind an RTU-to-TCP converter works, and several of them share the converter's connection. A BACnet MS/TP device behind a router is read when the gateway's Who-Is finds it, but takes no commands yet.

### My Modbus device has no points list. Now what?

Look for the register map in the device's manual. `ot-gateway probe <host> <register>` reads a register once and shows every type and byte order it could be, with the likeliest marked, so you can match it against the device's display. Some models have a [device profile](../profiles) that ships with the gateway.

### How does it find BACnet devices?

`ot-gateway discover` sends a Who-Is to every network of the machine and lists the devices and points that answer. You pick the points and it saves them. A device on another subnet that no BBMD forwards to needs its address: `discover --address <ip>`.

### How many devices and points can one gateway read?

There is no fixed limit, and the honest answer is that it depends on the machine and the poll interval. The CLI and the status page are built for sites with hundreds of devices and thousands of points. Measure before you rely on it: the status page's Machine card shows memory, CPU and event-loop lag, and [testing on a Raspberry Pi](raspberry-pi-testing.md) says what to look for.

### Can it write to devices?

Yes, one point at a time and only after you allow it with limits. Every command is checked, written once and logged. [Security](security.md#writes-to-devices) lists the checks.

## Data

### What does a message look like?

```text
v1/site-1/building-a/heat-pump-1/flow-temp   {"value":35.4,"ts":1793631666939,"unit":"unit:DEG_C"}
```

`ts` is when the device was read, in Unix milliseconds. Units are [QUDT](https://qudt.org) names. [The MQTT contract](mqtt-contract.md) has every topic and field, and a JSON Schema for each message.

### What happens when the broker or the internet connection is down?

The gateway keeps reading. With `buffer` in the config, which `init` writes by default, values wait in a SQLite file on the gateway and go out in order when the broker is back, also after a restart. Each keeps the time it was read. The buffer holds up to 1,000,000 messages by default and drops the oldest first when it is full. Commands are never buffered. [What the gateway guarantees](guarantees.md) says what survives a crash, a power cut and a full disk, and what can be lost.

### Does the gateway store my data?

Only for a short while and only on the gateway. The history keeps every read for a day and one row per minute for a week, for the status page's charts. The buffer keeps what the broker has not taken yet. Long-term storage is the job of whatever reads the broker.

### Can I send less than every read?

Yes. Reading and sending are set separately. A point can send every read, its latest value per interval, an aggregate per interval with minimum, maximum and average, or only changes beyond a deadband. [publish](configuration.md#publish) explains each mode.

### Which software can read the data?

Anything that subscribes to MQTT and parses JSON. The retained `$meta` message next to each point carries its name and unit, so a consumer can label values without a lookup table.

### Can it send to two brokers, or to something other than MQTT?

No. One gateway sends to one broker, and MQTT is the only output. Bridge brokers at the broker, and let a consumer of the broker feed a database or an API.

## Running it

### What hardware does it need?

Any always-on Linux machine with Docker: a mini PC, an industrial PC, a NAS, a server or a Raspberry Pi 4 or 5 with the 64-bit OS. On a test Pi with a few devices it uses about 130 MB of memory.

### Does it run on macOS or Windows?

For a trial, yes. On macOS `ot-gateway start` runs it in the background. On Windows `ot-gateway run` runs it in a terminal. Docker Desktop on either does not put a container on the LAN, so BACnet broadcasts do not reach it there. For a site, use Linux.

### Does it need internet access?

Yes, plan for a connection: a site that never has internet is [not supported today](#can-i-run-it-at-a-site-that-never-has-internet). A short outage is fine: the gateway keeps reading, and [values wait until the broker is back](#what-happens-when-the-broker-or-the-internet-connection-is-down). The site needs no inbound rule: every connection to the internet goes out from the gateway's machine. [Security](security.md#what-it-opens-on-the-network) lists what the gateway opens.

### Can I run it at a site that never has internet?

Not as a supported setup today, even with the broker and everything else on site. Reading devices and publishing to a local broker do not use the internet themselves, but the rest of the setup counts on it:

- **The time.** Every value carries the time it was read, from the machine's clock. Many small machines, most Raspberry Pis among them, have no battery-backed clock. After a power cut they start with the wrong time until a time server corrects it, and values read before that carry wrong timestamps. That server is usually on the internet; without one, the site needs its own, or a machine with a battery-backed clock.
- **Install and upgrades.** Both download the release. An image can be carried over by hand with `docker load` ([Install and upgrade](operations.md#upgrade)), but we do not test a whole site run that way.
- **Help from outside.** Remote access, and an AI agent that runs in the cloud, need a connection.

We have not tested a site that never has internet. Support may come later if sites need it: [open an issue](https://github.com/phocal-ai/ot-gateway/issues) and describe yours.

### How do I upgrade?

`ot-gateway upgrade` in the gateway's folder. It pulls the newest release, checks your config with it, switches over, waits until the points that had a value have one again, and goes back to the old release when they do not. [Upgrade](operations.md#upgrade) has the manual way.

### How do I see many gateways at once?

Every gateway keeps its health and its points' metadata retained on the broker. `ot-gateway gateways list --broker <url>` reads them back from any machine that reaches the broker, with no database or server in between. [See your whole fleet](fleet.md) shows it.

### Something does not work. Where do I start?

Run `ot-gateway doctor`. It runs every check in order, prints one line each and names the command to run next. [Troubleshooting](troubleshooting.md) goes from a symptom to its cause, and `ot-gateway explain <code>` explains any code a command printed.

### How do I report a bug?

`ot-gateway report draft --title "…" --what "…"` writes an issue text with names, addresses and secrets replaced by placeholders, and lists existing issues that match. Read it, then file it on [GitHub](https://github.com/phocal-ai/ot-gateway/issues). For a security problem, see [Report a vulnerability](security.md#report-a-vulnerability).
