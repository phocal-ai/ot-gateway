# See your whole fleet from the broker

Every gateway already keeps two kinds of retained messages on its broker: its health and the metadata of each of its points. `ot-gateway gateways` reads them back. So any machine that reaches the broker sees every gateway, which devices fail and why, and every point, with one command and nothing else to run: no database, no central server, no config, no SSH into the sites. An AI agent sees the same through MCP.

```mermaid
%% site: fleet-map
flowchart LR
  subgraph sites["Your sites"]
    direction TB
    a["v1/site-1/building-a/main"]
    b["v1/site-1/building-b/main"]
    c["site-2/plant/main<br/>last will: offline"]
  end
  broker[("Your MQTT broker<br/>retained: …/$gateway/&lt;id&gt;/health<br/>and …/&lt;point&gt;/$meta")]
  subgraph readers["Anywhere that reaches the broker"]
    direction TB
    cli["ot-gateway gateways list"]
    agent["an AI agent: gateways list over MCP"]
    software["your own software"]
  end
  sites -- "publish, retained" --> broker
  broker -- "subscribe, read-only" --> readers
```

## Three commands

```bash
export OT_GATEWAY_BROKER_URL=mqtts://broker.example:8883   # with OT_GATEWAY_BROKER_PASSWORD: the password goes to that broker only
ot-gateway gateways list --broker mqtts://broker.example:8883 --username viewer   # every gateway: online or offline, its devices by status
ot-gateway gateways status v1/site-1/building-b/main --broker mqtts://broker.example:8883 --username viewer   # one gateway: each device and why it fails, its machine
ot-gateway gateways points v1/site-1/building-b/main --broker mqtts://broker.example:8883 --username viewer   # its points from their retained $meta: name, unit, writable
```

`ot-gateway gateways export -o ~/Downloads/gateways.csv` writes the list as a CSV (or `--format json`), one row per gateway with its status, contract, start and last heartbeat, and devices by status ([Change the config](change-config.md)).

`--broker` checks the broker's certificate against the CAs the system trusts and sends no client certificate. For a broker with a private CA or one that asks for client certificates, run the commands in a folder whose `ot-gateway.json` names the broker and its certificate files under [`mqtt.tls`](configuration.md#tls) (`"devices": []` is enough), or name that config with `--config`.

A gateway that is gone for good stays on the list as offline, because the broker keeps its last health. `ot-gateway gateways forget v1/site-1/building-b/old` takes it off: it clears that retained health and the retained `$meta` of its points (`--dry-run` names the topics first). It refuses a gateway that is online, which would publish both again.

`gateways list` prints one line per gateway:

```text
3 gateways on mqtts://broker.example:8883
  v1/site-1/building-a/main  online      3 devices: 3 ok, up since 08:12:40, heartbeat 21 s ago
  v1/site-1/building-b/main  online      2 devices: 1 ok, 1 failing, up since 08:12:44, heartbeat 9 s ago
  v1/site-2/plant/main       offline     connection-lost
```

`gateways status` gives one of them with its machine, and exits with 1 when it is offline or a device fails. With `--all` it goes device by device:

```text
v1/site-1/building-b/main  online      2 devices: 1 ok, 1 failing, up since 08:12:44, heartbeat 9 s ago
  MQTT contract 2.2
  host: memory 139 MB, event-loop lag 5 ms, disk free 6012 MB, 52 °C
  energy-meter-1  ok, last read 4 s ago
  heat-pump-1     failing since 10:41:07 (timeout), last read 12 min ago
```

`gateways points --all` lists what it publishes:

```text
v1/site-1/building-b/main: 3 points on 2 devices
  energy-meter-1/active-power  Active power  [unit:KiloW]
  heat-pump-1/flow-temp        Flow temperature  [unit:DEG_C]
  heat-pump-1/setpoint         Room setpoint  [unit:DEG_C]  writable
```

A terminal lists only the failing devices and the writable points, the first few, and `--all` lists every one; a pipe and `--json` always do.

`offline` comes with its reason: `shutdown` after a clean stop, or `connection-lost` when the broker sent the gateway's last will because the gateway, its machine or its network went away. Add `--json` to any of them for the same in JSON ([what each field is](health-and-machine.md#every-gateway-on-a-broker)).

## Why it needs nothing else

The topics are the source of truth. A gateway publishes its health retained on `v1/site/building/$gateway/<id>/health` when it connects, every minute and within a second of a device changing status, and the broker publishes `offline` for it as its MQTT last will when it disappears. Each point's `$meta` is retained too and names the gateway that owns it. A command that subscribes to `v1/+/+/$gateway/+/health` and `v1/+/+/+/+/$meta` (with the default prefix; under every depth when the prefixes are not known) therefore gets the state of the whole fleet in one round trip, from the broker alone. [The MQTT contract](mqtt-contract.md) defines both messages.

That means:

- **No extra service.** Nothing to install, back up or keep up besides the broker you already run.
- **Read-only.** The commands only subscribe. A broker login that may read those two topic filters is enough, so give your laptop, a dashboard or an agent a `viewer` login that cannot publish.
- **Works from anywhere.** Your laptop, a CI job or a server in the cloud, as long as it reaches the broker. Outside a gateway's folder, name the broker with `--broker`; in one, the config's broker is used. With `--username`, the password comes from `OT_GATEWAY_BROKER_PASSWORD` (or `ot-gateway.env`), never from a flag, and goes only to the broker `OT_GATEWAY_BROKER_URL` names, so set both: `--broker` naming another broker fails with `broker-password-held` before it dials.
- **Honest when stale.** A gateway that lost power cannot report it, but its last will can: it shows `offline` within the broker's keepalive timeout, and `heartbeat … ago` shows when an online one last spoke.

Your own software can read the same topics the same way: [the MQTT contract](mqtt-contract.md) publishes a JSON Schema for each.

## With an AI agent

`ot-gateway mcp` serves the CLI's commands as MCP tools; `gateways list`, `gateways status` and `gateways points` go through its `otg` tool, which runs the commands that only read. Install the CLI globally and add the server once, for every folder:

```bash
npm i -g ot-gateway
claude mcp add -s user ot-gateway -- ot-gateway mcp   # Claude Code; other MCP clients take the same command
```

Then ask in plain words:

```text
> Which of our gateways on mqtts://broker.example:8883 need attention? Log in as viewer.

  otg gateways list    3 gateways: 2 online, 1 offline
  otg gateways status  v1/site-1/building-b/main

Two of three need a look:
- v1/site-1/building-b/main is running, but heat-pump-1 has failed since 10:41 with a timeout:
  the device connects and does not answer. Check it is powered and its BACnet settings unchanged.
- site-2/plant/main went offline with connection-lost: the gateway, its machine or its network went away.
  On that machine, ot-gateway status says which.
v1/site-1/building-a/main is fine: 3 of 3 devices ok.
```

Each tool returns the command's `--json`, so the agent reads the same fields you would. The commands take `--broker` and `--username` (the password still comes from `OT_GATEWAY_BROKER_PASSWORD`, and goes only to the broker `OT_GATEWAY_BROKER_URL` names, so an agent cannot send it to a broker of its own), and they only read: nothing in them can change a gateway or a device. [Headless setup](headless.md#as-mcp-tools) lists every tool.

## When it says something else

| Code                | What it means                                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-broker`         | No `--broker`, and no config in this folder to take one from.                                                                                                                         |
| `subscribe-refused` | The login may not read the health or `$meta` topics: grant read on `{prefix}/$gateway/+/health` and `{prefix}/+/+/$meta` (`v1/+/+/…` with the default prefix).                        |
| `gateway-not-found` | No gateway of that name keeps its health on this broker: `gateways list` shows names.                                                                                                 |
| `gateway-ambiguous` | Several gateways share that id: name it as `v1/site/building/id`.                                                                                                                     |
| `gateway-offline`   | `gateways status`: the gateway stopped (`shutdown`) or went away (`connection-lost`).                                                                                                 |
| `gateway-unhealthy` | `gateways status`: the gateway runs and a device fails; the report says which and why.                                                                                                |
| `health-unreadable` | Its health is not a message this CLI reads: a newer release, one from before MQTT contract 2.0, or something else publishes there. Bring the CLI and the gateway to the same release. |

`ot-gateway explain <code>` says more about each, and [Troubleshooting](troubleshooting.md#codes) lists them all.
