# Telemetry and debug mode

A gateway sends nothing but MQTT unless you ask it to. This page sets up metrics, logs and traces to any OpenTelemetry endpoint, and debug mode, which records everything for a field test.

## Send telemetry

With the standard OpenTelemetry variables in `ot-gateway.env` next to `compose.yaml` (or `/etc/ot-gateway/gateway.env` under systemd), the gateway sends traces, metrics and logs over OTLP; without them, nothing. See [observability/README.md](../observability/README.md) for the variables, the dashboard and the Grafana Cloud free-plan budget.

For Grafana Cloud, one command writes them (the endpoint and the instance id are on your stack's OpenTelemetry page; the token is one of an access policy with `logs:write`, `metrics:write` and `traces:write`, one token per gateway, so one can be revoked alone):

```bash
ot-gateway telemetry grafana --endpoint https://otlp-gateway-prod-eu-west-2.grafana.net/otlp --instance 123456
ot-gateway telemetry test     # one log line sent there: taken, or why not (telemetry-refused, telemetry-not-found, telemetry-unreachable)
ot-gateway restart            # the gateway reads ot-gateway.env when it starts
```

Under systemd the gateway reads `/etc/ot-gateway/gateway.env`, not `ot-gateway.env`: write the same five variables there by hand (as `root`, keeping its mode 640), then `sudo systemctl restart ot-gateway`; `telemetry test` with `OT_GATEWAY_ENV_FILE=/etc/ot-gateway/gateway.env` checks them.

`telemetry grafana` asks for the token without showing it, or reads it from stdin (`printf %s "$TOKEN" | ot-gateway telemetry grafana …`); it is never an argument and never printed. It writes `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` (the Basic credential made from the instance id and the token) and `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER` and `OTEL_LOGS_EXPORTER` as `otlp`, and keeps every other line of the file. `doctor` says where telemetry goes, or warns when the variables are half set so that nothing would be sent.

A normal run is light enough to leave on for weeks in a building:

- metrics once a minute, the log from info up (quiet while healthy: a problem is logged when it starts and when it ends), every request gzipped, spans sent every 30 s and log lines every 10 s;
- a tenth of the healthy polling cycles traced, and **every failed one** (read failed, publish failed, timed out) with all its spans, whatever share was drawn. `OTEL_TRACES_SAMPLER=always_on` traces every cycle, `traceidratio` with `OTEL_TRACES_SAMPLER_ARG` another share (failed cycles still all of them), `always_off` none;
- the run's log starts with which signals go where and how much of each, or `Telemetry: off`;
- when Grafana stops taking a signal (a revoked token, the uplink down, a collector that does not answer within `OTEL_EXPORTER_OTLP_TIMEOUT`), the gateway logs a warning once, with the host and the HTTP status or the reason, and a line when it works again (`ot-gateway logs`). A single failure the exporter's retry rides out is not logged. Failed attempts are counted in `ot_gateway_telemetry_export_failures_total{signal}`, which reaches Grafana once it takes metrics again. What could not be sent is dropped, never held in memory.

Every default is a standard variable, so one set in `ot-gateway.env` wins.

### Debug mode, for a field test

`ot-gateway run --debug` runs the gateway with what a field test needs to find a bug afterwards:

- every polling cycle traced, whatever `OTEL_TRACES_SAMPLER` says;
- a `BACnet.request` span for each request, with the service, the device's address, the round trip and what came back (the error class and code of an Error, the reason of a Reject or Abort), and `ot_gateway_debug_requests_total{service,outcome}` and `ot_gateway_debug_request_seconds{service}` beside it;
- a `BACnet.discover` span for a discovery, a `BACnet.locate` span when the gateway looks for a configured device by Who-Is, and one debug line per device that answered, with its vendor id, maximum APDU and segmentation;
- the log at debug level;
- commands refused (`not-writable`, with a message that says why), so a test in a live building changes nothing. `--allow-commands` writes them as without `--debug`.

It also records everything in a new folder `debug/<date>-<time>/` next to the config, on this machine, until debug mode ends, so a building whose network reaches no Grafana loses nothing:

| File             | What                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| `manifest.json`  | the version, the host, its networks, the config (secrets redacted), the start and end, what was recorded     |
| `bacnet.pcap`    | every BACnet/IP datagram in and out; Wireshark opens it                                                      |
| `frames.ndjson`  | the same datagrams as hex, with what the gateway's codec read in each (APDU, service, invoke ID, or why not) |
| `log.ndjson`     | every log line, at debug level                                                                               |
| `spans.ndjson`   | every span when it ends: cycles, BACnet requests, discoveries, with their attributes                         |
| `metrics.ndjson` | the gateway's metrics every 10 s                                                                             |

Records are written once a second and never hold up the gateway. The folder stops growing at 500 MB, or at half the free space of its disk when that is less, and the recordings in `debug/` together stop at 2 GB (move older ones away to record again), with one warning. The datagrams may take 80 % of that, so a busy network never ends the log, the spans and the metrics. A write that fails (a full disk) stops the recording with one warning and the gateway runs on. Where the config's folder is read-only (the systemd unit's `/etc/ot-gateway`), debug mode runs without a recording and says so (`debug-recording-off`). The manifest is written again every minute, so a power cut leaves its totals. In the pcap, the gateway's own address is the one its BACnet socket is bound to (`0.0.0.0` unless `bacnet.bindAddress` is set), and a datagram whose send failed is left out; its request span has the error. The folder holds the site's data as it is (addresses, names, values): keep it on the laptop, and share the copy `debug export` makes (below).

Four commands work on the recordings, the newest in `debug/` next to the config unless one is named:

```bash
ot-gateway debug note "unplugged the router to the 2nd floor"   # what you did or saw, with the time, into the running recording
ot-gateway debug analyze                  # what went wrong: failing and slow requests per device, failed cycles, unreadable datagrams, resends, warnings, memory, the notes (--json: each finding with its kind and subject, the same in every release whatever its wording)
ot-gateway debug export                   # a copy that can leave the building, as <folder>-shared beside it (--output <folder>)
ot-gateway debug fixture --name rpm-abort-on-one-object   # in a checkout: the shared copy as a regression test in apps/gateway/test/recordings/
ot-gateway simulate bacnet --replay debug/2026-12-15-062059 --port 47810   # the recorded devices again, at a desk
```

`debug export` replaces in every file the site, the building, the gateway's id, the topic prefix's levels, the broker's host name and login, the page's host names, and every device's, piece of equipment's and point's id, name, description, host and MAC, from the config the gateway started with and those applied from the page while it recorded (`site-1`, `device-2`, `point-7`, `name-3`, any case), every IPv4 address (each /24 of the site becomes one /24 of 198.18.0.0/15, the benchmarking range no building uses, its last byte kept, so who shares a subnet still shows; in `bacnet.pcap`, the frames' hex and a routed device's MAC too), the text of every character string in a BACnet frame (object names, descriptions, a vendor's name, text under a service's own tag such as Who-Has' object name or a password: `*` of the same length, so the frames still decode; a segment of a segmented answer is blanked whole, and so is what it cannot read as BACnet/IP), the machine's name, its IPv6 addresses, and in a path under a home folder (`/Users/<name>`, `/home/<name>`, `/root`, `~`) the user's name and every folder but the last (`/Users/user/…/data/history.sqlite`), since a folder is where a person keeps a customer's or a site's name. A path elsewhere (`/etc`, `/var/lib`) stays whole. A path with a space in a folder's name is taken whole where it is a value of its own (`folder`, `configPath`) or stands in quotes; bare in a sentence it ends at its first space, where nothing below the home folder is kept and a folder name after the space stays. The key back to the site's names stays in the recording (`export-map.json`). An id of one or two characters or of digits only is replaced in topics and where it stands alone, not in a sentence, and the command lists those. It cannot know a value a device sent as text in a log line or a name typed into a note: read the copy before it goes. It ends by looking, without regard to case, for every name and address it replaced in every file of the copy, keys and pcap headers included, and exits 1 (`debug-export-leftovers`) when one is left. The copy is written into a folder of its own and gets the name `<folder>-shared` only when nothing is left; otherwise it stays as `<folder>-shared.not-ready`, to be fixed by hand and renamed, so a copy that still holds the site's names never sits under the shared name.

`simulate bacnet --replay` answers on one port as every device of a recording or its shared copy: each confirmed request with the answer recorded for the same request (only the invoke ID may differ; a device behind a router is told apart by its network and MAC), the recorded answers in turn so values move as they did, Who-Is with the recorded I-Ams of the devices it asks for. It listens on 127.0.0.1; `--listen 0.0.0.0` lets a gateway on another machine ask it. A request the recording has no answer to gets none, as a device that did not answer, and answers that came in segments are left out. Two devices on one network asked the same object in the same bytes cannot be told apart: it says how many such requests there are, and their answers come in turn. It prints the `config set` commands that point the config's BACnet devices at it (on a shared copy, with its placeholder ids).

`debug fixture` turns a recording into a regression test, in a checkout of ot-gateway. It takes only a shared copy (the folder itself, or `<folder>-shared` beside the recording; otherwise `debug-fixture-not-shared`) and writes `apps/gateway/test/recordings/<name>/` (`--output` elsewhere): the BACnet devices and points of its config, pointed at the replay, the gateway's BACnet timing, and the datagrams a replay needs (each distinct request with its first four answers, every I-Am once, and up to 50 others, the ones the codec could not read first), without their times. It refuses a fixture over 2 MB (`debug-fixture-too-large`), and when the recording's `export-map.json` is beside the copy, it looks for every name and address of the site in the fixture and removes it again if one is there (`debug-fixture-leftovers`). Every test run then replays each fixture (`apps/gateway/test/Recordings.test.ts`): the codec must read every datagram as it read it on site (one it could not read may read now), and reading every point once through the real BACnet client against the replayed devices, on an in-memory network under the test clock, must give what the fixture's `expected.json` says. The first run writes `expected.json`; read it, then commit the folder. In CI a fixture without one fails. A change meant to change a result is run with `-u`, and the diff of `expected.json` goes in the pull request.

It starts with four lines: until when it lasts, where it records, where telemetry goes (only where an `otlp` exporter and an endpoint are set, as without `--debug`; otherwise nothing leaves the machine) and whether commands are written. `--debug-hours` and `--allow-commands` without `--debug` are refused (`debug-flags`). It ends on its own after `--debug-hours` (8 by default, at most 72) and logs that it did: cycles are sampled again and requests are no longer timed one by one. The log stays at debug level and commands stay refused until the gateway is started again.

On a Mac, run the gateway itself, not in Docker: Docker Desktop does not reach BACnet devices on the LAN. `ot-gateway start --debug` (with `--debug-hours`) runs it in debug mode in the background instead of in a terminal, so an agent can start it and watch it (the MCP server's `start` tool takes `debug: true`; `debug_note` and `debug_export` are tools too, and `debug analyze` goes through `otg`); `restart` starts it again without debug mode.

On a Raspberry Pi or another Linux machine that runs the gateway under Docker Compose, `ot-gateway up --debug --debug-hours 72` writes `--debug` and its hours into the gateway's `command:` in `compose.yaml` and starts it. The recording goes to `config/debug/` on the machine, the folder Compose mounts writable. Because the flags are in `compose.yaml`, a reboot or a crash starts debug mode again, with a new recording and a new `--debug-hours`, and the recordings from before stay, up to 2 GB together. `ot-gateway restart` (after a config change, say) keeps debug mode, and `restart --debug --debug-hours N` sets new hours. `ot-gateway up` without `--debug` takes the flags out and starts the gateway without debug mode. `ot-gateway status` says under the gateway's line until when debug mode lasts and whether commands are refused (`debug` in `--json` and `/api/status`). A `compose.yaml` whose `command:` is not one line in brackets, as the release writes it, is left alone, and `up --debug` stops with `compose-no-command`.
