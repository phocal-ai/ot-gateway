# Security

A gateway sits between a building's control network and the software that uses its data, so it has to be safe on both sides. This page says what the gateway opens on the network, how it guards writes to devices and changes to its config, where secrets live, and what it leaves to you.

The short version: the gateway only reads unless you allow a point to take commands, it listens on one local port by default, and it needs no connection from the internet into the site.

## What it opens on the network

| Connection                | Direction | Default                     | What it is for                                      |
| ------------------------- | --------- | --------------------------- | --------------------------------------------------- |
| MQTT to your broker       | outbound  | the `mqtt.url` you set      | values, metadata, health, and commands coming back  |
| Modbus TCP to each device | outbound  | TCP 502                     | reads, and writes to points you allowed             |
| BACnet/IP                 | both      | UDP 47808 on every network  | reads, change-of-value notifications, discovery     |
| Status page and local API | inbound   | TCP 8080 on `127.0.0.1`     | the status page, `ot-gateway status` and the like   |
| Status page over HTTPS    | inbound   | TCP 8443, with `status.tls` | the status page from a phone or a laptop on the LAN |
| OpenTelemetry             | outbound  | off                         | metrics, logs and traces, only when `OTEL_*` is set |

Nothing else listens. The site's firewall needs no inbound rule from the internet, because the gateway dials out to the broker and commands come back on that connection.

The BACnet socket opens only when the config has a BACnet device. Leave `status` out of the config and the gateway serves no page and no API.

An installed `ot-gateway` CLI asks the npm registry at most once a day whether a newer release is out. The container image never asks, and `OT_GATEWAY_NO_UPDATE_CHECK=1` turns the question off elsewhere. The gateway sends no usage data to anyone.

## Writes to devices

Reading is all a gateway does until you say otherwise. A command from MQTT reaches a device only through the command guard, and the guard refuses it unless every one of these holds:

- You made the point writable, by name. `ot-gateway points allow-commands heat-pump-1/setpoint --min=15 --max=25` does it for one point per call. No points list, device profile or discovery makes a point writable, and neither does `config set`.
- A number lies within the point's limits. Every writable numeric point must have a minimum and a maximum.
- The value has the point's type.
- The command is live. The guard refuses a retained command every time it sees one, and the gateway's clean MQTT session means a command sent while it was offline never arrives later.
- The command is fresh. One that waited more than 10 seconds is refused as `expired`.

The gateway writes an accepted command once, logs it and publishes one result. It never replays a command from the buffer. A Modbus write is never resent. [How a command is written](#how-a-command-is-written) below has every rule and every reason a result can carry.

Two more protections apply to BACnet. A device with a writable point needs a fixed `address` in the config, so a forged I-Am cannot redirect its writes to another host. Without one, nothing on the network proves which host a device is: the gateway reads none that two hosts answer for, but give every device its `address` where values matter. And the gateway asks the device at that address which device it is, at start and every hour, and reads nothing from one that answers with another instance.

The status page sends no commands by itself. It can allow a point to take commands, which is a config change and goes through the edit guard below. For a point that takes commands it can send one value as a test, after a confirmation that names the point and the value (`POST /api/test/write`): that request passes the same edit guard, and the value then goes through the command guard like a command from MQTT, so the point's `writable` and `limits` hold, the write is logged and its result goes to the point's `$set/result` topic. Who may edit the config from the page may so also write within the limits the config sets; a page opened from another machine without the edit token can do neither.

## How a command is written

A point takes commands only after you allow it, one point at a time:

```bash
ot-gateway points allow-commands heat-pump-1/setpoint --min=15 --max=25   # a number: the lowest and highest value a command may set
ot-gateway points allow-commands plant/pump-enable                      # a switch: on or off
ot-gateway points read-only heat-pump-1/setpoint                          # no more commands
ot-gateway restart                                                      # the running gateway reads the config again
```

It shows the device the point is on (`device`): check that address and instance or unit id against the device itself or the commissioning sheet, since a scan takes them from whoever answers. It writes `"writable": true` and the `limits` into `ot-gateway.json` (the previous file is kept as `.bak`) after checking the result, and sends nothing to the device. "Allow commands…" on the status page and editing the file do the same. An AI agent can run it too, through the CLI or the `points_allow_commands` MCP tool, which only checks until it is told to write: it is for when you name the point and its limits, never for an agent to decide on its own. No points list, profile or discovery makes a point writable.

A point with `"writable": true` takes commands on `v1/site/building/device/point/$set`, as `{"value": 21.5}` and nothing else beside it (a number, `true`/`false` for a coil, bool register or binary object, a whole number from 1 for a BACnet multi-state object, or `null` to release a BACnet point). The gateway subscribes only when some point is writable, with No Local, so nothing it publishes itself is ever taken for a command. A command is written only if all of these hold, and otherwise refused without touching the device:

- it is live: a retained command is refused every time it is seen (the gateway subscribes with Retain As Published, so it sees the flag even when it is online), since it would otherwise be applied again after every reconnect;
- the point exists and is writable (a BACnet device with writable points needs a fixed `address`, so a spoofed I-Am cannot redirect its writes);
- the value has the point's type, and a number lies within the point's `limits` (`{"min": 15, "max": 25}`, in engineering units, required on every writable numeric point);
- the session is clean: a command sent while the gateway was offline is never delivered later;
- it is fresh: a command that waited more than 10 s for its turn (or longer than its MQTT message expiry) is refused as `expired` rather than applied late. Each device has its own queue, so a device that stops answering delays only its own commands. Modbus units behind one connection take turns on it, and a command whose turn there comes too late is refused as `expired` as well, unsent. Up to 16 commands wait per device; more are dropped and counted.

The value is unscaled into device units (19.9 at a scaling factor of 0.1 is register value 199) and written once, with a 10 s deadline: Modbus with FC 05 (coil), FC 06 (one register) or FC 16 (32-bit values, both halves in one request), never resent; BACnet with WriteProperty at the point's `priority` (default 8, manual operator; 1 to 16, not 6). A BACnet client resends a request whose answer was lost, as the standard has it, so a device may apply the same value at the same priority twice in a row, which leaves the same state; another BACnet client writing the same priority slot within those seconds could be overwritten.

Every command whose device and point levels are slugs (ids, at most 64 characters) gets one result, `{"status":"written","value":21.5,"ts":…}`, or `rejected` / `failed` with a `reason` (`retained`, `unknown-point`, `not-writable`, `invalid-payload`, `wrong-type`, `out-of-range`, `expired`; `device-unavailable`, `timeout`, or the driver's reason) and a `message`. It goes to `…/$set/result`, with the command's MQTT 5 Correlation Data. A Response Topic in the command is ignored: answering wherever a sender asks would let it make the gateway publish on topics it may not publish on itself. Results are not buffered: delivered now or not at all. Every command is counted in `ot_gateway_commands_total{outcome,reason}`, dropped ones as `outcome="dropped"`, and logged; rejections are logged when a run of them starts, then as a count at most once a minute (one run for unknown and read-only points, one per writable point). Who may publish to `$set` topics is the broker's business: restrict it with the broker's ACLs. To send one by hand, `ot-gateway write <device/point> <value>` finds the topic in the config, sends the command with correlation data of its own, waits for its result and exits 0 only when it was written.

## Who may send commands

The gateway accepts a command from anyone the broker lets publish on a `$set` topic. It cannot tell one MQTT client from another, so who may write is the broker's decision. Set the broker's access control list so that:

| Client                     | May publish on                               | May subscribe to     |
| -------------------------- | -------------------------------------------- | -------------------- |
| The gateway                | `v1/site/building/#`                         | `v1/site/building/#` |
| Software that reads values | nothing                                      | `v1/site/building/#` |
| Software that may write    | `v1/site/building/+/+/$set`, or fewer points | `v1/site/building/#` |

The gateway subscribes to more than commands. It reads the retained `$meta` of its own devices to clear what a removed point left behind, and the health of other gateways under `v1/site/building/$gateway/` to notice a second gateway on its topics. `ot-gateway broker`, `doctor` and `write` send a test message to `v1/site/building/$gateway/<id>/check/…` and wait for it to come back, so the user that runs them must be able to publish and subscribe there too.

The gateway ignores a command's Response Topic. Answering wherever a sender asks would let that sender make the gateway publish on topics the sender may not publish on itself.

A public test broker lets anyone read and write every topic. The gateway refuses a config that names one of the well-known public brokers together with a device that is not simulated on the same machine.

## The status page and the edit guard

The status page listens on `127.0.0.1` by default, and answers only requests addressed to a loopback name, so a web page you visit cannot reach it through DNS rebinding. From another machine you reach it through an SSH tunnel: `ssh -L 8080:127.0.0.1:8080 user@gateway`.

Bound to the network (`status.bindAddress: "0.0.0.0"`, to open it from a phone), it needs a sign-in:

- Without a page password (`ot-gateway secret set page-password`) or an edit token, it answers other machines nothing but how to set one.
- The password gets the browser a session cookie for 30 days (HttpOnly, SameSite=Strict, and Secure over HTTPS). The cookie is signed with the password and a random key the gateway draws when it starts and keeps only in memory, so nobody can make a cookie by guessing the password, and a copied one cannot be cracked offline. A restart or a new password signs everyone out.
- After five wrong passwords in a row, the next try waits, 1 s doubling to 60 s. Wrong edit tokens wait the same way, per signed-in browser, and per address after ten times as many.
- Requests from the gateway's own machine need no sign-in. A reverse proxy on the gateway must send `X-Forwarded-For`, or what it forwards counts as the machine's own. With that header, what it forwards to a page on `127.0.0.1` signs in with the page password too, and changes something only with an edit token.

Changing the config from the page goes through the edit guard:

- Every request that changes something must carry an `Origin` header that matches the address it went to, and the `X-OT-Gateway` header. A page on another site can send neither.
- On loopback, with no token set, that is enough. Bound to the LAN, editing is off until you set `OT_GATEWAY_EDIT_TOKEN` in `ot-gateway.env`. Once a token is set, every write needs it, on loopback too. `ot-gateway secret set edit-token --generate` writes one; a token shorter than 16 characters keeps editing off and does not sign in. The page asks for it once and keeps it until the browser tab closes. After five wrong tokens in a row from other machines, their next writes with a token wait, 1 s doubling to 60 s; a write from the gateway's own machine never waits.
- The kept broker password goes only to the broker it was set for. A save or a broker test that points the broker at another host, or from `mqtts://` to `mqtt://`, needs the password typed again, and a broker test is refused while a save is being applied.

Every answer carries `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`, so another website cannot show the page in a hidden frame and trick a click on a save or a command, and `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.

A save writes the config through a temporary file, keeps the previous one as `.bak`, and rolls back when the new config does not start. [Editing in the status page](status-page.md#editing-in-the-status-page) has the details.

Give a page on the network a certificate with `status.tls` ([configuration](configuration.md#statustls)): it then serves the LAN over HTTPS only (TLS 1.2 or later), and plain HTTP stays on `127.0.0.1`. A certificate that cannot be read keeps the page on `127.0.0.1` rather than on the network in clear text. Without `status.tls`, the password, the cookie and the edit token cross the network unencrypted and the gateway warns at every start: on a network you do not trust, keep the page on loopback and use the SSH tunnel or a VPN, or put a TLS reverse proxy in front.

## The record of what happened

The gateway keeps an audit log on its disk: sign-ins and failed ones with their address, refused changes, config changes, commands, starts, stops and upgrades. It is on by default, and `ot-gateway audit` shows it. [Audit log](audit-log.md) says what is in it and how far to trust it.

## Secrets

- The gateway reads the broker password, the page password and the edit token from `ot-gateway.env` when it starts, over an older value in its environment (a container keeps the environment it was made with). Emptying the line of the page password or the edit token unsets it at the next start.
- The broker password and the edit token live in `ot-gateway.env` next to the config, never in `ot-gateway.json`. The config holds only the name of the variable.
- `ot-gateway secret set broker-password` asks for the value without showing it, or reads it from stdin. The value is never a command-line argument, never printed and never in a `--json` result. The file stays readable by you alone.
- The status page never receives the password. It shows only whether the variable is set.
- The MCP server has no tool that sets a secret. An agent tells you which command to run, and you type the secret yourself.
- `ot-gateway support` and `ot-gateway report draft` replace secrets before they write a file. The report draft, which is meant for a public issue, also replaces names and addresses.

## MQTT

- Use `mqtts://`. A password over `mqtt://` crosses the network in clear text, and the gateway warns about it at start and in `check` unless the broker is on the same machine.
- With `mqtts://` the gateway always checks the broker's certificate and host name, against the public certificate authorities that Node.js trusts or a private CA (`mqtt.tls.caFile`). A client certificate for brokers that ask for one goes in `mqtt.tls.certFile` and `keyFile`. There is no setting that skips the check, and an encrypted key is refused with a clear message.
- The health message carries each device's status and a short reason. It carries no error text, because error text names addresses on the building's network. The full text stays on the gateway.

## The field protocols

Modbus TCP and BACnet/IP have no authentication and no encryption (BACnet/SC has both: TLS 1.3 with certificates from the site's CA, see [bacnet.sc](configuration.md#bacnetsc)). Any host on the same network can read and write the same devices the gateway can, with or without a gateway. So the network is the control:

- Keep the devices on their own network or VLAN, and let only the gateway's machine reach across.
- Give the gateway's machine one interface on the device network and one toward the broker. It does not route between them.
- Set `bacnet.bbmdAddress` when a BBMD forwards messages from other subnets. Without it the gateway drops forwarded messages that do not come from the device itself, and logs a warning. An answer to one of its own requests counts only from the device that was asked, never forwarded.

The gateway treats every byte from a device, the broker and the local API as untrusted. It bounds every length it reads off the wire before it allocates, and it drops a frame it cannot read without stopping. Every test run replays the codecs' fuzz corpus, and the fuzzers run longer every night. [How it is verified](verification.md) describes the rest.

## The machine and the software

- The container runs as an unprivileged user, not root. With the `compose.yaml` of this release or later (an older one keeps its own settings: `ot-gateway upgrade` changes only its tag, so copy the new lines in), it also runs with no Linux capabilities, `no-new-privileges`, a read-only root file system and a limit on processes. It writes only its folder, its data volume and `/tmp`. It uses the host's network, because BACnet discovery needs the site's broadcasts.
- The systemd service runs as its own user with a read-only view of the system, apart from its data folder.
- The gateway's runtime depends on Effect and Node.js and on no third-party protocol library. The Modbus, BACnet and MQTT stacks are in the repository.
- Releases are container images and an npm package built by the repository's GitHub Actions, from workflows that name every action by its commit, on a Node base image pinned by digest. Each release image carries an SBOM, BuildKit's provenance, and a signed build attestation that names the workflow and commit it came from: `gh attestation verify oci://ghcr.io/phocal-ai/ot-gateway:<tag> --owner phocal-ai` checks it on any machine with the GitHub CLI. The npm package is published with npm's trusted publishing, so it carries a provenance statement too (`npm audit signatures`).
- `compose.yaml` pins a release tag, and `ot-gateway upgrade` moves it on your command and back when values stop. It pins the image's digest beside the tag (`v0.31.0@sha256:…`), as the registry gave it when the image was pulled, checks the config with that very image and starts it, so a tag moved on the registry later never changes what a site runs (from v0.31.0 on, and not for `dev` or `latest`, which are meant to move).
- The release build itself still pulls BuildKit, QEMU's binfmt image and the SBOM scanner by the tags the Docker actions choose; the actions are pinned by commit, those images are not.

What stays with you: the machine's operating system updates, its SSH access, the broker's users and access control list, and the network between them.

## Report a vulnerability

Tell us privately, in the way that suits you:

- [GitHub's private vulnerability reporting](https://github.com/phocal-ai/ot-gateway/security/advisories/new), which needs a GitHub account
- an email to the address in [our imprint](https://ot-gateway.com/imprint), with "Security" in the subject, in English or German

GitHub shows the report to the maintainers alone, and is the better way for a flaw that is already used in attacks. Email is not encrypted, so leave the details out of the first one if they are dangerous. Please do not put them in a public issue, a pull request or a discussion.

Say which release you run, what an attacker needs to reach (the broker, the device network, the status page) and what they gain. The status page shows the running gateway's release, and `ot-gateway --version` prints the CLI's. If somebody has already used the flaw in an attack, say so first. Leave out passwords and names of sites.

**What we do with it**

1. We answer within 3 working days, and look at a report of a real attack first.
2. We check the report and tell you whether we can confirm it and what we plan.
3. We fix it in a new release, which is free for everybody.
4. With the fix, or shortly after it, we publish a [security advisory](https://github.com/phocal-ai/ot-gateway/security/advisories) that says which releases are affected, how serious it is and what to do. It names you if you want that.

Please give us time to release the fix before you publish. If there is none 90 days after your report, you are free to publish, unless we agreed on another date.

If a flaw is used in attacks, we do not wait for the fix to tell users what they can do now. The gateway tells us nothing about who runs it, so we publish an advisory for everybody besides writing to the users we know. We also report it to the authorities, as the EU's Cyber Resilience Act asks.

**Testing in good faith.** Test on your own gateway and your own devices, or with `ot-gateway demo`, never on somebody else's building, plant or broker. Take no more data than you need to show the flaw. If you keep to this, we will take no legal action against you over your research.

**Which releases get fixes.** The newest one. OT Gateway is before 1.0, so older releases get no fixes of their own, and [upgrading](operations.md#upgrade) is free. Each release that fixes a flaw says so in the [changelog](../CHANGELOG.md). To get a message, watch the [repository](https://github.com/phocal-ai/ot-gateway) on GitHub (Watch, Custom, with Releases and Security alerts).

**Who we are.** OT Gateway is made by the operator named in the [imprint](https://ot-gateway.com/imprint).
