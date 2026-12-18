# Running a gateway

How to install, change, upgrade, back up and watch an OT Gateway on a Raspberry Pi or any Linux host. The README covers what the gateway does; [configuration.md](configuration.md) covers every config key; [troubleshooting.md](troubleshooting.md) covers what goes wrong.

The fastest way to a first config is to let an AI agent follow the setup guide ([Set it up with any agent](agents.md)). This page is what to do with the result, in full. For the short version, what we recommend and why, start with [Recommended setup](recommended-setup.md).

## Install

### Docker Compose (recommended)

One image runs on any Linux edge box with Docker, a Raspberry Pi 4 or 5 as much as an industrial PC: `ghcr.io/phocal-ai/ot-gateway`, amd64 and arm64, published for every release. On a Pi it needs the 64-bit Raspberry Pi OS; there is no 32-bit ARM image. It needs Docker Compose 2.24 or newer (`docker compose version`), and no `sudo` or folders made by hand: put [`compose.yaml`](../packaging/compose.yaml) in a folder of its own with `ot-gateway.json` next to it, and start it from there.

```bash
mkdir -p ~/ot-gateway && cd ~/ot-gateway
```

`ot-gateway init .` in that folder asks a few questions and writes all of it: `compose.yaml`, and in `config/` `ot-gateway.json` and `ot-gateway.env` (yours alone) with an empty line for the broker password when the broker needs a login, this machine's time zone (`TZ=Europe/Vienna`, so the gateway's own log lines show local time: a container is in UTC otherwise, and mounting `/etc/localtime` does not change that) and the telemetry variables commented out. For a folder made before, add the `TZ=` line yourself and run `docker compose up -d`. It never replaces a `compose.yaml` or `ot-gateway.env` that is already there. With Node.js on the machine, `ot-gateway` is `npx ot-gateway` ([The CLI from npm](#the-cli-from-npm)). Without it (a Raspberry Pi has none), the image is the CLI, with the same commands:

```bash
mkdir -p ~/.local/bin && curl -fsSL --retry 4 --retry-all-errors --retry-delay 2 https://raw.githubusercontent.com/phocal-ai/ot-gateway/main/packaging/ot-gateway -o ~/.local/bin/ot-gateway && chmod +x ~/.local/bin/ot-gateway && . ~/.profile
ot-gateway init .
```

The first line installs the command, without `sudo` ([`packaging/ot-gateway`](../packaging/ot-gateway), a short shell script). `--retry-all-errors` makes curl retry a failed name lookup too, which `--retry` alone does not: a router's DNS that drops out for a few seconds would otherwise fail the install. It runs the CLI from the image with the current folder mounted, on the host network so that `discover`, `watch` and `status` reach the building network and the gateway's status page, and as you, so the files it writes are yours. It takes the image tag of the running gateway, or else the one the folder's `compose.yaml` pins (or `~/ot-gateway/compose.yaml`), so the command is always the same version as the gateway, and `OT_GATEWAY_TAG=<tag> ot-gateway …` runs another. A terminal gets colors and prompts; a pipe, a script or an AI agent gets plain lines. Over `ssh pi@host 'command'` the login profile is not read, so call it as `~/.local/bin/ot-gateway`. Give `watch` a `--seconds` there: stopping the `docker` command does not stop the container. `demo`, `run` and `watch` run in containers named after them (`ot-gateway-demo`, `ot-gateway-run`, `ot-gateway-watch`), so `docker stop ot-gateway-demo` stops one left in the background, and a second one is refused while the first runs. The first run (and the first after an upgrade) pulls the image, about 460 MB, and retries a failed pull twice; a wrong tag or no access to Docker fails at once, and either way the last line names the image and Docker's reason.

Fill in the password (`ot-gateway secret set broker-password` asks for it and writes it there), then go on with the check below. With a config written elsewhere, fetch `compose.yaml` yourself:

```bash
curl -fsSLO --retry 4 --retry-all-errors --retry-delay 2 https://raw.githubusercontent.com/phocal-ai/ot-gateway/v0.35.0/packaging/compose.yaml
```

and copy `ot-gateway.json` into a `config/` folder beside it, and `ot-gateway.env` too if the config names secrets (the broker password under `mqtt.passwordEnv`, `OTEL_*` variables). Compose reads the env file as you, so keep it yours alone: `chmod 600 config/ot-gateway.env`. Check the config with the gateway itself, then start it:

```bash
docker compose run --rm gateway --check /etc/ot-gateway/ot-gateway.json
```

```bash
docker compose up -d
```

The outbox and the history live in the `ot-gateway_data` volume, mounted at `/var/lib/ot-gateway`. The image sets `OT_GATEWAY_DATA_DIR` to that folder, so a relative `buffer.path` or `history.path` such as `./ot-gateway-buffer.sqlite` (what `ot-gateway init` writes) lands in it rather than in the config's folder, and so does an absolute one under `/var/lib/ot-gateway`. Either way they outlive the container. Outside the container, relative paths resolve against the config file's folder ([configuration.md](configuration.md)).

Compose is for a Linux machine. Docker Desktop on macOS and Windows runs containers in a VM, so host networking does not put the gateway on the building network, and BACnet broadcasts never reach it. There `init` writes no `compose.yaml` and says why, and the gateway runs on the machine itself: `ot-gateway run` in a terminal, or on macOS `ot-gateway start`, which starts it in the background and returns once every point has a value (exit 1 with `code`, `hint` and `next` when they do not come, as `up` does). It writes the process id next to the config (`.ot-gateway.pid`, or `.<name>.pid` for a config named otherwise); `ot-gateway restart` stops and starts it, after a change to the config or `ot-gateway.env`; `ot-gateway stop` stops that process (after checking with `ps` that the pid still names this gateway, since a reboot reuses pids; when `ps` cannot say, it leaves the process alone with `code: "pid-unconfirmed"`) and `ot-gateway status` shows it. It is not a service: it does not come back after a crash or a reboot, and its log is the gateway's memory (`ot-gateway logs`). To keep a gateway running unattended, put it on a Linux box with Compose.

`compose.yaml` pins a release tag, uses host networking (BACnet discovery and change of value need the building network's broadcasts, and the status page listens on the host's loopback), restarts the gateway after a crash and at boot, gives it 30 seconds to stop cleanly, caps Docker's own log files (it keeps them forever on the SD card otherwise) and holds the container to 768 MB. It mounts `config/`, writable, at `/etc/ot-gateway` and runs `/etc/ot-gateway/ot-gateway.json`, so the status page's Settings tab can save the config ([Editing in the status page](#editing-in-the-status-page)); without `config/ot-gateway.json` the gateway stops at once and says how to get one. It mounts `config/` alone, never the folder that holds `compose.yaml`, and runs with no Linux capabilities, a read-only root file system and `no-new-privileges`: a gateway that could write next to `compose.yaml` could change it, or add a `compose.override.yaml` or `.env` there, and Compose would start what it wrote at the next `up`.

```text
~/ot-gateway/
  compose.yaml           # yours: the gateway cannot change it
  points.csv             # a points list, when there is one
  config/                # the gateway's, mounted at /etc/ot-gateway
    ot-gateway.json      # the config (and ot-gateway.json.bak, the one before the last save)
    ot-gateway.env       # secrets, yours alone (chmod 600)
```

A folder made before `config/` (`ot-gateway.json` next to `compose.yaml`) is refused by `up`, `restart` and `upgrade` with `code: "compose-config-name"` and the commands that move it: `mkdir -p config && mv ot-gateway.json* config/ && { [ ! -e ot-gateway.env ] || mv ot-gateway.env config/; }` (and any file `mqtt.tls` or `status.tls` names, as their paths are read from the config's folder), then in `compose.yaml` mount `./config` instead of `.` and read `./config/ot-gateway.env` (its tag stays), and check that no `compose.override.yaml` or `.env` lies beside it. Commands run in the folder find `config/ot-gateway.json` by themselves, and `./ot-gateway.json` where a folder without Compose keeps it at the top. Raspberry Pi OS boots with memory limits off, and Compose then warns `Your kernel does not support memory limit capabilities` and runs the gateway without one: add `cgroup_enable=memory` to `/boot/firmware/cmdline.txt`, restart the Pi and recreate the container ([raspberry-pi-install.md](raspberry-pi-install.md), part 5). The systemd unit's 512 MB limit below needs the same.

Without Compose, the same as one command, from the same folder:

```bash
docker run -d --name ot-gateway --network host --restart unless-stopped --log-driver local \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 \
  -v "$PWD/config:/etc/ot-gateway" -v ot-gateway_data:/var/lib/ot-gateway \
  -w /var/lib/ot-gateway --env-file config/ot-gateway.env ghcr.io/phocal-ai/ot-gateway:v0.35.0 /etc/ot-gateway/ot-gateway.json
```

Leave out `--env-file config/ot-gateway.env` when there is no such file.

### The CLI from npm

The `ot-gateway` command, with the whole gateway inside, needs only Node.js 22.18 or newer: no checkout, Docker or git. It is how to try the gateway, set up a config and check on a running one, from the machine on the building network or a laptop plugged in on site.

npm and pnpm both work. `npx ot-gateway` (pnpm: `pnpm dlx ot-gateway`) runs the latest release with nothing installed; `npm i -g ot-gateway` (pnpm: `pnpm add -g ot-gateway`) keeps it installed as `ot-gateway`. The examples write `npx`:

```bash
npx ot-gateway demo                     # the status page on http://127.0.0.1:8080
npx ot-gateway init my-building         # a few questions → my-building/: compose.yaml, config/ot-gateway.json, config/ot-gateway.env
cd my-building && npx ot-gateway check
```

The CLI reads `ot-gateway.env` from the folder it runs in and from its `config/`, and from the folder of the config a command names, so `run`, `watch` and `discover` find the broker password there; a variable already set in the environment wins. For scripts and AI agents, every answer is a flag and `--yes` takes the defaults for the rest, so nothing is asked. Without a terminal on stdin (or with `--json`), `init` never waits for an answer: it needs the folder, `--site`, `--broker` and `--points` or `--devices` as flags, or `--yes` for the defaults; given neither, it writes nothing and exits with 2, naming the flags it needs (`"code": "missing-answers"` and `missing` in its JSON). A cancelled `init` exits 1: `npx ot-gateway init site-1 --yes --site site-1 --broker mqtts://broker.example:8883 --username gateway --points points.csv`. `--json` (on every command but `demo`, `run` and `simulate`; `OT_GATEWAY_JSON=1` turns it on for all of them) prints the result as JSON on stdout, and a failure as `{"ok": false, "error": …}` with exit code 1; logs go to stderr. In the `--json` of `status`, `events`, `history`, `messages` and `logs`, every time stays Unix ms, for scripts, and has the same moment next to it as `<key>Local`: ISO 8601 in the CLI's machine time zone, the one its text output uses, with the UTC offset of that moment (`"at": 1795526463109, "atLocal": "2026-11-24T14:21:03.109+01:00"`). The answer names that zone as `timeZone` (IANA, such as `Europe/Vienna`; the Docker wrapper passes the host's zone into its container as `TZ`, from `/etc/timezone` or `/etc/localtime`, and a `TZ` already set wins). An agent quotes the local string to a person rather than converting the ms, since jq's `todate` gives UTC. A counter event's `from` and `to` are readings, not times, and a history bucket's `first` and `last` have no local string, to keep long series small (its start `t` has `tLocal`). `events --follow --json` and `logs --follow --json` lines have the local strings but no `timeZone`; each string carries its offset. `watch --json` lines carry `at` as ISO 8601 in UTC, not Unix ms, with `atLocal` next to it. The HTTP API (`/api/*`) answers Unix ms only. `init`'s JSON carries what it prints after the config: `notes` (where the broker password goes, what the history takes on disk, and on macOS and Windows why not Docker Compose) `next`, the commands to run next as `{"command", "description"}`, and the status page apart from them: `url` and `page`, the sentence that says what to do there (with no devices yet: add them there, or upload a points list). The text prints each description on its own line under its command. When the folder is not the working directory, every command in `next` names the config's path, so they run from where `init` ran. `check --json` carries the same `next`, `url` and `page` for a valid config (leaving out a points template when the folder has a `points.csv`), and for an invalid one `code: "invalid-config"` with every mistake in `issues: [{path, message}]` (`mqtt.url`, `devices.0.points.2.dataType`); a missing config is `code: "no-config"`. A points list's mistakes (`import`, `init --points`) are `issues: [{line, column, value, message}]`. Run over SSH, `init` adds the tunnel that opens the status page on the laptop (`ssh -L 8080:127.0.0.1:<port> <user>@<host>`, then `http://localhost:8080`); the Docker wrapper passes `SSH_CONNECTION` and `USER` into the container for it. Without `--json`, a failed command prints one line on stderr, such as `error: no points to list; points.csv was not written.`, and exits with 1 (2 for a usage mistake); only `run` and `demo` report a failed start as a log line, like the rest of their log. `init --dry-run` and `import --dry-run` write nothing: they show the config and files, or the devices, that would be written. `npx` (or `pnpm dlx`) runs the latest release; `npm install -g ot-gateway` (or `pnpm add -g ot-gateway`) keeps it installed, and then says when a newer release is out: once a day it asks the npm registry next to a command (never holding it up), keeps the answer in `~/.config/ot-gateway/update-check.json` (`$XDG_CONFIG_HOME/ot-gateway` when that is set), and prints one line on stderr after the command (a failed question is kept too, so a machine without internet asks once a day), `Update available: v0.16.3 → v0.35.0. Run npm i -g ot-gateway@latest`, with `pnpm add -g ot-gateway@<that release>` when pnpm installed it (told by the folder the CLI is installed in, symlinks resolved; yarn and bun get theirs, npm is the fallback). For pnpm the line names the release: with pnpm's `minimumReleaseAge` set, `@latest` quietly installs an older release while the new one is younger than that, and the exact version fails with the reason instead (add `ot-gateway` to `minimumReleaseAgeExclude`, or wait). It stays off for `--json`, `mcp`, `run`, `demo`, `simulate`, `watch` and `--follow`, under `npx`, `pnpm dlx`, `bunx` and `yarn dlx`, without a terminal, in CI, in the container image (which `ot-gateway upgrade` moves instead), and with `OT_GATEWAY_NO_UPDATE_CHECK=1`. To run a gateway unattended, use Docker Compose or systemd.

### systemd, without Docker

Needs Node.js 22.18 or later (24 LTS recommended), systemd and pnpm 10 (on Node 25 or later, which no longer include corepack: `sudo npm install -g pnpm@10`). From a checkout:

```bash
pnpm --filter @ot-gateway/web build
```

```bash
sudo packaging/install.sh ot-gateway.json
```

The script:

- refuses a checkout that is not owned by you (the user running `sudo`) or root, or that group or others can write to, and says which path to `chown` or `chmod`; `git describe`, for the version, runs as the checkout's owner;
- refuses a checkout with symlinks among the files it copies or installs;
- builds the runtime files (and the built status page, if there is one) with their production dependencies in `/opt/ot-gateway.new`;
- creates the system user `ot-gateway`;
- checks the config against the new build as that user, and only then swaps the build in for `/opt/ot-gateway` and the config in as `/etc/ot-gateway/gateway.json`, with the outbox at `/var/lib/ot-gateway/buffer.sqlite`;
- creates `/etc/ot-gateway/gateway.env` (mode 640, group `ot-gateway`) for secrets and `OTEL_*` variables;
- installs and starts `ot-gateway.service`.

The service runs as `ot-gateway` with a read-only view of the system except `/var/lib/ot-gateway`, restarts five seconds after any exit, and is held to 512 MB.

Put the broker password in the env file, under the name the config's `mqtt.passwordEnv` gives (in a gateway's folder, `ot-gateway secret set broker-password` does that, [Secrets](#secrets)):

```bash
sudoedit /etc/ot-gateway/gateway.env
```

```bash
sudo systemctl restart ot-gateway
```

## Change the config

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
ot-gateway config get devices.heat-pump.pollIntervalMs          # what the file says, or the default it runs with
ot-gateway config set devices.heat-pump.pollIntervalMs 10000    # a key by its path, devices and points by their id
ot-gateway config set mqtt.url mqtts://broker.example:8883 --dry-run   # only check it and say what it would change
ot-gateway config set devices.heat-pump.points.flow.scaling '{"factor": 0.1}'   # a value is JSON when it reads as JSON, text otherwise
ot-gateway config unset devices.heat-pump.pollIntervalMs        # take a key out: its default applies again
ot-gateway config remove heat-pump/return-temp                  # a point, or a whole device (config remove heat-pump)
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

Without a terminal, the status page sets the broker password: Settings, Broker, Edit has a Password field ([Editing in the status page](#editing-in-the-status-page)). The gateway writes it into the same line of `ot-gateway.env` and connects with it at once, without a restart.

A gateway whose config names a password variable that is not set still starts: it runs without a broker connection, values wait in the buffer, and the status page's Broker card says the password is missing and links to the form. (A config saved from the page must still connect, or it is rolled back.) When it starts, the gateway takes the broker password from the folder's `ot-gateway.env` when that file has one, also over a different value in its environment: a container's environment is a copy of the file from the day the container was made, so after the password changed (from the page or `secret set`) and the machine restarted, the file is the newer of the two. It logs one line when it does. Every other variable keeps the usual order, the environment first.

An AI agent does not ask for a password and does not pipe one in: it runs `secret list --json`, and when `missing` names one it gives the person the command under `next` to run and type the secret into. That is also why the MCP server reads `secret list` and has no tool that sets one.

## Editing in the status page

The Settings tab's Gateway, Broker, Buffer and History cards have an Edit button, which opens the card's form in a dialog over the page (Esc or Cancel closes it, a click beside it does not): site, building, gateway id, health interval, broker URL, user name, client id and MQTT version, the buffer's file and how many messages it holds, the history's file and how many days it keeps. A buffer or history the config leaves out is off, and its card has Turn on, which opens the form with the file `ot-gateway init` gives it (a path that does not start with `/` is in the gateway's data folder: the config's folder, or `/var/lib/ot-gateway` under Docker); Turn off in the form takes the block out again, after a confirmation (the SQLite file stays on disk). The gateway's BACnet/IP settings (port, broadcast address, BBMD, whether the gateway registers with that BBMD as a foreign device and for how long, the address it listens on, reply timeout, retries and how long change subscriptions last) have no card for now: their form opens from Find BACnet devices, or at `/settings/?bacnet=1`. Its Devices card adds a Modbus TCP or BACnet/IP device with its points, finds BACnet devices on the network, edits or removes one, and adds the devices of a points list or an EDE file, each form in a dialog of its own, so the list behind it does not move (Cancel closes it; Esc or ✕ too, after asking when the form holds a change, a discovered device's points or a checked file; a click beside it does not; the BACnet/IP settings' form opens over Find BACnet devices) ([Devices in the status page](#devices-in-the-status-page)). The gateway checks every form as you type (the same check as `ot-gateway check`, each problem under its field), and Save writes the config file and applies it without a restart. The `status` block and simulated devices are still changed in the file, for now; the `status` block has no card on the Settings tab.

- **The file stays the source of truth.** The page reads the file as it is on disk, and a save replaces it whole: the new text goes to `ot-gateway.json.tmp`, is flushed to disk and renamed over the file, so a power cut leaves the old file or the new one, never half of one. The previous version is kept as `ot-gateway.json.bak`, with the file's permissions. To go back to it, use Undo on the note a save leaves, or "Undo the last change…" on the Gateway card, whoever made the change (this page or an `ot-gateway` command): the dialog first lists what going back changes (`GET /api/config/previous`), and "Go back and apply" saves the previous text like any other save, so it is checked, refused when the file changed meanwhile, applied without a restart and rolled back when it does not start. The config it replaces becomes the `.bak`, so a second undo brings the change back, as `ot-gateway config undo` does. A save that is rolled back, an undo included, leaves the `.bak` as it was before it (so does the start after a power cut at any step of a page's save or its rollback): the `.bak` is always the config from before the last change that took, and an undo that did not start can be tried again. A save's note offers Undo only when there is a `.bak` to go back to: the first save over the config `ot-gateway init` wrote keeps none. The page does not go back to a `.bak` this release cannot read, to one that names another password variable, or to one whose broker is at another host or port, or on `mqtt://` where it runs on `mqtts://` (enter those settings in the Broker card with the password instead). A save is refused when the file changed since the page read it (an edit by hand, another browser, an `ot-gateway` command): nothing is written, and the page offers to load the file again. The page and every `ot-gateway` command that writes the file (`config set`, `import`, `discover --save`, …) hold `ot-gateway.json.lock` from that check to the end of the write, so two of them never write over each other, even from two processes; a lock left by a process that ended is taken over after 10 s, or at once when it is from before a restart of the machine. A save whose apply takes longer than the page waits keeps going in the gateway, and if the config then does not start, the file still gets the previous text back, unless it was changed meanwhile (from the CLI), which is kept and runs at the next restart. Until a saved config runs, `ot-gateway.json.pending` holds the text it replaced: a gateway that ends before that (a power cut, a crash) finds it when it starts, puts the previous config back into the file and starts with it, with a `config-apply-failed` event that says so.
- **Applied in the running process.** The devices, the broker connection and the outbox stop cleanly (what waits in the outbox stays in its file) and start again with the new config; the status page, its events and the history stay up. When the broker settings changed, the new config counts as applied only once the broker accepts it (10 s at most). When the BACnet/IP settings changed, or the first BACnet device is added, the BACnet/IP socket is opened again on the new port at once, and the config counts as applied only once it is open (5 s at most): a port another program holds rolls the save back with the reason. A config that does not start (the outbox's file cannot be opened, the broker refuses the connection, the BACnet/IP port is taken) is rolled back: the previous config runs again, the file gets its previous text back, and the page shows why. Either way there is an event (`config-applied` or `config-apply-failed`, in `ot-gateway events` and on the Status tab), a log line and the `ot_gateway_config_applies_total` metric by outcome. A changed buffer (its file, its size, turned on or off) is applied at once: the outbox is opened on the new file, and what waits in the old one stays there. The status page's own address (`status`) and the history (`history`) are saved but take effect at the next restart, and the page says so.
- **What a new site or building leaves behind.** Values go to the new topics at once, and the old health topic gets the gateway's clean `offline`. The retained `$meta` and health messages under the old site stay on the broker until something clears them (`ot-gateway publish <topic> --retain`). Telemetry's `site` and `building` attributes follow the new config, but the OpenTelemetry resource keeps the values it started with until a restart.
- **Secrets stay in `ot-gateway.env`.** The page never gets the broker password: it shows only whether the variable `mqtt.passwordEnv` names is set. It can set one. The Broker form's Password field sends what is typed to the gateway with "Test the connection" (used for that test and kept nowhere) or with "Save and apply": the gateway writes it into `ot-gateway.env` next to the config (the file stays the owner's alone), under the variable the config names or `MQTT_PASSWORD` when it named none, and dials the broker with it. If the broker does not take it within 10 s, the save is rolled back like any other and the password from before is back in the file and in use. Left empty, the field keeps the password there is. A password with a single quote or a line break is refused, as `secret set` refuses it. No answer of the API, no event and no log line carries it. On a page opened over the network without TLS (`status.bindAddress` on the LAN, with the edit token) the typed password travels unencrypted, and the form says so: use an SSH tunnel, or `ot-gateway secret set broker-password` on the machine. Without a password in the same save, the page keeps the password variable the gateway runs with, or removes it, and keeps the broker's host and port: the kept password goes only to the broker it was set for, and not from `mqtts://` to `mqtt://`. A save that moves the broker, or names the variable again after the login was removed, needs the password typed. A gateway cut off (power) during such a save keeps the typed password in the file even when the broker never confirmed it; the Broker card then says the login is refused.
- **A broker that does not connect.** The Status tab's Broker details and a failed "Test the connection" say what the last attempt means and what to check for it, most likely first: a missing password, a login the broker turns away (naming the user, and whether a password is sent), nothing listening at the address (and that `localhost` is the gateway's own machine), a host name that is not found, TLS on one side only (when `mqtts://` meets port 1883 or `mqtt://` port 8883), a certificate, the MQTT version, a client id another client uses. From the details, one link opens the Broker form and one the Logs tab.
- **Who may save.** Every request that changes something must come from the page itself: an `Origin` header that matches the address the request went to (a page on another site cannot fake it) and the `X-OT-Gateway: 1` header (which a cross-site page cannot send without a CORS preflight, never granted). With the status page on loopback (`127.0.0.1`, the default), reached on the machine or through an SSH tunnel, that is enough. Bound to the LAN (`status.bindAddress: "0.0.0.0"`), editing is off unless `OT_GATEWAY_EDIT_TOKEN` is set in `ot-gateway.env` (a long random secret, 16 characters at least, or editing stays off and the token does not sign in: `ot-gateway secret set edit-token --generate`); the page then asks for it once and sends it as `Authorization: Bearer <token>`, keeping it in the browser tab until it closes. After five wrong tokens in a row from other machines, their next writes with a token wait, 1 s doubling to a minute, as the sign-in does (a write without one, and this machine or an SSH tunnel, never wait). The token is for writes; reading a page on the LAN needs the sign-in ([From a phone](#from-a-phone)), which the token passes too.
- **Where it can save.** The gateway's user must be able to write the file and its folder (for the `.tmp`, the `.bak`, the `.lock` and the `.pending`). With Docker Compose that is the `config/` mount in `compose.yaml` (below); the container's user is 1000, the first user of a Pi, so a folder owned by another user keeps the page read-only. Under systemd, `/etc/ot-gateway` belongs to root and the page stays read-only: edit the file as above. The Gateway card names the file a save writes (its full path on a click). When the page cannot save, the Settings tab says why and what to change instead of showing Edit, and so does `GET /api/config/edit`.

### Devices in the status page

- **The first run.** While the config has no devices, the Status tab shows a guide in three steps: the broker (connected, or "Test the connection" and a link to its form, `/settings/?broker=1`), the devices (Find BACnet devices and Find Modbus devices first, then Add BACnet device, Add Modbus device, Upload a points list or EDE file, in the same order as on the Settings tab) and the first values, which show as they arrive and name a device that fails. After the first save it stays above the overview until you close it. Below it, "Other ways" names the AI agent and the command line.
- **Add a device.** "Add Modbus device" asks for an id, host, port and unit id; "Add BACnet device" for the device instance and, when it is not in the gateway's subnet, its address (`ip` or `ip:port`). A device behind a BACnet router (an MS/TP controller) also takes the number of its network and its MAC address there, and its address is then the router's ([Behind a BACnet router](configuration.md#devices-on-other-subnets-and-behind-routers)). Each field shows its points list column on the right (`host`, `unit_id`, `register`, …), so the form and a points list read the same. Each point takes a name (its id follows the name until you change it), where it is read (a Modbus table, address and data type, or a BACnet object type and instance) and a unit (`kW`, `°C`, or a QUDT name such as `unit:KiloW`; the common symbols are written to the file as their QUDT names). Scaling, word order and how values are sent (every read, on change with a deadband, sampled or averaged) are under each point's "Scaling, word order and sending". A bit (a coil, a discrete input, a binary or multi-state object) can be marked as an alarm when on or when off; the Status tab then names it in red while it is. A device or point the form did not change is written back exactly as the file has it, settings the form does not show included. Links open the form: `/settings/?add=modbus-tcp`, `/settings/?add=bacnet-ip`, `/settings/?edit=<device id>`; a device's side panel on the Status tab links to its form.
- **Find BACnet devices.** "Find BACnet devices" (`/settings/?find=1`) asks every device in the gateway's subnet who it is (Who-Is, 3 s), or one address (`ip` or `ip:port`) for a device on another subnet or port, and lists what answers: instance, address, name, and a device instance the config already has. Pick reads the device's object list (the first 300 objects, with names, units and present values): inputs and values are ticked, the ones already configured are not. "Continue with N points" opens the device form with them filled in, ids from their names, to test and save. A device behind a BACnet router answers without an address of its own: add it with "Add BACnet device". Finding uses a UDP socket of its own (the BACnet/IP port, 47808 by default, when the gateway reads no BACnet device, a free port otherwise) and the BACnet/IP broadcast address; when no device answers, or a broadcast cannot be sent from this machine (a container without a route to the broadcast address: the panel says to enter the device's address instead), the panel opens the BACnet/IP settings' form, within 13 s for devices and 25 s for objects, and only one search or test runs at a time.
- **Find Modbus devices.** "Find Modbus devices" (`/settings/?find=modbus`) scans a range for Modbus TCP devices, as `ot-gateway discover modbus` does: an address (`192.168.1.20`, with a port other than 502 as `192.168.1.20:1502`), a network (`192.168.1.0/24`), first and last (`192.168.1.10-40`) or several with commas, and the gateway's own network (its /24 at most) when the field is left empty. It asks each address for one register and for what the device says it is, read-only and at most 50 requests a second, and lists the units that answer. An address the gateway reads already is not asked, and the result says so: many devices take one client, and a second connection could disturb the gateway's reads. A model the gateway's library knows comes with its points; any other with one placeholder point (register 0) to replace with the registers from its manual. "Add" opens the device form with it filled in, to test and save: the scan itself saves nothing and makes nothing writable. For devices behind a Modbus gateway, give the gateway's address and the unit ids to ask (`1-16`); an address that takes the connection but answers on no unit id is named, as it may be one. A scan from the page asks up to 256 addresses and 16 unit ids on each, 512 address and unit id pairs in all, within 25 s, and the dialog stays open while it runs; and only one scan or test runs at a time; for more, use the command.
- **Commands.** A point is read-only until "Allow commands…" in its form (from a terminal or for an agent, `ot-gateway points allow-commands <device/point>` writes the same into the file): Modbus holding registers and coils, BACnet outputs and values. A numeric point takes the lowest and highest value a command may set first, and the confirmation names the point, where it is on the device and its `…/$set` topic. Save writes `writable: true` with the `limits`; every command then goes through the command guard and is logged, as for a point written in the file. The `config-applied` event and a warning in the log name each point that takes commands now (with its limits), whose limits changed and which no longer takes any. The form itself never writes a value. On the Points tab, the panel of a point that takes commands has "Send a value": a number within the limits (or on or off), and after a confirmation that names the point, where it is on the device and the value, the gateway writes it once, through the command guard like a command on the `$set` topic (logged, listed among the device's commands, its result on `…/$set/result` too), and the panel says whether the device took it, refused it, or did not answer (then it may have applied it). It is a test for commissioning, guarded like a save (this machine, or the edit token, which the panel asks for; where editing is off, the panel says why instead), one at a time; while the gateway applies another config it answers that nothing was written; consumers send their commands over MQTT. "Make it read-only" takes `writable` and `limits` out again.
- **Test before saving.** "Test the device" reads every point once (up to 25) with the settings as typed, and Test on a point reads that point: the value as it would be published, scaled and with its unit, or why not and what to check (the same hints as the device panel). A test only reads, over a connection of its own, within 12 s; the broker card's "Test the connection" connects with a client id of its own and sends one message to itself, within 22 s. One test runs at a time, and the same device or broker is not asked again within a second. Many Modbus devices take one or two clients: when a device refuses the test's connection while the gateway holds one to it, the result says so: it is no change, not missing reads (the gateway's connection is not touched). A BACnet device without an address is found by broadcast, which the test can only hear when the gateway does not hold UDP 47808 itself; the result says when to give the address instead.
- **Upload a points list.** "Upload a points list" takes the CSV that `ot-gateway points template` writes or a BACnet EDE file, by picking or dropping it. Without a terminal, "Download a template (CSV)" in the panel gives the same template, with a shorter one for only Modbus TCP or only BACnet/IP next to it (`points template --protocol modbus`), and "What the columns mean" lists every column with its default and allowed values (`GET /api/points/format`). The gateway checks the file as `ot-gateway import --dry-run` does and lists it device by device: what each adds (protocol, address, points, the lines of the file) or what keeps it out, naming the line. For an EDE file the lines are those of the points list it was translated into, and what is not a point (schedules, trend logs) is named as skipped. "Change id or host" on a device gives it another id (one whose id the gateway has already, say) and another host (Modbus TCP) or address (BACnet/IP) for all its rows, without editing the file; the list is checked again with them. Add adds the devices without a mistake, after the ones already in the config, and applies them; a device whose id is already in the config and was not given another is left out. At most 2 MiB. There is no test button per uploaded device: add it, then test it in its form.
- **A device with many points.** A form of a device with more than 25 points (one found with Find BACnet devices, or from a points list) draws the first 25 with a search over their names, ids and registers or objects, and "Show 25 more"; a point with a problem shown is drawn wherever it is, so Save never names a problem the form hides. A checked points list lists its first 50 devices and every one it cannot add, with "Show 50 more". A device of hundreds of points is easier to change in a spreadsheet: `ot-gateway points export` writes the config's devices as a points list.
- **Remove a device** with "Remove device" in its form, after a confirmation. The previous file is the `.bak`, as for every save.
- Every save restarts the gateway's devices, as any applied config does: each device is read again within its first poll.

The API behind the tests and the upload, for scripts, with the same headers as a save: `POST /api/test/read` with `{"text", "device": <index>, "points"?: [<index>]}` (`{"device", "protocol", "target", "ok", "error"?, "note"?, "points": [{"id", "name", "value"?, "raw"?, "unit"?, "error"?}], "durationMs"}`; `text` is the whole candidate config, `device` its index in `devices`), `POST /api/test/broker` with `{"text"}` (`{"ok", "broker", "protocolVersion"?, "roundTripMs"?, "warnings", "error"?}`), `POST /api/import/check` with `{"text", "name"?, "renames"?: [{"name", "id"?, "host"?, "address"?}]}` (`{"format", "notes", "error"?, "devices": [{"name", "id", "protocol"?, "address"?, "lines", "points", "error"?}], "adds": {"devices", "points"}}`; a rename's `name` is a device as the check named it) and `POST /api/import/apply` with `{"text", "name"?, "etag", "renames"?}` (`{"etag", "applied", "devices", "points", "skipped"}`). `GET /api/points/format` (no headers needed) answers `{"version", "template", "templates": {"modbus", "bacnet"}, "rules", "columns": [{"name", "scope", "required", "description", "default"?, "values"?}]}`. Finding devices: `POST /api/discover/devices` with `{"address"?, "seconds"?}` (`{"asked", "devices": [{"instance", "address"?, "name"?, "conflicts", "configured"?}], "more", "note"?, "durationMs"}`; at most 200 devices, `seconds` 1 to 10) and `POST /api/discover/objects` with `{"instance", "address"}` (`{"instance", "address", "name", "id", "listed", "objects": [{"objectType", "instance", "name", "id", "unit"?, "value"?, "configured"}], "durationMs"}`; 502 when the device does not answer), and `POST /api/test/write` with `{"device", "point", "value"}` (`{"target", "topic", "status": "written"|"rejected"|"failed", "value"?, "reason"?, "message"?, "written": true|false|"unknown"}`: one value to a point that takes commands, through the command guard), `POST /api/discover/modbus` with `{"range"?, "unitIds"?}` (`{"asked", "addresses", "units": [{"host", "port", "unitId", "name", "identity"?, "profile"?, "table"?, "value"?, "device"?, "points"?, "known", "configured"?}], "notes", "nothing"?, "durationMs"}`; `device` is the entry to add to the config's `devices`; at most 256 addresses, 16 unit ids and 512 pairs of them, 400 for a range it does not take; an address the config reads is not asked and named in `notes`). A test that cannot run with the candidate is 400 with its issues, a second test or search at once 429.

```bash
curl -s -X POST http://127.0.0.1:8080/api/test/read -H 'Origin: http://127.0.0.1:8080' -H 'X-OT-Gateway: 1' \
  -H 'Content-Type: application/json' \
  -d "$(jq -n --rawfile text ot-gateway.json '{text: $text, device: 0}')"
```

### Saving from a script

The API behind the editor: `GET /api/config/edit` (whether this page may save, and why not), `GET /api/config/file` (the text and its `etag`), `GET /api/config/previous` (the `.bak`'s text, the file's `etag` and what going back changes: `{"available", "reason"?, "text"?, "etag"?, "changes", "restartNeeded"?}`; `PUT` its `text` and `etag` to undo), `POST /api/config/check` with `{"text"}` (`{"valid", "issues": [{"path", "message"}]}`) and `PUT /api/config/file` with `{"text", "etag"}` (`{"etag", "applied": {"summary", "changes", "restartNeeded"}}`; 409 when the file changed, 400 when the config is invalid, 422 when it did not start and was rolled back, 403 when the request may not save). The writes need the headers above:

```bash
curl -s http://127.0.0.1:8080/api/config/file > file.json   # edit the text, keep the etag
curl -s -X PUT http://127.0.0.1:8080/api/config/file -H 'Origin: http://127.0.0.1:8080' -H 'X-OT-Gateway: 1' \
  -H 'Content-Type: application/json' --data @file.json
```

## Upgrade

Pull the release, rebuild the status page, run the installer again. It builds the new version in `/opt/ot-gateway.new`, checks the config against it, and only then swaps it in for `/opt/ot-gateway` and restarts the service; `/etc/ot-gateway` and the outbox stay. The gateway is down for the few seconds of the restart (it stops cleanly on SIGINT), and nothing waiting in the outbox is lost.

```bash
git fetch --tags && git checkout v0.35.0
```

```bash
pnpm install && pnpm --filter @ot-gateway/web build
```

```bash
sudo packaging/install.sh
```

Read the release notes for config changes first. If the new version refuses the config, the installer says so and changes nothing: the old version keeps running with its files and config. Fix the config and run it again.

With Docker Compose, `ot-gateway upgrade` in the folder does it all: it finds the newest release (`--to v0.15.0` names one, an older one too), pulls it, checks the config with the new release's own `check` (a config it refuses changes nothing), writes its tag into `compose.yaml` with the digest the registry gave for it (`v0.35.0@sha256:…`, so the tag cannot be moved under the site later; a copy loaded with `docker load`, a moving tag such as `dev` and a release before v0.31.0, whose CLI does not read a pin, keep the tag alone), recreates the container and waits until the points that had a value before have one again from the new release. When they do not come (`--timeout`, 120 s by default), it writes the old tag back, recreates the old release and says why, with the new release's last log line; the exit code is 1 and `--json` has `code: "upgrade-rolled-back"`. `ot-gateway upgrade --check` only says whether a newer release is out. A site without internet can `docker load` the image first: when the pull fails, the copy on the machine is used. One `upgrade`, `up` or `restart` changes a folder's gateway at a time: each holds `.ot-gateway-upgrade.json` in the folder while it runs, and another one stops with `code: "upgrade-running"`. A Ctrl-C after the tag was written puts the old release back. An upgrade killed halfway (the power cut, `kill -9`) leaves the lock with the release it moved away from; 30 s after its last sign of life the next `upgrade`, `up` or `restart` writes that release back into `compose.yaml`, starts it and says so (`recovered` in `--json`), before it does its own work. A tag set in `compose.yaml` by hand since then is left as it is. Each of them leaves `.ot-gateway-deploy.json` in `config/` just before it starts a release, and that release's first event says what started it, in `ot-gateway events` and on the status page: `started (v0.27.0, 3 devices); upgraded from v0.26.1 at 08:13`, `back on v0.26.1 at 08:20 after v0.27.0 failed: …` or `back on v0.26.1 at 08:31: an upgrade to v0.27.0 was stopped halfway` (`deploy` on the `gateway-started` event). The gateway tells it only for its own release, within 15 minutes of the write, and only in the first run after it (it knows from `ot-gateway-run.json`), so a later restart does not tell it again. A rollback's message quotes the failed release's last warning or error from its log, on one line. A command that runs on a full disk, where it cannot rewrite the lock, keeps it alive by the lock file's time, which takes no space, so no other command takes it over while it runs; one that cannot write a lock of its own stops with `code: "upgrade-lock-failed"` and leaves a stopped upgrade's lock where it was.

```bash
ot-gateway upgrade
```

By hand, write the new tag into `compose.yaml` and recreate the container, from the folder with `compose.yaml`; going back is the same with the old one. The file keeps the tag, so a later `docker compose up -d` after a config change stays on it. The config, the outbox and the history stay, and the container stops cleanly first:

```bash
sed -i 's/OT_GATEWAY_TAG:-[^}]*/OT_GATEWAY_TAG:-v0.35.0/' compose.yaml && docker compose up -d
```

### From a `compose.yaml` that mounts the config file (v0.12.0 and earlier)

Until v0.12.0, `compose.yaml` mounted `ot-gateway.json` alone, read-only, at `/etc/ot-gateway/gateway.json`. Such a gateway runs on with a newer image as before, and its Settings tab says the file is read-only. To edit in the status page, move `ot-gateway.json` and `ot-gateway.env` into `config/` and mount that folder instead: in `compose.yaml`, replace the `ot-gateway.json` volume (the `type: bind` entry with `source: ./ot-gateway.json`) with `config/`, and name the config's new path:

```yaml
command: [/etc/ot-gateway/ot-gateway.json]
volumes:
  - ./config:/etc/ot-gateway
  - data:/var/lib/ot-gateway
env_file:
  - path: ./config/ot-gateway.env
    required: false
```

or fetch the release's `compose.yaml` again (it has all of it, and keeps the tag it names). Never mount the whole folder: the gateway could then change `compose.yaml`. `config/` must be writable by user 1000 (`ls -ln` shows the owner; the first user of a Pi is 1000). Then recreate the container, from the folder:

```bash
docker compose up -d
```

The outbox and the history stay in the `ot-gateway_data` volume. `ot-gateway.env` is in the mounted `config/` now too; Compose still passes it as before, and the gateway reads it only for a variable that is not set already.

### From the `/etc/ot-gateway` layout (v0.7.0 and earlier)

Until v0.7.0, `compose.yaml` read the config from `/etc/ot-gateway` and kept the outbox in `/var/lib/ot-gateway`, which had to be made with `sudo` first. Now both live with `compose.yaml`: the config in `config/` below it, the outbox and the history in the `ot-gateway_data` volume. To move an existing gateway without losing what is waiting in the outbox, make the folder and copy the config and the secrets into it:

```bash
mkdir -p ~/ot-gateway/config && cd ~/ot-gateway && cp /etc/ot-gateway/gateway.json config/ot-gateway.json
```

```bash
[ -e /etc/ot-gateway/gateway.env ] && sudo install -m 600 -o "$USER" /etc/ot-gateway/gateway.env config/ot-gateway.env
```

Stop the old container cleanly, fetch the new `compose.yaml`, create the new container without starting it, and copy the outbox and the history into its volume:

```bash
docker stop -t 30 ot-gateway && docker rm ot-gateway
```

```bash
curl -fsSLO --retry 4 --retry-all-errors --retry-delay 2 https://raw.githubusercontent.com/phocal-ai/ot-gateway/v0.35.0/packaging/compose.yaml && docker compose create
```

```bash
docker run --rm --user 0 --entrypoint sh -v /var/lib/ot-gateway:/from:ro -v ot-gateway_data:/to ghcr.io/phocal-ai/ot-gateway:v0.35.0 -c 'cp -a /from/. /to/ && chown -R 1000:1000 /to'
```

```bash
docker compose start
```

Paths in the config stay as they were: `/var/lib/ot-gateway/buffer.sqlite` is where the volume is mounted. Once the status page shows every device `ok`, `/etc/ot-gateway` and `/var/lib/ot-gateway` can go.

## Moving from Plenum

Until v0.5.0 the project was called Plenum. From v0.6.0 everything that carried the name is called `ot-gateway`, and nothing reads the old names any more. MQTT topics and payloads, the config's keys and the status API are the same. What changes:

| Before (v0.5.0 and earlier)                                              | From v0.6.0                                                     |
| ------------------------------------------------------------------------ | --------------------------------------------------------------- |
| image `ghcr.io/phocal-ai/plenum-gateway`                                 | `ghcr.io/phocal-ai/ot-gateway`                                  |
| container `plenum`, `PLENUM_TAG`                                         | container `ot-gateway`, `OT_GATEWAY_TAG`                        |
| `/etc/plenum`, `/var/lib/plenum`, `/opt/plenum`                          | `/etc/ot-gateway`, `/var/lib/ot-gateway`, `/opt/ot-gateway`     |
| service `plenum-gateway`, user `plenum`                                  | service `ot-gateway`, user `ot-gateway`                         |
| `plenum.json`, `plenum.env` in a checkout                                | `ot-gateway.json`, `ot-gateway.env`                             |
| metrics `plenum_*`, attributes `plenum.*`                                | `ot_gateway_*`, `ot_gateway.*`                                  |
| `service.name=plenum-gateway`                                            | `service.name=ot-gateway`                                       |
| dashboard `phocal-plenum-gateway`                                        | `phocal-ot-gateway` (import it; the old one stops getting data) |
| default MQTT client id `plenum-<hostname>`                               | `ot-gateway-<hostname>`                                         |
| `~/.config/phocal/plenum-gateway.env`, `PLENUM_ENV_FILE` (in a checkout) | `~/.config/phocal/ot-gateway.env`, `OT_GATEWAY_ENV_FILE`        |

Variables that the config names, like `mqtt.passwordEnv`, keep working under the names it gives. Only a `service.namespace=plenum` in `OTEL_RESOURCE_ATTRIBUTES` needs changing to `ot-gateway`, so that the new dashboard finds the gateway. A broker that allows clients by id (a Mosquitto ACL with `%c`, EMQX client-id authentication, an AWS IoT policy) refuses the new default id: set `mqtt.clientId` to the old one, `plenum-<hostname>`, or allow the new one first.

### With Docker Compose

Stop the old container cleanly (it says `offline` to the broker and closes the outbox), move the config and the outbox, point the outbox at its new path, and check the config against the new image before starting it:

```bash
docker stop -t 30 plenum && docker rm plenum
```

```bash
sudo mv /etc/plenum /etc/ot-gateway && sudo mv /var/lib/plenum /var/lib/ot-gateway
```

```bash
sudo sed -i 's#/var/lib/plenum/#/var/lib/ot-gateway/#; s#service.namespace=plenum#service.namespace=ot-gateway#' /etc/ot-gateway/gateway.json /etc/ot-gateway/gateway.env
```

```bash
docker run --rm -v /etc/ot-gateway:/etc/ot-gateway:ro ghcr.io/phocal-ai/ot-gateway:v0.35.0 --check /etc/ot-gateway/gateway.json
```

Then go on with [From the `/etc/ot-gateway` layout](#from-the-etcot-gateway-layout-v070-and-earlier), from its first step: it fetches the new `compose.yaml` and moves the config and the outbox next to it. Fetching `compose.yaml` replaces one in the same folder: carry over any change you made to it, and rename `PLENUM_TAG` to `OT_GATEWAY_TAG` in a `.env` next to it. The outbox's rows survive the move: what was waiting is delivered once the new container has the broker. `docker image rm ghcr.io/phocal-ai/plenum-gateway:v0.5.0` frees the old image.

### With systemd

Stop and remove the old service (a drop-in in `plenum-gateway.service.d/` with your overrides moves to `ot-gateway.service.d/`), move the config and the outbox, then install from a v0.35.0 checkout. The installer creates the new user, rewrites the outbox's path and gives the env file to the new group:

```bash
sudo systemctl disable --now plenum-gateway && sudo rm /etc/systemd/system/plenum-gateway.service && sudo systemctl daemon-reload
```

```bash
sudo mv /etc/plenum /etc/ot-gateway && sudo mv /var/lib/plenum /var/lib/ot-gateway
```

```bash
sudo sed -i 's#service.namespace=plenum#service.namespace=ot-gateway#' /etc/ot-gateway/gateway.env
```

```bash
git fetch --tags && git checkout v0.35.0
```

```bash
pnpm install && pnpm --filter @ot-gateway/web build
```

```bash
sudo packaging/install.sh /etc/ot-gateway/gateway.json
```

`pnpm install` comes first because the old `node_modules` still links the old package names, and the status page is built again so the installer does not copy the old one. systemd hands `/var/lib/ot-gateway` to the new user when the service starts (`StateDirectory`). Once it runs, remove what is left: `sudo rm -r /opt/plenum && sudo userdel plenum`.

## The outbox

`buffer.path` holds values read while the broker was unreachable, in order, until they are delivered. It is not a history: delivered rows are deleted, and the file shrinks again after a long outage.

- **Backup** is not needed for normal operation: an empty or missing file is fine, and the gateway recreates it.
- **Disk full:** the gateway keeps publishing directly while the broker takes values, and buffers again once space is back. Delivered rows it could not delete meanwhile are deleted when it stops; if the disk is still full then, they are sent again after the restart (at least once, never lost), and the log says so.
- **A corrupt file** is moved aside (`buffer.sqlite.corrupt-<time>`) and a new one started. Its rows were values the broker never got; delete it once you no longer need them. A file that never was a database (no SQLite header, no WAL beside it) is left as it is and the gateway runs unbuffered, saying why: `buffer.path` then names some other file.
- **Deleted while running:** the gateway restores it from its open connection, rows included.
- **Rows waiting** is on the status page and in `ot_gateway_buffer_rows`.

## The history

`history.path` holds every read of the last day and per-minute rollups for `retentionDays` (7), for the status page's charts. Unlike the outbox it is a history: nothing in it is waiting to be sent, so losing it loses only the charts.

- **Writes** come every 30 s, sooner on a busy gateway, to spare the SD card. A crash or power cut loses at most the last 30 s of the charts. A chart or `ot-gateway history` is not behind: the reads waiting for the next write are merged into the answer in memory, so asking writes nothing. The current values on the status page do not wait for this.
- **Size** stays bounded by retention: about 170 MB for a day of 200 points read every 5 s, plus 140 MB per week of rollups ([configuration.md](configuration.md#history)). Old rows are deleted every hour and the file returns the space.
- **Disk full:** up to 20,000 reads wait in memory; beyond that the oldest are dropped and counted in `ot_gateway_history_dropped`. Reading and publishing go on regardless.
- **A corrupt file** (one that starts as a database does, or has its WAL file beside it; any other file is left as it is, and the gateway runs without history) is moved aside (`history.sqlite.corrupt-<time>`) and a new one started, whether it is found at start or goes corrupt while the gateway runs; delete the old one. Reads waiting in memory go to the new file. While running this happens at most once an hour, so a failing card does not fill up with copies; until then the reads wait in memory as on a full disk. If no new file can be started, the history stays off until the gateway restarts, and `ot_gateway_history_disabled` is 1.
- **Cannot be opened at all** (a read-only directory, say): the gateway runs without history, logs why once and sets `ot_gateway_history_disabled` to 1.

To move a gateway to new hardware with values still waiting, stop the service and copy the file (and any `-wal` file next to it) to the same path on the new one.

## Logs

```bash
journalctl -u ot-gateway -f
```

The gateway logs transitions, not states: a device that stops answering logs once when it starts failing and once when it recovers, with the reason; a broker outage the same. A quiet log is a healthy gateway. Warnings and errors name the device or point.

With Docker: `docker logs -f ot-gateway`.

The first line names the build (`version` on the status page and in telemetry): the release tag in an image, `git describe` for `install.sh`, `dev` from a checkout.

## Status page

With `status` in the config, `http://127.0.0.1:8080` on the gateway shows the broker, the devices, the outbox and the machine (below), an Alarms badge beside Live on every tab, and every device with its health and its first few values; the Points tab has every value, and the Messages tab what the gateway publishes, command results among them. It listens on loopback by default, so from a laptop:

```bash
ssh -L 8080:127.0.0.1:8080 pi@gateway
```

### From a phone

To open the page from a phone or a laptop on the same network, without a tunnel, let it listen on the network and give it a password:

```bash
ot-gateway config set status.bindAddress 0.0.0.0
ot-gateway secret set page-password          # asked without showing it; 8 characters or more, plain ASCII
ot-gateway restart
```

Then open `http://<the gateway's IP address>:8080` on the phone (`https://…:8443` with `status.tls`, below). The page asks for the password once and the browser stays signed in for 30 days ("Sign out" is at the bottom of the page).

- **No password, no page.** A page on the network without `OT_GATEWAY_PAGE_PASSWORD` (or an edit token) answers another machine nothing but how to set one, and the gateway's log says so when it starts. Values, topics and device addresses are never open to every machine on a building's network. A password shorter than 8 characters is not used.
- **The gateway's own machine needs no sign-in.** `ot-gateway status`, `curl` and an SSH tunnel reach the page on loopback as before (or at the page's own address, when `bindAddress` is one LAN address).
- **A reverse proxy on the gateway must send `X-Forwarded-For`.** With that header (or `Forwarded`, `X-Real-IP`, `X-Forwarded-Host`) what it forwards is another machine's and must sign in. A proxy that adds none of them makes every visitor look like the gateway's own machine, and the page would answer them without a password: set the header in the proxy before pointing it at the page.
- **From another machine, the CLI and scripts send the password.** `ot-gateway status --url http://gateway:8080` (with `status.tls`: `--url https://gateway:8443`, and for a self-signed certificate `NODE_EXTRA_CA_CERTS=status.pem` in the command's environment so it trusts it) sends `OT_GATEWAY_PAGE_PASSWORD` from its environment or the folder's `ot-gateway.env`, only once the page asks for it, only to the page `OT_GATEWAY_PAGE_URL` names (`http://gateway:8080`, the same scheme, host and port; from an env file, the same file as the password), and never the edit token, so a `--url` that names another address never gets it. Over plain `http://` to another machine it says on stderr that the password crosses the network unencrypted, and a redirect is not followed with it; without it the command fails with `page-login-required`. A script sends `Authorization: Bearer <password>` with each request to `/api/*`.
- **Wrong passwords slow the sign-in down.** After five in a row, typed into the page or sent by a script, the next try waits, 1 s doubling to 60 s, for everyone; the gateway logs a warning when that starts and counts sign-ins in `ot_gateway_page_logins_total` by outcome. A browser that is signed in reads on; a script's password waits with the rest.
- **A restart or a new password signs everyone out.** The session is a cookie signed with the password and a random key the gateway draws when it starts and never writes down, so nobody can make one by guessing the password, and a copied cookie cannot be cracked offline. A restart of the gateway, or a new password (`secret set page-password` again, then `restart`), ends every session and the page asks again.
- **Saving still needs the edit token.** The password lets a browser read. The Settings tab saves from the network only with `OT_GATEWAY_EDIT_TOKEN` ([Editing in the status page](#editing-in-the-status-page)); the token signs in too.
- **HTTPS with `status.tls`.** Without it the password, the cookie and the page's data cross the network unencrypted, and the gateway warns about that when it starts. Give the page a certificate (a self-signed one is enough; [status.tls](configuration.md#statustls) has the command) and it serves the network over HTTPS on port 8443, the cookie only over HTTPS, while plain HTTP on 8080 stays on `127.0.0.1` for the CLI and an SSH tunnel:

  ```bash
  ot-gateway config set status.tls '{"certFile": "certs/status.pem", "keyFile": "certs/status.key"}'
  ot-gateway restart
  ```

  Then open `https://<the gateway's IP address>:8443`. The browser asks once whether to trust a self-signed certificate. A TLS reverse proxy in front works too (its name into `status.hostNames`).

- **The demo stays open.** `ot-gateway demo --listen 0.0.0.0` shows simulated values only and asks for no password.

When the page cannot reach the gateway on its first load, it says so and keeps asking, with `ot-gateway status` and the container's or the service's logs to say why. The page asks the gateway every two seconds while it is shown, and nothing while its tab is in the background or the screen is off. Its scripts (about 0.37 MB compressed) are kept by the browser until the next release, so after the first visit a load over the tunnel fetches only the page and its data.

and open `http://127.0.0.1:8080`. `GET /api/status` serves the same as JSON. The Buffer card says how many messages wait (with an amber edge and "some in the last hour" for an hour after the page saw the dropped count grow; drops it finds on its first look have no known time and only count) and, from the last minute of polls, when the buffer will be full while the broker is away or how long the backlog takes once it is back. The Status tab's Broker, Devices, Buffer and Machine cards open their details: when the broker connection came up and what the broker allowed (MQTT version, keep-alive, retained messages, largest message), reconnects, failed attempts, values sent (to the broker or into the buffer, not "reached the broker") and publishes that failed; devices by state and protocol with the ones that need a look; and what the buffer stored, sent on and dropped, by reason; the machine's last sample (processor, memory, heap, event-loop lag, disk, temperature and power where the machine has them). A point is an alarm when its config sets `alarmWhen`, or else when its Brick class is `Alarm` or ends in `_Alarm` (not a setting such as `Alarm_Delay_Parameter`) or its Haystack tags include `alarm` (active when on): one that is active is shown in red in its device's row and counted on the Alarms badge in the header, which opens the alarms that are on, last known on, or raised in the last 15 minutes. The gateway uses the same rule for its alarm events and for `ot-gateway status`, so the page and the CLI count the same alarms. A value is dimmed when it is stale: the device fails or is late, or a polled point was not read for three poll intervals (at least 15 s). A point read by change of value is not stale while its device answers, as the device sends it only when it changes: it shows "COV" and when it last changed. A failing device's row says "no data since" its last good read ("failing since" when the gateway does not know that read). A device row opens the device in a side panel (`/?device=<id>`): its address from the running config, since when it has no data and when it was marked failing (local clock time), the driver's error and what to check for that failure class (the BACnet checks for a BACnet device, the host first when other devices on its host failed with it), its first points with their values, and its events. The Recent events card lists the last ten events from `GET /api/events` in plain words, one per alarm point (its newest, so a flapping alarm does not push device failures off the card) (an alarm by its point's name: "Alarm raised: Main breaker tripped on energy-meter"). A recovery gives the outage as one span, "no data 14:20:03–14:22:10 (2 min 7 s)", with when it was detected in grey; a flapping alarm has what to check below it; a counter that went back or jumped (`valueEvents`) is an amber warning that opens its device, and the point's panel shows it too. A line sits above two or more devices that stopped answering together (called failing within 10 s of each other, or, as a silent device is called failing only after its timeouts, their last good reads came within 10 s of each other, before the first was called failing, and each was called failing within a minute of its last read), as `ot-gateway events` prints it (likely a shared cause: power, a switch, the gateway's own network; "all on <host>" when they share one address, likely that host itself), asked for with the status poll (`?after=` the newest it has), and Show all lists every event the gateway keeps. The Devices card lists the first ten devices, those with a problem first and every one with a problem up to 50 (the Devices card's details name the first 20 that need a look), and "Show more" adds 50 at a time: each listed device's values are polled, so a thousand rows at once would make every poll slow. A gateway without devices shows the setup guide ([Devices in the status page](#devices-in-the-status-page)). The Settings tab (`/settings`) shows the running config from `GET /api/config`: every block with its defaults filled in (but `status` and `bacnet`, for now) and each device without its points (no secrets: the broker password is only named by `passwordEnv`, and shown as set or not set). Its Gateway, Broker, Buffer and History cards edit those settings in a dialog (with Undo for the last change), and its Devices card adds, tests, edits and removes devices and uploads points lists, applied without a restart ([Editing in the status page](#editing-in-the-status-page)). The Logs tab (`/logs`) shows the gateway's recent log lines from `GET /api/logs` (what `ot-gateway logs` prints: the lines it keeps in memory, secrets redacted), newest first, fetched only while the tab is open: once in full, then every 3 s only the lines after the newest it has (`?after=`). It shows warnings and errors by default, errors alone or everything (`/logs/?level=info`), with a search over message, annotations and cause (`?q=`), each line's annotations (`device=heat-pump error="no reply"`) under it and its cause behind a toggle. Copy and Download give the shown lines as text, oldest first with UTC times, for a bug report. A gateway that restarted starts the list over, and the note under it says how many older lines the gateway no longer keeps. The Messages tab (`/messages`) shows the latest message the gateway published on each topic (`GET /api/messages`, at most 20,000 topics and 2,000 characters of each payload), fetched only while the tab is open and only the rows on screen with a margin (`?offset=&limit=`, at most 500 a request; the gateway answers with how many topics match, their counts by kind and their totals), with a search over topics and payloads and a filter by kind (`?query=&kind=`, matched on the gateway, so a search finds every topic it keeps), which stay at the top of the window with the table's header while a long list scrolls (as the Points page's search and device filter do). Its counts are since the gateway started, or over the last 15 or 60 minutes (`GET /api/messages/window?since=`, as `ot-gateway messages --since`), counted in whole minutes, from the start when the gateway started later. A row opens the topic's earlier messages in a dialog, newest first, with each one's time and how long after the one before (`GET /api/messages/topic?topic=&since=`), from the start of the same 15 or 60 minutes when one is chosen, and a search over their payloads that stays at the top while they scroll; the gateway keeps them in memory, the last 100 per topic on a site of up to 200 topics and fewer on a larger one (about 20,000 messages in all, at least 2 per topic, so 40,000 at 20,000 topics: some 2 to 4 MB of value messages, 20 to 40 MB if every one ran to the cut), each cut to 1,000 characters; the window and the gaps go by the gateway's monotonic clock, so a clock step moves neither. Under the table the topics shown are added up, as `ot-gateway messages` ends: messages by kind, how many reached the broker, and in the same words what became of the rest (waiting in the buffer, retained and not sent while the broker was away, lost). A point's chart shades a gap where its history has no reads and breaks the line there. It also shades a stretch between two buckets that both have reads when the reads are further apart than three poll intervals and 30 s (from one bucket's last read to the next one's first), so a 93 s outage inside a day's 6-minute buckets still shows; the line goes on across it. For a point read by change of value, a quiet stretch is no gap: the line holds its last value as a step, and a device failure shades only the time from the last good read to the recovery. The Points page (`/points`) lists every configured point from `GET /api/points` (topic, source, publish mode, `cov` when it is read by change of value, scaling, limits, Brick and Haystack), fetched once. It draws only the rows on screen and polls only their values with `GET /api/values?points=device/point,...` (at most 500 per request), while the page's status poll uses `GET /api/status?points=none`: at 10,000 points, the full `/api/status` is about 1.3 MB, without points about 27 KB.

### The five tabs

- **Status** is the overview. Its cards show the broker, the devices, the buffer and the machine, each in three lines that stay put as devices fail and recover; a click on one opens its details (above), the Devices card's with the devices that need a look. Below them: every device with its health and first few values, in config order (with the clock time a failing one started failing; a large site lists ten until you ask for all), and the recent events, so a fault that cleared before anyone looked still shows: devices that stopped answering and came back (with how long they gave no data), the broker going away and coming back, energy counters that went back or jumped. A gateway without devices shows a setup guide instead: the broker, the devices, the first values.
  - **A device's panel** opens on a click on a device: its address, since when it has no data, the error in the driver's words with what to check for that kind of failure (connection refused, no reply, a refused read, the host when its neighbours failed with it), its points with their values and its events. ↑ and ↓ step through the devices, and `?device=<id>` links to one.
- **Points** lists every configured point with its live value, its device's health, where it is read and how it is published. Search it by id, name, topic, register or Brick class, or follow "All points of this device" from a device's panel. A click opens the point in a side panel with its history over 15 minutes to 7 days, updated live, and its configuration; ↑ and ↓ step through the list. The filter and the open point stay in the URL, so a view can be linked. The list draws only the rows on screen and asks for only their values, so a site with tens of thousands of points scrolls as one list.
- **Messages** shows what the gateway publishes: the latest message on each topic as a subscriber sees it, searchable by topic and payload, filtered by kind (values, metadata, health, command results), with message counts since the start or over the last 15 or 60 minutes.
- **Logs** shows the gateway's recent log lines, newest first: warnings and errors by default, errors alone or everything, with a search, each line's annotations and its cause, and Copy and Download for a bug report (the lines `ot-gateway logs` prints, [Logs](#logs)).
- **Settings** shows the config the gateway runs with, defaults filled in. Its Gateway and Broker cards edit those settings in a dialog (the BACnet/IP settings' form opens from Find BACnet devices), and its Devices card, in dialogs too, adds a Modbus or BACnet device, finds Modbus devices on a range of addresses, finds BACnet devices on the network and lists their objects to pick from, tests a device and each point before anything is saved, marks alarms, lets a point take commands within limits after a confirmation, edits or removes a device, or adds the devices of an uploaded points list or EDE file, checked row by row. Every form is checked as you type, and Save writes the config file (the previous one kept as `.bak`) and applies it without a restart ([Editing in the status page](#editing-in-the-status-page)). The other blocks are changed in the config file, then the gateway is restarted.

For scripts, `GET /api/status`, `GET /api/messages`, `GET /api/points`, `GET /api/config` and `GET /api/history` answer the same as JSON, and `GET /api/events` what changed lately ([What changed and when](#what-changed-and-when)). `GET /api/status?points=none` leaves out every point's value, and `GET /api/values?points=device/point,device/point` gives the last reads of up to 500 points.

## What changed and when

`ot-gateway status`, `events`, `history` and `messages` ask the running gateway of a config: the one named (`ot-gateway status site-1/ot-gateway.json`, or `--config site-1/ot-gateway.json`), else `ot-gateway.json` in this folder, at the address its `status` block gives (`bindAddress`, asked on `127.0.0.1` when it is `0.0.0.0`, and `port`). `--url` asks elsewhere; with neither a config nor `--url` they ask `http://127.0.0.1:8080`, and say so on stderr (`no ./ot-gateway.json: asking http://127.0.0.1:8080`). Each names the gateway that answered first, and when the config was given and another gateway answers there (a second gateway on the machine, an old SSH tunnel), it says `WRONG GATEWAY` with both names and exits with 1 instead of reporting on the wrong building. When nothing answers there, the `--json` error has `code: "gateway-unreachable"`, the `url` it asked and a `hint`; an answer the CLI cannot read (another release) has `code: "gateway-unreadable"`. `status --json` puts what is wrong in one line first, as `problem` (`2 of 3 devices failing, broker not connected`), next to `ok: false`.

The CLI reads gateways of the previous minor release, so it can be updated before the gateway: against a v0.12 gateway `status`, `history` and `messages` leave out what it does not keep (its events, what reached the broker) and say so, and `events` and `messages --since` say `this gateway runs v0.12.0, the CLI is v0.13.0` with the two ways out: upgrade the gateway, or run the CLI at the gateway's version (`npx ot-gateway@0.12.0`).

`ot-gateway status` prints one line for the gateway, its broker and buffer, and the devices counted. In a terminal it names only the devices that are not ok; `--all` (and a pipe) gives one line per device. A device says how often it is read (`every 5 s`); a failing one says since when and why, and below it the first thing to check for that failure (the status page's device panel has the rest); the broker says since when it is connected or away, with the last error and the failed connects since start. With `--all`:

```
s/b gateway main, up 2 h (since 10:19:30)
  broker mqtt://localhost:1883: connected since 10:19:31, 2 failed connects since start
  2 devices, 1 failing
    ventilation-1  ok       simulator, 0 points every 2 s, read 2 s ago
    energy-meter   failing  modbus-tcp, 4 points every 5 s, failing since 12:18:20 (70 s): could not connect: connection refused by 127.0.0.1:5020
                   check: Is the device switched on and its Modbus TCP server (or its network module) enabled?
```

### People and agents

Every command follows one rule, so neither has to guess:

- **A terminal** gets the short view: counts, and only what needs a look. `--all` shows every device, point, topic or column.
- **A pipe** (a script, an agent's shell) gets the same text in full, and nothing asks a question.
- **`--json`** gets the full result as one JSON document on stdout, a failure too as `{ok: false, error, code, hint, next}`. Progress and banners go to stderr. Nothing asks, and the exit code stays as it is: 1 for a failure, 2 for a usage mistake. `OT_GATEWAY_JSON=1` adds `--json` to every command that takes it, so an agent can set it once per session. `run`, `demo`, `simulate`, `mcp`, `points template` and `points from-ede` take no `--json`: they run until stopped, or what they print is a points list already.
- **`--verbose`** is the log: `run --verbose` prints the gateway's log instead of the overview, as it does under Docker or in a pipe.
- **`--yes`** answers every question with its default (`init`).

Under a coding agent (`AI_AGENT`, `CLAUDECODE`, `CURSOR_AGENT`, `GEMINI_CLI` or `CODEX_SANDBOX` set), a failure and a command's `--help` end with a line pointing at `--json` and `ot-gateway mcp`. Nothing else changes: an agent gets what a pipe gets. `ot-gateway mcp` offers the commands as MCP tools, each result the command's `--json`.

### Many devices

A site has hundreds of devices and thousands of points, so in a terminal every command gives a summary, however few devices there are: it counts them and names only what needs a look, the first few. `status` says `215 devices: 200 ok, 15 failing`, lists the first five that are not ok (a check said once for devices failing the same way) and `and 10 more failing`. `doctor` sums the devices up in one `devices` line (`200 of 215 devices ok, 15 failing`) and names the first five failing ones. `check` prints one aligned line each for the config, broker, buffer, history, status page and devices, as `doctor` does, with the devices and points counted in total (`--all` lists each device with its protocol) and an invalid config's mistakes grouped by what is wrong. `read` prints how many points were read and what failed (`read <device>` shows a device's values), `diff` sums topics up per device, `messages` shows the totals and the topics whose messages did not all reach the broker, and `gateways status` and `gateways points` list the failing devices and the writable points. `--all` lists every device, point or topic there. A pipe, `--json` and the MCP tools always get every one, so scripts and agents see the whole site.

When every device (two or more) stopped answering together, a line says so: called failing within 10 s of the others, or with their last good reads within 10 s of each other, before the first was called failing, each called failing within a minute of its last read (a refused connection is called failing at the next poll, a silent device only after its timeouts and retries). `all 3 devices stopped answering within 6 s of each other: likely a shared cause (power, a switch, the gateway's own network)`. When they all sit on one host (units behind one Modbus gateway, or two devices at one IP), the line names it instead, `both on 10.0.1.20: likely the host itself, its power or its network link`, and the first check under each is that host (`host` in `/api/status`, from the config's `host` or `address`). When the broker sits on that host too (`localhost`, `127.0.0.1` and `::1` are all this machine) and went away within 10 s of the first failure or of its last good read, it is named with them, `all 2 devices and the broker stopped answering within 6 s of each other, all on 127.0.0.1: …`; `events` and the status page's events say it the same way.

A gateway that is fine now still says what happened lately, so an outage that is over is not missed: the alarm points (`alarmWhen` in the config, or a Brick class `Alarm` or `*_Alarm`, or the Haystack tag `alarm`) with the ones that are active or changed in the last 15 minutes (a flapping one with what to check: a fixed rhythm is usually wiring, a contact or a device cycling), and, from the events, each device failure of the last 15 minutes as the data saw it, from the last good read to the first read again, with when the gateway called it failing, the broker outages (each with its span, how long and the failed connects during it, so they read as one problem), and energy counters that went back or jumped:

```
plant-1/hall-a gateway main, up 6 h (since 08:02:11)
  broker mqtt://broker.lan:1883: connected since 14:21:40
  buffer: 0 of 100,000 messages waiting
  3 devices
    energy-meter  ok       modbus-tcp, 4 points every 5 s, read 3 s ago
    pv-inverter   ok       modbus-tcp, 3 points every 5 s, read 1 s ago
    ahu-1         ok       bacnet-ip, 6 points every 10 s, read 4 s ago
  3 alarm points, 1 active
    ahu-1/filter-alarm            ACTIVE since 14:24:02 (8 min), raised 1 time in the last 15 min
    energy-meter/breaker-tripped  off since 14:22:30, raised 1 time in the last 15 min
  2 devices failed in the last 15 min, see ot-gateway events:
    energy-meter  no data 14:19:58–14:22:40 (2 min 42 s), detected 14:20:03
    pv-inverter   no data 14:20:01–14:22:44 (2 min 43 s), detected 14:20:06
  broker connection lost once in the last 15 min (14:20:01–14:21:40, 1 min 39 s, 6 retries), see ot-gateway events
  energy-meter/energy-total at 14:22:41: counter went back from 12000.5 to 4270 kWh: meter reset or replaced?
```

A failure's data stops at the device's last good read, a poll or more before the gateway calls it failing (after its retries and timeouts), so `no data` starts at that read and `detected` says when the failure was noticed: the same span `history` shows as a gap. Events from a gateway before this have neither time, and `status` then prints the one summary line it printed before (`2 devices failed in the last 15 min (14:20:03–14:20:06: energy-meter, pv-inverter)`).

An active alarm does not make `status` exit with 1: the exit code is about the gateway's health, and an alarm is the building's state. A script that acts on alarms adds `--fail-on-alarm`, which also exits with 1 while an alarm point is active (`error: 1 alarm active: ahu-1/filter-alarm` on stderr), or reads `alarmsActive` from `--json`.

It exits with 1 while a device is `failing` or `late` (`ok`, but no read for three poll intervals and at least 15 s: a stuck polling cycle, as on the status page), or while the broker is not connected after a connection was lost or a connect failed or was refused. A gateway that has just started is fine: devices `starting`, and the broker line says `connecting (started 2 s ago)` until the first connect succeeds or fails. So a script or an agent can tell from the exit code alone. `--json` prints `/api/status` with `ok: true` or `false` and `alarmsActive` (how many alarm points are active now; `ok` does not count them) in front, each failing device with `hints`: `{meaning, checks}`, the checks most likely first, and `recent`: `{windowMs, failedDevices, from?, to?, brokerOutages, brokerOutageSpans?, outages?, counters?}` (`brokerOutageSpans`: `[{from, to?, downMs?, retries?}]`; `outages`: `[{device, lastReadAt?, detectedAt, recoveredAt?, noDataMs?}]`; `counters`: the counter events below). A device in `/api/status` has `host`, the host it is read at. In `/api/status`, a failing device has `failingSince`, `lastError` and `failures` (failed polling cycles in a row); `lastSuccess` is when the reads of the device's last successful polling cycle came back, and it stays while the device fails. A point's `ts` can be newer than `lastSuccess`: a change-of-value notification or a pushed value arrives between cycles. The broker has `disconnectedSince` and `lastError` while it is away, `connects` (successful connects) and `failedConnects` (dials that failed or were refused) since start. The broker line leaves `failedConnects` out when the outages listed below account for all of them (`retries` on their `broker-connected` events).

`ot-gateway events` prints what changed, oldest first, in this machine's clock time, after the gateway's name. The gateway's start also says how the run before it ended: `the run before stopped cleanly at 03:12:40` (a `docker compose down`, an upgrade, Ctrl-C), or `the run before (started 01:00:02) did not stop cleanly: a crash, a power cut or the OOM killer` (`previousRun` in `--json`, without `stopped` for the second). The gateway keeps this in `ot-gateway-run.json` next to its outbox (or its history), two small writes per run, each given up after 5 seconds so a card that hangs cannot hold the gateway's start or stop; a gateway with neither cannot tell. When `--since` reaches back past the gateway's start, a first line says so, `the gateway started at 14:12:02: nothing is known before that`, and `--json` has `gatewayStarted` and `from` (where the events it lists can begin: the window's start, or the gateway's when that is later):

```
plant-1/hall-a gateway main at http://127.0.0.1:8080
14:20:01  broker                        disconnected: connection closed by the peer
14:20:03  energy-meter                  failing: no answer within 2000 ms (last read 14:19:58)
                                        check: Is the unit id in the config the device's? Many answer only to theirs (often 1, sometimes 255 over TCP).
14:20:06  pv-inverter                   failing: could not connect: host unreachable 10.0.4.21:502 (last read 14:20:01)
                                        check: Is the device switched on and its network cable plugged in (link light)?
                                        2 devices (energy-meter, pv-inverter) stopped answering within 3 s of each other: likely a shared cause (power, a switch, the gateway's own network)
14:21:40  broker                        connected again after 99 s, 1,204 messages waiting in the buffer at reconnect
14:22:30  energy-meter/breaker-tripped  alarm raised (value true)
14:22:31  buffer                        drained: 1,266 messages delivered from the buffer since the broker came back: the 1204 waiting at reconnect and 62 queued behind them
14:22:40  energy-meter                  answering again: no data 14:19:58–14:22:40 (2 min 42 s), detected 14:20:03
14:22:41  energy-meter/energy-total     counter went back from 12000.5 to 4270 kWh: meter reset or replaced?
14:22:44  pv-inverter                   answering again: no data 14:20:01–14:22:44 (2 min 43 s), detected 14:20:06
14:23:30  energy-meter/breaker-tripped  alarm cleared after 60 s (value false)
14:24:02  ahu-1/filter-alarm            alarm raised (value true)
```

Under each failure is what to check for it, by the device's protocol and the failure's reason, as `status` gives it for a device failing now; after several devices that stopped answering together (as `status` groups them), a line says they likely share a cause. A device that read fine earlier in this run (`answeredBefore` on its `device-failing` event, `lastSuccess` in the status), or one of such a group, gets power, the switch, the cable and a restart first and the config's checks last: its config worked. Only a device that never answered gets the config's checks first. A failure on its own, and the first of such a group, lists the first three checks (`check:`, then `then:`); the others in the group list only the first, since they share the cause. In `--json` each failure has `hint` (`{meaning, checks}`) and, in such a group, `sharedCause`. A BACnet device gets BACnet's checks: its device instance, BACnet/IP on UDP 47808 (or the port in its `address`), broadcasts that do not cross routers (a fixed `address`, or `bacnet.bbmdAddress`), a BACnet router in between, and a firewall on UDP 47808. Durations under 10 minutes are exact (`2 min 5 s`), longer ones rounded.

A failure says when the device's data stopped (`lastReadAt`, its last good read) beside when the gateway called it failing (`at`); its recovery says how long there was no data (`noDataMs`, from that read to the first read again, the detection delay included), when it was detected (`failingSince`) and how long it was called failing (`downMs`, as before). A gateway from before this, or a device that never read, has only `downMs`, printed as `ok again after 3 min`.

An energy counter (a point in Wh, kWh, MWh, GWh or J) only rises. When a read is lower than the one before (`counter-went-back`: the meter was reset or replaced, or another device answers at its address), or rises more than 10 times faster than the counter's fastest rise of the last hour, and by more than 1 kWh and 0.1 % of its reading (`counter-jumped`, with `elapsedMs` and `usualPerHour`), it becomes an event with the point, its unit and both readings; the value is published all the same. A counter is judged by its pace only after 5 minutes and 5 rises, so a gateway that just started does not guess, and an outage allows its own length at that pace (two minutes without reads, ten times two minutes' rise). Before that, a rise within an hour of more than 10 % of the reading itself is a jump too (without `usualPerHour`), when the reading is at least 100 kWh: a reading is everything the meter counted since it was installed, so adding a tenth of it within an hour means a meter installed or reset today, while a new meter near 0 is left alone. It reads `counter jumped from 12055 to 24936 kWh: rose by 12881 kWh in 1 min 33 s, 1.1× its reading: …`. A point whose id or name says it counts per day (`today`, `daily`) falls at midnight, which is not reported, and is not judged by its share of the reading, which is only today's use. One event per episode: further implausible reads of the point are counted, not listed, until it has read plausibly for 15 minutes, and all counters together list at most 30 events in 15 minutes. Every one is counted in `ot_gateway_counter_implausible` (by `kind`, `went-back` or `jumped`). They are in `/api/events` as `valueEvents`, beside `events` and in the same sequence of ids, so an older reader of `events` is not surprised by them.

`--since 10m|2h|1d|all` sets how far back (default `1h`), `--json` gives `{ok, gateway, now, capacity, dropped, events}`, the counter events among them. `--follow` (`-f`) then prints each new event as it comes, asking every 2 s, until Ctrl-C or for `--seconds N`; with `--json` it prints one event per line (NDJSON). It says on stderr when the gateway stops answering and when it is back, and when the gateway restarted. The events are the gateway started, a device failing (with its reason and error) and ok again (with how long it was down), the broker lost (once per outage, with the error) and connected (with how long it was away and how many messages waited in the buffer at that moment), the buffer drained (with how many messages went from it to the broker since the broker came back, and how that adds up: the ones waiting at the reconnect, as its event said, plus the values queued behind them while they went out, less any the buffer dropped meanwhile; the status page says the same: `Buffer emptied: 1,266 values from it reached the broker, the 1,204 waiting at the reconnect and 62 read meanwhile`), and an alarm point raised (`first: true` when it was already active at its first read) or cleared (with how long it was active). An alarm point whose device stopped answering is not known to be off: when the device answers again, a value that differs from the last one before the outage is `alarm-raised` or `alarm-cleared` with `afterOutage: true` and `unknownMs`, how long its state was not seen (`alarm active when energy-meter answered again (value true), unknown during the 1 min 33 s without data`; the status page: `Alarm off when energy-meter answered again (unknown during the 1 min 33 s without data)`), the change happened at some time during the outage. Such a change is not counted as a raise or in the metrics, and the outage's time is left out of the alarm's on and off times. An alarm that chatters lists at most 6 changes in 15 minutes; then one `alarm-flapping` event says so, its changes are counted instead of listed, and `alarm-settled` comes once it has kept still for 5 minutes, with how many changes were counted. Both carry `pattern`, how it switched over its last 16 changes (`{onMs, offMs, raised, overMs}`: on and off on average, raised how often over how long), which the text gives as `on 30 s, off 30 s, 6 times in 6 min`; `status` shows it for a point while it flaps. All alarm points together list at most 60 events in 15 minutes, so a building full of chattering contacts cannot push the device failures out of the 500 events kept. Every alarm change is counted in `ot_gateway_alarm_changes` (by `transition`, `raised` or `cleared`), and `ot_gateway_alarms_active` is how many are active. The gateway keeps the latest 500 in memory, so they start over on a restart, and serves them as `GET /api/events` (`?after=<id>` for the ones after an event already seen, every one when the gateway has not given that id yet because it restarted; `?since=<ms epoch>` for those at or after a time). Durations are measured on the monotonic clock, so a clock step does not bend them. For more, read the log: `ot-gateway logs --level warn` (below), or `docker compose logs gateway --since 10m` in the gateway's folder.

`ot-gateway history <device>/<point>` prints what a point did lately, from the gateway's history (`history` in the config; [The history](#the-history)): the last 10 minutes in about 10 buckets unless `--since 30s|10m|2h|1d` and `--buckets N` say otherwise, the range ending at the gateway's own clock. A device alone gives all of its points, and several are comma-separated (`meter/power,meter/energy`). Each bucket is a line in local time with the average and its unit, the minimum, the maximum and the number of reads; a stretch without reads is a line of its own: `no reads until the gateway started at 14:44:26` for the stretch before this run's start (why reads stopped in an earlier run, the history alone cannot tell), however the buckets fall, and, while the device was failing in this run, its error from the events (`no reads for 2 min 5 s, until 14:48:01: energy-meter failing: connection refused`). A point read by change of value (BACnet COV, `cov` in `/api/points`) arrives only when it changes, so a stretch without a read while its device answered is a stretch without a change, and says so: it is no change, not missing reads (`no change for 12 min, until 14:40:00 (it comes on change of value)`). A gap of such a point that a device failure overlaps is split: from the device's last good read to its recovery it is the failure's (`no reads for 2 min 13 s, until 18:35:20: heat-pump failing: …`), before and after it is no change. A gap runs from the last read before it to the first read after it, to the second, whatever the bucket width. Two buckets that both have reads hide a short outage between them (93 s across a minute boundary leaves both minutes with reads), so reads more than three poll intervals and 30 s apart from one bucket's last read to the next one's first are a gap too, with the same causes (`19:41:20  no reads for 1 min 33 s, until 19:42:53: energy-meter failing: …`); for a point read by change of value only where a device failure overlaps it. An outage inside one bucket stays hidden, as a bucket keeps only its first and last read: `--buckets` or a shorter `--since` makes them finer. Every bucket is labelled with its start, a whole multiple of its width; the gateway's start is the `no reads until the gateway started at …` line, or, when the range begins in the bucket it fell in, a line of its own after that bucket (`14:44:26  the gateway started, inside the bucket above`). Buckets fall on whole multiples of their width (15 s buckets at :00, :15, :30, :45), so two runs a few seconds apart give the same buckets; the first bucket can begin up to one width before the range asked for. The gateway's answer holds every read up to its `now`, the ones not yet written to its file too (`live: true` in `/api/history`), so the newest bucket is complete; a gateway from before this answered from its file alone and printed `not written yet` for its newest half minute. `--json` gives each gap a `cause` when it is known: `{kind: "gateway-start", started}`, `{kind: "device-failing", since, error}` or, for a point read by change of value, `{kind: "no-change"}`. The heading says whether the buckets come from every read (buckets finer than a minute, or a range of an hour or less, that starts within the last day: so the default 10 minutes end at now) or from the per-minute rollups. The newest bucket, when it reaches past the end of the range, is still filling and is marked `so far` (`soFar: true` in `--json`):

```
plant-1/hall-a gateway main at http://127.0.0.1:8080: the last 2m, until 18:06:53

pv-inverter/ac-power (PV inverter AC power, kW): 12 s buckets from every read
  18:04:48  no reads until the gateway started at 18:05:57
  18:05:48  avg 3.398 kW  min 2.984  max 3.812  (2 reads)
  18:06:00  avg 6.379 kW  min 4.649  max 7.746  (6 reads)
  18:06:12  avg 7.486 kW  min 6.485  max 7.993  (6 reads)
  18:06:24  avg 3.76 kW  min 1.779  max 5.777  (6 reads)
  18:06:36  avg 0.366 kW  min 0.009  max 1.135  (6 reads)
  18:06:48  avg 0.698 kW  min 0.464  max 0.932  (2 reads)  so far
```

A switch or an alarm (a point whose value is true or false) reads as on or off per bucket instead of an average, followed by when it changed, from every read (within the last day; the text lists the first 20, `--json` up to 200):

```
energy-meter/breaker-tripped (Breaker tripped): 1 min buckets from every read
  14:22:10  on in 8 of 12 reads
  14:23:10  on in 4 of 12 reads
  14:24:10  off, all 12 reads
  ...
  14:31:10  off, all 5 reads
  changes, from every read:
    14:22:10  off at the first read in this range
    14:22:30  switched on
    14:23:30  switched off
```

`--json` gives `{ok, gateway, now, since, series}`, each series as `/api/history` returns it plus the point's `name`, `unit` and `unitLabel`, `boolean: true` for a switch, and its `gaps` (`[{from, to, emptyFrom, emptyTo, cause?}]`, Unix ms: `from` and `to` the last read before the gap and the first after it, `emptyFrom` and `emptyTo` the edges of the empty buckets). A gateway without a history, or a point it does not have, is said in words with what to do (the closest point id, or the `history` block to add).

### What the numbers mean

"Reached the broker" means one thing everywhere: `delivered` in `/api/messages`, per topic and in `ot-gateway messages`' total, and on the Messages tab. `broker.published` is not that number: it counts values sent on, also into the buffer, and no `$meta` or health. After an outage it can be lower than the messages' "reached the broker" (which counts `$meta` and health too) or higher (values still in the buffer); compare it with the messages' `values` instead.

- **`broker.published`** (`/api/status`, gateway-wide): point values the pipeline sent on since start, to the broker or into the buffer; values only, and not "reached the broker". The status page's Broker card calls it "Values sent (to broker or buffer)". **`broker.publishFailures`**: publishes that failed with nothing keeping the message: health and `$meta` while the broker was away (retained, so never buffered; the latest goes out again on reconnect), values without a buffer or that the buffer could not store, and messages the broker refused. It is not a loss count: a failed polling cycle or `$meta` batch counts once, and the retained ones are sent again. `buffer.droppedBy.lost` is something else, rows lost with a corrupt or replaced buffer file. Per message, `/api/messages` tells these apart (`notSent`, `lost`).
- **`buffer`**: `written` went into the outbox while the broker was away (or behind older rows), `delivered` came out of it to the broker, `dropped` were given up on, by reason in `droppedBy`; `rows` wait now.
- **`/api/messages` `count`** (per topic): messages the gateway published on that topic since it started, also while the broker was down. **`delivered`**: of those, and of ones the buffer kept from before a restart, how many reached the broker (QoS 1 acknowledged by it, QoS 0 written to its connection), straight or from the buffer. **`notSent`**: retained messages (health, `$meta`) not sent because the broker was away. They are never buffered, and nothing is missing: the broker gets the latest when the gateway reconnects. **`lost`**: messages not sent and kept nowhere (a value without a buffer or one the buffer could not store, a command result, one the broker refused). The rest, `count - delivered - notSent - lost`, waits: in the buffer (or dropped by it, when `buffer.dropped` is above 0), or for the broker without a buffer. `ot-gateway messages` and the Messages tab say each part in words: `12 waiting in the buffer`, `5 not sent while the broker was away: retained, not buffered, the latest goes out on reconnect`, `2 lost: not sent, not buffered`. After an outage with a buffer, once it drained, only the `notSent` of health and `$meta` is left, and it is no loss.
- **`broker-connected` `buffered`**: rows waiting at the moment of the reconnect. **`buffer-drained` `delivered`**: messages that went from the buffer to the broker since that reconnect; `buffered` repeats the reconnect's count and `queued` is how many values were stored behind them meanwhile, so `delivered = buffered + queued`, less any the buffer dropped. When the buffer fills and drains again on the same connection, the next event counts from the last drain (`buffered` 0).

### The API's answers

All times are Unix ms on the gateway's wall clock; `now` in an answer is the gateway's clock when it answered. The CLI's `--json` adds a local ISO string next to each (`atLocal`, see [The CLI from npm](#the-cli-from-npm)); the API does not.

- `GET /api/status[?points=none][&alarms=recent|none]`: `{site, building, id, since, now, broker, buffer?, host?, devices: [{id, protocol, host?, status, pollIntervalMs, reason?, failingSince?, lastError?, failures?, lastSuccess?, pointCount, points: [{id, name, unit?, writable, value?, ts?, alarmWhen?, alarmActive?}]}], alarms?: [{device, point, alarmWhen, active?, since?, raised, flapping, pattern?}], commands}`; `alarms` lists every alarm point, also with `points=none` (not with `alarms=none`; `alarms=recent`, which the status page asks for its Alarms badge, lists only those active, flapping or raised in the last 15 minutes and needs a gateway of this release or later, which an older one answers with 400), `raised` counting the last 15 minutes.
- `GET /api/points`: `{points: [{device, id, name, unit?, writable, topic, source, read, cov, publish, limits?, scaling?, brick?, haystack?}]}`, every configured point in config order.
- `GET /api/values?points=device/point,...`: `{readings: [{device, point, value?, ts?}]}`.
- `GET /api/messages`: `{messages: [{topic, payload, truncated, retained, at, count, delivered, notSent, lost}], droppedTopics}`, sorted by topic.
- `GET /api/messages/window?since=<ms>`: the same, with `count`, `delivered`, `notSent` and `lost` from `since` to now in whole minutes (the minute `since` falls in counts whole, at most the last 60 minutes), only the topics with a message in it, and `window: {from, to}` where the counts start and end.
- `GET /api/messages/topic?topic=<topic>&since=<ms>`: the messages the gateway keeps for one topic, newest first (`messages`: `payload`, `truncated`, `at`, `afterMs`: how long after the one kept before it, on the monotonic clock), from `since` when given (measured back from now on the monotonic clock), and `kept`, how many it keeps per topic right now (100 on a site of up to 200 topics, fewer on a larger one, at least 10). An unknown topic has none.
- `GET /api/events[?after=<id>|since=<ms>]`: `{now, capacity, dropped, events: [{id, at, type, ...}], valueEvents?: [...]}`, oldest first; `type` is `gateway-started`, `device-failing` (`lastReadAt?`), `device-recovered` (`lastReadAt?`, `failingSince?`, `noDataMs?`), `broker-disconnected`, `broker-connected` (`retries?`: the dials that failed during the outage it ends), `buffer-drained`, `config-applied`, `config-apply-failed`, `alarm-raised`, `alarm-cleared` (both with `afterOutage?` and `unknownMs?`), `alarm-flapping` or `alarm-settled`; `valueEvents` (present when there are any) are `counter-went-back` and `counter-jumped` (`{device, point, unit?, from, to}`, the jump with `elapsedMs` and `usualPerHour?`, absent when the gateway did not know the counter's pace yet), in the same ring and the same sequence of ids.
- `GET /api/logs[?level=info|warn|error&since=<ms>|after=<id>]`: `{now, lines: [{id, at, level, message, annotations?, cause?, cut?}], maxLines, maxBytes, dropped}`, oldest first: the gateway's recent log lines (below).
- `GET /api/history?device=&point=[&from=&to=&buckets=&changes=true]`: `{device, point, from, to, stepMs, resolution: "read"|"minute", buckets: [{t, min, max, avg, count, first?, last?}], changes?: {list: [{t, value}], truncated}}`, buckets without a read left out, `first` and `last` the times of the bucket's first and last read (absent for minutes rolled up before the gateway kept them), `t` a whole multiple of `stepMs`; `changes` (asked for, and a range that starts within the last day) is the first read and every read whose value differed from the one before, at most 200; 404 without a history, 400 for a point the config does not have.

`ot-gateway messages [device/point]` prints, per topic, how many messages the gateway published since it started and how many reached the broker (from `/api/messages`; [What the numbers mean](#what-the-numbers-mean)), with the last one's time and payload; a point's `$meta` line shows its publish mode (`publish: every read`, or `publish: on change of value (COV)` for a point read by change of value that sends every read) instead of the JSON, and `--json` adds `publish` to a point's topics. A last line adds the topics listed up: `total: 1434 sent (1,420 values, 0 $meta, 14 health), 1429 reached the broker (5 not sent while the broker was away: retained, not buffered, the latest goes out on reconnect)`, with command results and other topics as `other` when there are some; a topic's own line says the same for it, and what did not arrive is split as in [What the numbers mean](#what-the-numbers-mean) (waiting in the buffer, retained and not sent, lost). `--json` has the same as `totals` (`{values, meta, health, other, all, delivered, waiting, notSent, lost}`), with `--since` too. Without `--since` it counts since the gateway started, and says so; `--since 30s|10m|60m` counts only the last minutes (from `/api/messages/window`), up to an hour back, in whole minutes: the heading says where the window starts (`in the last 5m (from 14:27:00, in whole minutes)`), and only the topics with a message in it are listed. For that the gateway keeps a count per topic per minute for the last hour, about half a kilobyte per topic it keeps (at most 2,000), so at most 1.1 MB; `ot-gateway history` has a point's reads over any range. The config comes after the points (`ot-gateway messages meter site-1/ot-gateway.json`, or alone: `ot-gateway messages site-1/ot-gateway.json`), as with `status`, `events` and `history`; `--config` works too. `publish` is the one command whose config is only `--config`, since its arguments are the topic and the payload: it refuses a payload that is the path of a JSON file (`publish <topic> ot-gateway.json` would otherwise send the path, and with `--retain` keep it on the broker) and names `--config`.

```
plant-1/hall-a gateway main at http://127.0.0.1:8080: messages per topic since it started at 08:02:11 (6 h ago)
  energy-meter/active-power        4380 sent, 4380 reached the broker,  last 14:32:08  {"value":12.4,"ts":1794403928000}
  energy-meter/active-power/$meta     1 sent, 1 reached the broker,  last 08:02:12 retained  {"name":"Active power","unit":"unit:KiloW",…}
```

### The log, without Docker

`ot-gateway logs` prints the running gateway's recent log lines, oldest first, in this machine's clock time: the warnings and errors behind `status` and `events` (a value that did not decode, a refused write, why a config saved from the page did not start) in detail, for an operator or an agent on the gateway's machine who cannot run `docker compose logs` (no access to the Docker socket). It asks the gateway of the config, as `status`, `events`, `history` and `messages` do (`[config]`, `--config` or `--url`).

```
plant-1/hall-a gateway main at http://127.0.0.1:8080: warnings and errors
14:18:20  WARN   device failing  device=energy-meter reason=connection error="could not connect: connection refused by 10.0.1.1:502"
14:20:01  ERROR  config from the status page did not start, running the previous one again  error="the broker at mqtt://10.0.0.5:1883 did not accept the connection within 10 seconds"
```

`--level info|warn|error` sets the least severe level (default `info`, everything kept), `--since 10m|2h|1d|all` how far back (default `1h`), `--json` gives `{ok, gateway, now, from, maxLines, maxBytes, dropped, lines}`, and `--follow` (`-f`) then prints each new line as it comes, asking every 2 s, until Ctrl-C or for `--seconds N` (NDJSON with `--json`), as `events --follow` does. A line's annotations follow its message as `key=value`; a failure's cause is under it, its first 4 lines (`--json` has what the gateway kept).

The gateway keeps the lines in memory since it started, next to the log it writes to stdout (which `docker compose logs` reads and the telemetry exports), never instead of it: 300 warnings and errors in 160 KB, and apart from them 200 info lines in 96 KB, so a busy start cannot push a warning out. 500 lines and 256 KB at most, under half a megabyte of memory at its fullest. As the gateway logs a problem when it starts and when it ends, not on every read, that is days of warnings. Debug lines are not kept. A message is cut at 1,000 characters, a cause at 2,000 and an annotation at 200 (`cut: true` says so); `dropped` counts the lines let go. Secrets never reach it: a value the gateway holds as secret prints as `<redacted>` there as on stdout, and the broker password (`mqtt.passwordEnv`) and `OT_GATEWAY_EDIT_TOKEN` are replaced wherever they appear. A gateway older than the command answers `ot-gateway logs` with a line that says so and how to read its log instead.

A command whose output is cut short by its reader (`ot-gateway watch | head`, `events --follow | head -5`) ends there with exit code 0, as a finished command, and closes its connections.

`ot-gateway watch` says when it loses the broker and when it is back; with `--seconds` it exits with 1 when the broker was lost and did not come back. A watch that ends by itself (`--seconds` or `--until-values`) ends with a summary: how many of the config's points sent a value, which did not, which send only on change and have not changed yet, and which are sent less often than the watch lasted and were not due yet (`{"event": "summary", …}` with `--json`). `--until-values` stops as soon as every point due on a timer within the watch has sent a value, and exits with 1 naming the rest when they have not within `--seconds` (by default the slowest point due within two minutes and 30 s, at least 60 s). A point due only after the watch ends, and later than two minutes, is not waited for and not missing (`later`): a 15-minute value does not hold back the answer about every other point, and `status` shows what the gateway read for it; `--seconds` as long as its interval waits for it. A watch that saw no value because none was due exits with 1 and `values-not-due`. When `watch`, `broker` or `publish` cannot connect, the `--json` error has a `code` (`broker-unreachable`, `broker-timeout`, `broker-login-refused`, `broker-refused`; `password-unset` when the config's password variable is empty, `tls-file-unusable`, `broker-certificate` and `client-certificate` for an `mqtts://` broker ([tls](configuration.md#tls)), `no-round-trip` from `broker`, `broker-lost` from `watch`) and a `hint`, what to check. A retained message the broker keeps from another gateway, or for a device or point the config does not have (an older config's), is marked, `retained (from gateway old-pi)` or `retained (point not in this config)` (`"stale"` in `--json`), and the first one prints, once, how to clear it: `ot-gateway publish <topic> --retain`. The gateway clears the `$meta` of its own points that are gone by itself; the rest it leaves, as nothing says whose they are now.

### A bundle for an issue report

`ot-gateway support` in the gateway's folder writes one Markdown file, `ot-gateway-support-<date>-<time>.md`, with what a report needs first: the CLI's version and the host (OS, CPUs, memory, whether it runs in a container, the time zone), the config file and whether it is valid, which `OT_GATEWAY_*` and `OTEL_*` variables are set (names only), and from the running gateway its status, the events of the last 24 hours and every log line it keeps. A section it cannot fill says why (no config, the gateway not running), so it works while something is broken. `--output report.md` names the file, `--output -` prints it, `--url` asks a gateway elsewhere, `--json` says where it went and what each section holds.

The broker password, `OT_GATEWAY_EDIT_TOKEN`, `OT_GATEWAY_PAGE_PASSWORD`, the values in `ot-gateway.env` whose names say they are secret (`*PASSWORD*`, `*TOKEN*`, `*SECRET*`, `*KEY*`), the OTLP headers, credentials in a URL and config keys that hold a secret are replaced by `<redacted>`. Device addresses, ids and names stay, as they are what the report is about: read the file before you attach it.

### Report a bug

When ot-gateway itself does something wrong, `ot-gateway report` turns it into an issue on GitHub. It is made for the agent that set the gateway up: the agent hits the bug, writes it up, shows you the text, and files it only after your yes. Nothing is sent on its own, there is no setting that files without asking, and ot-gateway sends no usage data.

```bash
ot-gateway report draft --title "read fails on a float64 input register" \
  --what "$(cat output.txt)" --command "ot-gateway read meter/energy" --code invalid-response \
  --ruled-out "the same register reads correctly with probe"
ot-gateway report send ot-gateway-report-20261127-101500.md         # what it would file, and how
ot-gateway report send ot-gateway-report-20261127-101500.md --yes   # file it
```

`report draft` writes the issue text to `ot-gateway-report-<date>-<time>.md` and files nothing. Besides `--title` and `--what` (the lines that show the failure) it takes `--expected`, `--steps`, `--ruled-out`, the failing `--command` with its `--code` and `--error`, and for a bug about one device `--device <id>` (its protocol is added) and `--model` (vendor, model, firmware). It adds the versions of ot-gateway and Node and the OS, and tells you three things before you file: whether a newer release is out, what the code means when it is one `explain` covers (most failures on a site are wiring, an address or the config, not a bug), and which issues carry the same fingerprint already.

An issue is public, so the text is stricter than the support bundle's. Replaced by placeholders, in everything the draft holds:

| What                                                                                                                              | Becomes                                                       |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| the config's site, building, gateway id (unless `main`), device ids, point ids and names                                          | `site-1`, `building-1`, `gateway-1`, `device-1`, `point-1`    |
| IP addresses (not loopback), MAC addresses                                                                                        | `ip-1`, `mac-1`                                               |
| host names: the broker's, a device's, the status page's, this machine's, and any URL's host                                       | `host-1`, `this-machine`                                      |
| the broker's login and client id, e-mail addresses                                                                                | `broker-login`, `client-id`, `email`                          |
| the home folder in a path, and the folders below it but the last (a customer's, a site's); a file in the home folder itself stays | `~/…/data/buffer.sqlite`, `/home/user/…`, `~/ot-gateway.json` |
| secrets, as in the support bundle, and a URL's credentials                                                                        | `[redacted]`                                                  |

What stays is what a bug is about: the protocol, register addresses and types, BACnet object types and instances, the device's vendor and model, versions. A frame's bytes (`response 00:01:00:00:00:05:01:03`) and a version with four parts (`firmware 2.1.0.14`) are left as they are, although they look like addresses. A name the config does not hold (a person, a street, a customer in a sentence) cannot be found, which is why you read the text first. A word of yours that happens to be an id in the config is replaced too: a device called `meter` turns "the meter" into "the device-1".

The fingerprint is twelve hex digits made from the code, the command and the error with numbers and placeholders taken out, so the same bug has the same fingerprint on another site. `draft` searches the repository's issues for it (the one request it makes, without a login) and lists what it finds; `report send <draft> --to <number>` then adds your report to that issue as a comment instead of opening a second one.

`report send` runs the same replacements over the draft once more, so a line you added by hand is covered, and then:

- with the [GitHub CLI](https://cli.github.com) signed in (`gh auth login`) it says what it would file, where and under which account, and with `--yes` files it (when `gh` does not finish within 30 seconds, the code is `report-unconfirmed`: look at the repository's issues before sending again);
- without it, or with `--link`, it prints a link that opens GitHub's issue form with the text filled in, for you to submit in a browser;
- without a GitHub account, the file is the report: pass it on to whoever supports the gateway.

The same two steps are the MCP tools `report_draft` and `report_send`, which files only with `confirmed: true`. The setup guide's "Report a bug" tells an agent when to offer a report and to ask first.

## Health on MQTT

The gateway keeps a retained message on `v1/site/building/$gateway/<id>/health`: `online` with every device's status, last successful read and, for a failing device, `failingSince`, refreshed every `healthIntervalMs` and within a second of a device changing status (at most one such refresh a second), and `offline` (its MQTT last will) when it stops or loses the broker. Alert on that topic from whatever reads the broker.

The `online` message also carries `host`, the machine's last sample (below): `memoryBytes`, `eventLoopLagMs`, `clockSteps`, and where the machine can tell, `temperatureC`, `throttled` with `throttledWatched` (the conditions the Pi lets the gateway see, below) and `diskFreeBytes`. So a fleet can be watched from the broker alone, without Grafana.

### Every gateway on a broker

`ot-gateway gateways` reads those retained messages back, from any machine that reaches the broker, with no config, status page or database: the topics are the source of truth. [See your whole fleet](fleet.md) shows it with example output and an AI agent.

```bash
export OT_GATEWAY_BROKER_URL=mqtts://broker.example:8883   # with OT_GATEWAY_BROKER_PASSWORD: the password goes to that broker only
ot-gateway gateways list --broker mqtts://broker.example:8883 --username viewer   # every gateway: online or offline, its devices by status
ot-gateway gateways status v1/site-1/building-a/main --broker mqtts://broker.example:8883 --username viewer   # one gateway: each device and why it fails, its machine
ot-gateway gateways points main --broker mqtts://broker.example:8883 --username viewer --json             # its points from their retained $meta: topic, name, unit, writable
```

`list` reads every `{prefix}/$gateway/+/health` (one subscription per prefix depth, `+/$gateway/+/health` to `+/+/+/+/+/+/+/+/$gateway/+/health`; `v1/+/+/$gateway/+/health` with the default prefix) (one line per gateway: `online` with its devices, since when it runs and its last heartbeat, or `offline` with `shutdown` or `connection-lost`). `status` reads one gateway's health and exits with 1 when it is offline (`gateway-offline`), a device fails (`gateway-unhealthy`) or its health is not a message this CLI reads (`health-unreadable`: likely a newer release). `points` reads the retained `$meta` under the gateway's site and building that names it (or, from releases before `$meta` named its gateway, that belongs to one of its devices). A gateway is `v1/site/building/id`, or its id alone when no other gateway on the broker has it (`gateway-ambiguous` names the ones that do). The broker is `--broker`, or the one in `./ot-gateway.json` (`--config` for another); with `--username` the password is read from `OT_GATEWAY_BROKER_PASSWORD`, from `ot-gateway.env` too, never from a flag, and sent only to the broker `OT_GATEWAY_BROKER_URL` names (the same scheme, host and port; from an env file, the same file as the password): `--broker` naming another one fails with `broker-password-held` before it dials. They only subscribe, so a broker user that may read `v1/+/+/$gateway/+/health` and `+/+/+/+/$meta` is enough; a broker that refuses those subscriptions is `subscribe-refused`, not an empty list. Each waits `--wait` seconds (2 by default) for the retained messages after subscribing; `--json` gives `gateways[]` (`name`, `site`, `building`, `id`, `status`, `reason`, `contract`, `since`, `ts`, `devices[]`, `host`), `gateway` for `status`, and `points[]` (`topic`, `device`, `point`, `name`, `unit`, `writable`).

## A gateway on two networks, operated over a VPN

A common field setup: the gateway's machine has an uplink (its way to the broker and to you) and a second network for the building's devices, often a VLAN interface on the same port (`eth0.20`), and you work on it from a laptop elsewhere, over a VPN such as Tailscale or WireGuard. A broadcast does not cross the VPN: it carries packets to one address, never to a subnet. So run the CLI on the gateway's machine, where the BACnet network is, not on the laptop:

```bash
ssh gateway ot-gateway doctor network      # its networks, each with its subnet and broadcast, and the BACnet devices that answered on each
ssh gateway ot-gateway discover            # Who-Is to every network of the machine; or --interface eth0.20 for that one only
ssh gateway ot-gateway discover --bbmd 10.20.0.5   # from a VLAN without a BBMD: register with the devices' BBMD as a foreign device first
```

`doctor network` needs no config. It lists each LAN (`eth0.20  192.168.20.14/24, broadcast 192.168.20.255; 12 BACnet devices answered`), the VPN link as one that reaches addresses but carries no broadcast, and with `./ot-gateway.json` (or the config named, `doctor network site-1/ot-gateway.json`) whether `bacnet.broadcastAddress` is the broadcast of one of these networks. `discover` asks every network, says which one each device answered on, and saves each device with its `address`, so the running gateway reads it there whatever network it is on.

That matters because the running gateway keeps one `bacnet.broadcastAddress`. With the default, `255.255.255.255`, its Who-Is for a device without an `address` leaves through the default route's network only, the uplink here, and never reaches the VLAN: `doctor` warns about such devices (`bacnet-several-networks`) and names the `config set devices.<id>.address` to run. A broadcast in the config that is no network of this machine (a config copied from another site), while devices without an `address` rely on it and no `bbmdAddress` is set, is the warning `bacnet-broadcast-off-network`: a remote directed broadcast can be deliberate, so doctor does not fail on it.

Everything else works over SSH as on the machine itself: `ssh gateway ot-gateway status`, `… events --since 1h`, `… logs --level warn`, `… read`. The status page listens on loopback; open it on the laptop through a tunnel:

```bash
ssh -L 8080:127.0.0.1:8080 gateway
```

and `http://127.0.0.1:8080`.

## The machine

Every 15 seconds the gateway samples itself and the machine under it, natively and in a container alike (it reads `/proc/self`, `/sys` and Node, needs no privileges and runs no commands). The status page's Machine card sums the machine up while it is fine (processor, memory, temperature); when the power supply is too weak, the Pi throttles, it runs at 80 °C or more, the disk has under 64 MB free or the gateway stalls or runs above 90 % CPU (after its first minute, which is busy with starting up), a notice at the top says so and what to do (the raw sample is in `/api/status`); telemetry exports it (`ot_gateway_process_*`, `ot_gateway_event_loop_lag_seconds`, `ot_gateway_host_*`, `ot_gateway_clock_steps_total`, `ot_gateway_buffer_disk_free_bytes`, and per device `ot_gateway_driver_request_seconds_total`); the health message carries the essentials. Each problem is logged when it starts and when it ends:

| Log line                                    | What it means                                                                                                                                                                                                                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `event loop stalled`                        | Something blocked the gateway's one thread for a second or more: every device, keepalive and deadline waited. On a Pi, usually a slow SD card under a large outbox write, or swapping.                                                                                           |
| `host reports a power or thermal condition` | The Raspberry Pi firmware reports under-voltage, a capped frequency, throttling or the soft temperature limit. Under-voltage is a weak power supply or cable, and the most common cause of a corrupted SD card: fix it before anything else. Cleared after a minute without one. |
| `host is hot`                               | The SoC reached 80 °C (a Pi 4 throttles from there). Use a case with a heatsink, or a fan.                                                                                                                                                                                       |
| `the outbox's disk is nearly full`          | Less than 64 MiB free where the outbox lives. The gateway keeps publishing directly while the broker takes values, but cannot buffer an outage.                                                                                                                                  |
| `wall clock stepped`                        | NTP set the time: normal once after boot on a machine without a real-time clock. Timestamps jump with it; deadlines and retries do not. Steps without a reboot mean a flaky time source.                                                                                         |

The gateway reads the firmware's flags every second, so a dip between two samples is not missed. What it can read depends on the kernel. The kernel's voltage driver asks the firmware every two seconds and clears what the firmware remembered each time, so neither the gateway nor `vcgencmd get_throttled` sees anything older than two seconds, on any Raspberry Pi kernel. Raspberry Pi kernel 6.12 and later (6.12 builds since March 2025, and so all of Raspberry Pi OS 13) also stopped showing programs the firmware's whole report, and pass on only the under-voltage alarm; 6.6 and older still show it, and the kernel logs a one-time `deprecated, use hwmon sysfs instead` warning with a backtrace when the gateway first reads it, which is harmless. There the gateway reports under-voltage alone (`throttled.watched` in the status and `throttledWatched` in the health message are `["under_voltage"]`; with `--log-level debug` the log also names the source the gateway found), and `ot_gateway_host_throttled` has no series for the other conditions rather than a 0. On every kernel the record since boot is the kernel log: `journalctl -k -g voltage`.

[raspberry-pi-testing.md](raspberry-pi-testing.md) is how to test a gateway on a Pi before it goes into a building.

## Telemetry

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

Records are written once a second and never hold up the gateway. The folder stops growing at 500 MB, or at half the free space of its disk when that is less, with one warning; a write that fails (a full disk) stops the recording with one warning and the gateway runs on. Where the config's folder is read-only (the systemd unit's `/etc/ot-gateway`), debug mode runs without a recording and says so (`debug-recording-off`). The manifest is written again every minute, so a power cut leaves its totals. In the pcap, the gateway's own address is the one its BACnet socket is bound to (`0.0.0.0` unless `bacnet.bindAddress` is set), and a datagram whose send failed is left out; its request span has the error. The folder holds the site's data as it is (addresses, names, values): keep it on the laptop, and share the copy `debug export` makes (below).

Four commands work on the recordings, the newest in `debug/` next to the config unless one is named:

```bash
ot-gateway debug note "unplugged the router to the 2nd floor"   # what you did or saw, with the time, into the running recording
ot-gateway debug analyze                  # what went wrong: failing and slow requests per device, failed cycles, unreadable datagrams, resends, warnings, memory, the notes (--json: each finding with its kind and subject, the same in every release whatever its wording)
ot-gateway debug export                   # a copy that can leave the building, as <folder>-shared beside it (--output <folder>)
ot-gateway debug fixture --name rpm-abort-on-one-object   # in a checkout: the shared copy as a regression test in apps/gateway/test/recordings/
ot-gateway simulate bacnet --replay debug/2026-12-15-062059 --port 47810   # the recorded devices again, at a desk
```

`debug export` replaces in every file the site, the building, the broker's host name and every device's and point's id, name and MAC from the config (`site-1`, `device-2`, `point-7`, `name-3`, any case), every IPv4 address (each /24 of the site becomes one /24 of 198.18.0.0/15, the benchmarking range no building uses, its last byte kept, so who shares a subnet still shows; in `bacnet.pcap`, the frames' hex and a routed device's MAC too), the text of every character string in a BACnet frame (object names, descriptions, a vendor's name, text under a service's own tag such as Who-Has' object name or a password: `*` of the same length, so the frames still decode; a segment of a segmented answer is blanked whole), the machine's name, its IPv6 addresses, and in a path under a home folder (`/Users/<name>`, `/home/<name>`, `/root`, `~`) the user's name and every folder but the last (`/Users/user/…/data/history.sqlite`), since a folder is where a person keeps a customer's or a site's name. A path elsewhere (`/etc`, `/var/lib`) stays whole. A path with a space in a folder's name is taken whole where it is a value of its own (`folder`, `configPath`) or stands in quotes; bare in a sentence it ends at its first space, where nothing below the home folder is kept and a folder name after the space stays. The key back to the site's names stays in the recording (`export-map.json`). It cannot know a value a device sent as text in a log line or a name typed into a note: read the copy before it goes. It ends by looking, without regard to case, for every name and address it replaced in every file of the copy, keys and pcap headers included, and exits 1 (`debug-export-leftovers`) when one is left.

`simulate bacnet --replay` answers on one port as every device of a recording or its shared copy: each confirmed request with the answer recorded for the same request (only the invoke ID may differ; a device behind a router is told apart by its network and MAC), the recorded answers in turn so values move as they did, Who-Is with the recorded I-Ams. A request the recording has no answer to gets none, as a device that did not answer, and answers that came in segments are left out. Two devices on one network asked the same object in the same bytes cannot be told apart: it says how many such requests there are, and their answers come in turn. It prints the `config set` commands that point the config's BACnet devices at it (on a shared copy, with its placeholder ids).

`debug fixture` turns a recording into a regression test, in a checkout of ot-gateway. It takes only a shared copy (the folder itself, or `<folder>-shared` beside the recording; otherwise `debug-fixture-not-shared`) and writes `apps/gateway/test/recordings/<name>/` (`--output` elsewhere): the BACnet devices and points of its config, pointed at the replay, the gateway's BACnet timing, and the datagrams a replay needs (each distinct request with its first four answers, every I-Am once, and up to 50 others, the ones the codec could not read first), without their times. It refuses a fixture over 2 MB (`debug-fixture-too-large`), and when the recording's `export-map.json` is beside the copy, it looks for every name and address of the site in the fixture and removes it again if one is there (`debug-fixture-leftovers`). Every test run then replays each fixture (`apps/gateway/test/Recordings.test.ts`): the codec must read every datagram as it read it on site (one it could not read may read now), and reading every point once through the real BACnet client against the replayed devices, on an in-memory network under the test clock, must give what the fixture's `expected.json` says. The first run writes `expected.json`; read it, then commit the folder. In CI a fixture without one fails. A change meant to change a result is run with `-u`, and the diff of `expected.json` goes in the pull request.

It starts with four lines: until when it lasts, where it records, where telemetry goes (only where an `otlp` exporter and an endpoint are set, as without `--debug`; otherwise nothing leaves the machine) and whether commands are written. `--debug-hours` and `--allow-commands` without `--debug` are refused (`debug-flags`). It ends on its own after `--debug-hours` (8 by default, at most 72) and logs that it did: cycles are sampled again and requests are no longer timed one by one. The log stays at debug level and commands stay refused until the gateway is started again.

On a Mac, run the gateway itself, not in Docker: Docker Desktop does not reach BACnet devices on the LAN. `ot-gateway start --debug` (with `--debug-hours`) runs it in debug mode in the background instead of in a terminal, so an agent can start it and watch it (the MCP server's `start` tool takes `debug: true`; `debug_note` and `debug_export` are tools too, and `debug analyze` goes through `otg`); `restart` starts it again without debug mode.

## Uninstall

With Docker Compose, from the folder with `compose.yaml`; `-v` also deletes the volume with the outbox and the history:

```bash
docker compose down -v
```

Under systemd:

```bash
sudo systemctl disable --now ot-gateway
```

```bash
sudo rm -rf /opt/ot-gateway /etc/systemd/system/ot-gateway.service
```

Then remove `/etc/ot-gateway` (config and secrets) and `/var/lib/ot-gateway` (the outbox) if you no longer need them, and the user with `sudo userdel ot-gateway`.
