# How it works

OT Gateway is a small program that runs on any always-on computer on a site, in a building, a plant room or a hall: a mini PC, a NAS, a server, an industrial PC or a Raspberry Pi. It asks the site's devices for their values, and sends those values to wherever your software looks for them.

## The everyday problem

Say you look after an office building. It has an energy meter in the main switchboard, a PV inverter for the solar panels on the roof and a heat pump in the plant room. You already know what you want:

| What you want                     | From             | How often       |
| --------------------------------- | ---------------- | --------------- |
| Active power of the energy meter  | the energy meter | every 5 seconds |
| AC power of the solar panels      | the PV inverter  | every 5 seconds |
| Flow temperature                  | the heat pump    | every 30 s      |
| Whether the compressor is running | the heat pump    | every 30 s      |

And you know where it should go: a dashboard, an energy report, an analytics platform, a digital twin. Those tools speak MQTT, the common language of IoT platforms. The devices don't: the meter and the inverter speak **Modbus TCP** and the heat pump speaks **BACnet/IP**, two protocols that are decades old, everywhere in buildings and plants, and unknown to most software.

OT Gateway is the translator in between.

```text
  on the site                  the gateway                   your software
 +-----------------+          +--------------------+         +-------------------+
 | energy meter    |  Modbus  | asks every 5 s,    |  MQTT   | dashboards        |
 | PV inverter     | -------> | cleans the value,  | ------> | energy reports    |
 | heat pump       |  BACnet  | adds name and unit |         | analytics, alerts |
 +-----------------+          +--------------------+         +-------------------+
```

## What happens to one value

Follow the heat pump's flow temperature:

1. **Ask.** Every 30 seconds the gateway asks the heat pump for object `analog-input 1`.
2. **Clean.** The device answers `35.4`. The gateway applies the scaling you set, if any (a meter that reports tenths of a kW, say), and checks the value is a real number. A 32-bit float (a BACnet REAL, a Modbus `float32`) goes out as the shortest decimal that is the same float, so `35.4` stays `35.4` rather than `35.400001525878906`, and the arithmetic of scaling adds no digits of its own (`3 × 0.1` is `0.3`, not `0.30000000000000004`).
3. **Decide what to send.** Reading and sending are set separately. By default each read goes out as it is. A point can also send its latest value once a minute, a summary of each 15 minutes (minimum, maximum and average, for energy reports), or only when it changes (for alarms, states and setpoints). Summaries line up with the clock: a 15-minute window closes at :00, :15, :30 and :45, like the meter's.
4. **Send.** It publishes on a topic named after where the value comes from:

   ```text
   v1/site-1/building-a/heat-pump-1/flow-temp   {"value":35.4,"ts":1793631666939,"unit":"unit:DEG_C"}
   ```

5. **Keep it if the line is down.** If the broker can't be reached, the value waits in a small database on the gateway and goes out, in order, once the connection is back.

The topic always has the same shape, `v1/site/building/device/point`, so anyone reading the data can tell where it came from without a lookup table. Next to every point, the gateway also keeps a description (`.../flow-temp/$meta`: name, unit, and what kind of sensor it is), so a platform can label it without being told.

## Four words

- **Point:** one value you want, such as a temperature, a power reading or a compressor status.
- **Device:** the thing that holds points: a meter, an inverter, a heat pump, a controller. It has an address on the network.
- **Broker:** the MQTT server your software connects to. The gateway sends there; it doesn't store or show data long-term itself.
- **Topic:** the name a value is sent under. With OT Gateway it is always `v1/site/building/device/point`.

## What you write down

All of the above is one file, the config. It says, in plain JSON, which broker to send to, which devices to ask, which points they hold and how often to ask. `ot-gateway init` writes a first one for you from a few questions, and `ot-gateway check` points at every mistake before anything connects. For BACnet, the gateway finds the devices and their points itself (`ot-gateway discover`). For Modbus, `ot-gateway discover modbus` finds the devices on a range of addresses, and you copy the registers from the device's documentation into a points list, or name a [device profile](../profiles) that has them already. `ot-gateway read` then reads every point once, before anything runs for good, and `ot-gateway up` starts the gateway under Docker Compose and waits until every point has a value.

## How you know it works

- **The status page**, at `http://localhost:8080` on the gateway: every device, ok or failing with the reason; every point with its latest value (each lights up when it changes) and its history; the last message on each topic that went to the broker; and the running config.
- **`ot-gateway status`** says the same in the terminal, **`ot-gateway events`** what broke and when it came back, and **`ot-gateway watch`** prints every message as it reaches the broker. When you do not know where to look, **`ot-gateway doctor`** runs every check in order and names the command to run next.
- **A health message** on the broker says whether the gateway is online and which devices are failing, so your platform can alert on it.

## What it won't do by accident

Reading is all a gateway does unless you say otherwise. A point accepts commands from MQTT (a new setpoint, say) only when you allow it, one point at a time (`ot-gateway points allow-commands heat-pump-1/setpoint --min=15 --max=25`, or "Allow commands…" on the status page), with limits, and every command is checked, written once and logged. A command is never replayed later from the buffer.

## Next

- [Try it](getting-started.md) in one minute, with no devices.
- [Your first building](first-building.md): from your list of points to values on your broker.
- [Recommended setup](recommended-setup.md): how to run one gateway per building, unattended.
- [Set it up with any agent](agents.md): let an AI agent do it with the `ot-gateway` MCP server.
- [What the gateway guarantees](guarantees.md): what survives a crash, a power cut or a broker outage, and what can be lost.
- [How it is verified](verification.md): why it keeps running unattended, from model-checked designs to soaks on a Pi.
