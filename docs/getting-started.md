# Getting started

OT Gateway reads the meters and controllers of a building or a plant over Modbus TCP, BACnet/IP and BACnet/SC and sends their values to your MQTT broker. This page takes you from nothing to a gateway that reads your own devices. The demo takes a minute. A first real device takes about fifteen.

New to the idea? [How it works](how-it-works.md) explains it with one example building.

## What you need

| For                 | You need                                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| The demo            | Docker, or Node.js 22.18 or newer. No devices and no broker.                                          |
| Your own devices    | A computer on the same network as the devices, and what you know about them: addresses, a points list |
| Somewhere to send   | An MQTT broker (version 5 or 3.1.1). [Mosquitto](https://mosquitto.org) on the same machine will do.  |
| Running it for good | A Linux machine with Docker that stays on at the site. A Raspberry Pi 4 or 5 is enough.               |

The `ot-gateway` command is the same everywhere. Pick the way that fits the machine:

```bash
npx ot-gateway <command>        # Node.js, nothing installed
npm i -g ot-gateway             # or install it once, then: ot-gateway <command>
```

On a machine with Docker and no Node.js, such as a Raspberry Pi, a short script runs the same command from the container image. [Install and upgrade](operations.md#docker-compose-recommended) has its one-line install.

`ot-gateway --help` lists every command.

## 1. See it work

```bash
docker run --rm -it -p 127.0.0.1:8080:8080 ghcr.io/phocal-ai/ot-gateway demo
```

Or, with Node.js:

```bash
npx ot-gateway demo
```

The demo is a small site on your computer. It simulates an energy meter on Modbus, a heat pump on BACnet, a BACnet controller that runs two air handlers (each point's `$meta` names its air handler in `equip`) and two PV inverters, runs the gateway against them and starts a test broker to receive what the gateway sends. Nothing leaves your machine. The terminal prints every message the broker receives:

```text
[retained] v1/demo-site/building-a/heat-pump-1/flow-temp/$meta {"name":"Flow temperature","unit":"unit:DEG_C",...}
v1/demo-site/building-a/heat-pump-1/flow-temp {"value":35.44,"ts":1793631666939,"unit":"unit:DEG_C"}
v1/demo-site/building-a/energy-meter-1/breaker-tripped {"value":true,"ts":1793631666942}
v1/demo-site/building-a/energy-meter-1/energy {"value":49646,"ts":1793631720005,"unit":"unit:KiloW-HR"}
```

Each line is a topic and a JSON message. The topic always has the same shape, `v1/site/building/device/point`, and the `$meta` message next to each point carries its name and unit. [The MQTT contract](mqtt-contract.md) lists every topic and field.

The gateway reads every device every 10 seconds. It sends states such as the breaker when they change, and measurements once a minute.

## 2. Look around

Open the status page at <http://localhost:8080> while the demo runs. It has five tabs, and each answers one question:

```mermaid
%% site: status-page-tabs
flowchart LR
  status["<b>Status</b><br/>Is everything working?<br/>alarms, broker, devices, what broke lately"]
  points["<b>Points</b><br/>What is this value now?<br/>every point live, with its history"]
  messages["<b>Messages</b><br/>What reaches the broker?<br/>the latest message on each topic"]
  logs["<b>Logs</b><br/>What did the gateway say?<br/>warnings and errors, searchable, to copy"]
  settings["<b>Settings</b><br/>What do I want to change?<br/>add, find or upload devices, test, save"]
```

Click a device or a point to open its details in a side panel. [The status page](status-page.md) describes every tab.

Stop the demo with Ctrl-C before the next step. It holds the BACnet port that discovery needs.

## 3. Read your own devices

There are three ways to set up a gateway for your own site. They write the same folder: `config/ot-gateway.json` with the config, and `config/ot-gateway.env` with the broker password.

### With an AI agent

Give your agent the `ot-gateway` MCP server ([Set it up with any agent](agents.md) has the install line for each), then tell it what you know:

```text
Set up OT Gateway for my site with the ot-gateway MCP server: follow its setup guide.
My devices: BACnet/IP on this network. Broker: mqtts://broker.example:8883, user gateway.
```

The agent asks for what is missing, finds the devices, checks the config and runs the gateway until every point has a value. It makes no point writable unless you name the point, and it never sees the broker password. You type that into `ot-gateway secret set broker-password` yourself.

### With the CLI

Four commands, in a folder of its own:

```bash
mkdir my-site && cd my-site
npx ot-gateway init .       # asks for the broker, the site and the building
npx ot-gateway discover     # finds BACnet devices, or scans a range for Modbus TCP devices
npx ot-gateway read         # reads every point once and prints the values
npx ot-gateway run          # starts the gateway in this terminal
```

`discover` finds BACnet/IP devices and their points with a broadcast. Modbus devices carry no names, so their points come from a points list that you import with `ot-gateway import points.csv`, or from a device profile. [Your first building](first-building.md) walks through each step.

### In the browser

Run `npx ot-gateway init .` and `npx ot-gateway run`, then open the status page. While the config has no devices, the Status tab shows a guide in three steps. The Settings tab finds BACnet devices, adds a Modbus device by hand and takes a points list or an EDE file as an upload. Saving applies the change without a restart.

## 4. Check that values arrive

```bash
npx ot-gateway status    # every device, ok or failing with the reason
npx ot-gateway watch     # every message as it reaches your broker
npx ot-gateway doctor    # every check in order, and the command to run next
```

A device that stays `failing` says why. [Troubleshooting](troubleshooting.md) goes from each reason to its fix, and `ot-gateway explain <code>` prints the same for one code.

## 5. Keep it running

A gateway in a terminal stops when the terminal closes. For a site, move the folder to a machine that stays on and start it there:

```bash
ot-gateway up        # Docker Compose on Linux: starts it and waits until every point has a value
ot-gateway upgrade   # later: move to the newest release, and back when values stop
```

`up` writes `compose.yaml` when the folder has none. The container restarts after a crash and at boot. On macOS, `ot-gateway start` runs the gateway in the background instead, because Docker Desktop reaches no device on the LAN.

[Recommended setup](recommended-setup.md) is the whole picture for a site that runs unattended: the machine, the network, the broker, writes, monitoring and upgrades, with a checklist for the day you leave. [Install on a Raspberry Pi](raspberry-pi-install.md) starts from a blank SD card.

## Where to go next

- [Recommended setup](recommended-setup.md): how we recommend running one gateway per building, unattended.
- [Supported devices and brokers](supported-devices.md): what the gateway reads and writes today, and what it does not.
- [The MQTT contract](mqtt-contract.md): what your software receives, with a JSON Schema for each message.
- [Security](security.md): what the gateway opens on the network, and how writes to devices are guarded.
- [FAQ](faq.md): short answers to the questions that come up first.
- [Configuration](configuration.md): every key of `ot-gateway.json`.
