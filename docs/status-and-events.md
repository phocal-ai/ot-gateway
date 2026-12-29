# Status and events

Is the gateway healthy now, and what broke lately? `ot-gateway status` answers the first, `ot-gateway events` the second. Both ask the running gateway of the config in this folder ([which gateway a command asks](check-a-gateway.md#which-gateway-a-command-asks)).

## Status

`ot-gateway status` prints one line for the gateway, its broker and buffer, and the devices counted. In a terminal it names only the devices that are not ok; `--all` (and a pipe) gives one line per device.

- **A device** says how often it is read (`every 5 s`). A failing one says since when and why, and below it the first thing to check for that failure (the status page's device panel has the rest).
- **The broker** says since when it is connected or away, with the last error and the failed connects since start. With `--all`, a line below it says how fast the connection was ([A slow connection](#a-slow-connection)).

With `--all`:

```
s/b gateway main, up 2 h (since 10:19:30)
  broker mqtt://localhost:1883: connected since 10:19:31, 2 failed connects since start
  connection, last 5 minutes: round trip 31 ms, slowest 180 ms; values arrive after 45 ms, slowest 210 ms
  2 devices, 1 failing
    ventilation-1  ok       simulator, 0 points every 2 s, read 2 s ago
    energy-meter-1   failing  modbus-tcp, 4 points every 5 s, failing since 12:18:20 (70 s): could not connect: connection refused by 127.0.0.1:5020
                   check: Is the device switched on and its Modbus TCP server (or its network module) enabled?
```

### Devices that fail together

When every device (two or more) stopped answering together, a line says so:

```
all 3 devices stopped answering within 6 s of each other: likely a shared cause (power, a switch, the gateway's own network)
```

Together means called failing within 10 s of the others, or with their last good reads within 10 s of each other, before the first was called failing, each called failing within a minute of its last read. A refused connection is called failing at the next poll, a silent device only after its timeouts and retries.

- **On one host** (units behind one Modbus gateway, or two devices at one IP), the line names it instead, `both on 10.0.1.20: likely the host itself, its power or its network link`, and the first check under each is that host (`host` in `/api/status`, from the config's `host` or `address`).
- **With the broker**: when the broker sits on that host too (`localhost`, `127.0.0.1` and `::1` are all this machine) and went away within 10 s of the first failure or of its last good read, it is named with them, `all 2 devices and the broker stopped answering within 6 s of each other, all on 127.0.0.1: …`.

`events` and the status page's events say it the same way.

### What happened lately

A gateway that is fine now still says what happened lately, so an outage that is over is not missed:

- **The alarm points** (`alarmWhen` in the config, a Brick class `Alarm` or `*_Alarm`, or the Haystack tag `alarm`), with the ones that are active or changed in the last 15 minutes. A flapping one comes with what to check: a fixed rhythm is usually wiring, a contact or a device cycling.
- **Each device failure of the last 15 minutes**, from the events, as the data saw it: from the last good read to the first read again, with when the gateway called it failing.
- **The broker outages**, each with its span, how long and the failed connects during it, so they read as one problem.
- **Energy counters** that went back or jumped.

```
plant-1/hall-a gateway main, up 6 h (since 08:02:11)
  broker mqtt://broker.lan:1883: connected since 14:21:40
  buffer: 0 of 100,000 messages waiting
  3 devices
    energy-meter-1  ok       modbus-tcp, 4 points every 5 s, read 3 s ago
    pv-inverter-1   ok       modbus-tcp, 3 points every 5 s, read 1 s ago
    ahu-1         ok       bacnet-ip, 6 points every 10 s, read 4 s ago
  3 alarm points, 1 active
    ahu-1/filter-alarm            ACTIVE since 14:24:02 (8 min), raised 1 time in the last 15 min
    energy-meter-1/breaker-tripped  off since 14:22:30, raised 1 time in the last 15 min
  2 devices failed in the last 15 min, see ot-gateway events:
    energy-meter-1  no data 14:19:58–14:22:40 (2 min 42 s), detected 14:20:03
    pv-inverter-1   no data 14:20:01–14:22:44 (2 min 43 s), detected 14:20:06
  broker connection lost once in the last 15 min (14:20:01–14:21:40, 1 min 39 s, 6 retries), see ot-gateway events
  energy-meter-1/energy-total at 14:22:41: counter went back from 12000.5 to 4270 kWh: meter reset or replaced?
```

A failure's data stops at the device's last good read, a poll or more before the gateway calls it failing (after its retries and timeouts), so `no data` starts at that read and `detected` says when the failure was noticed: the same span `history` shows as a gap. Events from a gateway before this have neither time, and `status` then prints the one summary line it printed before (`2 devices failed in the last 15 min (14:20:03–14:20:06: energy-meter-1, pv-inverter-1)`).

### Exit code and JSON

`status` exits with 1 while:

- a device is `failing`, or `late`: `ok`, but no read for three poll intervals and at least 15 s (a stuck polling cycle, as on the status page);
- the broker is not connected after a connection was lost, or a connect failed or was refused.

A gateway that has just started is fine: its devices are `starting`, and the broker line says `connecting (started 2 s ago)` until the first connect succeeds or fails. So a script or an agent can tell from the exit code alone.

An active alarm does not make `status` exit with 1: the exit code is about the gateway's health, and an alarm is the building's state. A script that acts on alarms adds `--fail-on-alarm`, which also exits with 1 while an alarm point is active (`error: 1 alarm active: ahu-1/filter-alarm` on stderr), or reads `alarmsActive` from `--json`.

`--json` prints `/api/status` with these in front:

- `ok`, `true` or `false`, and `problem`, what is wrong in one line (`2 of 3 devices failing, broker not connected`).
- `alarmsActive`: how many alarm points are active now. `ok` does not count them.
- For each failing device, `hints`: `{meaning, checks}`, the checks most likely first.
- `recent`: `{windowMs, failedDevices, from?, to?, brokerOutages, brokerOutageSpans?, outages?, counters?}`. `brokerOutageSpans` is `[{from, to?, downMs?, retries?}]`, `outages` is `[{device, lastReadAt?, detectedAt, recoveredAt?, noDataMs?}]`, and `counters` are the [counter events](#energy-counters).

In `/api/status` itself:

- **A device** has `host`, the host it is read at. A failing one has `failingSince`, `lastError` and `failures` (failed polling cycles in a row). `lastSuccess` is when the reads of the device's last successful polling cycle came back, and it stays while the device fails.
- **A point's `ts`** can be newer than `lastSuccess`: a change-of-value notification or a pushed value arrives between cycles.
- **The broker** has `disconnectedSince` and `lastError` while it is away, `connects` (successful connects) and `failedConnects` (dials that failed or were refused) since start. The broker line leaves `failedConnects` out when the outages `status` lists account for all of them (`retries` on their `broker-connected` events).

## A slow connection

The gateway measures how fast its broker connection is. `ot-gateway status --all` shows it, and so do the Broker card's details on the status page. In `--json` and `/api/status` it is in `broker`, each number over about the last five minutes as `{medianMs, maxMs, count}`: the middle one (to about a tenth), the slowest and how many were measured.

- **`roundTrip`** is how long the broker took to answer the gateway's keep-alive pings: the network both ways and the broker's own delay. The gateway sends these pings anyway, one every 15 seconds unless the broker asks for another keep alive, so measuring adds no traffic. The first number comes with the first ping. A ping still unanswered when the next one goes out is left out.
- **`valueDelay`** is how long a value took from the finished read (or from the end of its interval, for a point with a publish interval) until the broker acknowledged it. How long the device took to answer is not in it.
- **`connects`** goes up by one for each connection. One that keeps going up means a line that drops, or a second client with the same client ID.

What the numbers leave out:

- **The time of day is not used.** Both are measured on the gateway's monotonic clock, so a wrong clock, or one that is set while the gateway runs, does not show in them.
- **An outage does not look like a slow connection.** A value that waited in the buffer, or was read before the connection was up, is not counted in `valueDelay`: it is late because of the outage, which `ot-gateway events` lists.
- **A value the broker did not acknowledge within 10 seconds** is not counted either. With a `buffer`, it waits there and is sent again.
- **A broker that takes only QoS 0** acknowledges nothing, so there is no `valueDelay`.

A high round trip points to the network or an overloaded broker. A low round trip with a high `valueDelay` means that the values wait for each other: the broker lets few messages be open at once (`receiveMaximum` in `broker.connection`), or a device has very many points. With [telemetry](telemetry.md), `ot_gateway_mqtt_round_trip_seconds` has the last round trip.

## Certificates

The gateway reads the dates of the certificate files its config names, and warns 30 days before one runs out: the broker's CA and the client certificate ([`mqtt.tls`](configuration.md#tls)), the BACnet/SC certificate and the site's CA ([`bacnet.sc`](configuration.md#bacnetsc)) and the status page's own ([`status.tls`](configuration.md#statustls)).

- **`ot-gateway status`** has a line for each one that runs out soon, has expired or is not valid yet, with what to do. It does not make `status` exit with 1: what stops working because of it does.
- **`--json` and `/api/status`** list every one in `certificates`: `use` (`broker-client`, `broker-ca`, `bacnet-sc`, `bacnet-sc-ca` or `status-page`), `setting` (the config key), `file`, `subject`, `issuer`, `validFrom` and `validTo`.
- **The status page** warns above its cards, and the Settings tab lists them all.
- **The log** says it once when one starts to run out and once when it has expired, and with [telemetry](telemetry.md) `ot_gateway_certificate_expires_timestamp_seconds` has the date.
- **`ot-gateway doctor`** checks the files as they are on the disk. After a certificate was replaced, it says so while the running gateway still uses the old one: the files are read when the gateway starts, so restart it. Under Docker Compose it compares only the files in the config's folder: the container sees no others of this machine.

Of a file with several certificates, the gateway's own is the first. Of a CA file the one that is valid longest counts, so an old CA can stay beside its successor, and a successor can be there before its first day. For BACnet/SC it is the CA that issued the gateway's certificate, whatever else the file holds. The certificate the broker itself shows is not in the list: its owner renews it.

## Events

`ot-gateway events` prints what changed, oldest first, in this machine's clock time, after the gateway's name.

- **How the run before ended**, on the gateway's start: `the run before stopped cleanly at 03:12:40` (a `docker compose down`, an upgrade, Ctrl-C), or `the run before (started 01:00:02) did not stop cleanly: a crash, a power cut or the OOM killer` (`previousRun` in `--json`, without `stopped` for the second). The gateway keeps this in `ot-gateway-run.json` next to its outbox (or its history), two small writes per run, each given up after 5 seconds so a card that hangs cannot hold the gateway's start or stop; a gateway with neither cannot tell.
- **Before the gateway started**: when `--since` reaches back past the gateway's start, a first line says so, `the gateway started at 14:12:02: nothing is known before that`, and `--json` has `gatewayStarted` and `from` (where the events it lists can begin: the window's start, or the gateway's when that is later).

```
plant-1/hall-a gateway main at http://127.0.0.1:8080
14:20:01  broker                        disconnected: connection closed by the peer
14:20:03  energy-meter-1                  failing: no answer within 2000 ms (last read 14:19:58)
                                        check: Is the unit id in the config the device's? Many answer only to theirs (often 1, sometimes 255 over TCP).
14:20:06  pv-inverter-1                   failing: could not connect: host unreachable 10.0.4.21:502 (last read 14:20:01)
                                        check: Is the device switched on and its network cable plugged in (link light)?
                                        2 devices (energy-meter-1, pv-inverter-1) stopped answering within 3 s of each other: likely a shared cause (power, a switch, the gateway's own network)
14:21:40  broker                        connected again after 99 s, 1,204 messages waiting in the buffer at reconnect
14:22:30  energy-meter-1/breaker-tripped  alarm raised (value true)
14:22:31  buffer                        drained: 1,266 messages delivered from the buffer since the broker came back: the 1204 waiting at reconnect and 62 queued behind them
14:22:40  energy-meter-1                  answering again: no data 14:19:58–14:22:40 (2 min 42 s), detected 14:20:03
14:22:41  energy-meter-1/energy-total     counter went back from 12000.5 to 4270 kWh: meter reset or replaced?
14:22:44  pv-inverter-1                   answering again: no data 14:20:01–14:22:44 (2 min 43 s), detected 14:20:06
14:23:30  energy-meter-1/breaker-tripped  alarm cleared after 60 s (value false)
14:24:02  ahu-1/filter-alarm            alarm raised (value true)
```

### What to check

Under each failure is what to check for it, by the device's protocol and the failure's reason, as `status` gives it for a device failing now. After several devices that stopped answering together (as `status` groups them), a line says they likely share a cause.

- **A device that read fine earlier in this run** (`answeredBefore` on its `device-failing` event, `lastSuccess` in the status), or one of such a group, gets power, the switch, the cable and a restart first and the config's checks last: its config worked. Only a device that never answered gets the config's checks first.
- **A failure on its own**, and the first of such a group, lists the first three checks (`check:`, then `then:`). The others in the group list only the first, since they share the cause.
- **A BACnet device** gets BACnet's checks: its device instance, BACnet/IP on UDP 47808 (or the port in its `address`), broadcasts that do not cross routers (a fixed `address`, or `bacnet.bbmdAddress`), a BACnet router in between, and a firewall on UDP 47808.

In `--json` each failure has `hint` (`{meaning, checks}`) and, in such a group, `sharedCause`. Durations under 10 minutes are exact (`2 min 5 s`), longer ones rounded.

### When the data stopped

A failure says when the device's data stopped (`lastReadAt`, its last good read) beside when the gateway called it failing (`at`). Its recovery says:

- how long there was no data (`noDataMs`, from that read to the first read again, the detection delay included);
- when it was detected (`failingSince`);
- how long it was called failing (`downMs`, as before).

A gateway from before this, or a device that never read, has only `downMs`, printed as `ok again after 3 min`.

### Energy counters

An energy counter (a point in Wh, kWh, MWh, GWh or J) only rises. A read that breaks that becomes an event with the point, its unit and both readings; the value is published all the same.

- **`counter-went-back`**: a read lower than the one before. The meter was reset or replaced, or another device answers at its address.
- **`counter-jumped`**, with `elapsedMs` and `usualPerHour`: a rise more than 10 times faster than the counter's fastest rise of the last hour, and by more than 1 kWh and 0.1 % of its reading. It reads `counter jumped from 12055 to 24936 kWh: rose by 12881 kWh in 1 min 33 s, 1.1× its reading: …`.

How a counter is judged:

- **By its pace only after 5 minutes and 5 rises**, so a gateway that just started does not guess. An outage allows its own length at that pace (two minutes without reads, ten times two minutes' rise).
- **Before that, by its reading**: a rise within an hour of more than 10 % of the reading itself is a jump too (without `usualPerHour`), when the reading is at least 100 kWh. A reading is everything the meter counted since it was installed, so adding a tenth of it within an hour means a meter installed or reset today, while a new meter near 0 is left alone.
- **A daily counter** (its id or name says `today` or `daily`) falls at midnight, which is not reported, and is not judged by its share of the reading, which is only today's use.

One event per episode: further implausible reads of the point are counted, not listed, until it has read plausibly for 15 minutes, and all counters together list at most 30 events in 15 minutes. Every one is counted in `ot_gateway_counter_implausible` (by `kind`, `went-back` or `jumped`). They are in `/api/events` as `valueEvents`, beside `events` and in the same sequence of ids, so an older reader of `events` is not surprised by them.

### Options

- `--since 10m|2h|1d|all` sets how far back (default `1h`).
- `--json` gives `{ok, gateway, now, capacity, dropped, events}`, the counter events among them.
- `--follow` (`-f`) then prints each new event as it comes, asking every 2 s, until Ctrl-C or for `--seconds N`; with `--json` it prints one event per line (NDJSON). It says on stderr when the gateway stops answering and when it is back, and when the gateway restarted.

The gateway keeps the latest 500 events in memory, so they start over on a restart. Durations are measured on the monotonic clock, so a clock step does not bend them. For more, read the log: `ot-gateway logs --level warn` ([Logs and bug reports](logs-and-reports.md)), or `docker compose logs gateway --since 10m` in the gateway's folder.

### Every kind of event

- **The gateway started.**
- **A device failing**, with its reason and error, and **ok again**, with how long it was down.
- **The broker lost**, once per outage, with the error, and **connected**, with how long it was away and how many messages waited in the buffer at that moment.
- **The buffer drained**, with how many messages went from it to the broker since the broker came back, and how that adds up: the ones waiting at the reconnect, as its event said, plus the values queued behind them while they went out, less any the buffer dropped meanwhile. The status page says the same: `Buffer emptied: 1,266 values from it reached the broker, the 1,204 waiting at the reconnect and 62 read meanwhile`.
- **An alarm point raised** (`first: true` when it was already active at its first read) or **cleared** (with how long it was active).
- **Energy counters** that went back or jumped ([above](#energy-counters)).

### Alarms

An alarm point whose device stopped answering is not known to be off. When the device answers again, a value that differs from the last one before the outage is `alarm-raised` or `alarm-cleared` with `afterOutage: true` and `unknownMs`, how long its state was not seen: the change happened at some time during the outage.

- The CLI says `alarm active when energy-meter-1 answered again (value true), unknown during the 1 min 33 s without data`.
- The status page says `Alarm off when energy-meter-1 answered again (unknown during the 1 min 33 s without data)`.

Such a change is not counted as a raise or in the metrics, and the outage's time is left out of the alarm's on and off times.

An alarm that chatters lists at most 6 changes in 15 minutes, and the alarms of one device at most 40 events together, so another device's first alarm still shows. Then one `alarm-flapping` event says so, its changes are counted instead of listed, and `alarm-settled` comes once it has kept still for 5 minutes, with how many changes were counted. Both carry `pattern`, how it switched over its last 16 changes (`{onMs, offMs, raised, overMs}`: on and off on average, raised how often over how long), which the text gives as `on 30 s, off 30 s, 6 times in 6 min`; `status` shows it for a point while it flaps.

All alarm points together list at most 60 events in 15 minutes, so a building full of chattering contacts cannot push the device failures out of the 500 events kept. Every alarm change is counted in `ot_gateway_alarm_changes` (by `transition`, `raised` or `cleared`), and `ot_gateway_alarms_active` is how many are active.

### From the API

`GET /api/events` serves the same events: `?after=<id>` for the ones after an event already seen (every one when the gateway has not given that id yet because it restarted), `?since=<ms epoch>` for those at or after a time. [HTTP API](http-api.md) lists the fields.
