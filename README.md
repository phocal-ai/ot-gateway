# OT Gateway

**A source-available OT gateway for buildings and industrial sites, set up and debugged with your AI agent.**

OT Gateway reads the meters and controllers of a building or a plant over Modbus TCP, BACnet/IP and BACnet/SC and sends their values to your MQTT broker as clean, named values with units. It runs as one container on a Raspberry Pi, an industrial PC or any Linux machine with Docker, and it keeps values when the connection drops.

**[Read the docs](https://ot-gateway.com/docs)**, or start with [Getting started](docs/getting-started.md).

> OT is operational technology: the controllers, meters and field buses that run a building or a plant. OT Gateway sits between them and your IT.

> [!NOTE]
> OT Gateway is early. Modbus TCP, BACnet/IP and BACnet/SC reads, MQTT 5 and 3.1.1, store-and-forward, guarded writes, the `ot-gateway` CLI and its MCP server work. The [changelog](CHANGELOG.md) has what each release changed.

## What it does

- **Reads your devices.** Modbus TCP and BACnet/IP, including BACnet change-of-value, and BACnet/SC devices through the site's hub. BACnet devices are found by themselves, Modbus devices from a points list or a device profile.
- **Sends clean values.** Every value goes to `v1/site/building/device/point` with its unit, and a retained `$meta` message carries its name, what it is (a Brick class and Haystack tags, checked against the published vocabularies) and the equipment it belongs to. Your software gets the same shape for every device ([the MQTT contract](docs/mqtt-contract.md), [equipment](docs/configuration.md#equipment)).
- **Keeps running unattended.** Retries, store-and-forward in SQLite when the broker is away, and a status page that says what broke and why.
- **Writes only when you say so.** Every point is read-only until you allow commands on it, one point at a time, with limits ([security](docs/security.md)).
- **Works with your AI agent.** Every command answers in `--json`, and `ot-gateway mcp` offers them as MCP tools to any agent ([set it up with any agent](docs/agents.md)).

## Try it

One minute, no devices and no broker needed:

```bash
docker run --rm -it -p 127.0.0.1:8080:8080 ghcr.io/phocal-ai/ot-gateway demo
```

Or with Node.js 22.18 or newer: `npx ot-gateway demo`.

The demo simulates an energy meter, a heat pump, a controller running two air handlers and two PV inverters, runs the gateway against them and prints every message a test broker receives:

```text
v1/demo-site/building-a/heat-pump-1/flow-temp {"value":35.44,"ts":1793631666939,"unit":"unit:DEG_C"}
v1/demo-site/building-a/energy-meter-1/breaker-tripped {"value":true,"ts":1793631666942}
```

Open the status page at <http://localhost:8080> to see every device and point.

## Set it up for your site

**With an AI agent.** Install the MCP server for your agent ([Claude Code, Cursor, VS Code, Codex and others](docs/agents.md)), then tell it what you know:

```text
Set up OT Gateway for my site with the ot-gateway MCP server: follow its setup guide.
My devices: BACnet/IP on this network. Broker: mqtts://broker.example:8883, user gateway.
```

**With the CLI.** Four commands in a folder of its own:

```bash
npx ot-gateway init .       # asks for the broker, the site and the building
npx ot-gateway discover     # finds BACnet devices, or scans for Modbus TCP devices
npx ot-gateway read         # reads every point once
npx ot-gateway run          # starts the gateway
```

[Your first building](docs/first-building.md) walks through each step. When values flow, `ot-gateway up` runs the gateway under Docker Compose on a machine that stays on ([Install and upgrade](docs/operations.md), [Raspberry Pi](docs/raspberry-pi-install.md)).

## Docs

| To                                  | Read                                                                                                                                                 |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Understand what it does             | [How it works](docs/how-it-works.md), [FAQ](docs/faq.md)                                                                                             |
| Set up a first site                 | [Getting started](docs/getting-started.md), [Your first building](docs/first-building.md)                                                            |
| Run it for good                     | [Recommended setup](docs/recommended-setup.md), [Install and upgrade](docs/operations.md), [Install on a Raspberry Pi](docs/raspberry-pi-install.md) |
| Fix something                       | [Troubleshooting](docs/troubleshooting.md)                                                                                                           |
| Look up a config key or a topic     | [Configuration](docs/configuration.md), [The MQTT contract](docs/mqtt-contract.md)                                                                   |
| Check devices, brokers and security | [Supported devices](docs/supported-devices.md), [Security](docs/security.md)                                                                         |

## How it is built

OT Gateway is built on [Effect](https://effect.website) 4 for TypeScript. The Modbus, BACnet (BACnet/IP and BACnet/SC) and MQTT stacks are written in-house, with no third-party protocol libraries, and every driver has a simulator, so the whole gateway is tested without hardware. [docs/VISION.md](docs/VISION.md) explains the design and the path to v1.0, and [docs/verification.md](docs/verification.md) how it is checked.

| Package                                       | What it does                                                                              |
| --------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [`@ot-gateway/core`](packages/core)           | Point model, config schema, normalization, topics, polling pipeline, health               |
| [`@ot-gateway/modbus`](packages/modbus)       | Modbus TCP: codec, client, driver and simulator                                           |
| [`@ot-gateway/bacnet`](packages/bacnet)       | BACnet/IP and BACnet/SC: discovery, ReadProperty(Multiple), COV, WriteProperty, simulator |
| [`@ot-gateway/mqtt`](packages/mqtt)           | MQTT 5 and 3.1.1: codecs, client and test broker                                          |
| [`@ot-gateway/buffer`](packages/buffer)       | Store-and-forward: the SQLite outbox that keeps values while the broker is away           |
| [`@ot-gateway/history`](packages/history)     | SQLite history of every read, behind the status page's charts                             |
| [`@ot-gateway/simulator`](packages/simulator) | Simulated devices for tests and demos                                                     |
| [`@ot-gateway/api`](packages/api)             | The local HTTP API's contract, shared by the gateway and the status page                  |
| [`@ot-gateway/gateway`](apps/gateway)         | The ready-to-run gateway and the `ot-gateway` CLI                                         |
| [`@ot-gateway/web`](apps/web)                 | The local status page                                                                     |
| [`@ot-gateway/site`](apps/site)               | The docs site at ot-gateway.com/docs, rendered from `docs/`                               |

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first, and [CLAUDE.md](CLAUDE.md) if you work with an AI coding assistant. From a checkout, `pnpm install` and `pnpm demo` run the demo.

## License

The [Functional Source License 1.1](LICENSE) (FSL-1.1-ALv2). You may use, change and run OT Gateway for any purpose except making it available to others in a commercial product or service that competes with it, or with another product or service of ours built on it; LICENSE has the exact terms. Two years after a release is published, that release becomes Apache 2.0. Two parts others build on are under the [Apache License 2.0](packages/api/LICENSE) instead: the HTTP API's contract in `packages/api` and [the MQTT contract's JSON Schemas](docs/mqtt-contract/LICENSE) in `docs/mqtt-contract/`. The reference sources under `repos/` keep their own licenses.
