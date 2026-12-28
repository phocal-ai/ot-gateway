# Recommended setup

There are many ways to run OT Gateway. This is the one we recommend for a site that has to run unattended: one gateway per building, on a small Linux machine of its own, with one leg in the devices' network, sending out to your own broker over TLS. Everything on this page is in the open core. It needs no account, no licence key and no service of ours.

```mermaid
%% site: recommended-setup
flowchart LR
  subgraph field["Device network or VLAN"]
    direction TB
    meter["Energy meter<br/>Modbus TCP"]
    hp["Heat pump<br/>BACnet/IP"]
  end
  subgraph box["The gateway's machine: Linux, Docker Compose"]
    direction TB
    gw["ot-gateway<br/>config/ot-gateway.json<br/>outbox and history on disk"]
    page["Status page<br/>127.0.0.1 only"]
  end
  broker[("Your MQTT broker<br/>mqtts://, one user per gateway")]
  apps["Your software<br/>dashboards, reports, alerts"]
  you["You<br/>SSH over a VPN"]
  field -- "read; write only allowed points" --> gw
  gw -- "outbound TLS, nothing inbound" --> broker
  broker --> apps
  you -. "ssh, tunnel to the page" .-> box
```

## At a glance

| Part        | Recommended                                                                          |
| ----------- | ------------------------------------------------------------------------------------ |
| Scope       | One gateway per building, next to its devices                                        |
| Machine     | A Raspberry Pi 4 or 5 (64-bit OS) or a small industrial PC, with Docker              |
| Install     | Docker Compose, in the folder `ot-gateway init` writes                               |
| Network     | One interface in the devices' network, one uplink. No inbound rule from the internet |
| Broker      | Your own, over `mqtts://`, one user per gateway, access limited to its topics        |
| Secrets     | Only in `config/ot-gateway.env`, set with `ot-gateway secret set`                    |
| Data        | The outbox and the history on, as `init` writes them                                 |
| Status page | On `127.0.0.1`, reached through an SSH tunnel                                        |
| Writes      | Off. Allow commands one point at a time, with limits                                 |
| Monitoring  | An alert on the gateway's retained health topic                                      |
| Upgrades    | `ot-gateway upgrade`, which goes back on its own when values stop                    |

The rest of this page says why, part by part, and ends with a checklist for the day you leave the site.

## One gateway per building

Modbus TCP and BACnet/IP are local protocols: no sign-in, no encryption, and BACnet finds devices by broadcast. So the gateway sits on the same network as the devices, and only MQTT over TLS leaves the site. Never poll a building's devices across the internet.

A config has one `site` and one `building`, and every topic starts with them (`v1/site/building/device/point`). So a building gets a gateway of its own, and a site with three buildings gets three. Two gateways in one building each need their own `id`, their own `mqtt.clientId` and device ids the other does not use; a gateway notices another one publishing into its topics and says so. They can share one machine: see [Two gateways on one machine](operations.md#two-gateways-on-one-machine).

## The machine

Any always-on Linux machine with Docker will do. The gateway uses about 130 MB of memory and a few percent of CPU on a Raspberry Pi with a few devices.

- **A Raspberry Pi 4 or 5** with the 64-bit Raspberry Pi OS, the official power supply and a case with a heatsink. A weak power supply is the most common cause of a corrupted SD card, and the gateway warns about it. [Install on a Raspberry Pi](raspberry-pi-install.md) goes from a blank SD card to a running gateway.
- **A small industrial PC** (amd64 or arm64) where the site needs DIN-rail mounting, a wider temperature range or two network ports.

Use macOS or Windows only to try it. Docker Desktop there reaches no device on the LAN, and `ot-gateway start` does not come back after a reboot.

## The network

Put the building's devices in a network or VLAN of their own, and give the gateway's machine two interfaces: one in that network (a second port, or a VLAN interface such as `eth0.20`) and one uplink toward the broker and to you. The gateway reads on one and publishes on the other, and does not route between them.

- **Outbound only.** The gateway dials out to the broker, and commands come back on that connection. The site's firewall needs no inbound rule. [Security](security.md#what-it-opens-on-the-network) lists every port.
- **Internet access.** The machine normally gets the right time from there, and downloads the install and upgrades. Short outages are fine, but a site that never has internet is [not supported today](faq.md#can-i-run-it-at-a-site-that-never-has-internet), even with the broker on site.
- **Fixed BACnet addresses.** `ot-gateway discover` saves each device with its `address`, so the gateway reads it whichever network it is on. A device that takes commands needs one.
- **Remote access over a VPN.** Reach the machine with SSH over your VPN, and run the CLI there: a broadcast does not cross a VPN, so `discover` from your laptop finds nothing. [A gateway on two networks](operations.md#a-gateway-on-two-networks-operated-over-a-vpn) has the commands.

## The install

Set the gateway up on the machine itself, with the CLI or an AI agent, then let Docker Compose run it:

```bash
npx ot-gateway init site-1     # the folder: compose.yaml and config/
cd site-1
npx ot-gateway discover        # BACnet devices, or import a points list for Modbus
npx ot-gateway read            # every point once, before anything runs for good
npx ot-gateway up              # Docker Compose, until every point has a value
```

On a machine without Node.js, [Install and upgrade](operations.md#docker-compose-recommended) installs the same command from the container image in one line. [Your first building](first-building.md) explains each step.

Compose restarts the gateway after a crash and at boot, caps its memory and its log files, and runs it with a read-only file system and no Linux capabilities. The container can write only `config/`, never the `compose.yaml` beside it.

```text
site-1/
  compose.yaml           # pins the release; the gateway cannot change it
  points.csv             # the points list, when there is one
  config/
    ot-gateway.json      # the config: devices, points, broker
    ot-gateway.env       # secrets only, readable by you alone
```

**Keep a copy of the folder off the machine.** It is the whole gateway: put `compose.yaml`, `points.csv` and `config/ot-gateway.json` in version control, and never `config/ot-gateway.env`. A new machine is that folder and `ot-gateway up`.

**Keep `buffer` and `history` in the config,** as `init` writes them. The outbox holds values while the broker is away and sends them in order once it is back; without it, those values are lost. The history keeps a day of reads and a week of minutes on the gateway for the status page's charts. Both live in a Docker volume that outlives the container.

## The broker

Use your own broker, over `mqtts://`. The gateway checks the broker's certificate and host name, against the public certificate authorities or your own CA (`mqtt.tls.caFile`), and sends a client certificate where the broker asks for one ([`mqtt.tls`](configuration.md#tls)).

- **One user per gateway,** allowed to publish and subscribe under its own prefix, `v1/site/building/#`, and nothing else. A gateway that is stolen or replaced is then one user to remove.
- **Read-only users for your software,** and a separate user for the software that may send commands, limited to the `$set` topics it needs. [Who may send commands](security.md#who-may-send-commands) has the access list.
- **Keep retained messages.** The gateway's health and each point's `$meta` are retained, so a broker that persists them lets anything that connects later see every gateway and point ([See your whole fleet](fleet.md)).

Set the password with `ot-gateway secret set broker-password`. It asks without showing what you type and writes only `config/ot-gateway.env`; the config holds the name of the variable, never the value.

## Writes to devices

A gateway reads and nothing else until you say otherwise. Leave it that way unless your software has to send setpoints. Then allow commands one point at a time, with limits:

```bash
ot-gateway points allow-commands heat-pump-1/setpoint --min=15 --max=25
ot-gateway restart
```

Every command then passes the command guard: the point must be writable, the value within its limits, the command live and fresh. It is written once and logged, and never replayed from the outbox. No points list, discovery or AI agent makes a point writable on its own. [Security](security.md#writes-to-devices) has every rule.

## The status page

Keep it on `127.0.0.1`, where it listens by default, and open it from your laptop through an SSH tunnel (`init` prints this line when you run it over SSH):

```bash
ssh -L 8080:127.0.0.1:8080 user@gateway   # then http://localhost:8080
```

To open it from a phone on site, bind it to the network only with HTTPS (`status.tls`) and a page password (`ot-gateway secret set page-password`). Saving changes from another machine also needs an edit token. [The status page and the edit guard](security.md#the-status-page-and-the-edit-guard) says what each one guards.

## Monitoring

- **Alert on health.** Each gateway keeps a retained message on `v1/site/building/$gateway/<id>/health`: `online` with every device's status, or `offline` when it stops or loses the broker. Alert on that topic from whatever already reads your broker. [The MQTT contract](mqtt-contract.md) has its fields.
- **Diagnose on the machine.** `ot-gateway doctor` runs every check in order and names the next command. `ot-gateway events --since 1d` says what broke, when, and when it came back.
- **Telemetry, if you want it.** With the OpenTelemetry variables set, the gateway sends metrics, logs and traces to any OTLP endpoint; `ot-gateway telemetry grafana` sets them up for Grafana Cloud. Without them, nothing leaves the machine but MQTT. [Telemetry and debug mode](telemetry.md) has the details.

## Upgrades

`compose.yaml` pins a release, so a site runs the same image until you move it:

```bash
ot-gateway upgrade --check   # is a newer release out?
ot-gateway upgrade           # pull it, check the config with it, switch, and wait for values
```

When the points that had values before do not get them from the new release, `upgrade` puts the old one back on its own and says why. Read the [changelog](../CHANGELOG.md) before a release that changes the config. Each release image carries a signed build attestation; [Security](security.md#the-machine-and-the-software) shows how to check it.

The machine's own updates, its SSH access and the broker stay yours: keep the OS updated as for any server.

## Before you leave the site

- [ ] `ot-gateway doctor` passes, and `ot-gateway status` shows every device `ok`.
- [ ] Values arrive at your broker: `ot-gateway watch` from your laptop, or your own software.
- [ ] Pull the uplink for a minute and plug it back in: values from the gap arrive, in order.
- [ ] Restart the machine: the gateway comes back on its own, and `status` is `ok` again.
- [ ] An alert fires when the health topic says `offline`.
- [ ] `config/ot-gateway.env` is readable by you alone (`chmod 600`), and a copy of the rest of the folder is off the machine.
- [ ] Only the points you meant to take commands are writable: `ot-gateway topics export` lists them.

## Many sites

Run the same setup at every site: one folder per gateway, each in version control, each with its own broker user. From any machine that reaches the broker, `ot-gateway gateways list` shows every gateway, which devices fail and why, from their retained health alone ([See your whole fleet](fleet.md)).

The open core is everything one gateway needs to run securely and completely, and it stays that way. What it leaves to you is the work of many gateways at once: enrolling them, rolling out a release in stages and accounts for a team. You can build that on the gateway's public interfaces (the CLI's `--json`, the config schema, the local API and the MQTT contract), and a hosted platform, a control plane beside the gateways, may offer parts of it later. Your values would keep going to your broker. [Open core and platform](VISION.md#open-core-and-platform) draws that line.
