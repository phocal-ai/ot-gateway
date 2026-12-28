# Supported devices and brokers

What the gateway reads, writes and sends to today, and what it does not. The protocol stacks are written in-house, so this page is the whole list. If a device does not fit it, the gateway does not support that device yet.

A quick test beats any table. `ot-gateway probe <host> <register>` reads a Modbus register once, and `ot-gateway discover` lists the BACnet devices that answer on your network. Both only read.

## At a glance

| Protocol   | Read                                             | Write                                    | Find devices                           |
| ---------- | ------------------------------------------------ | ---------------------------------------- | -------------------------------------- |
| Modbus TCP | coils, discrete inputs, holding, input registers | coils and holding registers              | a scan of an address range             |
| BACnet/IP  | any property of any object, by poll or by COV    | present values, with a priority          | Who-Is on every network of the machine |
| BACnet/SC  | the same as BACnet/IP, through the site's hub    | the same, to a device with a fixed VMAC  | Who-Is through the hub                 |
| MQTT       | commands on `$set` topics                        | values, metadata and health, 5 and 3.1.1 | not applicable                         |

Serial buses are out of scope for now. That means no Modbus RTU and no BACnet MS/TP on a serial port of the gateway's machine. A Modbus RTU device behind an RTU-to-TCP converter works, because the gateway talks Modbus TCP to the converter.

## Modbus TCP

Any device that speaks Modbus TCP as a server works, whatever it is: an energy meter, an inverter, a heat pump, a PLC, a controller that offers its values in registers.

| What             | Supported                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| Reads            | Function codes 01 to 04: coils, discrete inputs, holding registers, input registers                          |
| Writes           | Function code 05 for a coil, 06 for one register, 16 for a 32-bit or 64-bit value                            |
| Data types       | `int16`, `uint16`, `int32`, `uint32`, `float32`, `int64`, `uint64`, `float64`, `bool`, one bit of a register |
| Byte order       | `ABCD`, `CDAB`, `BADC`, `DCBA`, set per point                                                                |
| Scaling          | a factor and an offset per point                                                                             |
| Behind a gateway | several units behind one Modbus gateway share its TCP connection, each with its own unit ID                  |
| Identification   | Read Device Identification, function code 43, to recognize a model that has a device profile                 |

Limits worth knowing:

- A whole number beyond ±(2^53 - 1), from a 64-bit integer, is not published, since it would come out rounded.
- A register holds numbers only. The gateway does not read text from registers.
- There is no Modbus over TLS and no Modbus RTU over TCP framing.

A Modbus device has no names on the wire, so the gateway needs a points list: one row per value with its register, type and unit. For some models the list ships with the gateway as a device profile. `ot-gateway profiles list` shows them, and [the profiles folder](../profiles) says how to add one. `ot-gateway probe` helps when the datasheet is unclear, because it shows every type and byte order a register could be read as.

Awkward devices are normal. The config has a setting for a device that needs a pause between requests and for one that refuses long reads, and a device that closes the connection after every answer works as it is. [Modbus TCP devices](configuration.md#modbus-tcp-devices) lists the settings.

## BACnet/IP

Any device that speaks BACnet/IP over UDP on the gateway's network works: a building controller, a heat pump, an air handling unit, a room controller, a BACnet gateway in front of other equipment.

| What            | Supported                                                                                                                                                                                                                          |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discovery       | Who-Is (sent twice, since a broadcast can get lost) and I-Am, sent to every network of the machine, or to one address                                                                                                              |
| Reads           | ReadPropertyMultiple in batches, and ReadProperty for devices that lack it                                                                                                                                                         |
| Change of value | SubscribeCOV with unconfirmed notifications. Objects that refuse it are polled instead                                                                                                                                             |
| Writes          | WriteProperty with a priority from 1 to 16, except 6. `null` releases the gateway's slot                                                                                                                                           |
| Objects         | `discover` drafts analog, binary and multi-state inputs, outputs and values, and integer and large analog values. The config takes any object type and any property, by name or number                                             |
| Values          | numbers, `true` or `false` for binary objects, and text for a character string. A multi-state object sends its state number, from 1, with the state's name. A value says when its object is in fault, overridden or out of service |
| Other subnets   | a device at a fixed `address`, a BBMD that `bacnet.bbmdAddress` names, or registration with it as a foreign device (`bacnet.foreignDevice`)                                                                                        |
| Behind a router | MS/TP controllers and devices on another BACnet network, by the router's `address`, the `network` and the device's `mac`                                                                                                           |
| EDE files       | `ot-gateway import` reads the EDE export of a BACnet engineering tool as it is                                                                                                                                                     |

Limits worth knowing:

- **A routed device takes commands only with its full address.** A device behind a BACnet router that Who-Is found is read; with `network` and `mac` in the config it also takes commands ([devices on other subnets and behind routers](configuration.md#devices-on-other-subnets-and-behind-routers)).
- **No segmentation.** An answer too large for one message makes the gateway ask for fewer properties at a time. It does not reassemble segmented answers.
- The gateway is a client. It is not a BACnet server and holds no objects of its own for other systems to read.

BACnet discovery needs broadcasts. On Linux the container runs on the host's network for that reason. Docker Desktop on macOS and Windows does not pass broadcasts to a container, so there the gateway runs on the machine itself. [Try BACnet with two machines](try-bacnet.md) shows the whole path with a simulated device.

## BACnet/SC

BACnet Secure Connect (ASHRAE 135-2020, Annex AB) carries BACnet over a WebSocket with TLS 1.3 to the site's hub, usually a supervisory controller. The gateway joins as a node, with an operational certificate from the site's CA, and reads, subscribes to and writes devices on the hub as it does on BACnet/IP.

| What          | Supported                                                                                                 |
| ------------- | --------------------------------------------------------------------------------------------------------- |
| Hub           | a primary and a failover hub (`wss://`), reconnects with backoff, heartbeats                              |
| Certificates  | the site's CA, the gateway's certificate and key as PEM files; `doctor` warns 30 days before one runs out |
| Discovery     | `ot-gateway discover sc`: Who-Is through the hub                                                          |
| Reads, writes | as on BACnet/IP: ReadPropertyMultiple, change of value, WriteProperty with a priority                     |

Limits worth knowing:

- The gateway is a node, never the hub, and makes no direct connections between nodes.
- A writable point needs the device's fixed `vmac`, because an answer through the hub may come from a network behind a router on it.
- A renewed certificate is taken at the next restart.

[bacnet.sc](configuration.md#bacnetsc) and [BACnet/SC devices](configuration.md#bacnetsc-devices) have the settings. To try it without a site, `ot-gateway simulate sc` runs a hub with a simulated room on it ([Try BACnet](try-bacnet.md#bacnetsc-a-hub-and-the-room-on-it)).

## MQTT brokers

The gateway sends to one broker, as a plain MQTT client.

| What           | Supported                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------- |
| Versions       | MQTT 5, and 3.1.1 for brokers without it. `auto` tries 5 first                                    |
| Transport      | TCP with `mqtt://`, TLS with `mqtts://`                                                           |
| Authentication | a username and a password. The password comes from an environment variable, never from the config |
| QoS            | 0 and 1. Values go out at QoS 1, capped to what the broker allows                                 |
| Tested against | Mosquitto and EMQX, in the repository's interop tests                                             |

Limits worth knowing:

- **TLS checks the broker's certificate against the public certificate authorities that Node.js trusts.** A broker with a certificate from a private CA, and a broker that asks for a client certificate, are not supported yet. Work on both is under way.
- No QoS 2 and no MQTT over WebSocket.
- One broker per gateway. To feed two, bridge them at the broker.
- Under MQTT 3.1.1 a command's result carries no correlation data. [The MQTT contract](mqtt-contract.md#messages) says what else 3.1.1 leaves out.

## Where it runs

| Machine                            | How                                                                                             |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| Linux, amd64 or arm64, with Docker | the container image with Docker Compose. This is the recommended install                        |
| Raspberry Pi 4 or 5, 64-bit OS     | the same image. There is no 32-bit image                                                        |
| Linux without Docker               | a systemd service, with Node.js 22.18 or newer                                                  |
| macOS                              | `ot-gateway start` runs it in the background, for a trial. It does not come back after a reboot |
| Windows                            | `ot-gateway run` in a terminal. `start` and `up` are not available                              |

On a test Raspberry Pi with a few devices the gateway uses about 130 MB of memory and a few percent of CPU. [Install and upgrade](operations.md) has each install in full.

## Not on the list?

Open an [issue](https://github.com/phocal-ai/ot-gateway/issues) with the device's protocol and what `probe` or `discover` printed. `ot-gateway report draft` writes one with names, addresses and secrets replaced by placeholders.
