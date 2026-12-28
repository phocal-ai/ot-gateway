# Configuration reference

A gateway is one JSON document, by default `ot-gateway.json` (the path is `main.ts`'s argument). The schema is [`packages/core/src/Config.ts`](../packages/core/src/Config.ts) and [`Point.ts`](../packages/core/src/Point.ts); this page lists every key, and a test (`packages/core/test/ConfigDocs.test.ts`) fails when a key is added to the schema without a row here, or a row outlives its key.

Decoding is strict. A key the schema does not know (a typo) fails the start with its path, as do duplicate ids, values out of range and a JSON syntax error (with its position). Check a config without connecting to anything:

```bash
node apps/gateway/src/main.ts --check ot-gateway.json
```

Ids (`site`, `building`, gateway, device and point ids) are slugs: lowercase letters, digits, `-` and `_`, starting with a letter or digit, at most 64 characters. They become MQTT topic levels: `v1/site/building/device/point` with the default [topic prefix](#topic-prefix). The examples write them in kebab-case with a number after a dash (`heat-pump-1`, `ahu-1`, `ahu-1-supply-air-temp`), and names in sentence case saying what the point is, not whose (`Supply air temperature`: its device and equipment say whose), where the site has no key of its own for its points (see [Points](#points)); what comes from a standard keeps its own spelling (Brick classes, Haystack tags, QUDT units, BACnet object names).

**Naming devices and equipment** is up to the site; the gateway checks only that ids are slugs and unique. What we suggest for new devices and equipment, and what the examples and the setup guide do by default (ids already in use stay as they are, since renaming one moves its topics):

- Number anything a site can have more than one of from the first one: inverters, heat pumps, air handlers, meters, pumps (`pv-inverter-1`, `heat-pump-1`, `ahu-1`). A second one is then `pv-inverter-2`, and the first keeps its id, its topics and every dashboard that reads them. Renaming an id later moves its topics.
- Start at 1, and pad (`ahu-01`) only where ten or more are likely, so the ids sort in order.
- Leave unnumbered what a building has only once by nature (`heating-plant`, a `ventilation` controller for the whole building).
- When the site has labels of its own (the plant schematic's `AHU 2`, an AKS key), follow them, so `ahu-2` is the one the plans call AHU 2. Keep the key itself in the point's `name`.
- Keep serial numbers, IP addresses and BACnet device instances out of ids: they change when a device is replaced or moved, and the config holds them already.

Durations are milliseconds unless the key says seconds.

File paths (`buffer.path`, `history.path`) may be relative. They resolve against the folder the config file is in, not the folder the command runs from, so `ot-gateway run /home/pi/site-1/ot-gateway.json` keeps `./ot-gateway-buffer.sqlite` in `/home/pi/site-1` wherever it is started. When the environment variable `OT_GATEWAY_DATA_DIR` is set, they resolve against it instead: the container image sets it to `/var/lib/ot-gateway`, the data volume, so the outbox and the history outlive the container and stay out of the folder Docker Compose mounts at `/etc/ot-gateway`. `check` and the status page's Settings show the resolved paths. Absolute paths stay as they are. In a folder Docker Compose also runs (`compose.yaml` above it), `run` and `start` on the machine itself open databases only in the config's folder, or in the folder `OT_GATEWAY_DATA_DIR` names in the shell.

The status page's Settings tab edits the gateway's keys and the `mqtt` block in the file itself, with the same check, keeps the previous file as `ot-gateway.json.bak` and applies the change without a restart; a change by hand is read at the next start ([The status page](status-page.md#editing-in-the-status-page)).

## Gateway

The top level of the document.

| Key                | Type         | Default                | Meaning                                                                                                       |
| ------------------ | ------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------- |
| `site`             | slug         | required               | The site, `{site}` in the topic prefix.                                                                       |
| `building`         | slug         | required               | The building, `{building}` in the topic prefix.                                                               |
| `topicPrefix`      | template     | `v1/{site}/{building}` | What every topic starts with; see [Topic prefix](#topic-prefix).                                              |
| `id`               | slug         | `main`                 | This gateway within the building. Its health topic is `{prefix}/$gateway/<id>/health`.                        |
| `healthIntervalMs` | 1000–3600000 | 60000                  | How often the retained health message is refreshed; a device status change also publishes it within a second. |
| `mqtt`             | object       | required               | The broker; see [mqtt](#mqtt).                                                                                |
| `buffer`           | object       | none                   | Store-and-forward outbox; see [buffer](#buffer). Without it, values read while the broker is down are lost.   |
| `history`          | object       | none                   | Every read kept on the device; see [history](#history). The status page charts it.                            |
| `status`           | object       | none                   | The local status page; see [status](#status). Without it, nothing is served.                                  |
| `bacnet`           | object       | defaults               | The gateway's BACnet/IP endpoint, shared by every BACnet device; see [bacnet](#bacnet).                       |
| `devices`          | array        | required               | Modbus TCP, BACnet/IP and simulated devices, ids unique; may be empty.                                        |

### Topic prefix

Every topic the gateway publishes or listens on starts with the same prefix, and everything after it has one shape: `{prefix}/{device}/{point}` for values, with `/$meta`, `/$set` and `/$set/result` after it, and `{prefix}/$gateway/{id}/health` for the gateway's health ([The MQTT contract](mqtt-contract.md#topics)). The default prefix is `v1/{site}/{building}`, so a gateway with the site `demo-site` and the building `building-a` publishes under `v1/demo-site/building-a/`. The `v1` names the layout of the topics below it.

`topicPrefix` sets another one, for a broker whose topics follow a plan of their own:

```json
{ "site": "plant-3", "building": "hall-1", "topicPrefix": "acme/ot/{site}/{building}" }
```

The template may use `{site}` and `{building}`, anywhere in a level (`acme/{site}-{building}`), or neither. It is checked when the config is: no MQTT wildcard (`+`, `#`), no level that starts with `$`, no empty level and so no leading or trailing `/`, no whitespace around a level, at most 8 levels and 256 characters, also with the site and building in it. A prefix without `{site}` and `{building}` is shared by every gateway that has it, so give each gateway on one broker its own.

One broker access rule, `{prefix}/#`, covers everything a gateway does, and its online health message names the prefix (`"prefix": "v1/demo-site/building-a"`), so `ot-gateway gateways list` finds gateways whatever their prefix is. Changing the prefix moves every topic: subscribers must follow, and `ot-gateway diff` shows what moves. After a change saved on the status page the gateway clears the retained `$meta` and health it left under the prefix before it; after a change by hand, `ot-gateway gateways forget <old-prefix>/<id>` clears a stopped gateway's old ones. Otherwise it asks for nothing outside its own prefix, so a broker that allows only `{prefix}/#` never refuses it.

## mqtt

| Key           | Type                       | Default                 | Meaning                                                                                                                                 |
| ------------- | -------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `url`         | string                     | required                | `mqtts://host:port` (TLS) or `mqtt://host:port`. No credentials in it: they would be printed and logged with it.                        |
| `clientId`    | string, ≤ 1024             | `ot-gateway-<hostname>` | The MQTT client identifier. Two gateways with the same one keep disconnecting each other. `init` writes `ot-gateway-<site>-<building>`. |
| `username`    | string, ≤ 1024             | none                    | Broker username.                                                                                                                        |
| `passwordEnv` | string                     | none                    | Name of the environment variable holding the password (`/etc/ot-gateway/gateway.env` under systemd). Never put the password here.       |
| `version`     | `"auto"`, `"5"`, `"3.1.1"` | `"auto"`                | The MQTT spoken. `auto` uses MQTT 5 and falls back to 3.1.1 when the broker refuses 5; see below for what 3.1.1 leaves out.             |
| `tls`         | object                     | none                    | A private CA and a client certificate for an `mqtts://` broker; see [tls](#tls).                                                        |

A public test broker (`broker.hivemq.com`, `broker.emqx.io`, `test.mosquitto.org`, `mqtt.eclipseprojects.io`) lets anyone read and write every topic, so a config that names one may only have devices on this machine, which are simulated: a device in a building on one is refused, by `check` and at start-up. The gateway knows these brokers by name, not by IP address. `ot-gateway demo --public` uses one this way. While a config names one, the outbox is a file of its own, `<buffer.path>-public-broker`. Values still waiting for your own broker stay in `buffer.path`, never go to the public one, and are sent once the config names your own broker again.

Under MQTT 3.1.1 everything works, with less help from the broker: it announces no limits (packet size, inflight messages), command results carry no correlation data, a command's message expiry is not known (its age is limited by `maxAge` alone), and a command published with the retain flag is recognized as retained only when the gateway reconnects. Prefer MQTT 5 where the broker has it; `ot-gateway broker` says which one was agreed.

A password over `mqtt://` is sent in clear text, so unless the broker is on the same machine (`localhost`, `127.0.0.0/8`, `::1`) the gateway warns about it at start-up and in `--check`: use `mqtts://`.

The session is clean: nothing sent while the gateway was offline is delivered later, commands included.

## tls

`mqtt.tls`, for an `mqtts://` broker. Without it, the broker's certificate is checked against the CAs the system trusts and the host name in `mqtt.url`, and no client certificate is sent. That is right for a broker with a public certificate.

| Key          | Type   | Default | Meaning                                                                                                                                                |
| ------------ | ------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `caFile`     | string | none    | PEM file with the CA certificate that signed the broker's certificate, for a private CA. With it, only this CA is trusted, not the system's.           |
| `certFile`   | string | none    | PEM file with the gateway's client certificate, for a broker that asks for one (mutual TLS). Any intermediate certificates follow it in the same file. |
| `keyFile`    | string | none    | PEM file with the client certificate's private key, without a passphrase. Left out, the key is read from `certFile`. Needs `certFile`.                 |
| `serverName` | string | none    | The name the broker's certificate is checked against, when `mqtt.url` has another: an IP address, for a certificate made out to a name.                |

```json
"mqtt": {
  "url": "mqtts://broker.example:8883",
  "tls": { "caFile": "certs/ca.pem", "certFile": "certs/gateway.pem", "keyFile": "certs/gateway.key" }
}
```

Or one key at a time, each checked before it is written: `ot-gateway config set mqtt.tls.caFile certs/ca.pem`, then `certFile`, then `keyFile`. `ot-gateway broker` then says whether the broker takes the connection.

- **Where the files go.** A relative path starts at the config's folder, so put the files in the gateway's folder next to `ot-gateway.json`. Docker Compose mounts that folder into the container, and the gateway finds them there under the same relative path; an absolute path must exist inside the container.
- **Who may read them.** The key is a secret: `chmod 600` it, owned by the user the gateway runs as (user 1000 in the container, the first user of a Raspberry Pi). It is a file, never text in the config, so it is not printed, saved or sent with it, and `ot-gateway support` does not read it.
- **No passphrase on the key.** An unattended gateway has nobody to type one, and a passphrase stored next to the key protects nothing. `openssl pkey -in gateway.key -out gateway-plain.key` removes it.
- **Renewing.** The files are read when the gateway starts. After replacing a certificate, `ot-gateway restart`. The gateway warns 30 days before one runs out: see [Certificates](status-and-events.md#certificates).
- **Only with `mqtts://`.** A `tls` block next to an `mqtt://` URL is refused: the certificates would never be used.

The certificate is always checked; there is no setting to skip that. When it does not pass, `ot-gateway broker` and `ot-gateway doctor` say which side to fix: `broker-certificate` (the gateway does not trust the broker's certificate: `caFile`, `serverName`, or this machine's clock), `client-certificate` (the broker does not take the gateway's: `certFile`, `keyFile`) or `tls-file-unusable` (a file is missing, unreadable or not PEM). See [Codes](troubleshooting.md#codes).

## buffer

| Key       | Type   | Default  | Meaning                                                                                                                                                                                                                                                                               |
| --------- | ------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`    | string | required | The SQLite file. Its directory is created if missing. Put it on persistent storage (`/var/lib/ot-gateway` under systemd). It is flushed to the disk 5 s after a change, the most a power cut can take from it.                                                                        |
| `maxRows` | ≥ 1    | 1000000  | Rows kept while the broker is away; beyond that the oldest are dropped and counted in `ot_gateway_buffer_dropped`. The file takes at most 512 bytes per row (at least 16 MiB), so long text values cannot fill the disk; at that size it stores nothing new until the broker is back. |

## history

Every read, whatever the point's publish mode, kept on the gateway for the status page's charts and `GET /api/history`. It does not go to the broker.

| Key             | Type   | Default  | Meaning                                                                                                                              |
| --------------- | ------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `path`          | string | required | The SQLite file, apart from the buffer's. Its directory is created if missing. Put it on persistent storage (`/var/lib/ot-gateway`). |
| `retentionDays` | 1–30   | 7        | Days of per-minute minimum, maximum and average kept. Every single read is kept for the last day.                                    |

Reads are written in batches every 30 s (sooner on a busy gateway); a chart is not behind, as the reads still waiting are merged into each answer in memory. Size it at about 50 bytes per read for the last day plus 70 bytes per point and minute (measured on its SQLite tables): 200 points read every 5 s take about 170 MB for the day of reads and 140 MB per week of minutes; 50 points every 10 s, about 20 MB and 35 MB. On a Raspberry Pi's SD card it adds one batched write every 30 s and that much space. `ot-gateway init` writes `history` with `./ot-gateway-history.sqlite` next to the buffer and says what the config's points will take on disk; `--no-history` leaves it out. A file that cannot be opened leaves the gateway running without history (`ot_gateway_history_disabled` is 1, and the log says why); a corrupt one is moved aside and a new one started.

`GET /api/history?device=heat-pump-1&point=flow-temp` returns the last hour in about 300 buckets of `{ t, min, max, avg, count, first?, last? }` (`first` and `last` the times of the bucket's first and last read, `t` a whole multiple of the step); `from` and `to` (Unix ms) and `buckets` (at most 2,000) choose another range. Buckets shorter than a minute over at most two hours, and any range of an hour or less, come from every read while the range starts within the last day; otherwise the buckets come from the minutes.

## status

| Key           | Type      | Default        | Meaning                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------- | --------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bindAddress` | IPv4      | `127.0.0.1`    | Where the page listens. On a loopback address it answers only loopback host names. `0.0.0.0` opens it to the network, for a phone or a laptop: another machine must sign in with the page password (`OT_GATEWAY_PAGE_PASSWORD`, without which the page is closed to it), and the Settings tab cannot save unless `OT_GATEWAY_EDIT_TOKEN` is set ([From a phone](status-page.md#from-a-phone)). |
| `port`        | 1–65535   | 8080           | The page and `GET /api/status`.                                                                                                                                                                                                                                                                                                                                                                |
| `webRoot`     | path      | `apps/web/out` | The built page. Without one, only the API is served. A folder in the config's own folder, or one that holds it, is not taken: the page that comes with the gateway is served.                                                                                                                                                                                                                  |
| `hostNames`   | DNS names | none           | Bound to the network, the page answers to IP addresses, `localhost` and this machine's host name (and `<name>.local`); list any other name it is opened by, such as `gateway.site.lan` (32 at most). Other names are refused with 421, so a web page cannot point a name of its own at the gateway and read its API (DNS rebinding).                                                           |
| `tls`         | object    | none           | HTTPS for the page on the network; see [status.tls](#statustls). With it, plain HTTP stays on `127.0.0.1` at `port`.                                                                                                                                                                                                                                                                           |

## status.tls

HTTPS for a status page opened to the network (`bindAddress` `0.0.0.0` or a LAN address). Without it, the page password, the session cookie and the edit token cross the network in clear text, and the gateway warns about that at start. With it, the network gets the page over HTTPS on `tls.port`, and plain HTTP stays on `127.0.0.1` at `status.port`, for this machine: the CLI, `ot-gateway status` and an SSH tunnel. The session cookie is then `Secure`, sent back over HTTPS only.

| Key        | Type    | Default | Meaning                                                                                         |
| ---------- | ------- | ------- | ----------------------------------------------------------------------------------------------- |
| `certFile` | string  | none    | PEM file with the page's certificate. Any intermediate certificates follow it in the same file. |
| `keyFile`  | string  | none    | PEM file with the certificate's private key, without a passphrase.                              |
| `port`     | 1–65535 | 8443    | The HTTPS port. Must differ from `status.port`.                                                 |

```json
"status": {
  "bindAddress": "0.0.0.0",
  "port": 8080,
  "tls": { "certFile": "certs/status.pem", "keyFile": "certs/status.key" }
}
```

A self-signed certificate is enough on a site network: the browser asks once whether to trust it. Make one for ten years, valid for the gateway's address and name:

```bash
mkdir -p config/certs && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
  -subj "/CN=ot-gateway" -addext "subjectAltName=IP:192.168.1.20,DNS:gateway.local" \
  -keyout config/certs/status.key -out config/certs/status.pem && chmod 600 config/certs/status.key
```

The files follow the rules of [`mqtt.tls`](#tls): a relative path starts at the config's folder, the key is `chmod 600` and owned by the user the gateway runs as, and they are read when the gateway starts (after replacing them, `ot-gateway restart`). When the files cannot be read, the gateway logs an error and serves the page on `127.0.0.1` only, never on the network without TLS.

## bacnet

One UDP socket serves every BACnet/IP device. Present with defaults even when the block is left out; `sc` adds BACnet/SC.

| Key                       | Type              | Default           | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------- | ----------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bindAddress`             | IPv4              | `0.0.0.0`         | Local address. On Linux a socket bound to one address does not receive broadcasts, so devices answering Who-Is by broadcast are found only with the default.                                                                                                                                                                                                                                                            |
| `port`                    | 1–65535           | 47808             | The gateway's UDP port. Devices broadcast I-Am to 47808; on another port only devices that answer directly are heard.                                                                                                                                                                                                                                                                                                   |
| `broadcastAddress`        | `ip` or `ip:port` | `255.255.255.255` | Where the gateway's Who-Is goes, for devices without an `address`. Set the subnet's broadcast (`192.168.1.255`): the default leaves through one interface only. With the default, `discover` asks the broadcast of every network of the machine and the default too; a broadcast set here it uses as it is.                                                                                                             |
| `bbmdAddress`             | `ip` or `ip:port` | none              | A BBMD. Only it may forward messages from other subnets; without it, a forwarded message counts only if it comes from the device it names. It is the subnet's own BBMD, or, with `foreignDevice`, one on another subnet that the gateway registers with.                                                                                                                                                                |
| `foreignDevice`           | boolean           | `false`           | Register with `bbmdAddress` as a foreign device, for a gateway on a subnet without a BBMD of its own (an isolated VLAN, a VPN) whose broadcast reaches no device. The BBMD then passes the gateway's Who-Is on to its networks, so `discover` and devices without an `address` work across subnets. The BBMD must accept foreign devices. See [Devices on other subnets](#devices-on-other-subnets-and-behind-routers). |
| `foreignDeviceTtlSeconds` | 30–65535          | 300               | How long the BBMD keeps a registration. The gateway registers again at half of it.                                                                                                                                                                                                                                                                                                                                      |
| `requestTimeoutMs`        | 100–60000         | 3000              | How long to wait for an answer before resending.                                                                                                                                                                                                                                                                                                                                                                        |
| `retries`                 | 0–10              | 2                 | Resends after a timeout. A request's whole deadline is `requestTimeoutMs × (retries + 1)`.                                                                                                                                                                                                                                                                                                                              |
| `covLifetimeSeconds`      | 10–86400          | 300               | Lifetime requested for change-of-value subscriptions, renewed at half of it.                                                                                                                                                                                                                                                                                                                                            |
| `sc`                      | object            | none              | BACnet/SC: the hub the `bacnet-sc` devices are reached through, and the gateway's certificate. See [bacnet.sc](#bacnetsc).                                                                                                                                                                                                                                                                                              |

## bacnet.sc

The gateway as a BACnet/SC node (ASHRAE 135-2020, Annex AB): one WebSocket over TLS 1.3 to the site's hub, with the hub and the gateway each proving itself with a certificate from the site's CA, shared by every [BACnet/SC device](#bacnetsc-devices). The gateway is a node, never the hub: the hub is usually a supervisory controller. Files, never inline PEM; relative paths start at the config's folder (under Docker Compose, the folder mounted into the container).

| Key                       | Type                   | Default         | Meaning                                                                                                                                                                                                                                                                   |
| ------------------------- | ---------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `primaryHubUri`           | `wss://host:port/path` | required        | The hub, as the site's integrator gives it. Only `wss://`: BACnet/SC is TLS only.                                                                                                                                                                                         |
| `failoverHubUri`          | `wss://host:port/path` | none            | The failover hub, taken while the primary is gone. The gateway goes back to the primary when it answers again.                                                                                                                                                            |
| `caFile`                  | path                   | required        | PEM file with the site's CA certificates. The hub's certificate must chain to them, and that is the whole check: the name in the URI is not matched, since an operational certificate names a device, not a host (AB.7.4).                                                |
| `certFile`                | path                   | required        | PEM file with the gateway's operational certificate (and its chain), issued by the site's CA.                                                                                                                                                                             |
| `keyFile`                 | path                   | none            | PEM file with the certificate's private key, not encrypted. Left out, the key is read from `certFile`.                                                                                                                                                                    |
| `uuid`                    | UUID                   | drawn at random | The gateway's device UUID (AB.1.5.3), the same for its whole life. Left out, the gateway draws one at its first start and keeps it beside its outbox or history, as `<file>.sc-uuid`. Set it for a config with neither.                                                   |
| `vmac`                    | `xx:xx:xx:xx:xx:xx`    | random          | A fixed VMAC for the gateway on the hub. Left out, a random one, and always a new one after the hub reports it taken by another node.                                                                                                                                     |
| `heartbeatTimeoutSeconds` | 10–3600                | 60              | How long the hub connection may stay quiet before the gateway sends a heartbeat. A hub from which nothing arrives for twice this is taken as gone, and the gateway connects again. The default is the gateway's own, so a hub that is gone is noticed within two minutes. |

```json
"bacnet": {
  "sc": {
    "primaryHubUri": "wss://10.20.0.5:47443",
    "failoverHubUri": "wss://10.20.0.6:47443",
    "caFile": "certs/site-ca.pem",
    "certFile": "certs/gateway.pem",
    "keyFile": "certs/gateway.key"
  }
}
```

The files are read once when the gateway starts: a renewed certificate is taken at the next restart. A file that cannot be used fails every BACnet/SC device with `configuration` and a message that names the key and the file, and is read again with backoff, so a file put in place later is taken without a restart. The hub connection reconnects on its own, the primary hub first, with waits that double from about 2 seconds up to about 5 minutes (each shortened by a random part, so gateways that lost the same hub do not all come back at once).

## Modbus TCP devices

`"protocol": "modbus-tcp"`.

| Key                   | Type          | Default    | Meaning                                                                                                                                                                                                                                                           |
| --------------------- | ------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protocol`            | `modbus-tcp`  | required   |                                                                                                                                                                                                                                                                   |
| `id`                  | slug          | required   | Third topic level.                                                                                                                                                                                                                                                |
| `host`                | string        | required   | IP address or host name.                                                                                                                                                                                                                                          |
| `port`                | 1–65535       | 502        |                                                                                                                                                                                                                                                                   |
| `unitId`              | 0–255         | 1          | MBAP unit identifier: 1 or 255 for a plain TCP device, the slave id behind a Modbus gateway.                                                                                                                                                                      |
| `pollIntervalMs`      | 100–86400000  | 5000       | How often the device is read, on the clock: [reads on the clock](#reads-on-the-clock).                                                                                                                                                                            |
| `cycleTimeoutMs`      | 1000–86400000 | see below  | How long one cycle (read with retries, then publish) may take before it is abandoned as hung.                                                                                                                                                                     |
| `publish`             | object        | every read | How the device's points are sent: [publish](#publish). A point's own `publish` or `deadband` overrides it.                                                                                                                                                        |
| `requestGapMs`        | 0–10000       | 0          | Minimum pause after each request before the next one. Slow Modbus gateways and serial bridges drop requests sent back to back; 50–200 ms helps.                                                                                                                   |
| `maxRegistersPerRead` | 1–125         | 125        | Most registers in one read. Lower it for a device that refuses long reads (`illegal_data_value` or `illegal_data_address` on a range that reads fine in pieces). Without it the gateway reads such a range in parts it finds by halving, up to 64 for the device. |
| `maxBitsPerRead`      | 1–2000        | 2000       | Most coils or discrete inputs in one read.                                                                                                                                                                                                                        |
| `semantics`           | object        | none       | What the device is when it is one piece of equipment (a heat pump, a meter): [semantics](#semantics), on each point's `$meta` as `equip`.                                                                                                                         |
| `equipment`           | array         | none       | The pieces of [equipment](#equipment) the device runs, when it runs several; then every point names one in `equip`.                                                                                                                                               |
| `points`              | array         | required   | [Modbus points](#modbus-points), at least one, ids unique.                                                                                                                                                                                                        |

`cycleTimeoutMs` defaults to twice `pollIntervalMs`, and at least `pollIntervalMs` plus 30 s. Time spent waiting for a turn on a [network behind a BACnet router](#bacnetip-devices), or among the devices that do not answer on a [shared Modbus connection](#modbus-tcp-devices), does not count.

### Reads on the clock

Every device, whatever its protocol, is read on the clock, as cron runs: `pollIntervalMs` 60000 reads at every full minute (hh:mm:00), 5000 at :00, :05, :10 and so on, 900000 at :00, :15, :30 and :45. Ticks are counted in UTC from midnight, so every gateway reads on the same instants and the reads line up with the [publish](#publish) windows; an interval that does not divide a day (7000) starts again at midnight, so the day's last gap is shorter. Choose one that divides a day. A starting gateway reads once right away and then waits for the next tick at least half an interval away. A cycle that runs past a tick (a slow device, retries) skips it and reads at the next one instead of catching up. The `ts` of a value is when it was read, a few milliseconds after the tick.

**Meters are read when they are sent.** A point sent as its value once per interval (`sample` with `intervalMs`, a meter's reading at the minute) is read only at the tick that closes its window, when that interval is a whole number of `pollIntervalMs`, and at the first read: a meter sent once a minute from a device read every 10 s is read once a minute, not six times, and sends the same messages. A read on its tick that fails leaves that window without a value, as a failing device does, and is tried again at the next tick. A device whose points are all such meters is read only as often as their windows close (every minute for meters sent once a minute and once in 15 minutes), and the status page and `status` show that interval. Points sent on every read, on change or as an aggregate are read on every tick.

**Several devices behind one Modbus gateway** (RS-485 meters behind an RTU-to-TCP converter, say) are configured as one device each, with the gateway's `host` and `port` and each meter's own `unitId`. Devices with the same `host` and `port` share one TCP connection, since many gateways accept only one or two, and their requests take turns, as the serial bus needs anyway. The largest `requestGapMs` among them applies to all of them. A meter that stops answering does not cost the others the connection: the gateway reconnects only when none of them answers. Each request to it holds the line until it times out (2 s). So once it left three requests in a row unanswered (a read is sent again twice), and while others answer, it is asked once at a time, in turn with the others that are off, and the line then belongs to the ones that answer for four times as long: one meter that is off is asked about every 10 seconds, six of them about once a minute each. A command to it does not wait. When the gateway itself says that a meter does not answer (exceptions 0A and 0B) to the first request of a read, the rest of that read is not asked.

## BACnet/IP devices

`"protocol": "bacnet-ip"`.

| Key              | Type              | Default    | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------- | ----------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protocol`       | `bacnet-ip`       | required   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `id`             | slug              | required   | Third topic level.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `deviceInstance` | 0–4194302         | required   | The device object's instance.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `address`        | `ip` or `ip:port` | none       | Fixed address. Without it the device is found by broadcasting Who-Is. Required when any point is writable, so a spoofed I-Am cannot redirect writes. The device there must be `deviceInstance`: the gateway asks it which device it is before reading it, and again every hour, and another device at the address fails with a `configuration` error (`the device at 10.0.0.5:47808 is device 2001, not device 2002`) instead of being read. Without `address`, a device that several hosts answer for is not read either (`2 hosts answer as device 1001: …`), unless one of them is the host it was read at before. |
| `network`        | 1–65534           | none       | For a device behind a BACnet router (an MS/TP controller, a device on another BACnet network): the number of its network. `address` is then the router's, and `mac` is required.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `mac`            | string            | none       | The device's MAC address on `network`: one byte in decimal for an MS/TP station (`12`), two to seven bytes in hex with colons (`00:1a:2b:3c:4d:5e`), or `ip:port` for a device on another BACnet/IP network.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `cov`            | boolean           | `true`     | Subscribe to change-of-value notifications for present values where the device supports them, and poll only what they do not cover. See below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `pollIntervalMs` | 100–86400000      | 5000       |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `cycleTimeoutMs` | 1000–86400000     | see above  |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `publish`        | object            | every read |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `semantics`      | object            | none       | What the device is when it is one piece of equipment (a heat pump, a meter): [semantics](#semantics), on each point's `$meta` as `equip`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `equipment`      | array             | none       | The pieces of [equipment](#equipment) the device runs, when it runs several; then every point names one in `equip`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `points`         | array             | required   | [BACnet points](#bacnet-points).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

**Change of value.** With `cov` on, every point that reads `present-value` is subscribed to, unless it publishes on a timer (`sample` with an `intervalMs`, or `aggregate`): its values come when the device notifies a change, not on the poll. A point that keeps changing faster than once a second has its first ten changes sent as they come, then the newest once a second. A point sent once a minute is read on every tick instead, so its minute holds a read every `pollIntervalMs` whatever the device notifies: change of value is for events (on and off, alarms, modes), not for measurements. `pollIntervalMs` is the fallback, for points on other properties and for objects whose device refuses the subscription or stops notifying. So a COV point can arrive more often than `pollIntervalMs` (a device that notifies every second sends a value every second) or less often (a value that holds still sends nothing until it changes or the subscription is renewed, at half of `bacnet.covLifetimeSeconds`). How much change a notification takes is the device's own `COV_Increment` property on analog objects (any change of state on binary and multi-state ones); the gateway does not set it, and `bacnet.covLifetimeSeconds` only sets how long a subscription lasts, not how often it notifies. To send fewer messages, use `publish` `change` with a `deadband`, or `sample` with an `intervalMs` (the latest value once per interval), or set `cov` to `false` to poll every point. `ot-gateway check` and `import` say which points are asked for by COV (`covPoints` with `--json`), the status page shows it as each point's "Read" and marks its value "COV" rather than stale while it does not change, and its retained `$meta` has `"cov": true`. Whether the device actually notifies shows only once the gateway runs.

`node apps/gateway/src/main.ts --discover ot-gateway.json` finds the devices on the network and prints their entries, read-only. An entry's `address` is where the device's answer came from: before any point of the device becomes writable, confirm it against a source you trust (commissioning sheet, device display, DHCP reservation). When more than one address answers for the same instance (two devices may share the instance, or one device answers on several addresses), `--discover` names them all on stderr and drafts that device without `address` or points: take its address from that source, using the list only to see which hosts to check. One device on several networks of the discovering machine (a cable and Wi-Fi) is one device: when every address is on another network, none behind a router, and the device object answers at each with the same name, vendor and model, discover keeps the address on the network listed first (wired before Wi-Fi where the interface names say so; macOS names both `en`). Each network is asked from its own address, so a device on a cable answers on the cable. A device already in the config with an `address` is read at that address, and its entry in the draft, under its config id, holds only the objects it has no point for yet, to merge into its `points`.

### Devices on other subnets and behind routers

**Behind a BACnet router.** MS/TP controllers and devices on another BACnet network are reached through a router on the gateway's IP network. Such a device has three parts to its address: the router's IP address (`address`), the number of the network behind it (`network`) and the device's MAC address there (`mac`). `discover` finds routed devices with its Who-Is to every network and writes all three; from a device list, take the network number and the MS/TP station address (MAC) from the router's or the controller's settings.

```json
{
  "protocol": "bacnet-ip",
  "id": "vav-3-12",
  "deviceInstance": 301012,
  "address": "192.168.1.40",
  "network": 2001,
  "mac": "12",
  "points": [{ "id": "room-temperature", "name": "Room temperature", "objectType": "analog-input", "instance": 1 }]
}
```

The two only go into the config together, so `config set` takes them in one edit, and taking one out takes out the other:

```bash
ot-gateway config set devices.vav-3-12.network 2001 --with=devices.vav-3-12.mac=12
ot-gateway config unset devices.vav-3-12.network    # reached directly again
```

With the three set, reads, change of value and writes go through the router, and the device is asked which device it is like any other at a fixed address, so its points may be writable. Without `network` and `mac`, a routed device is still found by broadcast and read, but takes no commands.

The gateway has at most four requests under way at once to each network behind a router, fewer when the answers take long, and the others wait their turn, because a serial trunk passes one message at a time. Devices that do not answer are asked one at a time beside them, and a command does not wait. When devices go off, the others wait once while those are asked with all their resends: about 2 seconds for each that is off, more on a slow network. With more devices than the trunk can answer in one `pollIntervalMs`, each is read less often: raise the interval.

**On another IP subnet.** A BACnet broadcast stops at an IP router. Three ways around it, the first that fits:

- Give each device its `address`. Requests to a fixed address need no broadcast, and nothing else has to be set up.
- When the gateway's subnet has a BBMD, set `bacnet.bbmdAddress` to it, so the broadcasts it forwards (I-Am, change-of-value notifications) are believed.
- When it has none, set `bacnet.bbmdAddress` to a BBMD on the devices' subnet and `bacnet.foreignDevice` to `true`. The gateway registers there as a foreign device and renews the registration; its Who-Is then reaches every subnet that BBMD serves. `ot-gateway discover --bbmd <ip>` does the same for one discovery without a config. The log says `registered with the BBMD as a foreign device`, or why not: a BBMD that refuses takes no foreign devices or has its table full (its settings), one that does not answer is not a BBMD or not reachable on UDP 47808.

```json
"bacnet": { "bbmdAddress": "10.20.0.5", "foreignDevice": true }
```

## BACnet/SC devices

`"protocol": "bacnet-sc"`: a device reached through the hub of [bacnet.sc](#bacnetsc), by its VMAC. Above the data link it is a [BACnet/IP device](#bacnetip-devices): the same points, change of value and commands.

| Key              | Type                | Default    | Meaning                                                                                                                                                                                                                                                                                          |
| ---------------- | ------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `protocol`       | `bacnet-sc`         | required   |                                                                                                                                                                                                                                                                                                  |
| `id`             | slug                | required   | Third topic level.                                                                                                                                                                                                                                                                               |
| `deviceInstance` | 0–4194302           | required   | The device object's instance.                                                                                                                                                                                                                                                                    |
| `vmac`           | `xx:xx:xx:xx:xx:xx` | none       | The device's VMAC on the hub, when it keeps a fixed one. Without it the device is found by Who-Is through the hub. Required when any point is writable: an I-Am through the hub may come from behind a BACnet router on it, from a network without certificates, and would then take the writes. |
| `cov`            | boolean             | `true`     | As for a BACnet/IP device.                                                                                                                                                                                                                                                                       |
| `pollIntervalMs` | 100–86400000        | 5000       |                                                                                                                                                                                                                                                                                                  |
| `cycleTimeoutMs` | 1000–86400000       | see above  |                                                                                                                                                                                                                                                                                                  |
| `publish`        | object              | every read |                                                                                                                                                                                                                                                                                                  |
| `semantics`      | object              | none       | What the device is when it is one piece of equipment (a heat pump, a meter): [semantics](#semantics), on each point's `$meta` as `equip`.                                                                                                                                                        |
| `equipment`      | array               | none       | The pieces of [equipment](#equipment) the device runs, when it runs several; then every point names one in `equip`.                                                                                                                                                                              |
| `points`         | array               | required   | [BACnet points](#bacnet-points).                                                                                                                                                                                                                                                                 |

`bacnet.requestTimeoutMs`, `bacnet.retries` and `bacnet.covLifetimeSeconds` apply on BACnet/SC as on BACnet/IP. `ot-gateway read`, `doctor`, `discover sc` and the status page's device test each join the hub as a node of their own (a UUID and a VMAC of their own), so a running gateway keeps its connection. `doctor` checks the certificate (trusted by the CA, valid now, a warning 30 days before it runs out) and whether the hub takes the gateway, then finds each device through it. `discover sc` sends Who-Is through the hub and drafts `bacnet-sc` devices without a `vmac`, found by Who-Is through the hub wherever they are, since a device may take a new VMAC when it restarts (`--save all|<ids>` saves them). It names the VMAC each answered from: set it as `vmac` for a device that keeps a fixed one, which a writable point needs. A device whose instance answers from two VMACs, or that cannot be read, is left out and named (`leftOut` in `--json`). In a points list, a row with `device_instance` and `vmac` is BACnet/SC.

## Simulated devices

`"protocol": "simulator"`: waveforms, for demos and tests.

| Key              | Type          | Default    | Meaning                                                                                                                                   |
| ---------------- | ------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `protocol`       | `simulator`   | required   |                                                                                                                                           |
| `id`             | slug          | required   |                                                                                                                                           |
| `pollIntervalMs` | 100–86400000  | 5000       |                                                                                                                                           |
| `cycleTimeoutMs` | 1000–86400000 | see above  |                                                                                                                                           |
| `publish`        | object        | every read |                                                                                                                                           |
| `semantics`      | object        | none       | What the device is when it is one piece of equipment (a heat pump, a meter): [semantics](#semantics), on each point's `$meta` as `equip`. |
| `equipment`      | array         | none       | The pieces of [equipment](#equipment) the device runs, when it runs several; then every point names one in `equip`.                       |
| `points`         | array         | required   | [Simulated points](#simulated-points).                                                                                                    |

## Points

Every point, whatever its protocol, has these keys.

| Key           | Type        | Default  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------- | ----------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | slug        | required | Fourth topic level.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `name`        | string      | required | What the site calls the point, published on the retained `…/$meta` topic: its own key (an AKS code, a BACnet object name) or plain words. Never parsed; the `id` is what topics use.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `description` | string      | none     | What the point is, in a sentence, for people (`Duct sensor after the heating coil`); published on `$meta` when set. A points list's `description` column, an EDE file's description and `discover` (a BACnet object's Description) fill it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `unit`        | string      | none     | A QUDT unit, `unit:DEG_C`, `unit:KiloW`, `unit:KiloW-HR`, `unit:PERCENT`; published with each value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `writable`    | boolean     | `false`  | Takes commands on `…/$set`; `ot-gateway points allow-commands` sets it. See [How a command is written](security.md#how-a-command-is-written).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `limits`      | object      | none     | `{ "min", "max" }` in engineering units, `min` ≤ `max`; required on every writable numeric point.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `deadband`    | ≥ 0         | none     | Short for `"publish": { "mode": "change", "deadband": … }`. Not together with `publish`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `publish`     | object      | device's | This point's [publish](#publish) mode, instead of its device's.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `scaling`     | object      | none     | `{ "factor", "offset" }`: `value = raw × factor + offset`. `factor` defaults to 1 and cannot be 0, `offset` to 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `semantics`   | object      | none     | What the point is, `{ "brick": "Supply_Air_Temperature_Sensor", "haystack": ["discharge", "air", "temp", "sensor"] }`, published on `$meta`: [semantics](#semantics).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `equip`       | slug        | none     | The id of the piece of its device's [equipment](#equipment) the point belongs to: required on every point of a device with an `equipment` list, not allowed without one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `alarmWhen`   | `on`, `off` | none     | The point is an alarm, active when its value is `on` (true, or a number other than 0: a trip flag) or `off` (false, or 0: a normally-closed contact that opens on a fault). Published on `$meta`; it wins over what `semantics` say. Without it, a point whose Brick class is `Alarm` or ends in `_Alarm` or whose Haystack tags have `alarm` is an alarm active when on. The gateway and the status page use the same rule: an alarm point's changes are alarm events and count in `/api/status` (`alarms`, `alarmsActive` in `ot-gateway status --json`), and the status page shows an active one in red and counts it on its Alarms badge; while its device does not answer or is late, the badge's dialog lists it as last known active. A points list's `alarm` column sets it; EDE files and `discover` leave it empty, so mark alarm points by hand. |

A point has three names, each with one job. The `id` is the gateway's: a slug, stable, the last level of the topic. The `name` is the site's: what the people there call the point, their own key (an AKS code such as `=B01+L02-AHU01-B11`, or a BACnet object name such as `AHU01_SAT`) or plain words on a site without one; the gateway never parses it and does not need it unique. The `description` is optional free text saying what the point is. A points list is the mapping from a site's keys to points: write the key in the `point` column and import makes the id from it (`=B01+L02-AHU01-B11` → `b01-l02-ahu01-b11`) and keeps the key as the name, or write an id in `point` and the key in `name`; the `description` column fills the description. The status page shows the name with the description under it, and the id in a column of its own.

A site often hands over its mapping as a file of its own: each point's BACnet object name, its key and a description, but not the device or the object's type and instance, which the gateway reads by. `ot-gateway discover --points-list found.csv` lists every object of the devices on the network; `ot-gateway points match found.csv mapping.csv > points.csv` keeps the objects the mapping names, by object name (without case or surrounding spaces), with the key as the point and the mapping's description, and names on stderr the mapping's object names it did not find (with the unmapped object it most likely is: the one with the same description, else one spelled nearly alike, each offered once) and the objects it left out. It finds the mapping's columns by their header, in German or English (`Objektname`, `BACnet-Name`, `object name`; `AKS`, `Anlagenkennzeichen`, `key`; `Beschreibung`, `Klartext`, `description`; `Einheit`, `unit`; `Anlage`, `equipment` for the `equip` column), on any of its first ten rows, with any separator; save an Excel file as CSV first. An object name two devices have is left out, for the person to add by hand. `import` then tags the points from their keys and descriptions.

## Modbus points

| Key         | Type                                                                                  | Default  | Meaning                                                                                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `table`     | `holding`, `input`, `coil`, `discrete`                                                | required | FC 03, 04, 01 and 02. Only `holding` and `coil` can be written.                                                                                                                             |
| `address`   | 0–65535                                                                               | required | 0-based. Datasheets often count from 1 or write 40001 for holding address 0. A value of several registers must end by 65535.                                                                |
| `dataType`  | `int16`, `uint16`, `int32`, `uint32`, `float32`, `int64`, `uint64`, `float64`, `bool` | required | 32-bit types take two registers, 64-bit ones four. A 64-bit integer beyond ±2^53 is not published (see below).                                                                              |
| `byteOrder` | `ABCD`, `CDAB`, `BADC`, `DCBA`                                                        | `ABCD`   | How a value's bytes are spread over its registers: high word first, low word first (common on meters), bytes swapped in each register, little-endian. See troubleshooting.                  |
| `bit`       | 0–15                                                                                  | none     | One bit of a holding or input register (0 is the least significant), published as `true` or `false`: a status word's flags as separate points. Needs `dataType: "bool"`; cannot be written. |

A 64-bit integer (`int64`, `uint64`) is published exactly up to ±(2^53 - 1), 9,007,199,254,740,991: as far as a JSON number, and so every consumer, holds whole numbers. A value beyond that is not published, since its last digits would be wrong with nothing to show it. It costs only that point, and an aggregated point's window ends as it does on a failed read, so no later window reports the last good value as if it held. `ot-gateway read` says so for the point with the value the registers read as, and the log names it once (`64-bit value is beyond what a number holds exactly`, with the value) and once more when it reads a value that fits, and `ot_gateway_point_read_failures{reason="not_exact"}` counts it. No meter counts that far in its own unit, so such a value is a "not available" marker (every bit set), a serial number or a bit mask read as a counter, or a wrong `byteOrder`: `ot-gateway probe` shows what the registers read as in each. A point that published such a value before publishes none now, so `ot-gateway up` and `upgrade`, which wait for every point to have a value, report it as missing until its `dataType` or `byteOrder` is right or the point is removed.

## BACnet points

| Key          | Type           | Default         | Meaning                                                                                                      |
| ------------ | -------------- | --------------- | ------------------------------------------------------------------------------------------------------------ |
| `objectType` | name or number | required        | `analog-input`, `binary-output`, `multi-state-value`, `integer-value`, …, or a number for proprietary types. |
| `instance`   | 0–4194302      | required        |                                                                                                              |
| `property`   | name or number | `present-value` | The property read (and written).                                                                             |
| `priority`   | 1–16, not 6    | 8               | The priority-array slot writes use (8 is manual operator); `null` as a command relinquishes it.              |

A number is written as the object holds it: an `integer-value` and a `positive-integer-value` take whole numbers of 32 bits, after `scaling` is taken out, and a command with a fraction fails (`configuration`) without reaching the device. A whole number beyond ±(2^53 - 1) that a 64-bit counter reads is not published, as on [Modbus](#modbus-points), so `up` and `upgrade` report such a point as missing a value.

A binary object's present value is published as `true` or `false`; a multi-state one as its state number (from 1), with the state's name as the device gives it in the message's `text` (`{"value": 2, "text": "Auto"}`). A property that holds a character string (a `characterstring-value` object's present value, any object's `object-name` or `description`) is published as text. Text is not scaled and cannot be aggregated or written: give such a point publish mode `change`, so it is sent when it changes.

**Quality.** An object's status flags are read with its present value, in the same request, and come with every change-of-value notification. A value whose object is in fault, overridden or out of service says so in the message's `quality` (`["fault"]`, [the MQTT contract](mqtt-contract.md#quality-and-text)); most values have none, and their messages are as before. An object without status flags is read without them and not asked again for an hour. A device that refuses a request because it names them, or does not answer it, is read without them from then on (one warning in the log), and its objects' flags are read one at a time. So are those of a device read point by point (no ReadPropertyMultiple): each object's flags once a minute, not on every read, and with many objects a quarter of those waiting per cycle. An object the device does not answer for is left alone for ten minutes. Flags that could not be read again for six polling cycles and five minutes are not published any more, since nothing says whether they still hold. Reading the flags makes a request's answer a little larger, so a request holds about a quarter fewer points than before (50 instead of 66 on a device with 1476-byte APDUs).

## Simulated points

| Key             | Type                                | Default  | Meaning                                                                                                                                        |
| --------------- | ----------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `waveform`      | `sine`, `ramp`, `daily`, `constant` | required | `daily`: a counter of the day so far ("energy today"), from `min` at local midnight to `max` at the next one; it never goes back within a day. |
| `min`           | number                              | required |                                                                                                                                                |
| `max`           | number                              | required |                                                                                                                                                |
| `periodSeconds` | number                              | 60       | One cycle of the waveform (not `daily`).                                                                                                       |

## publish

How a point's values go out. Reading (`pollIntervalMs`) and sending are separate: a device read every 5 s can send each read, the latest value once a minute, or a 15-minute average. Set it on a device for all its points, or on a point.

| Key            | Type                            | Default               | Meaning                                                                                                                       |
| -------------- | ------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `mode`         | `sample`, `aggregate`, `change` | `sample`              | `sample`: the value as read. `aggregate`: a summary of each window. `change`: only when it changes.                           |
| `intervalMs`   | 1000–86400000, divides a day    | every read (`sample`) | `sample`: send the latest value once per interval. `aggregate`: the window, required. At least the device's `pollIntervalMs`. |
| `deadband`     | ≥ 0                             | any change            | `change` only: minimum change, after scaling, before a value is sent again.                                                   |
| `maxSilenceMs` | 1000–86400000                   | none                  | `change` only: send the value again after this long without a change, so a consumer can tell a quiet point from a gone one.   |

With BACnet change of value (`cov`, on by default), every notification is a read: in `sample` mode without `intervalMs` each one is sent, as often as the device notifies, and the polling cycle does not send the point again. `change` with a `deadband` limits the rate. A point with `sample` and an `intervalMs`, or `aggregate`, is not subscribed to: it is read every `pollIntervalMs` on the clock and sent once per interval.

`discover` (and the status page's Discover) drafts every point this way: binary and multi-state objects (on and off, alarms, modes) and analog values (setpoints) `change`, by change of value; analog inputs (temperatures, power, flow) `aggregate` once a minute; counters (energy in Wh, kWh, MWh, J, BTU, therms, volume in m³, litres, gallons, ft³, run hours) and analog outputs (valve and damper positions) `sample` once a minute, their value at the minute; the device read every 10 s (`pollIntervalMs` 10000). New points of a device already in the config are sent as its other points when it has a `publish` of its own or is read less often than once a minute.

Windows line up with the clock in UTC: a 15-minute window (`900000`) closes at :00, :15, :30 and :45 on every gateway, so its values line up with meter intervals and with each other. That is why `intervalMs` must divide a day (60000, 300000, 900000, 3600000, …).

A read on the tick a window closes on belongs to that window: with reads every 5 s and `sample` once a minute, the value sent for 10:01 is the one read at 10:01:00, a meter reading on the full minute, not the one from 10:00:55. The window waits for that read, at most the device's `cycleTimeoutMs`. In an aggregate, that read is the window's `last` and counts in its `min`, `max` and `count`; it holds into the next window for the average.

For a meter, publish the counter (kWh) with `sample` and the power (kW) with `aggregate`, both read every few seconds:

```json
{
  "protocol": "modbus-tcp",
  "id": "energy-meter-1",
  "host": "192.168.1.30",
  "pollIntervalMs": 5000,
  "points": [
    {
      "id": "energy",
      "name": "Energy",
      "unit": "unit:KiloW-HR",
      "table": "input",
      "address": 0,
      "dataType": "uint32",
      "publish": { "mode": "sample", "intervalMs": 60000 }
    },
    {
      "id": "active-power",
      "name": "Active power",
      "unit": "unit:KiloW",
      "table": "holding",
      "address": 100,
      "dataType": "float32",
      "publish": { "mode": "aggregate", "intervalMs": 60000 }
    }
  ]
}
```

The counter goes out once a minute as the meter reading at the full minute, the power as that minute's average, minimum and maximum.

An aggregate message replaces the plain `{ value, unit, ts }`:

```json
{
  "value": 21.4,
  "min": 20.9,
  "max": 22.1,
  "avg": 21.4,
  "last": 21.7,
  "count": 180,
  "from": 1762344000000,
  "to": 1762344900000,
  "ts": 1762344900000,
  "unit": "unit:DEG_C"
}
```

- `avg` is time-weighted: each value counts for as long as it held, so irregular reads (BACnet change-of-value pushes, a retry) do not skew it. `value` is the average, so a consumer that reads only `value` gets a sensible number. An average can have more digits than the values it averages (8 / 3.5 is `2.28571428571429`); it is rounded to 15 significant digits, which drops binary noise but not those. `min`, `max` and `last` are values as read.
- A boolean has `avg` as the share of the window it was true (0 to 1), `value` and `last` as its last state, and no `min` or `max`.
- `count` is the number of reads. A window with no read is sent with `count: 0` when the value held through it (a change-of-value point that stayed put) and the device answers; while the device does not, nothing is sent, and the outage does not count towards the next average.
- The first window after a start is `"partial": true`, with `from` at the first read.

**What it costs.** Every read is the most traffic: points × 3600 / interval in seconds is the messages per hour (for a BACnet point with change of value, use how often the device notifies instead of the interval), and the [buffer](#buffer) holds `maxRows` of them through a broker outage. 200 points read every 5 s fill a million rows in about 7 hours; as 15-minute aggregates, in about 7 weeks.

## limits

| Key   | Type   | Default  | Meaning                         |
| ----- | ------ | -------- | ------------------------------- |
| `min` | number | required | Lowest value a command may set. |
| `max` | number | required | Highest, at least `min`.        |

## scaling

| Key      | Type       | Default | Meaning                         |
| -------- | ---------- | ------- | ------------------------------- |
| `factor` | number ≠ 0 | 1       | `value = raw × factor + offset` |
| `offset` | number     | 0       |                                 |

A float32 `raw` (a Modbus `float32`, a BACnet REAL) is first the shortest decimal that is the same 32-bit float: a register holding 6.73 reads as `6.73`, not `6.730000019073486`. A scaled value is then rounded to 15 significant digits, which drops the binary noise of the arithmetic (`3 × 0.1` is `0.3`) and nothing a device measured; whole numbers keep every digit.

## semantics

| Key        | Type            | Default | Meaning                                              |
| ---------- | --------------- | ------- | ---------------------------------------------------- |
| `brick`    | string          | none    | A Brick class, e.g. `Supply_Air_Temperature_Sensor`. |
| `haystack` | array of string | none    | Haystack marker tags.                                |

A point's semantics say what the point is; a device's or a piece of equipment's say what the equipment is (`{ "brick": "AHU", "haystack": ["ahu", "equip"] }`). They are never defaults for the points' own classes: a point is a `Supply_Air_Temperature_Sensor`, its equipment an `AHU`. What a point takes from its equipment is only which one it belongs to (`equip` on `$meta`).

`ot-gateway check` and `doctor` warn (they do not fail) on a `brick` that is not a class of Brick 1.5.0 and a `haystack` tag that is not in the Project Haystack 4.0.0 defs, with the class or tag most likely meant (`unknown-brick-class`, `deprecated-brick-class`, `unknown-haystack-tag`), and on semantics that contradict themselves (`semantics-disagree`): an equipment class on a point or a point class on equipment, a Brick location (where a point is belongs to the building model upstream), two of Haystack's `sensor`, `sp` and `cmd` on one point, or a Brick `*_Sensor`, `*_Setpoint` or `*_Command` beside another of them in Haystack. A wrong tag on `$meta` is worse than none: consumers trust it. `check --json` lists them under `semantics` with every path and the `config set` that fixes each (`fixes`). The vocabularies are class and tag names only, written by `scripts/vocabulary.sh` from the pinned upstream files.

Points get semantics when they come in: `import`, `init --points`, `discover --save` and `points from-ede` give each point without them a Brick class and Haystack tags read from its name (German and English words and the usual abbreviations: `Zuluft`, `Vorlauf`, `SAT`, `Sollwert`), its unit and its BACnet object type or Modbus table, and leave a point untagged when those say too little (`Temperature` alone, a `binary-value` named `Heating`) or disagree (a `°C` point named `Druck`). They never tag an alarm (whether it is active when on or off is the `alarm` column's), a counter of a state (`Betriebsstunden`), an operating mode (a multi-state object, `Betriebsart`) or a temperature difference (`Spreizung`, a unit of K). A heat pump plant's words are among those they read: supply and return (`Vorlauf`, `Rücklauf`, `VL`, `RL`), floor heating (`FBH`), a buffer tank (`Pufferspeicher`), domestic hot water (`Warmwasser`, `TWW`), entering and leaving (`Eintritt`, `Austritt`), compressor (`Verdichter`), electric and thermal power (`Leistungsaufnahme`, `Heizleistung`, `Wärmemenge`). A points list's own `brick` and `haystack` columns win, `-` in either keeps a point untagged (`semantics: {}`, which nothing tags later), and `ot-gateway points export` writes them back. For a config that is already there, `ot-gateway points tag --dry-run` shows what it would tag, each with the words it went by, and `ot-gateway points tag` writes it (the previous file kept as `ot-gateway.json.bak`); a wrong one is fixed with `config set devices.<device>.points.<point>.semantics.brick <class>`. `ot-gateway points vocabulary <words>` lists the Brick classes whose name holds every word and the Haystack tags that hold one, from the same vocabularies `check` judges by, to tag by hand with names that exist. What is set stays: `points tag` passes over a point with semantics, and `import --replace` keeps the semantics the config has for a point, an equipment or the device when the list gives none (a point only while its unit, object type, table and data type are as they were; a device only while the list gives it no equipment).

A point whose `brick` is `Alarm` or ends in `_Alarm` (`Smoke_Detection_Alarm`; not a setting such as `Alarm_Delay_Parameter`) or whose `haystack` has `alarm` is an alarm point, active when on, unless its `alarmWhen` says otherwise.

## Equipment

A device is the connection the gateway reads: a BACnet or Modbus controller, the address in every topic, what is buffered, has a health status and takes commands. It is not always the machine. One controller often runs several pieces of equipment (two air handlers on one DDC); `equipment` says which point belongs to which, without changing a topic:

```json
{
  "protocol": "bacnet-ip",
  "id": "ahu-controller",
  "deviceInstance": 1001,
  "equipment": [
    { "id": "ahu-1", "name": "AHU 1", "semantics": { "brick": "AHU", "haystack": ["ahu", "equip"] } },
    { "id": "ahu-2", "name": "AHU 2", "semantics": { "brick": "AHU", "haystack": ["ahu", "equip"] } }
  ],
  "points": [
    { "id": "ahu1-sat", "name": "AHU 1 supply air", "objectType": "analog-input", "instance": 1, "equip": "ahu-1" },
    { "id": "ahu2-sat", "name": "AHU 2 supply air", "objectType": "analog-input", "instance": 2, "equip": "ahu-2" }
  ]
}
```

| Key         | Type   | Default  | Meaning                                                 |
| ----------- | ------ | -------- | ------------------------------------------------------- |
| `id`        | slug   | required | Unique within the device; what a point's `equip` names. |
| `name`      | string | required | For people, on `$meta` and the status page.             |
| `semantics` | object | none     | What the equipment is: [semantics](#semantics).         |

With an `equipment` list, every point names one in `equip` (the check names each that does not, or names one the list does not have). A device without one is itself the equipment, and its own `semantics` say what it is (a heat pump, a meter). Each point's retained `$meta` carries `equip: { id, name, semantics? }`: the piece it names, or the device (its id as the name). Equipment is no topic level, on purpose: grouping is a judgement people and agents revise, and regrouping changes `$meta` only, never a topic, a dashboard or a retained value. Spaces, zones and what feeds or meters what stay with the building model upstream.

A points list carries equipment in its `equip`, `equip_name`, `equip_brick` and `equip_haystack` columns (`ot-gateway points schema`). `discover` and EDE translation propose equipment from object-name prefixes (`AHU1.SAT`, `AHU1.RAT`: `ahu-1`) and show it, never apply it: `points from-ede --equipment` writes it as the list's `equip` column for you to read before `import`. The status page's points view shows each point's equipment in its Equipment column, beside the device it is read through, and filters by either.
