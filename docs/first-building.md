# Your first building

From the list of values you want to values arriving on your broker, in five steps. For a script or an AI agent, with no questions asked, the same path is [Headless setup](headless.md). You need the demo running once first ([quick start](../README.md#quick-start)), so you know what success looks like.

## 1. Write down your points

Most projects start with a points list: a spreadsheet of what to read, from which device, how often. That list is all the gateway needs. [What the gateway needs from you](inputs.md) shows it in its smallest form, field by field. For each device, note:

| You need             | Example                 | Where to find it                                    |
| -------------------- | ----------------------- | --------------------------------------------------- |
| Its protocol         | Modbus TCP or BACnet/IP | the device's data sheet or the commissioning sheet  |
| Its address          | `192.168.1.50`          | the network plan, the device's display, your router |
| How often to read it | every 5 s               | what your use case needs; meters often 5–60 s       |

And for each point:

| You need       | Modbus example                  | BACnet example             |
| -------------- | ------------------------------- | -------------------------- |
| A name         | Energy meter active power       | Heat pump flow temperature |
| Where it lives | holding register 100, `float32` | found by `discover`        |
| Its unit       | kW                              | °C (usually found too)     |

Also note the broker your values should go to: its URL (`mqtt://` or `mqtts://` with TLS), and a username and password if it needs one. No broker yet? Start with the simulated devices and `ot-gateway demo`, or run [Mosquitto](https://mosquitto.org) next to the gateway.

## 2. Let `init` write the config

In a checkout (`pnpm ot-gateway …`) or anywhere the gateway is installed (`ot-gateway …`):

```bash
pnpm ot-gateway init
```

With no `ot-gateway.json` in the folder, a bare `ot-gateway` in a terminal starts `init` too. It sets up the project and nothing else:

1. **The folder.** `.` (this one) is the default, as create-next-app and create-turbo ask it; a name makes a new folder. `init .` and `init my-building` answer it up front.
2. **The broker.** `mqtt://localhost:1883` is suggested, and init says whether something answers there. Then whether the broker needs a username and password (no by default), and if so the username and the variable that holds the password.
3. **Site and building**, the first two parts of every topic. init shows the topic before it asks (`<site>/<building>/<device>/<point>`) and with your names after. Enter takes `my-site` and `my-building` (`--yes` gives `my-site` and `main`, as it always has), so pressing Enter through every question gives a working folder; the names can be changed in `ot-gateway.json` later, before anything subscribes to them.

It writes the folder and names the one next step, `discover`. Scripts and agents get the whole account instead, every file and the next commands, and with `--json` as data ([Headless setup](headless.md)).

## 2b. Let `discover` add the devices

In the gateway's folder:

```bash
pnpm ot-gateway discover
```

1. **The protocol.** BACnet/IP (the default: a Who-Is on this machine's network when the config sets none) or a Modbus TCP scan of a range (the LAN's /24 by default, read-only, as `discover modbus` does). BACnet listens at least 3 seconds and longer while new devices still answer, up to 30 (`--wait` sets the minimum). A points list is not a protocol: it goes in with `ot-gateway import` (step 3).
2. **Which points.** It lists every point it found by name, unit and object, all ticked: untick what the gateway should not read (space toggles, `a` ticks all or none). With more than 25 points it keeps them all and says so; leave out the ones you don't need later, on the status page or in `ot-gateway.json`. Nothing else is asked: points are read every 5 seconds (or sent by the device on change), and none takes commands until you allow it, one point at a time (`ot-gateway points allow-commands <device/point>`, or "Allow commands…" on the status page). Nothing is written to a device during discovery.
3. **When nothing is found** (or discovery cannot run, say another BACnet program holds UDP 47808), or you untick every point, it offers the protocols again, one BACnet device by its address (`ip` or `ip:port`, for a device on another subnet or port; `--address` asks it straight away), or none for now.
4. **What changes, then save.** When the config has devices already, it shows what the save changes on the broker, as `ot-gateway diff` does (new topics, and anything that moves). It saves after a yes: new devices after the ones there, new points of a device the config has after its own. Run it again whenever a device is added to the building.
5. **Next.** It stops there and names the commands for what comes next: `ot-gateway read` reads every point once (`--publish` also sends the values to the broker once), `ot-gateway run` starts the gateway in this terminal, and `ot-gateway up` under Docker on Linux, or `ot-gateway start` in the background on macOS.

Without a terminal, `discover` prints the draft as JSON and saves nothing, as before.

`ot-gateway discover --points-list points.csv` writes what discovery finds as a points list instead: delete the rows you don't need and import it, as in step 3. Its rows say `publish` `sample`, every read; change that column to `change` for a point that should send only changes, or to `aggregate` with `publish_s` (`900` for 15 minutes). With `--append` it adds to a list that exists already, say one with your Modbus rows: the list keeps its rows, columns and separator, gets the columns it lacks, and rows it has already are skipped, so one list holds every device. An EDE file from the BACnet engineering tool (the semicolon CSV most of them export) imports as it is, and `ot-gateway points from-ede building.csv > points.csv` turns it into a list to trim first; objects that are not points (schedules, trend logs) are left out. [`examples/building.ede.csv`](../examples/building.ede.csv) is one. A points list is CSV (Excel's "CSV" export works, with commas or semicolons) or the same columns as JSON, one object per point: `[{"device": "Main meter", "point": "Active power", "host": "192.168.1.50", "register": 100, "type": "float32"}]` (`ot-gateway points schema --json-schema` prints its JSON Schema).

It writes `ot-gateway.json` and checks it. The password is never in that file: put it in `ot-gateway.env` as `MQTT_PASSWORD=…` (or the name you chose).

## 3. Add your Modbus points

Modbus devices can't describe themselves, so their points come from your list. The quickest way is the list itself, saved as CSV with one row per point:

| device       | point           | unit | interval_s | host         | register | table | type    | byte_order | scale | alarm |
| ------------ | --------------- | ---- | ---------- | ------------ | -------- | ----- | ------- | ---------- | ----- | ----- |
| Energy meter | Active power    | kW   | 5          | 192.168.1.50 | 100      |       | float32 | CDAB       |       |       |
| Energy meter | Energy          | kWh  | 5          | 192.168.1.50 | 102      |       | uint32  | CDAB       | 0.1   |       |
| Energy meter | Breaker tripped |      | 5          | 192.168.1.50 | 0        | coil  |         |            |       | on    |

```bash
pnpm ot-gateway points template > points.csv  # every column and example rows, to fill in (--protocol modbus or bacnet: only its columns)
pnpm ot-gateway import points.csv --dry-run    # checks the list and prints its devices (alone, without an ot-gateway.json here)
pnpm ot-gateway import points.csv              # adds the devices to ot-gateway.json (replaced in one step, the old one kept as ot-gateway.json.bak)
pnpm ot-gateway import points.csv --replace    # after a fix in the list: its devices take the place of theirs in the config (what a list cannot carry, a writable point and its limits, goes with the old device)
```

Rows with the same `device` are one device. Optional columns: `port` (502), `unit_id` (1), `table` (`holding`, `input`, `coil` or `discrete`; a coil or discrete input is always `bool`, its default, so its `type` can stay empty), `alarm` (`on` for an alarm active when the value is true or not 0, like "Breaker tripped"; `off` for one active when it is false or 0, like a normally-closed contact; EDE files and `discover` leave it empty), `name` (the name to show when `point` is an id such as `active-power`, which is otherwise shown as "Active power"), `deadband`, `offset`, and `publish` (`sample`, `aggregate` or `change`) with `publish_s` (send the latest value, or an aggregate, every so many seconds: `900` for 15 minutes). BACnet points can go in the same list with `device_instance`, `object_type` and `object_instance` instead of `host`, `register` and `type`. Units such as `kW`, `kWh`, `°C` and `%` become their QUDT names, which go out in each point's `$meta`; `import` lists each unit once with the name it becomes, and says which it kept as written. `register` is 0-based, as in the config: a data sheet's 40101 is usually holding register 100. A mistake names its line, and nothing is written until the whole list makes a valid config. [`examples/points.csv`](../examples/points.csv) has an energy meter, a PV inverter and a heat pump. `ot-gateway points schema` prints every column with its allowed values (`--json` for scripts and agents, `--brief --json` for one short line per column); `import` names the columns it does not know and ignores them.

### Not sure of a register's type or byte order?

Read it once and see every way it can be read:

```bash
pnpm ot-gateway probe 192.168.1.50 100                # holding registers 100 and 101 of unit 1
pnpm ot-gateway probe 192.168.1.50 0 --table input --count 4 --unit-id 2   # 64-bit types too, another unit
```

Don't know the devices' addresses yet? `ot-gateway discover modbus 192.168.1.0/24` asks every address of the range on port 502 for one register (read-only, at most 20 requests a second, `--rate` to change it) and lists the Modbus TCP devices and unit ids that answer; without a range it asks each network of this machine (a /22 or smaller whole, a larger one by its /24). Without `--unit-ids`, a unit that answers on an address that is no Modbus gateway is asked once more, what it is: Read Device Identification (FC 43), which many meters and controllers answer with their vendor and product code. A refusal or no answer changes nothing, and the meters behind a gateway are never asked. A Modbus gateway in front of RS-485 meters is named as one: ask its meters with `--unit-ids 1-247`.

What a Modbus device holds comes from a **profile**, its model's register map (below): a BACnet device lists its own points, a Modbus device has no names on the wire. A unit whose vendor and product code a library profile names is **recognized** and drafted with that profile's points; `--profile <id>` gives a library model to the units it does not recognize (the meters behind a gateway, which are not asked), and `--profile ./bms-controller.json` a site's own register map. `--save all` then saves every unit with a profile into the config, read-only, as `discover --save all` does for BACnet devices (`discover bacnet --save all` is the same command by its protocol's name); a unit without one is listed as needing a profile and left out. `--save <id>` saves one unit, a unit without a profile with a placeholder point (register 0 as `uint16`), and `--dry-run` writes nothing. `--points-list modbus.csv` writes the same as a list instead: a profile's points as they are, one placeholder row for each other unit, to replace with the data sheet's registers; `--append` adds to a list you have. `--json` gives each unit with its `id` (what `--save` takes), what it said it is (`identity`), its `profile` and `rows`, the addresses that answered without a unit, and `next`.

It prints the registers in hex and decimal, then each type (`int16` to `float64`) in each byte order with its value, as a point with those settings would publish it before `scale`. NaN, infinite and implausible values (a float of `1.4e-41` or `2.6e+20`, the mark of a wrong word order) are marked, and the likeliest reading is pointed out, with a points list row to copy. Pick the line whose value matches the data sheet or the device's display, and write its `type` and `byte_order`. `probe` only reads, one request, and never writes; the address is 0-based as the list's `register`, and a refusal names the Modbus exception (`illegal data address` for a register the device does not have). `--json` gives the same for scripts and agents. Some devices take one Modbus TCP connection at a time: while a gateway polls one, `probe` may be refused or time out, so probe before adding the device, or stop the gateway for a moment.

### Meters with a profile

A profile is one device model's register map, written once from the vendor's manual: each point's name, register, table, type, unit, scale and how it is best sent. The [profile library](../profiles) ships with ot-gateway (`ot-gateway profiles list`), in git and in every release, so a model one site added reaches the next. A library profile can name what the model answers to Read Device Identification (`identification`: vendor name and product code), so `discover modbus` recognizes the device by itself; the demo room of `simulate modbus` is recognized that way, by the library profile `ot-gateway-demo-room`.

For a device model in the library, one row of a points list is enough: name the profile, and `*` takes all its points (or put one point's name in `point`, one row each):

| device    | point | interval_s | host         | unit_id | profile        |
| --------- | ----- | ---------- | ------------ | ------- | -------------- |
| Sub meter | \*    | 15         | 192.168.1.60 | 2       | eastron-sdm630 |

The row gives what differs per device (host, unit id, interval, what to send) and the profile gives the registers, types and units; a `byte_order`, `scale` or `unit` on the row still wins. `ot-gateway profiles list` shows the library and `ot-gateway profiles show eastron-sdm630` one profile's points. For a model that is not there, a profile can live next to the list as a draft (`profile: ./my-meter.json`, the format from `ot-gateway profiles schema`; an AI agent writes one from the manual's register table), and a reviewed one can go into the library (CONTRIBUTING.md, "Device profiles").

**A site's own register map.** A controller that an integrator programmed (an existing BMS that offers everything it knows through Modbus registers of its own choosing) is no model: two of the same product can hold different registers. Its map is a **site profile**, a `.json` file next to the config, written from the integrator's register table, with no `identification`, so it is never recognized and never goes into the library. Name it when discovering or in a list's `profile` column:

```bash
ot-gateway discover modbus 10.0.0.50 --profile ./bms-controller.json --save all
```

A large map that changes often can stay a points list instead: a profile is a points list for one device, kept where it can be reused.

Or add each device by hand under `devices` in `ot-gateway.json`:

```json
{
  "protocol": "modbus-tcp",
  "id": "energy-meter",
  "host": "192.168.1.50",
  "pollIntervalMs": 5000,
  "points": [
    {
      "id": "active-power",
      "name": "Energy meter active power",
      "unit": "unit:KiloW",
      "table": "holding",
      "address": 100,
      "dataType": "float32"
    }
  ]
}
```

`id`s become topic segments, so they are lowercase with `-` (`energy-meter`, `active-power`). Units are [QUDT](https://qudt.org) names such as `unit:KiloW`, `unit:DEG_C` or `unit:PERCENT`. [Configuration](configuration.md) has every option: scaling, byte order for meters that swap words, and what to send: every read (the default), the latest per interval, 15-minute aggregates or only real changes.

With a coding agent, the setup guide ([Set it up with any agent](agents.md)) reads a register list or data sheet and drafts these entries for you.

## 4. Check it, then run it

```bash
pnpm ot-gateway check     # every mistake, with where it is; nothing connects yet
pnpm ot-gateway read      # every point read once, to see the devices answer; nothing is published (--publish sends them once)
pnpm ot-gateway run       # start the gateway: in a terminal, an overview and then what changes (--verbose: the log)
```

`check` lists every mistake with its place in the file (`["devices"][0]["points"][1]["dataType"]`) and what it expected there. `read` asks each device once through the gateway's own drivers and prints a line per point, its value and unit or why it failed, then exits (with 1 when a point failed): `read <device>` or `read <device>/<point>` for fewer, `--json` for scripts. It needs no broker, and it only reads; `--publish` also sends each value read to its topic on the broker once (not retained, as the gateway sends a read), to see them arrive in an MQTT client. `run` starts polling and sending; stop it with Ctrl-C.

## 5. See your values arrive

In a second terminal:

```bash
pnpm ot-gateway status    # every device: ok, or failing with the reason
pnpm ot-gateway watch     # every message, as it reaches your broker
```

Or open the status page at <http://localhost:8080>. A device that stays `failing` says why: `connection` (wrong address or port, a firewall, or another program holds the device's only connection), `timeout` (it connected but does not answer: often a wrong unit ID), `protocol` (the device refused the request: often a wrong register, or, with `gateway_target_failed_to_respond`, a wrong unit ID behind a Modbus gateway). [Troubleshooting](troubleshooting.md) goes from each reason to its fix.

## Then keep it running

Once values flow, move the gateway onto a machine that stays on in the building, so it runs unattended and restarts by itself:

- **Any Linux machine with Docker** (a mini PC, a NAS, an industrial PC, a server): [Docker Compose](operations.md#docker-compose-recommended) with the same `ot-gateway.json`. `ot-gateway up` in the folder starts it and waits until every point has a value; `ot-gateway upgrade` moves it to a new release later.
- **A Mac that stays on:** `ot-gateway start` runs it in the background (Docker Desktop reaches no device on the LAN); `ot-gateway restart` makes it read a changed config, and `ot-gateway stop` stops it. It does not come back after a reboot, so for a building a Linux machine is better.
- **A Raspberry Pi:** [from a blank SD card](raspberry-pi-install.md), about an hour the first time.
- **Without Docker:** [systemd](operations.md#systemd-without-docker).
