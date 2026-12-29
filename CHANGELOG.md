# Changelog

What each release of OT Gateway changed, newest first. A release is a tag on `main` (`vX.Y.Z`), published as the container image `ghcr.io/phocal-ai/ot-gateway` and the npm package `ot-gateway`. Each release's entry is also its [GitHub Release](https://github.com/phocal-ai/ot-gateway/releases)'s notes. `ot-gateway upgrade --check` says whether a newer one is out, and `ot-gateway upgrade` moves a folder's gateway to it.

When a release changes the config or the [MQTT contract](docs/mqtt-contract.md) in a way an existing setup notices, its entry says so. What is on `dev` and not released yet is under Unreleased, and the next release's entry takes it in.

## Unreleased

## v0.47.0 (2026-12-29)

How good the connection to the broker is. The config and the MQTT contract (2.2) do not change, and an existing setup needs no change.

- **You can see a slow broker connection.** The gateway measures how long the broker takes to answer and how long a value takes to arrive, over the last five minutes: in `ot-gateway status --all` (and when its output goes into a pipe, as one new line under the broker's), in the Broker card's details, in `/api/status` and, for the round trip, as the metric `ot_gateway_mqtt_round_trip_seconds`. It times what the gateway sends anyway, a wrong clock does not disturb it, and values that waited for an outage do not count as slow. [A slow connection](docs/status-and-events.md#a-slow-connection) has the details.

## v0.46.0 (2026-12-29)

A warning before a certificate runs out, config changes in the audit log as they are made, and fixes for a slow SD card and for a switch to a public test broker. The config and the MQTT contract (2.2) do not change, and an existing setup needs no change. What it may notice:

- **The history's file is locked while the gateway runs.** A program that queried `history.sqlite` directly is refused now: ask `/api/history` or `ot-gateway history`, or copy the file after a stop. One that holds the file while the gateway starts leaves the gateway without charts until its next restart.
- **A new small file beside the config**, `ot-gateway.json.changed-by`, that says what saved the config last, for the audit log.
- **A warning** when a certificate the config names runs out within 30 days, has expired or is not valid yet. It does not make `ot-gateway status` exit with 1, but `ot-gateway doctor` does for one that has expired or is not valid yet, now also for the broker's and the status page's.
- **A public test broker written with a final dot** (`test.mosquitto.org.`) counts as one now, so a config that names it with a device in a building is refused, as it is without the dot.

What changed:

- **Saving the charts no longer holds up the gateway on a slow SD card.** Every few minutes the history's file waited for the disk, and the whole gateway with it: usually about 0.3 seconds on a Raspberry Pi with an SD card, and more than a second nine times in a 12-hour test. Reading, publishing and commands now go on meanwhile, and the file still opens whole after a power cut.
- **The gateway lists its certificates and warns before one runs out.** Until now only `doctor` looked at the dates, only for BACnet/SC and only when somebody ran it. The gateway now warns 30 days ahead for the broker's CA and client certificate, the BACnet/SC certificate and CA and the status page's own: on the status page, in `ot-gateway status`, in the log and as a metric. `/api/status` lists them all with their dates, and `doctor` says when a replaced file still waits for a restart. [Certificates](docs/status-and-events.md#certificates) has the details.
- **The audit log has a config change when it is made, and whether an AI agent made it.** A change with `ot-gateway config set`, `import`, another command or an editor used to appear only when the gateway next started, dated that day. The running gateway now records it within about 10 seconds as `config-edited`, with what it changes, and says whether an AI agent, the command line or the file itself was behind it. It says so too when the file is no longer a valid config, before a restart finds out. There are still no users and no names in it. [Audit log](docs/audit-log.md) has the details.
- **Values waiting for your broker survive a try of a public test broker.** The gateway used to move the outbox aside when the config named a public test broker, and only the running process knew where to. Killed in the middle of that switch, it started with the config from before and an empty outbox, and the values that had waited were never sent. A public test broker now gets an outbox of its own beside yours (`<buffer.path>-public-broker`), and yours stays where it is: its values are sent once the config names your broker again, also after the public one was in use for a while. A file an earlier release moved aside (`….other-broker-<time>`) is not picked up, and simulated values such a release still had waiting for a public broker are dropped.

## v0.45.0 (2026-12-28)

An audit log that is on by default. The config and the MQTT contract (2.2) do not change, and an existing setup needs no change. What it may notice: a new file in the data folder, `ot-gateway-audit.sqlite`, that grows to about 70 MB, or 100 MB with very many failed commands, and holds the network addresses people signed in from.

- **An audit log, on by default.** Every gateway now records who signed in to the status page and from where, every config change and whether it was made on the page or in the file, the commands and what became of them, and every start, stop and upgrade. It is kept on the disk across restarts, in `ot-gateway-audit.sqlite` in the data folder. `ot-gateway audit` shows it, and each entry is chained to the one before it, so a changed record says so. Nothing to set up, and `OT_GATEWAY_AUDIT=off` turns it off. [The audit log](docs/audit-log.md) has the details. Sign-ins are also lines in the gateway's log now, and the warning about wrong passwords names the address.

## v0.44.2 (2026-12-27)

A limit on what a power cut during a broker outage can take. The config and the MQTT contract (2.2) do not change, and an existing setup needs no change.

- **A power cut during a broker outage loses at most about the last 5 seconds.** Values waiting for the broker were written to the outbox at once, but it was left to the operating system when they reached the disk, so there was no limit on how many a power cut could take. The gateway now makes sure of it 5 seconds after the outbox changed, and only then, to spare the SD card. A disk that does not take it is logged and counted in `ot_gateway_buffer_failures` (`operation="flush"`), and the log now also says when the outbox is full and drops the oldest values. The new page [What the gateway guarantees](docs/guarantees.md) says what survives a crash, a power cut, a broker outage and a full disk, what can arrive twice and what is lost.

## v0.44.1 (2026-12-26)

Fixes for rare failures: a crash or a power cut in the middle of a config save or an upgrade, and a BACnet/SC hub that hangs. The config and the MQTT contract (2.2) do not change, and an existing setup needs no change.

- **A config saved while the gateway was killed no longer comes back by surprise.** Three rare cases after a crash or a power cut in the middle of a save, found by a new simulation: a start on a full disk ran the new config, and a later restart put the old one back; an undo from the CLI was reverted by the next start when the page's own undo had been cut off just before; and two saves at the same moment could both write when the dead process left an empty lock file.
- **An upgrade cut off at a bad moment no longer leaves a release that nobody saw working.** `upgrade` keeps a note of the release to put back, and the next `up`, `restart` or `upgrade` does so when one was stopped halfway. A new simulation found three rare ways to lose that note: a power cut that left the note's file empty; a command killed while it took over from the stopped one; and a full disk that kept `compose.yaml` from being written back, after which `up` started the release that had just failed.
- **A BACnet/SC hub that hangs no longer keeps the gateway from the failover hub.** A hub that took the connection but none of the bytes sent to it could hold the gateway for ever. It now gives up after 10 seconds, as on a hub that does not answer, and tries the next one. A lost hub is also no longer shown as connected while its connection closes, which took up to 5 seconds with such a hub. And when such a hub closes the connection while a message to it still waits, the gateway leaves it within 5 seconds, not only when the message's 10 seconds are over.
- **The docs say that a site that never has internet is not supported.** Nothing in the gateway changed: short outages are fine, as before. [The FAQ](docs/faq.md#can-i-run-it-at-a-site-that-never-has-internet) says what counts on a connection.

## v0.44.0 (2026-12-25)

A reliability release for sites with many devices, slow networks or devices that are off. The config and the MQTT contract (2.2) do not change, and an installed gateway keeps its Docker name, outbox and history. What an existing setup may notice:

- **A second folder** made by v0.43.0 or earlier stops with `compose-name-taken`, once the first gateway is on this release, where it used to replace that gateway. So does a folder that was moved since its gateway started. [Two gateways on one machine](docs/operations.md#two-gateways-on-one-machine) says what to do.
- **A BACnet whole number beyond ±(2^53 - 1)** has no value any more instead of a rounded one. `ot-gateway upgrade` waits for every point that had a value, so at a site that reads such a number it goes back to v0.43.0: take the point out first (`ot-gateway config remove <device>/<point>`).

What changed:

- **Two gateways run side by side on one machine.** Every folder's `compose.yaml` had the Docker name `ot-gateway`, so starting a second gateway replaced the first and took over its outbox and history. `init` and `up` now write a name from the site and the building. An installed gateway keeps its name, its outbox and its history when it upgrades. `up`, `restart`, `upgrade` and `down` stop with `compose-name-taken` when another folder's gateway has the name, and with `compose-renamed` when the folder's own gateway still runs under an older one. The `ot-gateway` command for machines without Node.js takes the release of the current folder's gateway; [install it again](docs/operations.md#docker-compose-recommended) on a machine with two. [Two gateways on one machine](docs/operations.md#two-gateways-on-one-machine) has the ports each needs.
- **A device with many points gets its interval values out over a slow connection.** Values sent once per interval (`sample` and `aggregate`) went out one at a time, each waiting for the broker's acknowledgement, and those not sent before the device's deadline were skipped: at 400 ms per acknowledgement, a device polled every 10 seconds lost all after about its first 100 points, every interval. They now go out up to 16 at a time, and fewer when many devices send at once.
- **Many BACnet devices behind one router are all read.** Every device's poll went to the router at the same moment. On a slow network behind it (MS/TP) the requests queued until they timed out and were sent again, and with some 60 devices most reads failed. The gateway now has at most four requests under way at once to each network behind a router, and fewer when the network is slow; devices that do not answer are asked one at a time beside them. Waiting for a turn does not count against the device's `cycleTimeoutMs`. Devices that are off hold the others up only when they stop answering, not in every cycle, and commands do not wait. A device that gets no turn for three poll intervals shows as `device-late`: give the devices there a longer `pollIntervalMs`.
- **A Modbus device that is off no longer slows the others on its line.** Devices behind one Modbus gateway take turns on one connection, and each request to a device that is off held it for 2 seconds, up to five times in every cycle: with three of 20 meters off, the others were read about a third as often as configured. Devices that do not answer are now asked one after another, once each, and together take a fifth of the connection's time while others answer. This also covers gateways that answer for the device with exception 0A or 0B. When one comes back, the next is asked right away. A read that is not answered is now sent again on its own, up to twice, where the whole device was read again before, up to four times.
- **The BACnet search asks twice.** A device was missed when the one Who-Is, or its answer, was lost on the way, as happens on Wi-Fi. `discover`, `doctor network`, `discover sc` and the page's "Find BACnet devices" now ask again halfway through the time they listen. They take as long as before.
- **BACnet integer, positive integer and large analog values take commands.** The gateway wrote every number as a REAL, which such an object refuses (`invalid-data-type`). It now writes a whole number or a double, as the object holds, and refuses a fraction for a whole-number object before sending it. `discover`, `points from-ede` and the page's device form list these three object types too. A whole number beyond ±(2^53 - 1) is not published any more, since it came out rounded: `up` and `upgrade` report such a point as missing a value.
- **One wrong Modbus address no longer costs its neighbours.** Points next to each other are read in one request, and a device refuses the whole request when one of its addresses does not exist, so up to 125 points were without a value. The gateway now halves a refused range until the wrong address stands alone, reads the others and names the point in the log. It asks for the wrong one again after 10 seconds, then ever more seldom, up to every ten minutes. A device that refuses long reads is read in shorter parts as well; `maxRegistersPerRead` still saves it the refused ones.

## v0.43.0 (2026-12-23)

A security release: update gateways whose status page is open to the network, or that sit behind a reverse proxy, first. The MQTT contract (2.2) does not change, and a config of your own keeps working. What an existing setup may notice, each explained below:

- **The gateway:** a status page behind a reverse proxy needs a page password. A BACnet device two hosts answer for is no longer read until it has an `address`. A point that pushes changes of value faster than once a second is sent once a second. A BACnet/SC hub that lists the gateway by its UUID sees a new one once. A proxy or `NODE_EXTRA_CA_CERTS` moves to `environment` once you take over the new `compose.yaml`.
- **Scripts:** `/api/messages` answers the first 500 topics and `page`. `report send --yes` needs `--digest`. Commands send a broker password from the shell only as `MQTT_PASSWORD`, or with `OT_GATEWAY_BROKER_URL` beside it. `OT_GATEWAY_DATA_DIR` is no longer read from `ot-gateway.env`. A config or env file that is a link out of its folder is refused.

What changed:

- **Status page on the network: a stricter sign-in check.** On a page bound to the network, a request from a machine that has not signed in gets only the page's own files, any other request needs the sign-in, and wrong edit tokens wait whatever they are sent to. Nothing changes for a page on 127.0.0.1, the default.
- **A BACnet device that two hosts claim to be is not read.** A device without a fixed `address` is found by Who-Is. The gateway now listens half a second longer after the first answer, and when a second host answers for the same instance it reads neither, with a `configuration` error that names both (a device already being read stays where it is). `doctor` says the same. Give the device its `address`, or one of the two another instance.
- **A device cannot flood the outbox and the history.** A point that pushes changes of value faster than once a second has its first ten sent as they come, then the newest once a second (`ot_gateway_values_merged_total` counts the rest). Polled values are as before.
- **One unusable message no longer costs the broker connection.** A message above 1 MiB from an MQTT 3.1.1 broker, or one whose properties or topic do not decode, is dropped, acknowledged and counted (`ot_gateway_mqtt_messages_discarded_total`), and the connection stays up.
- **A command that expires while it waits for a shared Modbus connection is refused.** It was checked before the wait only; now again right before it is sent, as `expired`.
- **A new page password or edit token holds from the next restart.** The gateway now reads both from `ot-gateway.env` at start, as it did the broker password, even when its container or service still has the earlier value in its environment. Emptying the line unsets it. The systemd unit reads the `ot-gateway.env` next to its config too, where `secret set` writes.
- **A page on 127.0.0.1 behind a reverse proxy needs a sign-in.** What a proxy on the gateway forwards with `X-Forwarded-For` signs in with the page password, as on a page bound to the network, and needs an edit token to change anything. Without a password such a page is closed to the proxy's visitors: set one with `ot-gateway secret set page-password`. The gateway's own machine and an SSH tunnel need nothing, as before.
- **The page's broker test is refused while a save is being applied**, so the kept password is only ever used with the broker it was set for.
- **`debug export` replaces more.** The shared copy also loses the gateway's id, topic prefix, broker login, equipment, host names, BACnet/SC addresses, the names of configs applied while it recorded, and all of a datagram it cannot read. Names too short to look for in a sentence are listed. `report draft` replaces equipment, descriptions and the broker certificate's name too.
- **A busy network no longer ends a debug recording's log.** The datagrams get 80 % of the size limit; the log, spans and metrics go on.
- **One device's chattering alarms leave room for the others'.** A device lists at most 40 alarm events in 15 minutes of the gateway's 60.
- **`points match` asks when two devices fit.** A name the mapping gives in full on one device and shortened on another is listed as ambiguous, and a shortened name matches only on the device whose id the mapping's name starts with; on any other it is offered as a suggestion.
- **The gateway reads `config/ot-gateway.env` itself under Docker Compose.** A new `compose.yaml` no longer passes it with `env_file`. An existing one works as before; [Install and upgrade](docs/operations.md#from-a-composeyaml-with-env_file-v0420-and-earlier) has the lines to change. A proxy or `NODE_EXTRA_CA_CERTS` for the container goes under `environment` in `compose.yaml`, and `up` says when user 1000 may not read the file.
- **Commands keep to the gateway's folder.** A config, a backup, an env file or a debug recording that is a link out of its folder is refused. `status.webRoot` in the config's own folder is not served.
- **The broker password goes only where it is kept for.** Commands send it when it comes from the `ot-gateway.env` next to the config or from `MQTT_PASSWORD` in the shell; a variable of another name in the shell needs `OT_GATEWAY_BROKER_URL` beside it. Over MCP an agent no longer moves a config with a password to another broker, or changes the variable it is read from: the person does.
- **`up`, `restart` and `upgrade` are stricter about what they run.** A folder in place of `ot-gateway.json`, or a gateway's folder inside another's `config/`, is refused, `restart` asks which is meant when a folder has both a container and a gateway started with `start`, and `docker` gets only the variables it needs and those `compose.yaml` names.
- **`secret set` also replaces a `NAME: value` line**, which Docker Compose reads, and names a line it cannot replace.
- **A report is filed only as the text that was read.** `report send` shows the text with a digest, and `--yes` files it only together with that `--digest` (`digest` for the MCP tool `report_send`); a draft changed since is shown again. It asks for a config that is JSON, as the names in it cannot be found and replaced otherwise.
- **Text from devices and brokers stays text.** Commands print control characters a device, a broker or a file put into a name as `?` on a terminal and escaped in `--json`, and the status page's copied and downloaded log lines leave them out.
- **Redaction covers more.** `support`, `report` and the errors of `init`, `gateways` and `up` leave out a URL's login whatever characters the password has, private keys, passphrases and header values, and in a config that is not JSON everything after a secret's key. An error about a config that is not JSON names the line and column and no longer quotes the text there.
- **The outbox and the history belong to the gateway's user alone.** Both files are now readable by that user only, an existing one from the next start. The systemd unit keeps its state folder the same way; install the new unit to get that.
- **The history keeps writing** when a point's values are so large that their sum is past the largest number.
- **The BACnet/SC device UUID is drawn at random.** Without `bacnet.sc.uuid`, the gateway draws one at its next start and keeps it beside its outbox or history (`<file>.sc-uuid`). A hub that lists the gateway by its UUID shows a new one once.
- **BACnet/SC values are read again at once when a hub takes the gateway anew**, and the changes of value subscribed again. Before, a point stayed at its last value until the subscription ran out.
- **A BACnet device found at another address is subscribed anew**, with an identifier of its own. Answers to the gateway's requests count only when the device sends them itself, not through a BBMD.
- **`discover` asks more of a new address.** It moves a configured device to another address only when the device answers a read there, leaves out an address on none of this machine's networks that nobody confirmed, says when a device answers on the hub with another VMAC than the config has, gives up on a device it cannot read within 30 minutes, and starts no further device after 30 minutes.
- **Values stored for your broker never go to a public test broker.** When the config names one, an outbox with values from before is moved aside (`….other-broker-<time>`) and the log says where; that includes values a gateway up to v0.42.0 left waiting. A config that does not start puts it back.
- **The outbox has a size as well as a row count.** Its file takes at most 512 bytes per row of `buffer.maxRows`, 16 MiB at least.
- **One busy sender leaves room for the others.** One device's outages take at most a fifth of the events the gateway keeps, one machine cannot hold every connection of the status page, wrong edit tokens make the browser that sent them wait, not the others, and commands for a device that is not available are logged in a summary. A point or register block that keeps changing between readable and failing writes four log lines an hour, then how things stand once the hour is over.
- **`/api/messages` answers with a page.** Without parameters it is now the first 500 topics (`page` says how many there are); `ot-gateway messages` and the status page still show all of them. A browser request another website makes to the API is refused.
- **History questions take at most half of the gateway's time.** They are answered one after another, a range of more than two hours comes from the minute values, and more than 32 waiting at once are told to try again.
- **A device that sends data nobody asked for is disconnected.** After 64 KiB of it a Modbus connection is closed and dialled again at the next read.
- **A password typed on the status page reaches `ot-gateway.env` once the config it is for runs.** Until then the file keeps the one before, also when the gateway ends in between.
- **Writes to `ot-gateway.env` take turns.** `secret set`, `telemetry grafana` and the status page hold `ot-gateway.env.lock` while they change it, so two at once both count.
- **The CLI takes less from an env file.** Variables of the shell (`SSH_*`, `USER`, `GITHUB_*`, `GIT_*`, `npm_*`, `OT_GATEWAY_DATA_DIR`) are left out and named, a line taken out of the file is forgotten by a running MCP server, and a command on another gateway's folder no longer sees the first one's variables. Set `OT_GATEWAY_DATA_DIR` in the shell or the service instead.
- **OTLP headers go only where they were set for.** When the endpoint comes from `ot-gateway.env` and the headers do not, they are not sent and the log says so: put both in the file, as `telemetry grafana` does. `telemetry test` sends no credential over `http://` beyond the local network.
- **`run` and `start` in a folder Docker Compose also runs open databases only there.** A `buffer.path` or `history.path` elsewhere needs `OT_GATEWAY_DATA_DIR` in the shell.
- **`init --force` is an edit like any other.** It keeps the config before as `.bak`, leaves a file that is no gateway config alone, and empties a password that was kept for another broker.
- **`points allow-commands` shows the device.** The answer has `device` (address, instance or unit id) and what to check before commands are allowed.
- **`discover modbus --save` takes `<id>@<address>:<port>/<unit id>`**, which saves a unit only where the scan listed it (`save` in the `--json` of the scan).
- **An agent clears only what this gateway left on the broker.** The MCP tool `clear_retained` refuses other topics; `publish <topic> --retain` is still there for a person.
- **`stop` leaves a container's process alone** and names `down`.
- **The status page takes certificate files from the config's folder**, or the ones the gateway runs with. A certificate, config or env file that is no regular file, or far too large, is an error at once.
- **Lists stay lists.** A points list has at most 500 columns, an error about its header names only columns the gateway knows, and in a written CSV a formula after a separator inside a field is guarded too (`import` takes the guard off again).
- **An MCP result ends at 4 MB**, with `output-too-large` as its last line.
- **Sign out says when it did not work.** When the gateway does not answer, the status page stays signed in and says so. A sign-in or sign-out in one tab ends the edit token in every tab of the browser.
- **The simulated devices are built to run for days.** They hold a limited number of subscriptions, foreign devices and hub connections, let go of silent ones, and print a few writes at once with a count of the rest.
- **`simulate bacnet --replay` listens on this machine only** unless `--listen` says otherwise, and answers a Who-Is with the devices it asks for.

## v0.42.0 (2026-12-22)

The config and the MQTT contract (2.2) do not change. `import --replace` now keeps the Brick and Haystack tags a point, equipment or device already has when the new list gives none (a point only while its unit, object type, table and data type are unchanged), where it used to draft them again from the point's name.

- **Look up Brick classes and Haystack tags.** `ot-gateway points vocabulary hot water temperature` lists the Brick point and equipment classes whose name holds every word and the Haystack tags that hold one or are its short form (`temp`, `sp`), from the vocabularies `check` judges by (deprecated classes left out; `--json`). The MCP server's `otg` tool now runs it and `points match`.
- **`points match` finds a renamed object.** A mapping's object name that no device has is offered the unmapped object with the same description, or the one spelled nearly alike (two letters off, or a sixth of a longer name), each offered once; `HZG01_WP01_QA_TEMP` finds `HZG01_WP01_QA_T`.
- **Tags set by hand stay through a new import.** `import --replace` of a list that gives a point or equipment no `brick` or `haystack` now keeps the semantics the config has for it (set with `config set`, by an agent or drafted at an earlier import) instead of drafting them again from the point's name, as long as the point's unit, object type, table and data type are as they were; a device keeps its own while the list gives it no equipment. The result counts them in `keptSemantics`. The setup guide now has the agent decide each point's tags, with the gateway's own as the draft it starts from.

## v0.41.0 (2026-12-22)

The config and the MQTT contract (2.2) do not change, and a running gateway's topics stay as they are. What `import`, `init --points`, `discover --save` and `points from-ede` write is new: Brick and Haystack tags on points that had none, and ids with `ss` for `ß`, so a list with such a name imported again makes other ids (below).

- **Points get Brick and Haystack tags on the way in.** `import`, `init --points`, `discover --save` and `points from-ede` now give each point without semantics a Brick class and Haystack tags from its name (German and English, with the usual abbreviations), its unit and its object type or Modbus table, and leave it untagged when those say too little or disagree; alarms, operating-hour counters, operating modes and temperature differences are never tagged this way, and a heat pump plant's words (Vorlauf, Pufferspeicher, Warmwasser, Verdichter, Heizleistung) are read. A points list has point `brick` and `haystack` columns, which win and which `points export` now writes; `-` keeps a point untagged. `ot-gateway points tag` (and the MCP tool `points_tag`) tags the untagged points of a config that is already there, `--dry-run` first. An untagged EDE file or mapping list from a site is enough for `$meta` to say what each point is. Equipment gets semantics from its name too (a heat pump, a buffer or hot water tank, floor heating, a pump, a boiler).
- **A site's mapping file joins what discovery found.** `ot-gateway points match found.csv mapping.csv` takes a mapping that names each point by its BACnet object name, with the site's key (an AKS code) and a description, and the list `discover --points-list` wrote, and gives a points list with the key as the point, the description, the equipment, and the device, object type and instance discovery found; it names the mapping's objects it did not find, with the found name most like each. The columns are found by their header, German or English, with any separator.
- **A heat pump plant to rehearse with.** `ot-gateway simulate bacnet --plant heat-pump` is a heat pump plant's controller (a heat pump, a heating buffer tank with floor heating, a hot water tank) with plant-key object names; `--mapping <file>` writes the mapping such a site would hand over.
- **Ids keep the ß.** A name with `ß` gives `ss` in an id (`Fußbodenheizung`: `fussbodenheizung`, was `fu-bodenheizung`). A list imported before with such a name makes other ids when imported again: its topics move, and `import --replace` adds a device whose id changed as a new one, so take the old one out first (`config remove <device>`).

## v0.40.1 (2026-12-22)

The config, the MQTT contract (2.2) and the demo do not change. A fix to the hand-upgrade instructions only.

- **The hand upgrade in compose.yaml no longer edits its own comment.** The `sed` that compose.yaml's comment, docs/operations.md and the hint after a failed rollback give for setting a tag by hand also matched its own text in the comment, and wrote the tag there (`OT_GATEWAY_TAG:-v0.38.0@sha256:…}]*/`). It now changes only the `image:` line (`sed -i '/^ *image:/s/…/…/'`). `ot-gateway upgrade` never had this, and the image line came out right either way. A compose.yaml it already changed keeps the broken comment, which is harmless: copy line 17 from the current packaging/compose.yaml to tidy it.

## v0.40.0 (2026-12-21)

The config and the MQTT contract (2.2) do not change. The demo's device ids do: its topics move to `pv-inverter-1`, `energy-meter-1` and `heat-pump-1`, and `pv-inverter-2` is new, so anything that reads the demo's topics needs the new ids. The other examples number their equipment the same way (`boiler-1`, `heating-pump-1` in the building example, so its `$meta.equip.id` changes; `water-tank-1`, `machine-meter-1` in the industrial one). A config of your own keeps its ids.

- **The demo numbers its devices, and has two PV inverters.** The demo's devices are `pv-inverter-1`, `pv-inverter-2` (new, on the west roof), `energy-meter-1` and `heat-pump-1` (were `pv-inverter`, `energy-meter` and `heat-pump`), so their topics change: `v1/demo-site/building-a/heat-pump-1/flow-temp`. Anything that reads the demo's topics needs the new ids; a config of your own is not touched. The other examples number their repeatable equipment the same way (`boiler-1`, `heating-pump-1`, `water-tank-1`, `machine-meter-1`), and the example points list names its devices `Energy meter 1`, `PV inverter 1` and `Heat pump 1`. The configuration reference and the setup guide suggest it as the default, never a rule: number what a site can have more than one of from the first one, follow the site's own labels, leave unnumbered what a building has once, and keep serials and addresses out of ids (docs/configuration.md, "Naming devices and equipment").
- **The points view has no Source column, and every demo point a description.** The name with its description and the ID column beside it take the room the Source column left; where a point is read stays in its panel and in the search. Every point of the demo config says what it is in its `description`. A long id, device or equipment cut to fit its column is cut in the middle with one ellipsis and no gap, its end starting at a dash (`ahu-1-su…-running`), and the ID column is wide enough for a whole demo id from 1024 px up.

## v0.39.0 (2026-12-21)

The MQTT contract is 2.2: `$meta` may carry a point's `description`, which a 2.1 consumer ignores; topics do not change. The config takes an optional `description` on every point and stays valid as it is; v0.38 and earlier refuse a config that uses it, so take it out (`config unset`) before going back. The demo's air handlers and their points have new ids (`ahu-1`, `ahu-1-supply-air-temp`), so their topics and `$meta.equip.id` change (below).

- **A point can say what it is: `description`, and the name is the site's.** A point has an optional `description` (free text, `Duct sensor after the heating coil`), published on `$meta` as `description` (MQTT contract 2.2; a 2.1 consumer ignores it, topics do not change) and in `/api/points`. The `name` is what the site calls the point: its own key (an AKS code such as `=B01+L02-AHU01-B11`, a BACnet object name) or plain words, never parsed. A points list is the mapping: the key in `point` gives the id (`b01-l02-ahu01-b11`) and stays the name, and its new `description` column fills the description; `points export` writes it back. `discover` reads each BACnet object's Description (property 28) into the list's `description` column, `points from-ede` takes an EDE file's description column, and a simulated BACnet device serves its points' descriptions. The status page's points view shows the name with the description under it and the id in an ID column of its own; the point's panel shows the description under its title, and the search finds it. Nothing to change in an existing config.
- **The demo's ids are kebab-case throughout.** The air handlers are `ahu-1` and `ahu-2` (were `ahu1`, `ahu2`), their points `ahu-1-supply-air-temp` and `ahu-1-supply-fan-running` (so their topics change), and every demo point's name says what it is, not whose (`Supply air temperature`, `AC power`): the Device and Equipment columns, and `$meta.equip`, say whose. A point's row shows its name and id, its Brick class only in its panel. `discover` and EDE files suggest `ahu-1` from `AHU1.SAT` and write `AHU1` as its `equip_name`. The points view shows equipment by its id, as it shows devices, with the name on hover.
- **The points view is one list again, with an Equipment column.** The headings for each piece of equipment are gone: every point is a row, with the device it is read through under Device and the machine it belongs to under Equipment (`ahu-1`, or the device itself, `heat-pump`). An equipment filter beside the device filter picks one machine (`ahu-2`, `?equip=ahu-controller%2Fahu-2` in the address); a device picked narrows it to that device's machines. Publishes left the list for the point's panel, to give the name room. A point's panel shows its equipment above Unit on every point, as `ahu-1 (AHU)` or `pv-inverter (Photovoltaic_Inverter)`, with Brick and Haystack last; a device's row on Status names the machines it runs (`runs AHU 1, AHU 2`).

## v0.38.0 (2026-12-21)

The config and the MQTT contract are the same as in v0.37.0.

- **The demo shows equipment.** `ot-gateway demo` adds a simulated BACnet controller, `ahu-controller`, that runs two air handlers: its points carry `equip` (`ahu1`, `ahu2`) and object names with the air handler as a prefix (`AHU1.Supply air temperature`), as `discover` groups them. The simulated air temperatures stay between 17 and 26 °C and the fans run steadily. The demo also listens on UDP 47819.
- **The examples pass `check` with their semantics.** `examples/industrial.json` uses `Water_Level_Sensor` for its tank (`Level_Sensor` is not in Brick 1.5.0) and a compressor station that runs two compressors; `examples/building.json` has a heating plant with a boiler and a pump; every device that is one machine says what it is; `examples/points.csv` carries `equip_brick` and `equip_haystack`; and `examples/building.ede.csv` has a controller whose object names suggest `ahu1` and `ahu2` to `points from-ede --equipment`.
- **No did-you-mean for another measurement.** `check` no longer suggests a Brick class with a word more or less (`CO_Level_Sensor` for `Level_Sensor`): that is a different measurement, not a typo.
- **A device's panel no longer says "nothing read yet" for points it is still asking for.** Opening a device with more than four points on the status page showed its other points as never read until the next answer; they now say `reading…` for that moment.

## v0.37.0 (2026-12-21)

The MQTT contract moves to 2.1: `$meta` gains `equip`, which a 2.0 consumer ignores. Topics do not change. The config gains optional `semantics` and `equipment` on a device and `equip` on a point; every config of before stays valid. v0.36 and earlier refuse a config that uses them, so take them out (`config unset`, or `config undo` right after) before going back to an older release.

- **Semantics are checked.** `ot-gateway check` and `doctor` warn on a Brick class that is not in Brick 1.5.0 and a Haystack tag that is not in the Haystack 4.0.0 defs, with the class or tag most likely meant and the `config set` that writes it, and on semantics that contradict themselves (an equipment class on a point, a location, `sensor` and `cmd` together, a Brick sensor tagged as a Haystack command). New codes `unknown-brick-class`, `deprecated-brick-class`, `unknown-haystack-tag` and `semantics-disagree`; `check --json` lists them under `semantics` ([semantics](docs/configuration.md#semantics)). The vocabularies are class and tag names only, written by `scripts/vocabulary.sh` from the pinned upstream files, and ship as data files beside the bundle that only `check`, `doctor` and their MCP tools read, so a running gateway neither loads nor decodes them.
- **Equipment.** A device that runs several pieces of equipment (two air handlers on one controller) lists them in `equipment`, and each point names its own in `equip`; a device that is one machine says what it is in its own `semantics`. Each point's `$meta` carries `equip: {id, name, semantics}`, from its equipment or else its device, and the status page's points view lists a device's points under each piece ([Equipment](docs/configuration.md#equipment), [the MQTT contract](docs/mqtt-contract.md)). [Equipment as assets](docs/equipment-assets.md) says how software on the broker turns `equip` into assets: what identifies one, regrouping, 2.0 gateways and what not to infer.
- **Equipment in points lists.** The columns `equip`, `equip_name`, `equip_brick` and `equip_haystack` carry equipment through `import`, `points export`, `points schema` and `points template`. `discover` and EDE files suggest equipment from object-name prefixes (`AHU1.SAT`, `AHU1.RAT`: `ahu1`) and only show it; `points from-ede --equipment` writes it as the `equip` column to read before `import`.
- **`debug export` never leaves names under the shared name.** A copy in which it still finds a name or an address of the site is kept as `<recording>-shared.not-ready` and gets the name `<recording>-shared` only once nothing is left; `--json` adds `shareAs`, the name it gets when ready. Text from the network printed to a terminal now has its line and paragraph separators (U+2028, U+2029) shown as `?` too.

## v0.36.2 (2026-12-20)

The config and the MQTT contract are the same as in v0.36.1.

- **`status` shows debug mode.** Under the gateway's line, `ot-gateway status` says until when debug mode lasts and whether commands are refused, and after it ended that commands stay refused until the gateway stops; `/api/status` and `status --json` carry it as `debug` ([HTTP API](docs/http-api.md)).

## v0.36.1 (2026-12-20)

Fixes from a field-test rehearsal of v0.36.0 on a Raspberry Pi. The config and the MQTT contract are the same as in v0.36.0.

- **`debug export` works on a gateway made by `init`.** The MQTT client id, which `init` builds from the site and the building, is replaced whole, so the copy no longer stops with names left in it. A machine named `ot-gateway` (as the Raspberry Pi install suggests) no longer turns `/var/lib/ot-gateway` into `/var/lib/host` in the copy.
- **`restart` keeps debug mode under Docker Compose.** After a config change on site, `ot-gateway restart` starts the gateway again in debug mode with a new recording; `ot-gateway up` without `--debug` ends it, as before.
- **A command refused in debug mode says how to end it** under Docker Compose, instead of naming `--allow-commands`, which `up` does not take.

## v0.36.0 (2026-12-20)

For a field test on a Raspberry Pi. The config and the MQTT contract are the same as in v0.35.2.

- **Debug mode under Docker Compose.** `ot-gateway up --debug` (and `restart --debug`, with `--debug-hours`) runs a folder's gateway in debug mode for a field test on a Raspberry Pi: the flags go into `compose.yaml`'s command, so a reboot keeps debug mode, and `up` or `restart` without `--debug` ends it ([Telemetry and debug mode](docs/telemetry.md)).
- **Debug recordings stop at 2 GB together.** Each recording still stops at 500 MB or half the free space; now all of them in `debug/` together stop at 2 GB, so a gateway that starts debug mode at every boot cannot fill an SD card.

## v0.35.2 (2026-12-19)

Docs only: the gateway, its config and the MQTT contract are the same as in v0.35.1.

- **Check on a gateway is split into short pages.** [Check on a gateway](docs/check-a-gateway.md) is now six questions and the command that answers each; [Status and events](docs/status-and-events.md), [History and messages](docs/history-and-messages.md), [Logs and bug reports](docs/logs-and-reports.md) and [Health and the machine](docs/health-and-machine.md) hold the detail in short sections and lists, and the API's answers moved to [HTTP API](docs/http-api.md) under Reference.

## v0.35.1 (2026-12-18)

Docs only: the gateway, its config and the MQTT contract are the same as in v0.35.0.

- **[Recommended setup](docs/recommended-setup.md)**, a new page: how we recommend running a site unattended with the open core alone, one gateway per building. It covers the machine, the network, the broker, writes, the status page, monitoring and upgrades, with a checklist for leaving the site.
- **Running a gateway is five short pages.** [Install and upgrade](docs/operations.md), [Change the config](docs/change-config.md), [The status page](docs/status-page.md), [Check on a gateway](docs/check-a-gateway.md) and [Telemetry and debug mode](docs/telemetry.md) replace the one long page.
- **The docs sidebar** goes from a first look to reference: Getting started, Guides, Running it, Reference and Background.
- **The license, stated plainly:** FSL-1.1-ALv2, each release Apache 2.0 two years after it is published.

## v0.35.0 (2026-12-18)

BACnet/SC to try without a building: `simulate sc` is a hub with the demo room on it, and `/ot-gateway:setup-demo` takes it next to BACnet/IP and Modbus. The config and the MQTT contract are the same as in v0.34.0.

- **`simulate sc`: a BACnet/SC site to try without a building.** A hub on TCP 47443 (TLS 1.3, mutual authentication) with the demo room of `simulate bacnet` on it as a node, device 1003 "Demo room SC" at a fixed VMAC, so `discover sc`, `read`, `doctor`, change of value and a guarded write go through a real hub from another machine. `simulate sc --certs <folder>` writes the demo CA and a gateway certificate for `bacnet.sc`; they are the same in every copy of ot-gateway, protect nothing, and are for the simulator only ([Try BACnet](docs/try-bacnet.md#bacnetsc-a-hub-and-the-room-on-it)). In Docker, publish the port (`-p 47443:47443`).
- Claude Code plugin: `/ot-gateway:setup-demo` takes BACnet/SC too. With no protocol named it adds the demo room of `simulate sc` when a hub answers next to the other demo rooms, and `/ot-gateway:setup-demo sc` asks for it alone or adds it to a running demo.

## v0.34.0 (2026-12-17)

BACnet/SC: devices through the site's Secure Connect hub, next to Modbus TCP and BACnet/IP. The license moves from MIT to FSL-1.1-ALv2, with the HTTP API's contract and the MQTT contract's schemas under Apache 2.0. The MQTT contract is the same as in v0.33.0, and an existing config is still valid as it is.

What an existing setup notices:

- **BACnet/SC.** A `bacnet-sc` device is read, subscribed to and written through the site's BACnet Secure Connect hub (ASHRAE 135-2020, Annex AB), with the same points, change of value and commands as a BACnet/IP device. The gateway joins as a node over a WebSocket with TLS 1.3 and an operational certificate from the site's CA; `bacnet.sc` names the primary and failover hub and the PEM files ([bacnet.sc](docs/configuration.md#bacnetsc)). A writable point needs the device's fixed `vmac`. `discover sc` finds devices by Who-Is through the hub, `doctor` checks the certificate (a warning 30 days before it runs out), the hub and each device, `read` and the status page's device test join the hub as a node of their own, and the points list has a `vmac` column. New codes: `sc-certificate-files`, `sc-certificate-untrusted`, `sc-certificate-expiring`, `sc-certificate-expired`, `sc-certificate-not-yet-valid`, `sc-hub-unreachable`, `sc-hub-failover`. Existing configs are unchanged.
- **The license moves from MIT to the Functional Source License 1.1 with Apache 2.0 as the future license (FSL-1.1-ALv2).** You may use, change and run OT Gateway for any purpose except making it available to others in a commercial product or service that competes with it, or with another product or service of ours built on it. Each release becomes Apache 2.0 two years after it is published. Releases up to v0.33.0 stay under the MIT license. The HTTP API's contract (`packages/api`, which holds the MQTT contract's topic rules and depends on Effect alone) and the MQTT contract's JSON Schemas (`docs/mqtt-contract/`) are under the Apache License 2.0. See [LICENSE](LICENSE) and [Open core and platform](docs/VISION.md#open-core-and-platform).
- **`devices export` has a `vmac` column**, between `mac` and `cov`, empty for Modbus and BACnet/IP devices. A script that reads the CSV by position finds `cov` and the columns after it one column later.
- **Telemetry off says "any OTLP endpoint".** With telemetry off, the start line and the `run --debug` notice no longer say that `OTEL_EXPORTER_OTLP_ENDPOINT` sends to Grafana. `ot-gateway telemetry grafana` stays as an opt-in preset.

For developers: the MQTT contract's topic rules (`ContractMessage`, `contractMessageOf`) live in `@ot-gateway/api/Topics`, and `@ot-gateway/core` re-exports them, so existing imports keep working.

Docs: [Supported devices](docs/supported-devices.md) has a BACnet/SC section, and its BACnet/IP limits now say what v0.29 shipped (devices behind routers, foreign device registration). The README, the FAQ, getting started and VISION name BACnet/SC, and VISION's roadmap reaches v0.34.

## v0.33.0 (2026-12-16)

The docs move to [ot-gateway.com/docs](https://ot-gateway.com/docs), and follow-ups from the first field tests: a shorter first `watch`, a Modbus scan that saves one device per address, and Effect 4.2. The config and the MQTT contract are the same as in v0.32.1.

What an existing setup notices:

- **`watch --until-values` no longer waits out a long interval.** A point sent less often than the watch lasts, and less often than every two minutes, is `later` in the summary of any watch that ends by itself: neither waited for nor missing. A watch that saw nothing because nothing was due fails with the new code `values-not-due` and names no point as missing. The setup guide's first watch no longer waits for such a point: it takes it as fine when `status` shows its device ok and a value for it.
- **`discover modbus --save all` saves one device per address whose unit ids all answer alike**, the first one, and names the others with the command that saves them by id (`leftOut` with `alike` in `--json`). With `--unit-ids`, each unit found is asked what it is (FC 43) after the scan, and the asking stops at the first unit that answers nothing.
- **`debug export` and `report draft` keep less of a path** under a home folder: its last two parts, never the first folder under the home.
- **`debug analyze --json`**: each finding carries `kind` and `subject`, the same in every release whatever its wording.
- **Effect 4.2.1.** Telemetry with `OTEL_TRACES_SAMPLER` set behaves as before: the gateway still samples once, at the cycle.

Docs site: served at https://ot-gateway.com/docs, with search at `/docs/search.json` and the sitemap at `/docs/sitemap.xml`. Links in the README, the plugin and the setup guide name ot-gateway.com; the MQTT contract's schema `$id`s keep ot-gateway.vercel.app, which still serves them.

## v0.32.1 (2026-12-16)

Shorter docs for a first-time user. The gateway, the config and the MQTT contract are the same as in v0.32.0, so an existing setup notices nothing.

Docs:

- The README is about 800 words: what the gateway does, the demo, setup with an agent or the CLI, and where to read next. The full command list is `ot-gateway --help`, config and topic details are in [Configuration](docs/configuration.md) and the [MQTT contract](docs/mqtt-contract.md), and the command guard's rules are in [Security](docs/security.md), "How a command is written".
- "What the gateway needs from you" and "Your first building" are one page, [Your first building](docs/first-building.md), with every points list column. `/docs/inputs` on the docs site redirects to it.
- Docs site: the sidebar starts with Getting started (Quickstart, How it works, Your first building, FAQ); the two-machine demos, agents, the setup guide and headless setup are under Guides.

## v0.32.0 (2026-12-15)

Field tests and telemetry: `run --debug` records a session in a building on the laptop, recordings turn into analyses and regression tests, and a normal run can send light telemetry to Grafana for weeks.

What an existing setup notices:

- **Fewer traces by default.** With the `OTEL_*` variables set, a normal run now traces every failed poll cycle and 1 in 10 healthy ones, where it traced every cycle. `OTEL_TRACES_SAMPLER` still wins (with `traceidratio`, failed cycles are now traced on top of the ratio), and `always_off` still means no traces.
- **Telemetry is batched and compressed.** Requests are gzipped, spans go every 30 s and logs every 10 s; metrics still go once a minute. A variable set in the environment wins.
- **A failing telemetry export is logged**, once when it starts failing (with the host and the HTTP status or reason, never the path or a header) and once when it works again, and counted in `ot_gateway_telemetry_export_failures_total{signal}`. The run's log starts with where telemetry goes, or `Telemetry: off`.
- **Undo after turning the history off works again** when the database had a path outside the data folder: a path the gateway has run with since it started may come back.
- **Moving a folder made before `config/`**: the `compose-config-name` message says the config is next to `compose.yaml`, the move no longer stops when there is no `ot-gateway.env`, and the hint names the files `mqtt.tls` or `status.tls` point at.

New:

- `ot-gateway run --debug`: a field test. Every poll cycle and BACnet request is traced, the log is at debug level, and commands are refused unless `--allow-commands` is given. It ends on its own after `--debug-hours` (8 by default, at most 72). It records everything on the laptop in `debug/<date>-<time>/` next to the config: the BACnet datagrams as a pcap for Wireshark and as decoded frames, the log, the spans and the metrics, with the config's secrets redacted, up to 500 MB. `ot-gateway start --debug` does the same in the background (a restart starts without it). In debug mode a command is answered `not-writable`.
- `ot-gateway debug analyze`: what a recording says went wrong, worst first (failing and slow requests per device and service, failed cycles, unreadable datagrams, repeated invoke IDs, warnings, memory and event-loop lag). `debug note "…"` puts a note with the time into the recording. `debug export` makes a copy that can leave the building, without the site's names, addresses and BACnet text. `simulate bacnet --replay <recording>` serves its devices again.
- `ot-gateway debug fixture <recording> --name <what>` (in a checkout): a shared copy as a regression test that every test run replays.
- `ot-gateway telemetry grafana --endpoint <url> --instance <id>` writes the OTLP variables for Grafana Cloud into `ot-gateway.env`, with the token asked without echo or read from stdin. `telemetry test` sends one log line there and says whether it was taken (`telemetry-refused`, `telemetry-not-found`, `telemetry-unreachable`, `telemetry-off`). `doctor` has a telemetry line: where each signal goes, and a warning when the variables are half set.
- New codes: `telemetry-*` and `debug-*`; `ot-gateway explain` lists them.
- The Claude Code plugin has `/ot-gateway:debug`, which runs a field-test session from start to findings, and the MCP server has `debug_note` and `debug_export`.

Fixed:

- COV renewals and commands start traces of their own, instead of growing one trace under the gateway's start-up span that never ended.

Docs site: the status page picture shows today's page (the Alarms badge, five tabs, the Broker, Devices, Buffer and Machine cards, Recent events), the Logs tab is in the tab diagram, and the pictures and text use `config/` and `v1/` prefixes throughout.

## v0.31.0 (2026-12-14)

A hardened gateway: the status page over HTTPS, a Compose folder the gateway cannot change, signed release images pinned by digest, and the fixes from a security audit and a design review.

What an existing setup notices:

- **A Compose folder keeps the config in `config/`.** `compose.yaml` now mounts `config/` alone at `/etc/ot-gateway`, so the gateway can no longer change `compose.yaml` or put a `compose.override.yaml` or `.env` beside it. This release's `up`, `restart` and `upgrade` refuse a folder made before, with `ot-gateway.json` next to `compose.yaml` (`compose-config-name`). To move a folder: `mkdir -p config && mv ot-gateway.json* config/`, then `mv ot-gateway.env config/` if there is one, and move the files `mqtt.tls` or `status.tls` name (a `certs/` folder, for example) into `config/` as well, since their paths are read from the config's folder. In `compose.yaml`, mount `./config` instead of `.` and read `./config/ot-gateway.env`, keeping its tag (or fetch this release's `compose.yaml`). See [Docker Compose](docs/operations.md#docker-compose-recommended).
- **Upgrade in this order.** With the Docker wrapper, `ot-gateway upgrade` runs the CLI of the release that is running, so upgrade first with the folder as it is (v0.30.0's CLI knows nothing of `config/`), then reinstall the wrapper from this release (`packaging/ot-gateway`: the old one cannot read a digest-pinned reference), move the folder as above and run `ot-gateway up`. With the CLI from npm at this release, move the folder first, then `ot-gateway upgrade`.
- **The container runs locked down.** This release's `compose.yaml` adds a read-only root file system, a tmpfs `/tmp`, no Linux capabilities, `no-new-privileges` and a limit of 256 processes, and pins `NODE_OPTIONS`, `NODE_PATH` and the loader's `LD_*` variables empty. An older `compose.yaml` keeps its own settings until these lines are copied in.
- **`upgrade` pins the image by digest.** From this release's CLI on, after the pull it writes `v0.31.0@sha256:…` into `compose.yaml` and starts that exact image, so the tag cannot be moved under the site; an upgrade done by an older CLI is pinned at the next one. Release images carry an SBOM and a signed provenance attestation: `gh attestation verify oci://ghcr.io/phocal-ai/ot-gateway:v0.31.0 --owner phocal-ai` checks one.
- **Browsers sign in again after a gateway restart.** Page sessions are signed with a key drawn at each start, so a cookie can no longer be forged or cracked offline. Sign-out ends the session on the gateway too.
- **The kept broker password goes only to its own broker.** A status page save, an Undo or a test that moves the broker to another host or port, from `mqtts://` to `mqtt://`, or changes its TLS files or server name needs the password typed again. On the CLI, `gateways --broker` with `--username` sends `OT_GATEWAY_BROKER_PASSWORD` only to the broker `OT_GATEWAY_BROKER_URL` names (`broker-password-held`), and `--url` sends `OT_GATEWAY_PAGE_PASSWORD` only to `OT_GATEWAY_PAGE_URL`. Set the URL variable beside the password.
- **The edit token needs 16 characters.** A shorter `OT_GATEWAY_EDIT_TOKEN` keeps editing off and no longer signs in to the page, so a page on the network with no page password is closed until the token is longer or `secret set page-password` is set (`secret set edit-token --generate` makes one, `edit-token-too-short`), and wrong tokens slow down like wrong page passwords.
- **The env file cannot steer the CLI.** `ot-gateway.env` no longer sets `DOCKER_*`, `COMPOSE_*`, `LD_*`, `NODE_OPTIONS`, `PATH`, `OT_GATEWAY_TAG`, the TLS and proxy variables and the like for the CLI; set them in the shell.
- **A config edit stays in the data folder.** A status page save, its Undo and `config set` refuse a new `status.webRoot`, and a buffer or history path that is not a database file in the data folder (`path-not-here`). A hand edit still can.
- **Exports write only lists.** `--output` writes only a `.csv` or `.json` file, never a hidden one (`output-not-a-list`). A CSV field a spreadsheet would read as a formula starts with `'`; `import` takes it off again.
- **Only `v1/` topics.** The gateway no longer asks for the 1.x topics on connect, so a broker rule for `{prefix}/#` alone connects without errors. `gateways` commands read a 1.x gateway's health as unreadable.
- **MCP: `points_read_only` writes only with `dryRun: false`**; without it, it shows what it would change.
- **Text from the network is printed safely.** Control characters from devices, other gateways, the broker and logs show as `?` in the terminal.

New:

- `status.tls` (`certFile`, `keyFile`, `port`, 8443 by default): the status page over HTTPS (TLS 1.2 or later) on the network, with plain HTTP kept on loopback for the CLI and an SSH tunnel. A certificate that cannot be read keeps the page on loopback. A page on the network without it logs a warning at start. See [status.tls](docs/configuration.md#statustls).
- Security headers on every answer of the status page (no framing, `nosniff`, no referrer).
- `events` and the status page name a shared cause when devices' data stopped together, even when one took longer to be called failing.
- Commands rejected on a writable point are logged as one run per point.

Fixed:

- Status page: visible keyboard focus, Messages topics that read apart on a phone, a clear state while the page is not reaching the gateway, Points values that keep their unit, cards in two columns on a phone, search fields that do not zoom an iPhone, no jump when the Messages prefix arrives, larger touch targets.
- Buffer and history: a file without SQLite's header is never moved aside or replaced.
- An empty retained publish (a clear) is no longer replayed after a reconnect.
- The pid file, `init`'s config and every temporary file are written without following a link planted at their name.

Docs site: wide tables stack on a phone, and code no longer runs under the copy button.

## v0.30.0 (2026-12-14)

MQTT contract 2.0 with versioned topics, a calmer status page, and the status page fixed for phones and contrast.

What an existing setup notices:

- **Breaking: every topic moves under a topic prefix, `v1/{site}/{building}` by default (MQTT contract 2.0).** A gateway that published `site/building/device/point` publishes `v1/site/building/device/point` after this upgrade, and so do its `$meta`, `$set`, `$set/result` and `$gateway/{id}/health` topics. The online health message says `"contract": "2.0"` and names its `"prefix"`. See [the MQTT contract](docs/mqtt-contract.md) and [Topic prefix](docs/configuration.md#topic-prefix).
- **Upgrade in this order.**
  1. On the broker, add an ACL rule for `v1/site/building/#` beside the old `site/building/#` one. Do not remove the old rule yet: the running gateway still publishes there.
  2. Subscribe your consumers (dashboards, historians, anything that sends commands) to `v1/site/building/#` as well.
  3. Upgrade when the buffer has nothing waiting (the Buffer card, or `ot-gateway status`). Values buffered before the upgrade are delivered under the old topics.
  4. Once the new gateway has connected and its values arrive under `v1/`, drop the old subscriptions and the old ACL rule. v0.30.0 itself still asks for its old retained messages each time it connects and logs an error when the broker refuses them; the release after it no longer does, and needs only the `v1/` rule. What the old gateway left retained under the old topics goes with `ot-gateway gateways forget site/building/<id>`.
- **A CLI or plugin at this release cannot `watch` or `write` to a gateway still on an older one**, since it uses the new topics. Upgrade the gateway along with them, or run the older CLI (`npx ot-gateway@0.29.0`).
- **`gateways` commands name a gateway by its prefix**: `v1/site/building/main` where it was `site/building/main`. `gateways list --json` and `gateways export` give `prefix` instead of `site` and `building`. A machine that watches the fleet needs the `v1/` health and `$meta` topics in its ACL.
- **Rolling back to a release before this one** rejects a config with `topicPrefix`, as it does any key it does not know. Before going back, stop the gateway, run `ot-gateway gateways forget v1/site/building/<id>` with this release so no ghost gateway stays on the broker, and take the key out (`config unset topicPrefix`).
- The start log line names the prefix: `OT Gateway starting: v1/site/building, …`. A log alert matching the old `site/building` text needs the new one.
- The Status tab is calmer: the alarm banner, the machine banner and the cleared-alarm lines are gone, and failing devices no longer move to the top. An Alarms badge beside Live, on every tab, opens the active alarms; the Machine card and its dialog show the machine's problems; Recent events lists every clear. The Devices card counts a late device as late, not as answering.

New:

- `topicPrefix`: a template with `{site}` and `{building}` (`acme/ot/{site}/{building}`) to fit a broker's own topic plan, checked with the config (no wildcards, no `$` level, at most 8 levels). Everything under it keeps its shape, so a gateway's topics are all under `{prefix}/#`. Settings shows the prefix and edits it.
- `gateways list`, `status`, `points` and `forget` find gateways under any prefix.
- Status page: the Alarms badge and dialog (active, last known active, raised in the last 15 minutes); an Events dialog with search, a filter by kind and long lists drawn as they scroll; overview cards that keep their height and device rows that stay in config order, so the page no longer moves while devices fail and recover.
- `GET /api/status?alarms=recent`: only the alarm points that are active, flapping or raised in the last 15 minutes. The status page asks for it every 2 s.

Fixed:

- `up`, `restart` and `upgrade` on macOS and Windows say a missing config before they say Docker Desktop.
- Status page on a phone: the tabs no longer widen the page at 320 px, a list's count stays in view, label and value rows stack so numbers and times no longer break in the middle. Badges reach 4.5:1 contrast in both modes. The Messages note gives the date of a start that was not today. Device rows read as their id, protocol, state and point count to a screen reader.

Docs site: no sideways scroll on the home page, the troubleshooting codes as one block per code on a phone, heading links without an invisible Tab stop, a skip link and a real 404 page.

## v0.29.0 (2026-12-13)

Setup in the browser, a page password for the network, BACnet beyond the local subnet, MQTT with a private CA, and point quality and text in the MQTT contract 1.1.

What an existing setup notices:

- **A status page bound to the network now needs a password.** A gateway already running with `status.bindAddress: "0.0.0.0"` is closed to other machines after this upgrade until a page password is set (`ot-gateway secret set page-password`, or `OT_GATEWAY_PAGE_PASSWORD`, 8 characters or more). With `OT_GATEWAY_EDIT_TOKEN` set, the page asks for a sign-in, which the token passes. The gateway's own machine (loopback) and the demo need no sign-in.
- **Rolling back to a release before this one** rejects a config with `mqtt.tls`, or a BACnet device with `network` and `mac` (which `discover --save` now writes for a device behind a router), as it does any key it does not know. Take those keys out first (`config unset`).
- **The status page can send a single guarded test write.** Someone who can edit the config from the page can now also send one value within a writable point's limits. It goes through the same command guard as a command on MQTT, and is logged and listed among the device's commands. Before, the page sent no commands at all.
- MQTT contract 1.1: values may carry `quality` and `text`, and the health message says `"contract": "1.1"`. Every change is an addition; no topic changes type.
- A Modbus `uint64`/`int64` value beyond ±(2^53 - 1) is no longer published rounded. That point has no value until its `dataType` or `byteOrder` is right, so `up` and `upgrade` report it as missing.
- A BACnet ReadPropertyMultiple request holds about a quarter fewer points, since each object's status flags come along.

New:

- Status page, setup without a terminal: find Modbus devices on a range and add them (Settings, Devices, "Find Modbus devices"); send a test value to a point that takes commands (Points); edit the buffer and history, or turn them on and off; undo the last config change, also one made from the CLI; set the broker password, with a test before it is saved and a rollback when the broker refuses it; see what to check when the broker does not connect, and the gateway's log.
- Status page from a phone: sign in with the page password on the same network. Sessions last 30 days and end when the password changes; after five wrong passwords sign-ins slow down to one a minute. Scripts and `status --url` send `Authorization: Bearer <password>` (new code `page-login-required`).
- BACnet: devices behind a BACnet router (MS/TP controllers) with `network` and `mac` beside the router's `address`, read, subscribed and written like any other device. `discover` drafts them and the points list has the two columns. `bacnet.foreignDevice` with `bacnet.bbmdAddress` registers the gateway with a BBMD on another subnet and sends discovery through it. Both are in the status page's forms.
- MQTT: `mqtt.tls` with `caFile`, `certFile`, `keyFile` and `serverName` for a broker with a private CA or client certificates (mutual TLS). Unusable files are named with their key (`tls-file-unusable`), and a failed handshake is told in words, with codes for `broker` and `doctor`.
- Values: a BACnet point in fault, overridden or out of service carries `"quality": ["fault"]` (or `overridden`, `out-of-service`). A multi-state point carries its state's name, `{"value": 2, "text": "Auto"}`. A point on a character string property publishes the text as its value, where it used to fail.
- A gateway whose broker password is not set yet starts anyway, values wait in the buffer, and the Broker card says what is missing. The password in the folder's `ot-gateway.env` wins at start, so one set later survives a container restart.

Fixed:

- Config save: a save that did not start and was rolled back left the `.bak` holding the same text as the file, so the config from before was gone and undo had nothing to go back to. The `.bak` is now put back as it was.

Docs and site: getting started, the MQTT contract, supported devices and brokers, security and FAQ pages; `SECURITY.md` with private vulnerability reporting.

## v0.28.0 (2026-12-13)

- BACnet: a device that refuses change-of-value subscriptions gets one warning per round of subscribing, `device refused COV subscriptions, polling those objects instead`, which names the objects (the first ten and a `count`), instead of one warning per object, so a device with a hundred points no longer writes a hundred lines at start. One more line says when they are accepted again. The old message, `device refused a COV subscription, polling the object instead`, is gone: an alert or a log search that matches it needs the new text.

## v0.27.2 (2026-12-13)

- BACnet: a device that answers about another object or property than was asked fails the read at once again (`invalid_response`), as before v0.27.1, instead of being waited on until the request's deadline. Only a late or repeated answer to the request sent last on the same ID is dropped. Answers are compared in full: objects, properties, how many results and the array index.
- BACnet: a change-of-value subscription that waits past its deadline for one of the 64 subscription slots fails as "too many BACnet requests in flight" instead of blaming the device for not answering.
- CLI: `simulate bacnet --read-property-only` makes the simulated room an older device that answers only ReadProperty and WriteProperty and rejects ReadPropertyMultiple and change-of-value subscriptions, to try how the gateway falls back to reading one point at a time and polling ([Try BACnet with two machines](docs/try-bacnet.md)).
- From a checkout: Node 24 or newer, as `.nvmrc` says. The npm package and the container image still run on Node 22.18 and later.

## v0.27.1 (2026-12-13)

- BACnet: each device has its own 256 request IDs and its own limit of requests in flight, so requests waiting on one slow device no longer hold up the others. An answer is checked against the question it claims to answer: one for another service, object or property is dropped and the request waits for its own, and a request that times out says what came instead. A very late or doubled answer can now only reach a later request that asks the same device the same thing.
- CLI: after `upgrade` rolls back, its message quotes the failed release's last warning or error from its log as one line, instead of the log's last line (which could be a lone `}`).
- Events: the first start of a release that `upgrade` started says so, in `ot-gateway events` and on the status page: `upgraded from v0.27.0 at 08:13`, `back on v0.27.0 at 08:20 after v0.28.0 failed: …`, or `back on v0.27.0 at 08:31: an upgrade to v0.28.0 was stopped halfway` (a recovery or a Ctrl-C). `upgrade` leaves `.ot-gateway-deploy.json` in the folder for it.
- For scripts and agents: the `gateway-started` event of `/api/events` and `events --json` has `deploy` (`by`, `from`, `to`, `at`, `reason`) after such a start.

## v0.27.0 (2026-12-13)

Fixes for the gaps the new TLA+ models of upgrade, config saves and BACnet found ([docs/verification.md](docs/verification.md)).

- CLI: `upgrade`, `up` and `restart` hold a lock, `.ot-gateway-upgrade.json` in the gateway's folder, while they run. A second one started meanwhile stops with the new code `upgrade-running`. An upgrade that was killed halfway is put right by the next `upgrade`, `up` or `restart` once its lock is 30 seconds stale: the release it came from goes back into compose.yaml and the gateway is started on it (`recovered` in `--json`); a tag set by hand since is left alone. The lock is written before anything else changes, and an upgrade that cannot write it stops with `upgrade-lock-failed`.
- CLI: an upgrade that runs on a full disk keeps its lock: when it cannot rewrite the lock's record it touches the file instead, and a lock counts as stale only when neither changed for 30 seconds, so a second command no longer takes over a running one. A takeover that cannot write its own lock leaves the stopped upgrade's lock in place for the next command.
- CLI: a Ctrl-C during or right after `upgrade` writes compose.yaml now always puts the old release back, and a rollback no longer hangs on a Docker that does not answer its log request.
- Config saves: the status page and every CLI command that writes the config (`config set`, `config remove`, `config undo`, `points allow-commands`, `import`, `discover --save`) take turns through `<config>.lock`, so a save from the page and an edit from the CLI can no longer overwrite each other. A lock held longer than 5 seconds makes a save refuse with the reason; a lock from an earlier boot or older than 10 seconds is cleared.
- Config saves: after an apply fails, the previous config goes back only when the file still holds what the save wrote, so a CLI edit made during the apply is kept. A gateway cut off in the middle of a page save puts the previous config back when it starts and says so with a `config-apply-failed` event.
- BACnet: a request is never answered with the late answer of an earlier one. A request ID rests after any request sent more than once, and a request that finds every ID busy or resting waits for one within its deadline, logged, instead of taking one early. A stray acknowledgement could report a write as written.
- BACnet: a change-of-value notification is ordered against polled values by when it arrived, not when it was handled, so a poll no longer drops its own newer value behind a notification that waited in a queue, and an older notification is no longer published after a newer poll.

## v0.26.1 (2026-12-11)

- Claude Code plugin: `/ot-gateway:setup-demo` sets up both protocols when none is named: every BACnet device and every Modbus device with a profile (the demo room of `simulate modbus` among them), scanning this machine's own networks for Modbus. `/ot-gateway:setup-demo bacnet` or `/ot-gateway:setup-demo modbus` takes only that one, and run again on a running demo it adds the one the demo lacks. When one of the two finds nothing, the demo goes on with the other.

## v0.26.0 (2026-12-11)

- CLI: `discover modbus [range] --save all|<ids>` saves Modbus devices into the config, as `discover --save` does for BACnet (`--dry-run`, `--config`). The range is optional: without one it scans this machine's networks, at most 1024 addresses. `all` saves every unit whose registers a profile gives; a unit without one is left out (`leftOut` in `--json`) with the command that gives it one.
- CLI: a Modbus unit that `discover modbus` finds is asked what it is with Read Device Identification (FC 43). A vendor and product code that a library profile names make it recognized, with its points drafted (`ot-gateway profiles list`). It is not asked with `--unit-ids` or behind a Modbus gateway, and nothing is written.
- CLI: `discover modbus --profile <id|file.json>` gives every unit the library does not recognize a register map: a library model, or a site's own profile file, such as a controller whose registers an integrator chose. A site profile is never matched on its own. Profiles can set how each point publishes (`publish`).
- CLI: `discover bacnet` is plain `discover` by name. New codes: `profile` (a profile that cannot be read or does not make a device) and `none-to-save`.
- `simulate modbus`: the demo room identifies itself (FC 43) and is the library profile `ot-gateway-demo-room`; the marker registers of v0.25.1 are gone. A simulator from v0.25.x shows as a plain unit: move it to this release.
- MCP server: `discover_save` takes `protocol: "modbus"` with `range`, `port` and `profile`.
- For scripts and agents: `discover modbus --json` devices have `id` (what `--save` takes), `name`, `identity`, `profile` and `recognized` instead of `demoRoom`.
- Profiles: two points of different tables (holding and input) at the same address no longer count as overlapping.

## v0.25.2 (2026-12-10)

Fixes from a full run of every user story on v0.25.1, on a Mac and a Raspberry Pi.

- Status page: the 1 h and 24 h charts draw a point that comes on change of value (a setpoint, a mode) with the last value of each bucket instead of its average, so a setpoint that went from 21 to 23 no longer shows a 22 it never had. History buckets carry that value as `close` (`/api/history`, `history --json`); the history file gains a column on the first start.
- CLI: on macOS, `restart` stops and starts the gateway that `start` runs in the background. It used to refuse there. `doctor` names `start` as the next step there.
- CLI: `import --replace` takes a points list that changed since its import: its devices take the place of theirs in the config. Without it, the refusal names the flag.
- CLI: a write the device itself refuses is reported as `written: false` (a Modbus exception that may come after the write stays `unknown`), and the hint for `null` promises a priority slot only where the object has one.
- CLI: `gateways forget <gateway>` takes a gateway that is gone for good off the broker's list: it clears its retained health and its points' retained `$meta`. It refuses one that is online (code `gateway-online`).
- CLI: `upgrade --check` answers in a folder without a compose.yaml too, for the installed CLI.
- CLI: `config set` names a refused key by device and point id and says which key was meant. `events` lists the commands of its window. `read` prints a switch as on/off. `secret list` takes the config as an argument and no longer lists `TZ`. `gateways status` shows free disk in GiB.
- CLI, for scripts and agents: `discover --json` has `ok`; `doctor network --json` has each network as fields (`address`, `prefix`, `kind`, and `broadcast` for a LAN; a VPN has none); `watch --json` has `atLocal`; `report draft` returns an absolute path; a publish to a topic with a wildcard fails with `code: "usage"`. An export with `--output` and `--json` names the file and leaves the rows out (`count` says how many): a script that read `rows` there reads the file instead.
- Docker wrapper: `simulate modbus` runs under the name `ot-gateway-simulate-modbus`, and a `simulate` that only prints (`--points-list`, `--help`) runs next to a running simulator.
- Status page: a point's name is no longer cut next to its writable badge, a unit fits on a phone, the health interval is typed in seconds, Settings calls a device's publish mode its default, and the page has an icon.
- `devices export`: the `publish` column lists every mode the device's points go out with (`aggregate/change`), not only the device's own.

## v0.25.1 (2026-12-10)

- CLI: `discover modbus` recognizes the demo room of `simulate modbus` by a marker in its input registers 1000 to 1008 and drafts its five named points instead of a placeholder (`demoRoom` and `rows` in `--json`, where the room's `row` is null). The marker is one more read-only request to an address that answered, left out with `--unit-ids` and behind a Modbus gateway. A simulator from v0.25.0 has no marker and shows as a plain unit: move it to this release.
- Claude Code plugin: `/ot-gateway:setup-demo` takes BACnet (as before, when nothing is said), Modbus or both, and run again with the other protocol it adds that to the running demo. For Modbus it scans this machine's own networks for the demo room, on port 502 and then 1502. `/ot-gateway:teardown-demo` removes what any of them made, a demo set up with v0.25.0 included.

## v0.25.0 (2026-12-10)

- CLI: `ot-gateway simulate modbus` is the demo room as a Modbus TCP device, next to `simulate bacnet`: the same five points (room temperature, a writable setpoint, heating, heating power and the energy counter) with the same behaviour, on TCP 502, unit 1. `--points-list <address> --output points.csv` writes its points list for `import`, as the device `demo-room-modbus`, so both rooms fit in one gateway. A setpoint outside 5 to 35 °C is refused, as a device would. [Try Modbus with two machines](docs/try-modbus.md) walks through it; in Docker, publish the port (`-p 502:502`).
- Status page: the Messages tab asks the gateway for the rows it shows, and the search and the kind filter run on the gateway, so a site keeps up to 20,000 topics instead of 2,000 and the tab no longer downloads all of them every 2 seconds. `/api/messages` takes `query`, `kind`, `offset` and `limit`; without them it answers as before.
- MCP server: the read-only commands (`status`, `doctor`, `read`, `discover`, `history`, `explain` and the others) are one tool, `otg`, which takes the command line as `args`; it refuses every command or flag that writes. Tools that change something stay tools of their own, 25 in all instead of 51. An agent that called the old read-only tools by name calls `otg` instead.
- Setup guide: about half the words, with a "Done when" paragraph.
- Dependencies: the weekly update, Effect included.

## v0.24.5 (2026-12-03)

- Gateway: a site of thousands of points no longer crashes at the first connect to the broker. Every value and `$meta` queued at once made the MQTT client's publishes run one inside the other until the stack overflowed.
- Status page: the Messages table no longer stays empty until the first scroll when the topics arrive before the status. A site with more than 2,000 topics now says how many are not shown, up to 50,000, instead of stopping at 2,000.
- Status page: a device form with many points (from Find BACnet devices or a points list) draws 25 with a search over names, ids and registers or objects, and "Show 25 more"; a point with a problem is always drawn. At 800 points a key stroke went from about half a second to 15 ms.
- Status page: the Status tab adds 50 devices at a time instead of "Show all", and lists devices with a problem up to 50, so a site of a thousand devices, or one whose network is down, no longer stalls the page on every update. A checked points list shows its first 50 devices and every one it cannot add.

## v0.24.4 (2026-12-03)

- Status page: Status and Settings show a skeleton in the shape the page had last time, at its heights on that screen width, instead of "Loading…", so nothing moves when the data arrives; switching tabs shows the last data at once. The Settings tab's intro is gone, and the Gateway card names the config file a save writes.
- Status page: device forms on the Settings tab (add a Modbus or BACnet device, edit one, find BACnet devices, upload a points list) open in a dialog over the page, as the Gateway and Broker forms do, so the device list no longer moves. Esc asks first when the form holds something a close would lose.
- Status page: loads faster. The gateway sends its scripts compressed (about 0.37 MB instead of 1.4 MB) and lets the browser keep them until the next release; pages are checked with the gateway on each load. A tab in the background stops asking the gateway for updates until it is shown again. On a phone, a tab's count sits next to its title.

## v0.24.3 (2026-12-03)

- Status page: a stuck table header on the Messages and Points tabs keeps the card's rounded top edge, and rows scrolling behind it no longer show at its corners.
- Status page: nothing moves under the reader any more on load, on live updates or after a click. The Status tab lays out once its first data is in, device rows keep their alarm points in place, filtering Points no longer resizes its columns, and a topic's earlier messages no longer jump when they arrive.
- Site: no layout shifts on load or after a click (the docs' table of contents, the search shortcut, the setup and prompt tabs, the copy buttons).

## v0.24.2 (2026-12-02)

- Status page: on the Messages and Points tabs, the search, the filters and the table header stay at the top while a long list scrolls; on a phone the Messages range and kind filter share one line. The Messages tab's intro paragraph is gone.
- Status page: a topic's earlier messages keep their title, note and a new search over the payloads fixed while up to 100 messages scroll under them, and a long payload scrolls in its own box.

## v0.24.1 (2026-12-02)

- `simulate bacnet`'s setpoint moves on its own, 21, 22 and 20 °C in turn every 7 minutes, so its change of value shows in a demo; a written setpoint holds for 15 minutes before the schedule takes over again.
- Claude Code plugin: /ot-gateway:setup-demo runs the demo prompt in the current folder and keeps the gateway running with the status page link; /ot-gateway:teardown-demo stops it and, after a yes, removes the files it made.

## v0.24.0 (2026-12-02)

- **Setpoints on change.** `discover`, `discover --points-list`, `init` and the status page's Find BACnet devices draft analog values (setpoints) `change`, by change of value, instead of `sample` once a minute: someone sets them, rarely, and the broker has a new one within a second. Analog outputs, which a control loop moves all the time, and counters stay `sample` once a minute, whatever their object type. Discovery now knows litres, gallons, ft³, J, BTU, therms and ton-hours, and sends them as counters. Points already in a config keep what they have.
- **Meters read when they are sent.** A point sent as its value once per interval (`sample` with `intervalMs`, a meter's reading at the minute) is read only on the tick that closes its window, plus the first read, instead of on every tick: a meter sent once a minute from a device read every 10 s is asked for once a minute instead of six times, and the messages are the same. A failed read on its tick leaves that window without a value and is tried again at the next tick. A device of only such meters is read as often as their windows close, which `status`, the status page and `/api/status`'s `pollIntervalMs` show; `/api/points` gives such a point's `readIntervalMs`, and the status page counts its value stale only after a few of those.
- The status page's Points tab no longer shows a COV badge next to the read time: the Publishes column says "on change" already. Hovering the time still says why it can be old.

## v0.23.0 (2026-12-02)

- **Measurements on an interval, events by change of value.** `discover`, `discover --points-list`, `init` and the status page's Find BACnet devices draft every device read every 10 s, and each point by what it is: on and off, alarms and modes (binary and multi-state objects) `change`; temperatures, power and other analog inputs `aggregate` once a minute; counters (energy, m³, run hours), analog values and outputs `sample` once a minute. Discovery now knows MWh and m³. The setup guide recommends the same.
- **Change of value only for points that send on change.** A BACnet point that publishes on a timer (`sample` with `intervalMs`, or `aggregate`) is no longer subscribed to by COV: it is read every `pollIntervalMs`, so its window holds a read on every tick. A setup with `cov` on and such points notices this: they are polled now, their `$meta` no longer says `"cov": true`, and an aggregate's `count` is the reads of the window instead of the notifications.
- `simulate bacnet`'s heating switches on and off every few minutes (0.5 K either side of the setpoint, slower warming and cooling), so change of value shows between the once-a-minute measurements. The demo reads every 10 s, sends measurements once a minute and states on change.

## v0.22.0 (2026-12-02)

- **Reads on the clock.** Every device, whatever its protocol, is read on clock ticks counted in UTC from midnight, as cron runs: every 5 s at :00, :05, :10, every minute at hh:mm:00, after one read at start. A publish window that closes on a tick waits for that tick's read, so a minute's `sample` is the value read on the full minute and an aggregate's `last` is that read. An existing setup reads at the same rate as before, only on different instants; choose a `pollIntervalMs` that divides a day ([configuration](docs/configuration.md#reads-on-the-clock)).
- **A topic's earlier messages.** The gateway keeps the last messages per topic in memory (100 each, up to 200 topics, payloads cut to 1,000 characters) and serves them on `/api/messages/topic`. A row on the status page's Messages tab opens them, newest first, with each one's time and the gap to the one before.
- **Settings in a dialog.** Edit on the status page's Gateway and Broker cards opens the form in a dialog, so the cards never move. The Status page and BACnet/IP cards are gone from the Settings tab; the BACnet/IP form still opens from Find BACnet devices.
- `simulate bacnet` gains a heating power and an energy counter, and [Try BACnet](docs/try-bacnet.md) publishes them the way a meter is. The demo reads every device every 5 s and sends meters once a minute.

## v0.21.1 (2026-12-01)

- **Discovery over a direct cable on macOS.** `discover` and `doctor network` send each network's Who-Is from that network's own address. Sent from the BACnet port, a Who-Is to a link-local broadcast left macOS with the Wi-Fi's address, so a device on the cable answered there or not at all.
- A device on two networks of the machine (a cable and Wi-Fi) that answers on each, with the same name, vendor and model, is one device: `discover` keeps the address on the network listed first instead of warning about a duplicate.

## v0.21.0 (2026-12-01)

- **Discovery asks every network.** `discover` sends Who-Is to the broadcast of every network of the machine, a direct cable's link-local one included, and says which network each device answered on (`network` in `--json`); `--interface <name>` asks one. A broadcast set in the config is used as it is. The status page's discovery does the same.
- **`doctor network`.** This machine's networks (LAN, a direct cable, a VPN link), one read-only Who-Is to each and how many BACnet devices answered, and whether the config's `bacnet.broadcastAddress` is one of them. Works without a config; the full `doctor` checks the same. New codes: `no-network`, `unknown-interface`, `bacnet-no-answer`, `bacnet-broadcast-off-network`, `bacnet-several-networks`.
- **Devices that changed address.** `discover` names a device of the config that no longer answers at its address but answers at another one (a DHCP lease ran out, a new link-local address after a reboot), as `moved` with the `config set` command that updates it. A device whose points take commands is left to a person to check and move. The setup guide runs discovery again first when a device stops answering.
- The setup guide stops the gateway it started for its check, ends with next steps, and the docs have a prompt to try.
- The home page's How it works has three tabs: with AI, npm or pnpm, and Docker.

## v0.20.0 (2026-11-28)

- **Exports.** `points export` writes the config's devices as a points list per protocol (`--protocol bacnet|modbus`), or with every column, the MQTT topic and whether a point takes commands (`--columns all`), or the columns every protocol shares (`--columns common`). `devices export` lists the devices, one row each; `topics export` maps every topic to its point, unit, value type and whether it is writable; `gateways export` lists the gateways a broker keeps health of. Each writes CSV or `--format json` to stdout or a file (`--output`, `--force`).
- The setup guide uses a broker on `localhost:1883` when none is named.

## v0.19.2 (2026-11-28)

- The Claude Code plugin runs the exact npm release it was published with, moved on every release by `scripts/release-pins.sh`.

## v0.19.1 (2026-11-27)

- The setup guide stops the gateway it started for the first values once setup is done.

## v0.19.0 (2026-11-27)

- **Set it up with any agent.** The setup guide is one file for every agent: `/setup` in Claude Code, `ot-gateway guide setup` on the command line, the `setup` prompt and `setup_guide` tool of `ot-gateway mcp`, and `/docs/setup-guide` on the docs site. [docs/agents.md](docs/agents.md) installs the MCP server in each client, and the Claude Code plugin is that server plus a skill that points at the guide.
- **`report`.** `report draft` writes a bug in ot-gateway itself as an issue text, with site, device and point names, addresses and secrets replaced by placeholders, and names the issues that report the same already. `report send` files it after the user has read it (`--yes`, with the GitHub CLI), or prints a link to the issue form filled in.

## v0.18.1 (2026-11-27)

- **macOS without Docker.** `start` runs the folder's gateway in the background on the machine itself and waits until every point has a value; `stop` stops it. `init` writes no `compose.yaml` on macOS and Windows, since Docker Desktop reaches no device on the LAN.
- `discover` lets you pick which discovered devices to save.
- The MCP server serves the setup guide; `doctor` names the program that holds the BACnet/IP port.

## v0.18.0 (2026-11-27)

- **`config`.** `config get`, `set`, `unset`, `remove <device[/point]>` and `undo` read and change the config key by key, devices and points by id, checked with the gateway's schema before anything is written (`--dry-run`, `--json`). It never makes a point writable.
- **`points allow-commands` and `points read-only`.** One point at a time takes commands on its `$set` topic, with `--min` and `--max` for a number, or stops taking them.
- **`secret`.** `secret set broker-password` (or `edit-token --generate`) puts a secret into `ot-gateway.env`, asked without echo or read from stdin, never an argument and never printed; `secret list` says which are set, by name.
- The MCP server gains the tools an agent lacked for these.

## v0.17.3, v0.17.2, v0.17.1 (2026-11-27)

- The docs and the update notice show npm and pnpm side by side, and the notice names the command of the package manager that installed the CLI.

## v0.17.0 (2026-11-27)

- **The fleet from the broker.** `gateways list`, `gateways status <gateway>` and `gateways points <gateway>` read every gateway's retained health and `$meta` from any machine that reaches the broker, with no config, database or server ([docs/fleet.md](docs/fleet.md)); the MCP server has them as tools.
- An installed CLI says once a day when a newer release is out (`OT_GATEWAY_NO_UPDATE_CHECK=1` turns it off).
- [Try BACnet](docs/try-bacnet.md) from another network over a VPN.

## v0.16.3, v0.16.2, v0.16.1 (2026-11-26 to 2026-11-27)

- `init` sets up the folder, broker and site; `discover` asks what to look for (BACnet/IP or a Modbus TCP scan), lets you pick points, shows the diff, saves, and ends with `read` or `start`.
- `read` names macOS's Local Network privacy setting when a LAN device is unreachable.

## v0.16.0 (2026-11-26)

- **One loop from folder to values.** `read` reads every configured point once without a running gateway or broker. `write` sends a guarded command and waits for its result. `doctor` runs every check in order and names the next command. `diff` shows what a config change does on the broker before it is applied. `explain <code>` says what any code means, and `support` writes one redacted file for an issue report.
- **Docker Compose from the CLI.** `up`, `down`, `restart` and `upgrade` run the folder's gateway under Compose and wait until values flow; `upgrade` checks the config with the new release first and goes back to the old one when values do not come.
- **Discovery.** `discover modbus <range>` finds Modbus TCP devices and unit ids, read-only and rate-limited. `init` is the one first step.
- **`ot-gateway mcp`:** the commands as MCP tools over stdio, each result the command's `--json`.
- `contract` prints the MQTT contract, and `watch --check` checks what arrives against it. `points export` writes the config back as a points list. `simulate bacnet` puts a simulated BACnet device on the LAN.

## v0.15.0 (2026-11-26)

- **The MQTT contract** as versioned JSON Schemas ([docs/mqtt-contract.md](docs/mqtt-contract.md)).
- Points lists as JSON too, with a JSON Schema (`points schema --json-schema`); every mistake in a list in one pass; `points template --protocol`.
- `check --json` carries structured issues, an error code and what to run next; `broker` and `watch` fail with codes and hints; `watch --until-values`.
- `status` and `events` say when the gateway is not running. Docs: [Headless setup](docs/headless.md) and [Your first building](docs/first-building.md).

## v0.14.0 (2026-11-25)

- A status page on the network answers only its own addresses and names.
- A BACnet device at a fixed address is refused when another device answers there, instead of being read.
- `ot-gateway.env` carries `TZ`, so container logs show local time. Setting up on the status page works without a terminal.

## v0.13.2, v0.13.1 (2026-11-24)

- `probe` reads Modbus registers once and shows every type and byte order they read as. `logs` prints the running gateway's recent log lines from memory, without `docker logs`.
- Every time in `--json` comes with the local time next to it. `events` says how the previous run ended.

## v0.13.0 (2026-11-24)

- **Set up in the browser.** The status page edits the gateway and broker settings, adds and tests devices, finds BACnet devices, imports a points list, allows commands with limits, and guides a first run.
- `history`, `events --follow`, alarm events, recent failures with hints, and delivered counts in `messages`.

## Earlier releases

| Release        | Date       | Focus                                                                                                       |
| -------------- | ---------- | ----------------------------------------------------------------------------------------------------------- |
| v0.12.0        | 2026-11-11 | Fixes from a code audit: aggregate windows, BACnet batching, command bounds, MQTT edge cases                |
| v0.11.0        | 2026-11-09 | The status page's Points, Messages and Settings tabs; cards open their details                              |
| v0.10.0        | 2026-11-06 | An installed `ot-gateway` command for Docker hosts, the image runs the bundle, a cheaper hot path           |
| v0.9.0         | 2026-11-06 | MQTT 3.1.1 next to MQTT 5, `broker` and `publish`                                                           |
| v0.8.1, v0.8.0 | 2026-11-06 | The CLI on npm, EDE import, device profiles, `discover --address`, `init` into a folder, a history of reads |
| v0.7.0         | 2026-11-05 | The `ot-gateway` CLI: a one-command demo, `init`, `import`, `watch`, `status`; the docs site                |
| v0.6.0–v0.6.2  | 2026-11-04 | Renamed from Plenum, Pi power monitoring, install from a blank SD card, security audit fixes                |
| v0.5.0         | 2026-11-04 | Modbus field quirks, shared connections, host telemetry, the Pi test plan                                   |
| v0.4.0         | 2026-11-03 | MQTT commands, range limits, BACnet priority, the status page, the container and systemd packaging          |
| v0.3.0         | 2026-11-03 | BACnet/IP: discovery, ReadProperty, COV subscriptions                                                       |
| v0.2, v0.1     |            | SQLite store-and-forward, health topics, simulators and CI; the core, Schema config, Modbus TCP, MQTT       |
