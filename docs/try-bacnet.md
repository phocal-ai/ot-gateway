# Try BACnet with two machines

The demo runs everything on one machine. To try BACnet/IP the way it works in a building, across a real network, run a simulated device on one machine (a Raspberry Pi, say) and the gateway on another (your laptop): the gateway finds the device with a broadcast, reads its values and writes a setpoint back. Half an hour, no building needed.

## The simulated device

`ot-gateway simulate bacnet` is one BACnet/IP device, instance 1001, named "Demo room", with three objects:

| Object           | Name                 | What it does                                                                     |
| ---------------- | -------------------- | -------------------------------------------------------------------------------- |
| `analog-input 1` | Room temperature     | °C, read-only. Rises 3 K a minute while the heating runs, falls slowly otherwise |
| `analog-value 1` | Temperature setpoint | °C, writable, 21 to start with                                                   |
| `binary-input 1` | Heating              | Read-only. On while the room is more than 0.3 K below the setpoint               |

Write a higher setpoint and within a second the heating switches on and the temperature starts climbing towards it. The device answers Who-Is, ReadProperty, ReadPropertyMultiple, SubscribeCOV and WriteProperty, and prints every write it takes.

## 1. Start the device

On the machine that plays the device (the Pi), with Docker:

```bash
docker run --rm -it --network host --name ot-gateway-simulate ghcr.io/phocal-ai/ot-gateway simulate bacnet
```

Or with the `ot-gateway` command from [the Pi install](raspberry-pi-install.md) (it uses host networking already), or with Node 22.18 or later:

```bash
ot-gateway simulate bacnet
```

```bash
npx ot-gateway simulate bacnet
```

It prints its objects, this machine's networks (wired first; a `169.254` address is named a direct cable) and the command to find it. `--network host` matters: Docker's port publishing (`-p 47808:47808/udp`) does not pass the broadcast Who-Is through to a container. Stop it with Ctrl+C (`docker stop ot-gateway-simulate` from another terminal).

### Or let an agent take steps 2 to 4

With the device running and a broker on the laptop (step 3's Mosquitto), give any agent that can run commands this prompt ([Set it up with any agent](agents.md)). It discovers the device, publishes its three points, checks that each sends a value, stops the test gateway and says how to go on:

```text
Set up OT Gateway on this machine: follow https://ot-gateway.vercel.app/docs/setup-guide.md. Discover all BACnet devices and points, publish them to mqtt://localhost:1883, and verify every point sends a value.
```

## 2. Find it

On the other machine (the laptop), in a new folder:

```bash
mkdir demo-room && cd demo-room
```

```bash
npx ot-gateway discover --points-list points.csv
```

It sends Who-Is to the broadcast of every network the laptop is on (Wi-Fi and a cable alike), lists what answers and on which network (`device 1001 at 192.168.1.20:47808: "Demo room", 3 points`) and writes its three points to `points.csv`, with the device's address. `--interface en7` asks one network only. If nothing answers, `npx ot-gateway doctor network` lists the laptop's networks and how many BACnet devices answered on each; or ask the device by its address, which the device printed when it started: `npx ot-gateway discover --address 192.168.1.20 --points-list points.csv`. [When it does not work](#when-it-does-not-work) has the usual causes.

## 3. A broker and a config

The gateway publishes to an MQTT broker. For a try on the laptop, Mosquitto in Docker, without passwords:

```bash
docker run -d --name mosquitto -p 1883:1883 eclipse-mosquitto:2 mosquitto -c /mosquitto-no-auth.conf
```

Then the config, from the points list:

```bash
npx ot-gateway init . --yes --site home --broker mqtt://localhost:1883 --points points.csv
```

Nothing is writable until you say so, on purpose. Let the setpoint take commands, with the range a command may set:

```bash
npx ot-gateway points allow-commands demo-room/temperature-setpoint --min=15 --max=28
```

It writes `writable` and the `limits` into `ot-gateway.json`:

```json
{
  "id": "temperature-setpoint",
  "name": "Temperature setpoint",
  "unit": "unit:DEG_C",
  "objectType": "analog-value",
  "instance": 1,
  "writable": true,
  "limits": { "min": 15, "max": 28 }
}
```

```bash
npx ot-gateway check
npx ot-gateway read
```

`read` asks the device once for each point and exits, without the broker. In a terminal it says how many were read and names any that failed:

```
3 points of 1 device read in 42 ms

--all shows every value, read <device> one device's
```

`read demo-room` shows the device's values:

```
demo-room/room-temperature      20.5 °C
demo-room/temperature-setpoint  21 °C
demo-room/heating               true

3 points of 1 device read in 42 ms
```

`read demo-room/temperature-setpoint` reads one point, `--json` gives each value with its unit and topic, or why it failed.

## 4. Run it

```bash
npx ot-gateway run
```

On macOS and Windows, run the gateway this way rather than in Docker: Docker Desktop runs containers in a virtual machine that the LAN's broadcasts do not reach. (What goes to an address still works from there: `discover --address`, and reading and writing a device whose `address` is in the config, as `discover` writes it. Only finding devices by broadcast does not.) The status page is at http://127.0.0.1:8080. In a second terminal, what arrives at the broker:

```bash
npx ot-gateway watch
```

`home/main/demo-room/room-temperature` arrives every second while it changes, since the gateway subscribes to the device's changes (COV).

## 5. Write the setpoint

```bash
npx ot-gateway write demo-room/temperature-setpoint 24
```

The device prints `write: Temperature setpoint set to 24 °C (priority 8)` (and `heating on at …`, if the heating was off), `watch` shows the heating at `true` and the temperature rising, and `write` prints `✓ demo-room/temperature-setpoint = 24 °C (written in 90 ms)`. It sends what any MQTT client would, `{"value": 24}` on `home/main/demo-room/temperature-setpoint/$set`, and waits for the gateway's answer on `…/$set/result`. A value outside `limits` is refused before it is sent, and by the gateway too, and never reaches the device.

## A demo kit: one cable, no network

The device's machine and the laptop need no network of their own: a cable straight from the Pi to the laptop (a USB Ethernet adapter on a laptop without a port) is one. With no DHCP server on the cable, both ends take a link-local address (`169.254.x.y`) by themselves, within about a minute of plugging in. Nothing to set up:

- `simulate bacnet` lists that address as `169.254.12.7 (eth0, a direct cable: no DHCP)`.
- `npx ot-gateway discover` on the laptop asks the cable's network as well as its Wi-Fi, which stays its way to the internet, and finds the device there. `npx ot-gateway doctor network` shows the cable as a link-local network, which is how it should be.
- `ssh pi@<hostname>.local` reaches the Pi over the cable by its name (mDNS), whatever its address is today.

To have the device answer whenever the Pi is on, run it in the background and let Docker start it again after a reboot:

```bash
docker run -d --restart unless-stopped --network host --name ot-gateway-simulate ghcr.io/phocal-ai/ot-gateway simulate bacnet
```

Do not run a DHCP server on the Pi for this. It is not needed, and it would hand out addresses on any network the Pi is plugged into later, a building's included. The Pi's Wi-Fi works as a second way in at the same time: the device listens on every interface, so the laptop finds it on whichever network they share.

## From another network, over a VPN

The device's machine can stay at home while the laptop travels: put both on an overlay VPN such as Tailscale or WireGuard, and the device's machine gets an IPv4 address of its own there (Tailscale's are `100.x.y.z`; `tailscale ip -4 <host name>` prints it). SSH and everything that goes to an address work across it as on the LAN. A broadcast does not: the VPN carries packets to one address, not to a subnet, so `discover` without an address finds nothing. Name the device instead:

```bash
npx ot-gateway discover --address 100.101.102.103 --points-list points.csv
```

`discover` writes that address into the device's entry, so `read`, `run` and `write` go there too. For a gateway that runs on a site's own machine and is operated from a laptop over a VPN, run the CLI on that machine instead: [A gateway on two networks](operations.md#a-gateway-on-two-networks-operated-over-a-vpn). A config made on the LAN reads over the VPN once the device's `address` is its VPN address: an `address` takes an IPv4 address, not a host name. This reaches a device on the VPN host itself, such as this simulator. A device elsewhere on that LAN needs the host to route for the subnet (a Tailscale subnet router, `--advertise-routes=192.168.1.0/24`), and is still found only by its address.

## When it does not work

| Symptom                                                         | Cause and fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discover` finds nothing, `--address` does                      | The broadcast does not arrive. A guest Wi-Fi or one with client isolation drops it, and so does a router between two subnets; a VPN carries none. `discover` asks every network of the laptop, each at its own broadcast and `255.255.255.255` as well: `npx ot-gateway doctor network` lists them and what answered on each. Use `--address`. The running gateway is different: with the default `bacnet.broadcastAddress` (`255.255.255.255`) its Who-Is for a device without an `address` leaves through the default route's network only, so keep the device's `address` in the config (which `discover` writes) or set the broadcast of its subnet (`192.168.1.255`). |
| `discover` finds nothing, `--address` neither                   | Nothing reaches the device. Check that it runs and that the address is the one it printed; with Docker, that it has `--network host`. A firewall on the device's machine can drop UDP 47808.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| The temperature arrives every 5 seconds, not every second       | The device's change notifications do not reach the gateway, so it reads every `pollIntervalMs` (5 s) instead. On macOS, allow incoming connections for `node` when the firewall asks (System Settings, Network, Firewall).                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `the BACnet/IP port 0.0.0.0:47808 is in use by another program` | On the laptop: a running gateway, the demo or a BACnet tool (a BACnet explorer) holds UDP 47808. `lsof -nP -iUDP:47808` names it; stop it. `discover --address` works anyway, from a free port.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `simulate`: `UDP port 47808 is in use`                          | On the device's machine, a gateway with BACnet devices, the demo or another simulator holds it. Stop it, or run the device on another port: `simulate bacnet --port 47810`. A broadcast Who-Is goes to 47808 only, so discover it with `--address 192.168.1.20:47810`.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `more than one address answered` for device 1001                | Two simulators run with the same instance: give each its own with `--instance 1002`. One machine on two networks (a cable and Wi-Fi) is one device, not this: discover reads it at the wired address. With two names or two addresses on one network it stays a warning.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `npx ot-gateway simulate` is an unknown command                 | An ot-gateway from before `simulate`: `npx ot-gateway@latest`, or pull the image again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
