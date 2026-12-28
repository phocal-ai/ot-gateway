# Your first building

From the values you want to values arriving on your broker, in five steps. Run the demo once first ([Getting started](getting-started.md)), so you know what success looks like. For a script or an AI agent, with no questions asked, the same path is [Headless setup](headless.md).

The gateway needs three things from you, and everything else has a default:

```mermaid
%% site: inputs-overview
flowchart LR
  where["<b>1</b> Where the values go<br/>site, building, broker URL"] --> gw["OT Gateway"]
  what["<b>2</b> What to read<br/>the points list: one row per value"] --> gw
  how["<b>3</b> How to send it<br/>optional: how often, every read,<br/>on change or as an aggregate"] --> gw
  gw --> out["one topic and one message per value<br/>on your MQTT broker"]
```

You never give topics (they follow from your names), ports and ids that have a usual value, or anything writable. Every point is read-only until you allow commands on it.

## 1. Write the folder with `init`

In an empty folder:

```bash
npx ot-gateway init .
```

It asks three questions:

| Question     | Example                       | What it is for                                                   |
| ------------ | ----------------------------- | ---------------------------------------------------------------- |
| The broker   | `mqtts://broker.example:8883` | where the values go, with a username if the broker needs one     |
| The site     | `site-1`                      | the first part of every topic (`v1/site-1/…`): a campus, a plant |
| The building | `building-a`                  | the second part: a building or a hall on that site               |

No broker yet? Accept the suggested `mqtt://localhost:1883` and run [Mosquitto](https://mosquitto.org) next to the gateway.

`init` writes `config/ot-gateway.json`, the config, and `config/ot-gateway.env` for secrets. The broker password never goes in the config. Put it in with `npx ot-gateway secret set broker-password`, which asks for it without showing it.

## 2. Add your BACnet devices

BACnet devices describe themselves, so the gateway finds them:

```bash
npx ot-gateway discover
```

Choose BACnet/IP. It lists every device and point it found, with names and units, all ticked. Untick what you don't need, look at what changes, and save. Nothing is written to a device.

Found nothing? The devices may be on another subnet. `ot-gateway doctor network` shows what this machine can reach, and [Troubleshooting](troubleshooting.md#bacnetip-devices) has the fixes. An EDE file from the engineering tool also works: `ot-gateway import building.ede.csv`.

## 3. Add your Modbus devices

Modbus devices carry no names, so their points come from a **points list**: a CSV file with one row per value. This is the smallest list that works:

```csv
device,point,unit,host,register,type
Energy meter 1,Active power,kW,192.168.1.50,100,float32
Energy meter 1,Energy,kWh,192.168.1.50,102,uint32
```

Rows with the same `device` are one device. The fields you need:

| Field      | What it is                                                              |
| ---------- | ----------------------------------------------------------------------- |
| `device`   | a name you choose for the device                                        |
| `point`    | a name you choose for the value                                         |
| `host`     | the device's IP address                                                 |
| `register` | the register's address, counted from 0: a manual's 40101 is usually 100 |
| `type`     | how the number is stored: `float32`, `uint16`, `int32` and so on        |
| `unit`     | optional: `kW`, `°C`, `%`                                               |

Then add it to the config:

```bash
npx ot-gateway import points.csv --dry-run   # check the list first
npx ot-gateway import points.csv             # add its devices to the config
```

A mistake names its line, and nothing is written until the whole list is valid. After a fix in the list, `import points.csv --replace` puts its devices in place of the ones in the config. `ot-gateway points template > points.csv` gives you a list to fill in, and `ot-gateway points schema` lists every column with its default.

Three things help when you don't know a device's details:

- **Don't know the address?** `ot-gateway discover modbus 192.168.1.0/24` finds the Modbus devices on a range, read-only.
- **Not sure of a register's type?** `ot-gateway probe 192.168.1.50 100` reads it once and shows the value in every type and byte order. Pick the one that matches the device's display.
- **A common meter?** It may have a profile with its whole register map. See [Meters with a profile](#meters-with-a-profile) below.

BACnet rows can go in the same list, with `device_instance`, `object_type` and `object_instance` instead of `host`, `register` and `type`.

### Every column

Most rows need only the fields above. The others have a usual value. For a Modbus row:

| Field        | Default | What it is                                                                                            |
| ------------ | ------- | ----------------------------------------------------------------------------------------------------- |
| `table`      | holding | `holding`, `input`, `coil` or `discrete`. A coil or a discrete input is on or off and needs no `type` |
| `port`       | 502     | the TCP port                                                                                          |
| `unit_id`    | 1       | the Modbus unit id, for a device behind a Modbus gateway                                              |
| `byte_order` | ABCD    | the order of the bytes in a value wider than one register (`CDAB` is common on meters)                |

For a BACnet row:

| Field             | Needed | What it is                                                                                                                           |
| ----------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `device_instance` | yes    | the device's number on the BACnet network                                                                                            |
| `object_type`     | yes    | the kind of object: `analog-input`, `binary-value`, `multi-state-input` and so on                                                    |
| `object_instance` | yes    | the object's number within its type                                                                                                  |
| `address`         | no     | the device's IP address (`ip` or `ip:port`), only when the gateway cannot find it by itself                                          |
| `network`, `mac`  | no     | for a device behind a BACnet router, such as an MS/TP controller: its network number and its address there. `discover` fills them in |

`ot-gateway points schema` prints every column with its allowed values.

### Meters with a profile

A profile is one device model's register map, written once from the vendor's manual. The [profile library](../profiles) ships with every release (`ot-gateway profiles list`, `ot-gateway profiles show <id>`). For a model in the library, one row is enough: name the profile, and `*` takes all its points.

| device    | point | interval_s | host         | unit_id | profile        |
| --------- | ----- | ---------- | ------------ | ------- | -------------- |
| Sub meter | \*    | 15         | 192.168.1.60 | 2       | eastron-sdm630 |

`discover modbus` recognizes a model whose profile names what the device answers when asked what it is. A controller an integrator programmed is no model, so its register map is a site profile, a `.json` file next to the config: `ot-gateway discover modbus 10.0.0.50 --profile ./bms-controller.json --save all`.

### What one row becomes

Your names become the topic. Each read sends one message there, and a retained `$meta` message tells any subscriber the point's name and unit:

```mermaid
%% site: inputs-row
flowchart LR
  row["the row<br/>device: Main meter<br/>point: Active power<br/>unit: kW<br/>host, register, type"] --> topic["the topic<br/>v1/site-1/building-a/main-meter/active-power"]
  topic --> value["every read<br/>{ value: 12.4, ts: …, unit: unit:KiloW }"]
  topic --> meta["once, kept by the broker: …/$meta<br/>{ name: Active power, unit: unit:KiloW, writable: false, … }"]
```

### How often, and what to send

By default every device is read every 5 seconds and every read is sent. Add a column only where you want something else:

| You want                               | Add to the row                           |
| -------------------------------------- | ---------------------------------------- |
| to read every 30 seconds               | `interval_s` `30`                        |
| a message only when the value changes  | `publish` `change`, `deadband` `0.2`     |
| one summary (min, max, avg) per 15 min | `publish` `aggregate`, `publish_s` `900` |
| a counter's reading per 15 minutes     | `publish` `sample`, `publish_s` `900`    |
| the raw number scaled                  | `scale` `0.1`                            |
| the point treated as an alarm          | `alarm` `on`                             |

[Configuration](configuration.md) has every option.

## 4. Check it, then run it

```bash
npx ot-gateway check     # every mistake in the config, with where it is
npx ot-gateway read      # every point read once, to see the devices answer
npx ot-gateway run       # start the gateway in this terminal
```

`read` needs no broker and only reads. `run` starts reading and sending; stop it with Ctrl-C.

## 5. See your values arrive

In a second terminal:

```bash
npx ot-gateway status    # every device: ok, or failing with the reason
npx ot-gateway watch     # every message, as it reaches your broker
```

Or open the status page at <http://localhost:8080>. A device that stays `failing` says why:

- `connection`: a wrong address or port, a firewall, or another program holds the device's only connection.
- `timeout`: it connected but does not answer, often a wrong unit id.
- `protocol`: the device refused the request, often a wrong register.

[Troubleshooting](troubleshooting.md) goes from each reason to its fix.

## Then keep it running

A gateway in a terminal stops when the terminal closes. Move the folder to a machine that stays on in the building:

- **Linux with Docker** (a mini PC, an industrial PC, a server): `ot-gateway up` starts it under Docker Compose and waits until every point has a value. [Install and upgrade](operations.md) has the details.
- **A Raspberry Pi:** [Install on a Raspberry Pi](raspberry-pi-install.md), from a blank SD card.
- **A Mac:** `ot-gateway start` runs it in the background, because Docker Desktop reaches no device on the LAN. It does not come back after a reboot, so for a building a Linux machine is better.

## One thing, three names

The points list, the status page and the config file describe the same settings. When you move between them, this is the map:

| Points list column                 | Status page field                      | Config key (`ot-gateway.json`)                      |
| ---------------------------------- | -------------------------------------- | --------------------------------------------------- |
| `device`                           | Id                                     | `id` of the device                                  |
| `point`, `name`                    | Id, Name                               | `id`, `name` of the point                           |
| `host`, `port`, `unit_id`          | Host, Port, Unit id                    | `host`, `port`, `unitId`                            |
| `register`                         | Address                                | `address` of the point                              |
| `table`, `type`, `byte_order`      | Table, Data type, Word order           | `table`, `dataType`, `byteOrder`                    |
| `device_instance`                  | Device instance                        | `deviceInstance`                                    |
| `address` (the device's IP)        | Address                                | `address` of the device                             |
| `network`, `mac`                   | not in the form; kept as they are      | `network`, `mac` of a device behind a BACnet router |
| `object_type`, `object_instance`   | Object type, Instance                  | `objectType`, `instance`                            |
| `interval_s` (seconds)             | Read every (seconds)                   | `pollIntervalMs` (milliseconds)                     |
| `publish`, `publish_s`, `deadband` | Send, Every (seconds), Smallest change | `publish`: `mode`, `intervalMs`; `deadband`         |
| `unit`, `scale`, `offset`, `alarm` | Unit, Multiply by, Then add, Alarm     | `unit`, `scaling`: `factor`, `offset`; `alarmWhen`  |

Mind the word "address": for a Modbus point it is the register, for a BACnet device it is the IP address. The [configuration reference](configuration.md) has every config key.
