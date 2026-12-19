# Health and the machine

Every gateway keeps its health on the broker, so a fleet can be watched from MQTT alone, and it watches the machine it runs on: power, heat, disk, clock and its own stalls.

## Health on MQTT

The gateway keeps a retained message on `v1/site/building/$gateway/<id>/health`. Alert on that topic from whatever reads the broker.

- **`online`** has every device's status, its last successful read and, for a failing device, `failingSince`. It is refreshed every `healthIntervalMs`, and within a second of a device changing status (at most one such refresh a second).
- **`offline`** replaces it when the gateway stops (`shutdown`, published by the gateway itself) or loses the broker (`connection-lost`, its MQTT last will, sent by the broker).

The `online` message also carries `host`, the machine's last sample ([below](#the-machine)): `memoryBytes`, `eventLoopLagMs`, `clockSteps`, and where the machine can tell, `temperatureC`, `throttled` with `throttledWatched` (the conditions the Pi lets the gateway see, below) and `diskFreeBytes`. So a fleet can be watched from the broker alone, without Grafana.

### Every gateway on a broker

`ot-gateway gateways` reads those retained messages back, from any machine that reaches the broker, with no config, status page or database: the topics are the source of truth. [See your whole fleet](fleet.md) shows it with example output and an AI agent.

```bash
export OT_GATEWAY_BROKER_URL=mqtts://broker.example:8883   # with OT_GATEWAY_BROKER_PASSWORD: the password goes to that broker only
ot-gateway gateways list --broker mqtts://broker.example:8883 --username viewer   # every gateway: online or offline, its devices by status
ot-gateway gateways status v1/site-1/building-a/main --broker mqtts://broker.example:8883 --username viewer   # one gateway: each device and why it fails, its machine
ot-gateway gateways points main --broker mqtts://broker.example:8883 --username viewer --json             # its points from their retained $meta: topic, name, unit, writable
```

What each command reads:

- **`list`** reads every `{prefix}/$gateway/+/health`, one subscription per prefix depth (`+/$gateway/+/health` to `+/+/+/+/+/+/+/+/$gateway/+/health`; `v1/+/+/$gateway/+/health` with the default prefix). It prints one line per gateway: `online` with its devices, since when it runs and its last heartbeat, or `offline` with `shutdown` or `connection-lost`.
- **`status`** reads one gateway's health and exits with 1 when it is offline (`gateway-offline`), a device fails (`gateway-unhealthy`) or its health is not a message this CLI reads (`health-unreadable`: likely a newer release).
- **`points`** reads the retained `$meta` under the gateway's site and building that names it (or, from releases before `$meta` named its gateway, that belongs to one of its devices).

A gateway is `v1/site/building/id`, or its id alone when no other gateway on the broker has it (`gateway-ambiguous` names the ones that do).

The broker and its login:

- **The broker** is `--broker`, or the one in `./ot-gateway.json` (`--config` for another).
- **The password**, with `--username`, is read from `OT_GATEWAY_BROKER_PASSWORD`, from `ot-gateway.env` too, never from a flag. It is sent only to the broker `OT_GATEWAY_BROKER_URL` names (the same scheme, host and port; from an env file, the same file as the password): `--broker` naming another one fails with `broker-password-held` before it dials.
- **The broker user** only needs to read: the commands only subscribe, so a user that may read `v1/+/+/$gateway/+/health` and `+/+/+/+/$meta` is enough. A broker that refuses those subscriptions is `subscribe-refused`, not an empty list.

Each waits `--wait` seconds (2 by default) for the retained messages after subscribing. `--json` gives `gateways[]` (`name`, `site`, `building`, `id`, `status`, `reason`, `contract`, `since`, `ts`, `devices[]`, `host`), `gateway` for `status`, and `points[]` (`topic`, `device`, `point`, `name`, `unit`, `writable`).

## The machine

Every 15 seconds the gateway samples itself and the machine under it, natively and in a container alike. It reads `/proc/self`, `/sys` and Node, needs no privileges and runs no commands. The sample shows up in four places:

- **The status page's Machine card** sums the machine up while it is fine (processor, memory, temperature). When the power supply is too weak, the Pi throttles, it runs at 80 °C or more, the disk has under 64 MB free or the gateway stalls or runs above 90 % CPU (after its first minute, which is busy with starting up), a notice at the top says so and what to do. The raw sample is in `/api/status`.
- **Telemetry** exports it: `ot_gateway_process_*`, `ot_gateway_event_loop_lag_seconds`, `ot_gateway_host_*`, `ot_gateway_clock_steps_total`, `ot_gateway_buffer_disk_free_bytes`, and per device `ot_gateway_driver_request_seconds_total`.
- **The health message** carries the essentials ([above](#health-on-mqtt)).
- **The log** has each problem when it starts and when it ends:

| Log line                                    | What it means                                                                                                                                                                                                                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `event loop stalled`                        | Something blocked the gateway's one thread for a second or more: every device, keepalive and deadline waited. On a Pi, usually a slow SD card under a large outbox write, or swapping.                                                                                           |
| `host reports a power or thermal condition` | The Raspberry Pi firmware reports under-voltage, a capped frequency, throttling or the soft temperature limit. Under-voltage is a weak power supply or cable, and the most common cause of a corrupted SD card: fix it before anything else. Cleared after a minute without one. |
| `host is hot`                               | The SoC reached 80 °C (a Pi 4 throttles from there). Use a case with a heatsink, or a fan.                                                                                                                                                                                       |
| `the outbox's disk is nearly full`          | Less than 64 MiB free where the outbox lives. The gateway keeps publishing directly while the broker takes values, but cannot buffer an outage.                                                                                                                                  |
| `wall clock stepped`                        | NTP set the time: normal once after boot on a machine without a real-time clock. Timestamps jump with it; deadlines and retries do not. Steps without a reboot mean a flaky time source.                                                                                         |

### Power and throttling on a Raspberry Pi

The gateway reads the firmware's flags every second, so a dip between two samples is not missed. What it can read depends on the kernel:

- **Every Raspberry Pi kernel**: the kernel's voltage driver asks the firmware every two seconds and clears what the firmware remembered each time, so neither the gateway nor `vcgencmd get_throttled` sees anything older than two seconds.
- **Kernel 6.12 and later** (6.12 builds since March 2025, and so all of Raspberry Pi OS 13) stopped showing programs the firmware's whole report, and pass on only the under-voltage alarm. There the gateway reports under-voltage alone: `throttled.watched` in the status and `throttledWatched` in the health message are `["under_voltage"]`, with `--log-level debug` the log also names the source the gateway found, and `ot_gateway_host_throttled` has no series for the other conditions rather than a 0.
- **Kernel 6.6 and older** still show the whole report, and log a one-time `deprecated, use hwmon sysfs instead` warning with a backtrace when the gateway first reads it, which is harmless.

On every kernel the record since boot is the kernel log: `journalctl -k -g voltage`.

[raspberry-pi-testing.md](raspberry-pi-testing.md) is how to test a gateway on a Pi before it goes into a building.
