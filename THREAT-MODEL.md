# Threat model: OT Gateway

<!-- threat-model-format: 1 -->

Draft written by an agent from the code and docs. It is not yet the owners' statement: an owner has to read and correct it first.

## System

OT Gateway reads Modbus TCP, BACnet/IP and BACnet/SC devices on a building or plant network, publishes their values to an MQTT broker and applies guarded commands that come back on `$set` topics. It runs unattended as one Node.js process (Effect, TypeScript), under Docker Compose or systemd, on a Raspberry Pi or an industrial PC. One gateway serves one site (assumed). The same bundle is also a CLI (`ot-gateway`) and an MCP server over stdio (`ot-gateway mcp`), and it serves a static status page with a local HTTP API.
Ships: `packages/*/src`, `apps/gateway/src`, the static export of `apps/web`, `profiles/`, `packaging/`, `Dockerfile`, and the release workflows that build the image and the npm package.
Does not ship: `repos/` (read-only vendored reference), `apps/site` (the docs website), `evals/`, `tools/`, `scripts/`, `observability/`, the root `test/` and every package's `test/` folder, and the simulators when they are used as test doubles.
Deployment facts: the status page and API listen on `127.0.0.1:8080` by default, and the LAN gets them only through `status.bindAddress` (HTTPS on 8443 with `status.tls`). No inbound connection from the internet is needed (docs/security.md). The container uses the host network for BACnet broadcasts. Field protocols have no authentication, so the device network is a separate VLAN that only the gateway's machine reaches across (docs/security.md, a recommendation, not enforced).

## Principals

- P1 Any host on the device network: it can send UDP to 47808 (spoofed I-Am, Forwarded-NPDU, COV notifications, replies with forged addresses) and answer TCP on a Modbus port. Controls: every byte of those datagrams and streams. Trusted for: nothing.
- P2 A web page in the operator's browser, on another origin: it can make the browser send requests to `127.0.0.1:8080` or a LAN address (CSRF, DNS rebinding, framing). Controls: method, path, body, and the Host by DNS. Trusted for: nothing.
- P3 A machine on the LAN that reaches a status page bound to the network. Controls: HTTP requests, passwords and tokens it guesses. Trusted for: nothing without a sign-in; with the page password, reading; with `OT_GATEWAY_EDIT_TOKEN`, config edits and test writes within the config's limits.
- P4 A configured field device at its configured address. Controls: the values and errors it returns, its timing, and how it closes connections. Trusted for: its own readings only.
- P5 The MQTT broker and every client the broker's ACL lets publish under the gateway's prefix. Controls: packet bytes from the broker, `$set` payloads, retained `$meta` and other gateways' health under `$gateway/`, MQTT properties (expiry, response topic, correlation data). Trusted for: commands within a point's `writable` and `limits` (who may write is the broker's decision, docs/security.md).
- P6 An AI agent through the MCP server. Controls: tool names and arguments (JSON), including file paths, points-list text and config values. Trusted for: read-only commands, dry runs, and guarded changes. The MCP client asks its user before a tool marked destructive (assumed).
- P7 A local process or user on the gateway's machine (loopback). Controls: HTTP requests to the loopback listener without a sign-in, and CLI arguments. Trusted for: config edits when no edit token is set.
- P8 The running gateway process if it is compromised. Controls: files in its `config/` folder (the config and `ot-gateway.env`), its data volume and `/tmp`. Trusted for: nothing outside those, and in particular not for what the operator's next `up` or `upgrade` runs.
- P9 The operator. Controls: the config, `ot-gateway.env`, `compose.yaml`, the broker's users and ACL, the host OS and network. Trusted for: everything on the site.
- P10 An outside contributor. Controls: the code and workflow files of a pull request, issue and comment text. Trusted for: nothing until a maintainer merges.
- P11 Maintainers and the release pipeline. Controls: source, workflows, images and the npm package. Trusted for: what ships.

## Assets

- A1 The physical process: setpoints, outputs and modes of building and plant equipment. A write outside the operator's intent can damage equipment or affect comfort and safety.
- A2 The integrity and freshness of published values: wrong, late or silently lost values mislead the software and people who act on them.
- A3 Secrets: the broker password, the page password, the edit token, TLS keys.
- A4 The gateway's config, which decides which points take commands and where writes go.
- A5 The host machine: a container escape or a write to `compose.yaml` turns into code run as the operator.
- A6 Availability of the gateway: an unattended box that stops publishing or crash-loops.
- A7 Site details (device addresses, names, topology) in logs, health messages, support files and public issue drafts.

## Wanted

- W1 A command reaches a device without passing every check of the command guard (writable, type, limits, live, fresh), or reaches another device than the configured one. Where: S1, S3, S4. Why: A1. (assumed)
- W2 A principal below P7 changes the config, makes a point writable, or triggers a test write: a guard skipped on a state-changing route or MCP tool. Where: S5, S6, S7. Why: A1, A4. (assumed)
- W3 Bytes from P1, P4 or P5 that crash, hang or exhaust memory in a decoder or transport, or get a forged answer accepted as a device's. Where: S1, S3. Why: A2, A6. (assumed)
- W4 A secret leaves the machine or reaches a log, span, health message, support file, report draft, MCP result or the status page. Where: S3, S5, S6, S7, S9. Why: A3. (assumed)
- W5 A path from the gateway process (P8) or an MCP argument (P6) to code run on the host, a file written outside the gateway's folder, or a change to what `up`/`upgrade` runs. Where: S6, S7, S8. Why: A5. (assumed)
- W6 A change to the build or release path that lets unreviewed code or an unpinned artifact into a release. Where: S8, S10. Why: A5. (assumed)

## Not wanted

- N1 A host on the device network reads or writes a device directly, without the gateway. Reason: Modbus TCP and BACnet/IP have no authentication; the network is the control. Source: docs/security.md, "The field protocols".
- N2 A broker client with publish rights on a `$set` topic writes a writable point within its limits. Reason: who may write is the broker's ACL. Source: docs/security.md, "Who may send commands".
- N3 Weaknesses in the host OS, its SSH access, the broker's users and ACL, or the network between them. Reason: left to the operator. Source: docs/security.md, "What stays with you".
- N4 The page password, cookie or edit token in clear text on a LAN page without `status.tls`. Reason: documented, and the gateway warns at every start. Source: docs/security.md, "The status page and the edit guard".
- N5 Code under `repos/`, `apps/site`, `evals/`, `tools/` and test code. Reason: does not ship in the gateway. Source: CLAUDE.md (repo layout) and the owner's scope for this draft.

## Validation

- V1 A finding names the principal (P1 to P11), the entry it uses (a datagram, an MQTT topic and payload, an HTTP method and path with its headers, an MCP tool and arguments, a file), and the path through the code to the sink, with the check it passes or misses.
- V2 A command finding shows a payload and topic that pass `makeCommandGuard` in `packages/core/src/Command.ts` and a written value or target that the config does not allow.
- V3 A decoder finding gives the input bytes. Check it with the package's tests (`pnpm --filter @ot-gateway/<bacnet|modbus|mqtt> test`), which replay `packages/*/test/corpus` and run the `packages/*/test/chaos` fuzz tests; a new breaking input belongs in that corpus (R4.2).
- V4 A finding in a stateful protocol or recovery path can be shown in the simulation (`pnpm --filter @ot-gateway/gateway sim`), the TLA+ models (`test/tla/check.sh`), or interop (`scripts/interop.sh`).
- V5 A status page finding names whether the page is on loopback or the LAN, with or without the page password, edit token and `status.tls`.

## Surfaces

### S1 Field protocol codecs, transports and drivers

- paths: `packages/bacnet/src/**`, `packages/modbus/src/**`, `packages/core/src/Network.ts`, `packages/core/src/Pipeline.ts`, `packages/core/src/Normalize.ts`
- reached by: P1, P4
- input: BACnet/IP datagrams on UDP 47808 (BVLC, NPDU, APDU), Modbus TCP responses (MBAP), timing and connection closes.
- invariants:
  - I1 A Forwarded-NPDU counts only when it comes from the configured BBMD or from the address it names. Enforced: `packages/bacnet/src/Client.ts` (datagram handler, `bbmd` check on `frame.forwardedFrom`).
  - I2 A confirmed BACnet answer is matched to a pending request by invoke ID, address and network. Enforced: `packages/bacnet/src/Client.ts` (`tla:invoke-id` block, `deviceKey`).
  - I3 A COV notification is used only when it comes from the device's address and names the configured device instance. Enforced: `packages/bacnet/src/Driver.ts` `readingsOf`, `sameAddress`.
  - I4 The device at a configured address is asked its identity, and a mismatched instance is read nothing from. Enforced: `packages/bacnet/src/Driver.ts` `identityMismatch`.
  - I5 A Modbus response is paired with its request by MBAP transaction ID. Enforced: `packages/modbus/src/Client.ts` (`frameTransactionId` check).
  - I6 A non-finite reading is a read failure, never published. Enforced: `packages/core/src/Pipeline.ts` (`Number.isFinite` check in the per-reading step).
  - I7 Codec files import no socket, Node API or clock (R2.1). Enforced: `tools/rules/src/checks/Boundaries.ts`.
- sinks: device writes (`driver.write`), published values, memory allocation from wire lengths.

### S2 Discovery, network doctor, probe and simulators

- paths: `apps/gateway/src/Discover.ts`, `apps/gateway/src/DiscoverSave.ts`, `apps/gateway/src/ModbusDiscover*.ts`, `apps/gateway/src/NetworkDoctor.ts`, `apps/gateway/src/Networks.ts`, `apps/gateway/src/Probe.ts`, `apps/gateway/src/Simulate*.ts`, `apps/gateway/src/ModbusDemoRoom.ts`, `apps/gateway/src/PageDiscovery.ts`, `apps/gateway/src/PageModbusScan.ts`, `packages/bacnet/src/Discovery.ts`
- reached by: P1, P4 (answers), P6, P7, P3 with the edit token (starting a scan)
- input: I-Am and identification answers (names, vendor strings, object lists), scan ranges and unit IDs.
- invariants:
  - I8 A Modbus scan only reads (FC 03, FC 04 and FC 43) and is rate-limited and bounded. Enforced: `apps/gateway/src/ModbusDiscover.ts` `readZero`, `MAX_RATE`, `MAX_HOSTS`.
  - I9 A point is writable only when its config says `writable: true`; a point drafted from discovery without the key decodes as read-only. Enforced: `packages/core/src/Point.ts` `PointFields` (`writable` default false).
- sinks: config writes from discovered names, terminal output of device-supplied strings.

### S3 MQTT client and inbound messages

- paths: `packages/mqtt/src/**`, `apps/gateway/src/Commands.ts`, `apps/gateway/src/StaleMeta.ts`, `apps/gateway/src/OtherGateways.ts`, `apps/gateway/src/Broker.ts`, `apps/gateway/src/Watch.ts`, `packages/core/src/Publish.ts`, `packages/core/src/Contract.ts`, `packages/core/src/Topic.ts`
- reached by: P5
- input: MQTT packets from the broker, `$set` commands, retained `$meta` and `$gateway/+/health`.
- invariants:
  - I10 A packet whose fixed header says it is longer than the maximum packet size is refused before it is buffered. Enforced: `packages/mqtt/src/Packet.ts` `makeFrameReader`.
  - I11 With `mqtts://` the broker certificate and host name are always verified; no setting turns this off. Enforced: `packages/mqtt/src/Publisher.ts` `brokerSocket`, `readBrokerTls`.
  - I12 The session is clean, so a command sent while the gateway was offline is never delivered later. Enforced: `packages/mqtt/src/Client.ts` (`cleanStart: true`).
  - I13 Command inboxes are bounded and drop what does not fit, per device. Enforced: `apps/gateway/src/Commands.ts` `INBOX`, `PER_DEVICE`, `makeCommandRouting`.
  - I14 A retained `$meta` is cleared only when its payload names this gateway. Enforced: `apps/gateway/src/StaleMeta.ts` `staleMeta`.
  - I15 The device health message carries a status and an enumerated reason, no error text. Enforced: `packages/core/src/Contract.ts` `DeviceHealthPayload`.
- sinks: the command guard (S4), publishes on the broker, the outbox.

### S4 Command guard and writes

- paths: `packages/core/src/Command.ts`, `packages/core/src/Point.ts`, `apps/gateway/src/Write.ts`, `apps/gateway/src/PageWrite.ts`, `apps/gateway/src/PointCommands.ts`
- reached by: P5 (MQTT), P3 with the edit token and P7 (status page test write), P6 (`write` tool)
- input: device and point topic levels, the JSON payload, message expiry, correlation data.
- invariants:
  - I16 Before a write, `decide` refuses in order: a retained message, an unknown device or point, a point not `writable`, a payload that is not exactly `{"value": …}`, a wrong type or a value outside `limits`, and a command older than `maxAge` (10 s, shortened by MQTT expiry). Enforced: `packages/core/src/Command.ts` `makeCommandGuard` (`decide`, `valueRejection`, `decodePayload`).
  - I17 Topic levels that are not slugs address no point and get no result. Enforced: `packages/core/src/Command.ts` `handle` (`isId`).
  - I18 The result goes only to `<command topic>/result`; the command's Response Topic is ignored. Enforced: `packages/core/src/Command.ts` `handle`.
  - I19 Every writable numeric point has limits, and `min <= max`. Enforced: `packages/core/src/Point.ts` `limitsRequired`, `Limits`.
  - I20 A BACnet device with a writable point has a fixed `address`. Enforced: `packages/core/src/Config.ts` (BACnet device filter "needs a fixed address").
  - I21 Every outcome is logged and counted. Enforced: `packages/core/src/Command.ts` `handle` (`commands` metric, `logThrottled`).
  - I22 The status page's test write goes through the edit guard and then the same queue and guard. Enforced: `apps/gateway/src/PageWrite.ts` `makePageWrite`, `apps/gateway/src/Status.ts` `writeGuard`.
- sinks: `Driver.write` to a device.

### S5 Status page and local HTTP API

- paths: `apps/gateway/src/Status.ts`, `apps/gateway/src/PageLogin.ts`, `apps/gateway/src/EditGuard.ts`, `apps/gateway/src/WebAssets.ts`, `apps/gateway/src/PageSecrets.ts`, `apps/gateway/src/GatewayTarget.ts`, `packages/api/src/**`, `apps/web/src/**`
- reached by: P2, P3, P7
- input: HTTP requests (Host, Origin, `X-OT-Gateway`, Authorization, cookies, X-Forwarded-For), JSON bodies (config text, points lists), query parameters.
- invariants:
  - I23 A request whose Host is not a served name gets 421 before any handler. Enforced: `apps/gateway/src/Status.ts` `hostCheck`.
  - I24 Every request other than GET or HEAD (session paths aside) passes `writeRefusal`: same Origin as Host, `X-OT-Gateway`, and the edit token as a Bearer compared in constant time when one is set; editing is off on a non-loopback bind without a token. Enforced: `apps/gateway/src/Status.ts` `writeGuard`, `apps/gateway/src/EditGuard.ts` `writeRefusal`, `editAccess`, `sameToken`.
  - I25 On a LAN bind, reads need a session; a session cookie is an HMAC under a key drawn at start and kept in memory; failed passwords are throttled; a request counts as local only from a loopback peer without forwarding headers. Enforced: `apps/gateway/src/PageLogin.ts` `makeSessionKey`, `issueSession`, `isValidSession`, `makeLoginThrottle`, `isLocalRequest`; `apps/gateway/src/Status.ts` `pageGate`.
  - I26 Every response carries `SECURITY_HEADERS` (frame-ancestors none, DENY, nosniff, no-referrer). Enforced: `apps/gateway/src/Status.ts` `HardenedResponse`.
  - I27 With `status.tls` the LAN listener is HTTPS, TLS 1.2 or later, and plain HTTP stays on loopback. Enforced: `apps/gateway/src/Status.ts` (`listeners`, `minVersion`), `apps/gateway/src/GatewayTarget.ts` `plainHostOf`.
  - I28 Request bodies are bounded and static files resolve inside the web root. Enforced: `apps/gateway/src/Status.ts` `MAX_BODY`; `apps/gateway/src/WebAssets.ts` `webAssets`.
  - I29 The kept broker password is never sent to another host, port, TLS setting, or from `mqtts://` to `mqtt://` without being typed again. Enforced: `apps/gateway/src/ConfigEditor.ts` `brokerMove`.
- sinks: config saves (S7), test writes (S4), discovery scans (S2), broker tests.

### S6 MCP server

- paths: `apps/gateway/src/Mcp.ts`, `apps/gateway/src/McpTools.ts`, `apps/gateway/src/SetupTools.ts`, `apps/gateway/src/SetupGuide.ts`
- reached by: P6
- input: JSON-RPC over stdio: tool names and arguments.
- invariants:
  - I30 The general tool `otg` runs only commands in `readCommands`, refuses `writingFlags`, short flags, `--`, repeated flags and control characters, and bounds `--seconds`. Enforced: `apps/gateway/src/McpTools.ts` `refuseCommandLine`.
  - I31 Other tools decode their arguments with unknown keys refused, and no positional argument starts with `-`. Enforced: `apps/gateway/src/McpTools.ts` `defineTool`, `objectSchema`, `notAFlag`, `flag`.
  - I32 No tool sets a secret or runs until stopped; changing tools default to a dry run, and `points_allow_commands` is the only one that makes a point writable. Enforced: `apps/gateway/src/McpTools.ts` `mcpTools`.
- sinks: the CLI commands behind each tool (S2, S4, S7, S8).

### S7 Config, secrets and points lists

- paths: `packages/core/src/Config.ts`, `apps/gateway/src/Config*.ts`, `apps/gateway/src/LoadConfig.ts`, `apps/gateway/src/EnvFile.ts`, `apps/gateway/src/Secret.ts`, `apps/gateway/src/Folder.ts`, `apps/gateway/src/Init.ts`, `apps/gateway/src/Import.ts`, `apps/gateway/src/Csv.ts`, `apps/gateway/src/Ede.ts`, `apps/gateway/src/PointsList*.ts`, `apps/gateway/src/Profile.ts`, `apps/gateway/src/TempFile.ts`, `profiles/**`
- reached by: P9, P7, P6, P3 with the edit token, P8 (files in `config/`)
- input: config JSON, env files, CSV/JSON/EDE points lists, device profiles, `config set` paths and values.
- invariants:
  - I33 The config decodes with unknown keys as errors. Enforced: `packages/core/src/Config.ts` `parseConfig`.
  - I34 A public test broker is accepted only with devices simulated on the same machine. Enforced: `packages/core/src/Config.ts` `publicBrokerOnlyForLocalDevices`.
  - I35 `config set`, `unset`, `remove` and imports never make a point writable or change where a writable point writes. Enforced: `apps/gateway/src/ConfigEdit.ts` `writesStayAsTheyAre`.
  - I36 An env file cannot set Docker, Compose, loader, shell or Node variables, or the image tag, for the CLI. Enforced: `apps/gateway/src/EnvFile.ts` `isRefusedFromFile`, `loadEnvFile`.
  - I37 The env file is written owner-only (0600) through a new temporary file. Enforced: `apps/gateway/src/Secret.ts` `writeEnvFile`.
  - I38 A save is atomic, keeps `.bak`, and rolls back when the new config does not start. Enforced: `apps/gateway/src/ConfigStore.ts`.
- sinks: the running config (S4), `ot-gateway.env`, files written by exports and `--output`.

### S8 Deploy, upgrade and packaging

- paths: `apps/gateway/src/Deploy.ts`, `apps/gateway/src/DeployRecord.ts`, `apps/gateway/src/Background.ts`, `apps/gateway/src/GatewayRelease.ts`, `apps/gateway/src/UpdateNotice.ts`, `apps/gateway/src/Cli.ts`, `apps/gateway/src/main.ts`, `packaging/**`, `Dockerfile`, `scripts/bundle.sh`, `scripts/build-package.sh`
- reached by: P8 (files it can write), P9, P11
- input: `compose.yaml`, the image tag and the digest the registry returns, the pid file, environment.
- invariants:
  - I39 Compose mounts only `config/` writable, never the folder holding `compose.yaml`, and runs with `cap_drop: [ALL]`, `no-new-privileges`, a read-only root and `pids_limit`. Enforced: `packaging/compose.yaml`, `apps/gateway/src/Folder.ts`.
  - I40 `upgrade` pins a release tag to the digest the registry gave at pull. Enforced: `apps/gateway/src/Deploy.ts` `digestOf`.
  - I41 A pid from the pid file is signalled only after its command line confirms it is this gateway. Enforced: `apps/gateway/src/Background.ts` `isGatewayOf`.
  - I42 The image runs as a non-root user from a base pinned by digest; the systemd unit runs as its own user with `NoNewPrivileges` and `ProtectSystem=strict`. Enforced: `Dockerfile` (`USER node`, `FROM …@sha256`), `packaging/systemd/ot-gateway.service`.
- sinks: `docker` and `docker compose` invocations, process signals.

### S9 Storage, support files and reports

- paths: `packages/buffer/src/**`, `packages/history/src/**`, `apps/gateway/src/Support.ts`, `apps/gateway/src/Report.ts`, `apps/gateway/src/LogRing.ts`, `apps/gateway/src/LogsReport.ts`, `apps/gateway/src/Events.ts`
- reached by: P5 (topics and payloads that are stored), P7, P6
- input: topics and payloads into SQLite, history queries, log lines, config and status into support files.
- invariants:
  - I43 SQL takes values only as bound parameters of the `sql` template. Enforced: `packages/buffer/src/Outbox.ts`, `packages/history/src/Store.ts`.
  - I44 A corrupt database is moved aside rather than crash-looping. Enforced: `packages/buffer/src/Database.ts`, `packages/history/src/History.ts`.
  - I45 Support files redact secrets and values under secret keys; report drafts also replace names and addresses and are capped. Enforced: `apps/gateway/src/Support.ts` `redactJson`, `redactText`, `secretsOf`; `apps/gateway/src/Report.ts` `publicText`, `identifiersOf`, `MAX_REPORT_LENGTH`.
- sinks: disk, files meant for public issues.

### S10 CI and release

- paths: `.github/workflows/**`, `.github/actions/**`
- reached by: P10, P11
- input: pull request code, workflow events, tags.
- invariants:
  - I46 Every third-party action is pinned by commit SHA. Enforced: `.github/workflows/*.yml` (`uses: …@<40-hex>`).
  - I47 Release images carry an SBOM, BuildKit provenance and a signed build attestation. Enforced: `.github/workflows/image.yml` (`sbom`, `provenance`, `actions/attest-build-provenance`).
  - I48 The triage workflow acts only on failed runs of this repository's `dev` branch. Enforced: `.github/workflows/triage.yml` (`workflow_run` condition).
- sinks: the published image and npm package, repository write tokens.

## Global invariants

- G1 Writes go only to points with `writable: true`, only through the command guard, and are always logged (R6.1). Enforced: `packages/core/src/Command.ts` `makeCommandGuard`.
- G2 The config editor writes only through the edit guard and never receives a secret (R6.2). Enforced: `apps/gateway/src/EditGuard.ts` `writeRefusal`, `apps/gateway/src/ConfigEditor.ts` `brokerMove`.
- G3 Every length read off the wire is bounded before allocation, and decoders return a result instead of throwing (R4.1, R4.2). Enforced: `packages/mqtt/src/Packet.ts` `makeFrameReader`; the fuzz corpus replay in `tools/fuzz`.
- G4 Runtime code depends on Effect, Node and the repository's own packages only, with no third-party protocol library (R1.2, R1.3). Enforced: `tools/rules` (`runtime-deps`).
