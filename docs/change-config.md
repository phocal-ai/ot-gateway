# Change the config

How to change a running gateway's config: by hand, key by key with `ot-gateway config`, and its secrets. [The status page](status-page.md) changes it in the browser, and [Configuration](configuration.md) lists every key.

## Edit and check

Edit, check, restart. A config that fails the check leaves the running gateway alone. Under systemd:

```bash
sudoedit /etc/ot-gateway/gateway.json
```

```bash
cd /opt/ot-gateway && sudo -u ot-gateway node apps/gateway/src/main.ts --check /etc/ot-gateway/gateway.json
```

```bash
sudo systemctl restart ot-gateway
```

With Docker Compose, edit `ot-gateway.json` next to `compose.yaml`, check it and recreate the container, from that folder:

```bash
docker compose run --rm gateway --check /etc/ot-gateway/ot-gateway.json
```

```bash
docker compose up -d --force-recreate
```

`ot-gateway restart` in the folder does both, and waits until every point has a value again.

Under systemd, you can also run `install.sh` again with the new file: it checks it before replacing the old one. To find BACnet devices for the config, stop the gateway first (both need UDP 47808), then run `node apps/gateway/src/main.ts discover /etc/ot-gateway/gateway.json`.

The file does not have to be edited by hand. `ot-gateway config` changes it key by key, for a person in a terminal and for an AI agent alike:

```bash
ot-gateway config get devices.heat-pump-1.pollIntervalMs          # what the file says, or the default it runs with
ot-gateway config set devices.heat-pump-1.pollIntervalMs 10000    # a key by its path, devices and points by their id
ot-gateway config set mqtt.url mqtts://broker.example:8883 --dry-run   # only check it and say what it would change
ot-gateway config set devices.heat-pump-1.points.flow.scaling '{"factor": 0.1}'   # a value is JSON when it reads as JSON, text otherwise
ot-gateway config unset devices.heat-pump-1.pollIntervalMs        # take a key out: its default applies again
ot-gateway config remove heat-pump-1/return-temp                  # a point, or a whole device (config remove heat-pump-1)
ot-gateway config undo                                          # the previous file back; again, and the change is back
```

Every change passes the same check as `ot-gateway check` before the file is written, so a mistake changes nothing and is listed with its path (`issues` with `--json`). The previous file is kept as `ot-gateway.json.bak`, which `config undo` swaps back in. The result names what changed (`changes`) and the commands to run next (`next`): `diff`, then `restart`. A value that starts with `-` goes in a flag (`--value=-40`), and `--config` names another file. Two keys the config only takes together go in one edit with `--with=<key>=<value>` (a BACnet device's `network` and `mac`). A new device or point comes from `import` or `discover`, not from `config set`. And `config set` never makes a point writable or changes the limits of one: `ot-gateway points allow-commands` does that, one point at a time, on purpose ([Commands](security.md#how-a-command-is-written)); it refuses with `writes-not-here` and says so. The same goes for moving a point that takes commands (another id, register, object, scaling, or its device at another address): make it read-only first with `points read-only`, change it, and allow commands again. Nor does `config set`, or a save in the status page, move the folder the page is served from (`status.webRoot`) or put the buffer or history database outside the gateway's data folder: they refuse with `path-not-here`, and a person makes that change by editing ot-gateway.json by hand. On the status page, a path the gateway has run with since it last started may come back, so Undo after turning the history off brings back a hand-set history path until the gateway restarts; after that, go back by hand.

Before the restart, `ot-gateway diff` shows what the edited file changes on the broker against the gateway running now (its status page): topics that are new, go silent or move (a point or device renamed, found by its register or object; the site or building changed), points that take commands now or no longer do, whose retained `$meta` changes, which topics keep their name but read another register or scaling, and which settings change, by name. A point that leaves keeps its retained `$meta` on the broker when its device leaves too, or when the site, building or gateway id changes, as the gateway clears only its own devices' ghosts: `diff` lists each one with the `ot-gateway publish <topic> --retain` that clears it after the change. When the broker's address changes, everything the gateway retained stays on the old broker: `diff` lists it all, and the clear commands need the config from before. `--against ot-gateway.json.bak` compares with the file before the last save or import instead, without a running gateway (and names it in those commands); `--url` asks a running gateway the edited file no longer points at. `--json` gives `added`, `removed`, `moved`, `writable`, `meta`, `values`, `settings`, `brokerChanged` and `stale`.

To keep a points list in step with a config changed here or on the status page, `ot-gateway points export > points.csv` writes the config's devices back as one (`--format json` for the JSON form). `import` reads it back into the same devices. What a list has no column for stays in the config only, and `export` names it on stderr: writable points and their limits, semantics, device settings such as `requestGapMs`. A point it would describe wrongly (a bit of a register, a BACnet property other than the present value) and simulated devices are left out.

For people rather than for import, `--columns all` writes the same points with every column, defaults too, and after them `protocol`, `writable`, `min`, `max`, `priority` (a writable BACnet point's) and the point's MQTT `topic`; import ignores those, so the file still imports. `--columns common` lists every point of every protocol with only what they share: name, protocol, unit, writable, limits, topic and how it publishes, including the points an import list leaves out (a register's bit, another BACnet property). `--protocol bacnet` or `--protocol modbus` keeps one protocol's devices, and `--output ~/Downloads/bacnet-points.csv` writes the file (`~` is the home folder; the folder must exist, and a file that is there is kept unless `--force`). The Docker wrapper sees only the current folder, so there `--output` takes a file in it, to move afterwards. The MCP tool `points_export` takes the same as `protocol`, `columns`, `output` and `force`.

In every CSV the CLI writes, a field a spreadsheet would read as a formula (starting with `=`, `+`, `-` or `@`, a plain number aside) gets a leading `'`, as names from a device or the broker may be chosen to run in a spreadsheet; `import` takes it off again, and `--format json` keeps the text as it is (an IEC 81346 designation such as `=H01+UV1` shows the `'` in a spreadsheet). `--output` writes only a `.csv` or `.json` file, and refuses a path with a hidden part (`~/.bashrc`, `~/.ssh/…`) as `output-not-a-list`.

Three more lists come out the same way, CSV by default (`--format json`, `--output`, `--force` as above), none with a value in it:

- `ot-gateway devices export` lists the config's devices, one row each: `device`, `protocol`, where it is (`host`, `port`, `unit_id`, or `device_instance`, `address`, `network` and `mac` behind a BACnet router, `vmac` on BACnet/SC, `cov`), `interval_s`, the `publish` modes its points go out with (one, or each as `aggregate/change` where points set their own), how many `points` it has and how many are `writable`, and the `topics` its values arrive on.
- `ot-gateway topics export` is the config's topic map, for whoever connects to the broker: one row per MQTT topic the gateway publishes or listens on, its health topic and each point's value and `$meta` topic, and a writable point's `$set` and `$set/result` (a command to a read-only point gets a rejection on its `$set/result` too). Each row has the `message` of the [MQTT contract](mqtt-contract.md) it carries (`value`, `meta`, `health`, `command`, `command-result`), its `direction`, `retained` and `qos`, and for a point's topics its `device`, `point`, `name`, `unit`, whether the `value` is a `number` or a `boolean` (empty for a BACnet property other than the present value, typed by the device), `writable`, and how it publishes (`sample`, `aggregate`, `change`). `ot-gateway contract` has the payloads.
- `ot-gateway gateways export` lists every gateway the broker keeps health of ([See your whole fleet](fleet.md)), one row each: `gateway` (v1/site/building/id), `status`, `reason`, `contract`, `since` and `heartbeat` (ISO 8601, UTC), its `devices` and how many are `ok`, `failing` and `starting`, and its `health_topic`. It takes the `gateways` flags (`--broker`, `--username`, `--wait`).

The MCP tools `devices_export`, `topics_export` and `gateways_export` take `format`, `output` and `force` too.

A change by hand is read when the gateway starts: the gateway does not watch the file. The status page's editor is the way to change settings without a restart.

### Secrets

The broker password, the status page's password and its edit token are not in `ot-gateway.json`: they are lines of `ot-gateway.env` next to it, which Docker Compose and the CLI read. `ot-gateway secret` writes them without the value ever being an argument (it would stay in the shell's history), printed, or in a result:

```bash
ot-gateway secret set broker-password        # asks for it without showing it, and writes the variable mqtt.passwordEnv names
ot-gateway secret set page-password          # the password a status page on the network asks a phone or a laptop for (8 characters or more)
ot-gateway secret set edit-token --generate  # a random token for saving from the status page over the network
printf %s "$PASSWORD" | ot-gateway secret set broker-password   # in a script: read from stdin
ot-gateway secret list                       # which the config needs and which are set, by name only
```

`secret set` keeps every other line of the file, replaces it through a temporary file and leaves it readable by you alone. A name that is none of `broker-password`, `page-password` and `edit-token` is taken as the variable itself (`secret set OTEL_EXPORTER_OTLP_HEADERS`). `--config` names a config in another folder. The running gateway reads the file when it starts, so `ot-gateway restart` follows; `--json` gives `variable`, `file`, `replaced` and `next`.

Without a terminal, the status page sets the broker password: Settings, Broker, Edit has a Password field ([Editing in the status page](status-page.md#editing-in-the-status-page)). The gateway writes it into the same line of `ot-gateway.env` and connects with it at once, without a restart.

A gateway whose config names a password variable that is not set still starts: it runs without a broker connection, values wait in the buffer, and the status page's Broker card says the password is missing and links to the form. (A config saved from the page must still connect, or it is rolled back.) When it starts, the gateway takes the broker password from the folder's `ot-gateway.env` when that file has one, also over a different value in its environment: a container's environment is a copy of the file from the day the container was made, so after the password changed (from the page or `secret set`) and the machine restarted, the file is the newer of the two. It logs one line when it does. Every other variable keeps the usual order, the environment first.

An AI agent does not ask for a password and does not pipe one in: it runs `secret list --json`, and when `missing` names one it gives the person the command under `next` to run and type the secret into. That is also why the MCP server reads `secret list` and has no tool that sets one.
