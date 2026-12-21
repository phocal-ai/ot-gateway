---
name: field-test
description: Run a BACnet field test of OT Gateway with a laptop in a building, and turn what it recorded into fixes. Before (prepare the laptop and the config), during (run --debug, notes, what to try), after (analyze the recording, export a shareable copy, replay the devices at a desk, write the bugs down and fix them). Use for "/field-test", "field test", "I'm going to a building", "analyze the recording", "what went wrong on site", "replay the building".
---

A field test is a laptop on a building's network running `ot-gateway run --debug`. Debug mode (docs/telemetry.md, "Debug mode, for a field test") reads only (commands refused unless `--allow-commands`), traces every BACnet request, logs at debug level and records everything to `debug/<date>-<time>/` next to the config: `bacnet.pcap`, `frames.ndjson`, `log.ndjson`, `spans.ndjson`, `metrics.ndjson`, `manifest.json`, and `notes.ndjson` once a note is written. Nothing leaves the laptop unless an `otlp` exporter is configured.

Find out first which phase the person is in, from what they say or from what is in `debug/`: before the visit, on site, or after.

## Before: the laptop

1. The gateway runs as a process on the laptop, never in Docker (Docker Desktop on a Mac reaches no BACnet device on the LAN). In a checkout: `pnpm ot-gateway`; otherwise `npx ot-gateway@latest`.
2. A folder for the site with a config: `ot-gateway init <folder>` with a broker the laptop runs (any local MQTT broker) or the one the site gives. Leave the devices for the site: discovery fills them in there.
3. Check the laptop answers: `ot-gateway doctor network` lists its interfaces; on site it shows which one is the building's and which devices answer Who-Is.
4. Try the whole loop once at home with `ot-gateway simulate bacnet` on another port or machine: `run --debug`, a note, `debug analyze`, `debug export`. A failure here costs nothing.
5. Disk: the recording stops at 500 MB or half the free space. Make sure a few GB are free.
6. Telemetry is optional. When the session should also show in Grafana (`ot-gateway telemetry grafana` in the site's folder), add `OTEL_RESOURCE_ATTRIBUTES=deployment.environment=field-test` to its `ot-gateway.env`: the daily health check then reports the session's failing devices and does not report the laptop as an outage when it leaves. A laptop that carries the `dev` environment of a checkout is left out of the daily check.

## Before: on a Raspberry Pi instead

A Pi joins the building's network and stays there for a day or three; the gateway runs under Docker Compose as in `docs/raspberry-pi-install.md`.

1. Install it at home and pin the release. Rehearse the whole loop on this Pi with `ot-gateway simulate bacnet` on another machine of the same LAN: `doctor network`, `discover`, `up --debug`, a `debug note`, a power cut, `debug analyze`, `debug export`.
2. `ot-gateway up --debug --debug-hours 72` writes the flags into `compose.yaml` and starts it; the recording goes to `config/debug/`. A reboot or `ot-gateway restart` starts debug mode again with a new recording. `ot-gateway up` without `--debug` ends it.
3. Remote access (Tailscale or a VPN you already use) before you leave, never the status page open to the building's LAN. With a second uplink (a phone hotspot on Wi-Fi), set `bacnet.broadcastAddress` to the building subnet's broadcast: the default `255.255.255.255` leaves by the default route only. The Pi has no clock: check `timedatectl` on site before starting.
4. Start gently on a live building: a few controllers, `pollIntervalMs` 30000 or more, `cov` false until the operator agrees (a COV subscription takes a slot in the controller's table).

## On site

1. Plug in, then `ot-gateway doctor network`: the building network, its devices, whether a BBMD is needed (another subnet).
2. `ot-gateway discover <config>` to find devices and save points (read-only, no writes). Pick a few devices of different makes rather than everything.
3. `ot-gateway run <config> --debug` (8 hours by default, `--debug-hours` up to 72), or `ot-gateway up --debug` on a Pi under Compose. The banner says where it records. `ot-gateway start <config> --debug` runs it in the background instead, which is what the plugin's `debug` skill does through the MCP server.
4. While it runs, write down what happens with `ot-gateway debug note "…"`: things done to the network (a cable pulled, a router restarted), values read off a controller's display to compare, a device that looks different from what the gateway says. The note gets the time, so the analysis lines it up.
5. `ot-gateway status` and `ot-gateway events --since 1h` on the side show what fails now. Do not change the config mid-run unless that is the test; if you do, note it.
6. Stop with Ctrl-C: the manifest gets its end and totals. A run cut by a power loss still has the totals of the last minute.

## After: from recording to fixes

1. `ot-gateway debug analyze --json` on the recording (the newest by default). Read `findings` first, worst first: each names the file and what to look for (`evidence`). Then `requests` (per device and service), `cycles`, `devices` (who answered Who-Is, vendor, max APDU, segmentation) and `notes`.
2. For each finding, open the evidence. `frames.ndjson` has each datagram's hex next to what the codec read; an `unreadable` line is a codec bug or a device off the standard, and its hex is a ready regression test (`packages/bacnet/test/corpus`, see `tools/fuzz`). `spans.ndjson` has each request's round trip and outcome; `log.ndjson` the gateway's account. Wireshark opens `bacnet.pcap` for a second opinion on a frame.
3. Before anything leaves the laptop (an issue, another machine, an agent elsewhere): `ot-gateway debug export`. It replaces the config's names, every IPv4 address and the text of BACnet answers in a copy beside the recording, keeps the key in `export-map.json`, and exits 1 when a name is left (the copy then stays as `<folder>-shared.not-ready`). Read the copy anyway: a text value in a log line or a name in a note is not replaced. Public issues follow the repo's rules: no brands, no customer, no site (RULES.md).
4. To work on a bug away from the building: `ot-gateway simulate bacnet --replay <recording or shared copy> --port 47810`, then point the config's BACnet devices at it with the `config set` commands it prints and run the gateway against it. It answers each request with the recorded answer, so a parse failure or an odd Error comes back every time. A request it never saw gets no answer.
5. Right after each session, while you are still on site: `scripts/field-review.sh session <recording>` on the Mac with this checkout. It reads the recording's analysis, its notes and the session's telemetry in Grafana (when the gateway sent any), writes a private report next to the weekly ones and opens up to two fix pull requests, as the weekly review does. It never touches the building.
6. Each bug becomes a test that fails first: a codec case from the frame's hex, a client or driver test on the simulator (`packages/bacnet/src/Simulator.ts`) shaped like the device, or the recording itself as a fixture: `ot-gateway debug fixture <recording> --name <what-it-shows>` in a checkout writes the shared copy, trimmed, to `apps/gateway/test/recordings/`, and every test run replays it (docs/telemetry.md, "Debug mode"). Read the fixture before you commit it: it goes into a public repository. Then the fix, `pnpm check`, `/verify`, and a pull request that names the finding (never the site).
7. Keep the session as a case of the field eval, while you still know what happened: `evals/field/new-case.sh <recording>-shared <what-it-shows>` copies the shared copy to the git-ignored `plans/field-cases/` and lists every finding of the analysis in its `labels.json`. Give each your verdict (expected, with site action or gateway bug, or noise), and add what you saw on site that no finding says (`evals/field/README.md`, "Labels"). Those verdicts are what later changes to the analysis are measured against (`evals/field/run.sh`).
8. Write down what the test showed that is not a bug (a device's quirks, timings, what discovery missed) in the pull request or an issue, so the next field test starts from it.
