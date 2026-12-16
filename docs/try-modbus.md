# Try Modbus with two machines

The same demo room as [Try BACnet with two machines](try-bacnet.md), over Modbus TCP: run a simulated device on one machine (a Raspberry Pi, say) and the gateway on another (your laptop). The gateway finds the device on the network, reads its five values and writes a setpoint back. Half an hour, no building needed.

## The simulated device

`ot-gateway simulate modbus` is one Modbus TCP device, unit id 1 on TCP port 502, the "Demo room" with the same five points as the BACnet one. Modbus has no names on the wire, so the points sit at fixed registers. Addresses are 0-based (the points list's `register` column), and every float32 is high word first (`ABCD`, the gateway's default byte order):

| Registers        | Point                | What it does                                                                                          |
| ---------------- | -------------------- | ----------------------------------------------------------------------------------------------------- |
| input 0-1        | Room temperature     | °C, float32, read-only. Rises 0.6 K a minute while the heating runs, falls 0.3 K a minute otherwise   |
| holding 0-1      | Temperature setpoint | °C, float32, writable from 5 to 35; 21, 22 and 20 in turn every 7 minutes, a written one holds for 15 |
| discrete input 0 | Heating              | Read-only. On below the setpoint by 0.5 K, off above it by 0.5 K: switches every few minutes          |
| input 2-3        | Heating power        | kW, float32, read-only. 2 while the heating runs, 0 otherwise                                         |
| input 4-5        | Heating energy       | kWh, float32, read-only. A meter's counter of what the heating used, from 1250                        |

It answers Read Device Identification (FC 43) with vendor `ot-gateway` and product code `demo-room`, as many real meters answer with theirs. Its register map is the library profile `ot-gateway-demo-room` (`ot-gateway profiles show ot-gateway-demo-room`), which names that vendor and product, so `discover modbus` recognizes the device exactly as it recognizes a real meter whose model has a profile, and drafts (or, with `--save`, saves) its five points. A device whose model has no profile is found too, and listed as needing one ([Your first building](first-building.md), "Meters with a profile").

The room behaves exactly as the BACnet one: the heating switches every few minutes around the setpoint, the setpoint moves on its own every 7 minutes, and a written setpoint switches the heating within a second. The device answers FC 01 to 04 (reads), 06 and 16 (writes) and 43 (identification), and prints every write it takes or refuses.

A write that would leave the setpoint not a number, infinite or outside 5 to 35 °C is refused with exception 03 (illegal data value), as a device refuses a value out of range, and the setpoint stays as it was. Write both registers in one request (FC 16, as `ot-gateway write` does); a single register (FC 06) is taken too, when the float it leaves with the other half is a setpoint in range. Another unit id gets exception 0B, as from a Modbus gateway with no device behind that id.

## 1. Start the device

On the machine that plays the device (the Pi), with Docker:

```bash
docker run --rm -it -p 502:502 --name ot-gateway-simulate-modbus ghcr.io/phocal-ai/ot-gateway simulate modbus
```

Modbus TCP needs no broadcast, so the port is published rather than shared with `--network host`. The image runs as a user that is not root, and on Linux such a process may not listen on a port below 1024 on the host's network; in a container of its own, as here, Docker allows it. The container has an address of its own that no other machine reaches: the device says so instead of listing it, and from the laptop you use the address of the machine Docker runs on (`hostname -I` on a Pi lists it).

Or with Node 22.18 or later:

```bash
npx ot-gateway simulate modbus --port 1502
```

Port 502 needs root on Linux, so outside Docker take 1502 there (the device says so if 502 is not allowed), and add `:1502` to the address in every command below. It prints its registers, this machine's networks (wired first; a `169.254` address is named a direct cable) and the commands to find, read and save it. Stop it with Ctrl+C (`docker stop ot-gateway-simulate-modbus` from another terminal).

## 2. Find it

On the other machine (the laptop), in a new folder:

```bash
mkdir demo-room && cd demo-room
```

```bash
npx ot-gateway discover modbus 192.168.1.20
```

with the address the device printed, or with Docker the address of the machine Docker runs on (`192.168.1.20:1502` on port 1502; a range such as `192.168.1.0/24` asks every address of the network, read-only and rate-limited). It lists the device with `unit 1` as `recognized as ot-gateway Demo room Modbus (ot-gateway-demo-room)`, by what it says it is; `--save all` on the same command saves its five points into a config (step 3). To see how a register reads, `probe` reads it once and shows every type and byte order:

```bash
npx ot-gateway probe 192.168.1.20 0 --table input
```

`float32 ABCD 19.6 <- likeliest` is the room temperature.

## 3. A broker, a config and the device in it

A broker on the laptop and a config with no devices yet, as for BACnet:

```bash
docker run -d --name mosquitto -p 1883:1883 eclipse-mosquitto:2 mosquitto -c /mosquitto-no-auth.conf
```

```bash
npx ot-gateway init . --yes --site home --broker mqtt://localhost:1883 --devices none
```

Then find the device and save it into the config in one step, as `discover --save all` saves a BACnet device:

```bash
npx ot-gateway discover modbus 192.168.1.20 --save all
```

(`192.168.1.20:1502` on port 1502. Without an address it scans each network of this machine, a /22 or smaller whole and a larger one by its /24: a /24 takes about 13 seconds at 20 requests a second, a /22 under a minute. `--dry-run` says what it would add and writes nothing.) (With another unit id, `--unit-ids 7` asks only that one: `discover modbus 192.168.1.20 --unit-ids 7 --save all`. Units asked by their ids are asked what they are after the last unit id, until one gives no answer at all, as a serial line that does not carry the question would for each; of units that all answer alike, which may be one device that ignores the unit id, only the first is asked.) It saves the device `Demo room Modbus` (id `demo-room-modbus`, so it sits next to a BACnet room in one gateway) with the same point names, ids and units the BACnet room gets from `discover`, and the same publishing: the device read every 10 seconds, the temperature and the power sent as each minute's aggregate, the energy counter as its reading at the minute, the setpoint and the heating when they change. Nothing is writable. `all` saves every unit with a profile, the same rule as for any Modbus device: one that answered without a profile is listed as needing one (`--profile <library id or file.json>`), never saved with registers nobody named. Of an address whose unit ids all answered alike, which may be one device that ignores the unit id, `all` saves the first unit only and names the others with the command that saves them by id, for meters behind a gateway that do read alike.

```bash
npx ot-gateway points allow-commands demo-room-modbus/temperature-setpoint --min=15 --max=28
npx ot-gateway read demo-room-modbus
```

```
demo-room-modbus/room-temperature      19.71 °C
demo-room-modbus/temperature-setpoint  21 °C
demo-room-modbus/heating               on
demo-room-modbus/heating-power         2 kW
demo-room-modbus/heating-energy        1250.012 kWh

5 points of 1 device read in 6 ms
```

### Or as a points list

The same five points as a file, to keep, edit or import elsewhere. The device prints the command, and it starts no device:

```bash
npx ot-gateway simulate modbus --points-list 192.168.1.20 --output points.csv
```

(`192.168.1.20:1502` when the device runs on port 1502, `--unit-id` when it has another unit id; `--force` writes over a `points.csv` that is there. Without `--output` the list goes to stdout; a shell redirect works too, but not in Windows PowerShell, which writes a file `import` cannot read.) It writes these rows:

```csv
device,point,unit,interval_s,publish,publish_s,host,port,unit_id,register,table,type
Demo room Modbus,Room temperature,°C,10,aggregate,60,192.168.1.20,502,1,0,input,float32
Demo room Modbus,Temperature setpoint,°C,10,change,,192.168.1.20,502,1,0,holding,float32
Demo room Modbus,Heating,,10,change,,192.168.1.20,502,1,0,discrete,bool
Demo room Modbus,Heating power,kW,10,aggregate,60,192.168.1.20,502,1,2,input,float32
Demo room Modbus,Heating energy,kWh,10,sample,60,192.168.1.20,502,1,4,input,float32
```

`npx ot-gateway import points.csv` adds them to a config, or `init . --points points.csv` starts one from them.

## 4. Run it and write the setpoint

```bash
npx ot-gateway run
```

and in a second terminal `npx ot-gateway watch`. The topics are the BACnet room's under the device's own id: `home/main/demo-room-modbus/heating`, `…/temperature-setpoint` and the minute's measurements. Modbus has no change notifications, so a switch of the heating shows at the next read, within 10 s. Then:

```bash
npx ot-gateway write demo-room-modbus/temperature-setpoint 24
```

The device prints `write: Temperature setpoint set to 24 °C (FC 16, holding 0-1)`, and the heating switches on if it was off. Unlike BACnet, a gateway in Docker Desktop (macOS, Windows) reaches the device too: everything goes to its address.

## Both rooms in one gateway

To show BACnet/IP and Modbus TCP side by side, run both simulators on the device's machine, `simulate bacnet` (with `--network host` in Docker) and `simulate modbus`, which hold different ports (UDP 47808 and TCP 502). On the laptop, save both rooms into one config, each protocol with the same command:

```bash
npx ot-gateway discover bacnet --save all
npx ot-gateway discover modbus 192.168.1.20 --save all
```

(`discover bacnet` is plain `discover` by its protocol's name.) `demo-room` and `demo-room-modbus` then publish the same five points side by side, `home/main/demo-room/…` from BACnet and `home/main/demo-room-modbus/…` from Modbus, so the same room can be compared over both protocols.

With Claude Code and the ot-gateway plugin, `/ot-gateway:setup-demo` does all of this on the laptop, both rooms at once, and `/ot-gateway:setup-demo modbus` adds the Modbus room to a BACnet demo that already runs ([Set it up with any agent](agents.md)).

## When it does not work

| Symptom                                                | Cause and fix                                                                                                                                                                                                                                                     |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `simulate`: `not allowed to listen on TCP port 502`    | On Linux, outside a container, ports below 1024 need root. Run it with `--port 1502` and add `:1502` to the address in `discover modbus`, `probe` and the points list (`--points-list <ip>:1502`), or run it in Docker with `-p 502:502`.                         |
| `simulate`: `TCP port 502 is in use`                   | Another simulator or a Modbus tool holds it on the device's machine. Stop it, or take another port with `--port 1502`.                                                                                                                                            |
| `discover modbus` finds nothing                        | Check the address and the port the device printed, and that it runs. With Docker, that the port is published (`-p 502:502`) and that you use the address of the machine Docker runs on, not the container's. A firewall on the device's machine can drop TCP 502. |
| `device refused the write: illegal_data_value`         | The setpoint was outside 5 to 35 °C, or not a number. The device prints `write refused: …` with the value it was given.                                                                                                                                           |
| `npx ot-gateway simulate modbus` is an unknown command | An ot-gateway from before `simulate modbus`: `npx ot-gateway@latest`, or pull the image again.                                                                                                                                                                    |
