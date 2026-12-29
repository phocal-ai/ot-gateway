# Install and upgrade

How to install a gateway on Linux, upgrade it and take it off again, and where its outbox and history live. [Recommended setup](recommended-setup.md) says which install we recommend and why; this page has every detail.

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
curl -fsSLO --retry 4 --retry-all-errors --retry-delay 2 https://raw.githubusercontent.com/phocal-ai/ot-gateway/v0.46.0/packaging/compose.yaml
```

and copy `ot-gateway.json` into a `config/` folder beside it, and `ot-gateway.env` too if the config names secrets (the broker password under `mqtt.passwordEnv`, `OTEL_*` variables). The gateway reads the env file itself, as user 1000, so keep it that user's alone: `chmod 600 config/ot-gateway.env`. The first user of a Pi is user 1000; as another one, let that group read it and you keep it too: `sudo chgrp 1000 config/ot-gateway.env && sudo chmod 640 config/ot-gateway.env`. Check the config with the gateway itself, then start it:

```bash
docker compose run --rm gateway --check /etc/ot-gateway/ot-gateway.json
```

```bash
docker compose up -d
```

The outbox and the history live in a Docker volume, mounted at `/var/lib/ot-gateway`. The image sets `OT_GATEWAY_DATA_DIR` to that folder, so a relative `buffer.path` or `history.path` such as `./ot-gateway-buffer.sqlite` (what `ot-gateway init` writes) lands in it rather than in the config's folder, and so does an absolute one under `/var/lib/ot-gateway`. Either way they outlive the container. Outside the container, relative paths resolve against the config file's folder ([configuration.md](configuration.md)).

`name:` in `compose.yaml` is the gateway's name in Docker: its container has it, and its volume with `_data` behind it. `init` and `up` write `ot-gateway-<site>-<building>` (and the gateway's `id`, when it has one), and the file from the repository has `ot-gateway`, as every folder made by v0.43.0 or earlier does. Keep the name once the gateway has run: under another one it starts with an empty outbox and history.

Compose is for a Linux machine. Docker Desktop on macOS and Windows runs containers in a VM, so host networking does not put the gateway on the building network, and BACnet broadcasts never reach it. There `init` writes no `compose.yaml` and says why, and the gateway runs on the machine itself: `ot-gateway run` in a terminal, or on macOS `ot-gateway start`, which starts it in the background and returns once every point has a value (exit 1 with `code`, `hint` and `next` when they do not come, as `up` does). It writes the process id next to the config (`.ot-gateway.pid`, or `.<name>.pid` for a config named otherwise); `ot-gateway restart` stops and starts it, after a change to the config or `ot-gateway.env`; `ot-gateway stop` stops that process (after checking with `ps` that the pid still names this gateway, since a reboot reuses pids; when `ps` cannot say, it leaves the process alone with `code: "pid-unconfirmed"`) and `ot-gateway status` shows it. It is not a service: it does not come back after a crash or a reboot, and its log is the gateway's memory (`ot-gateway logs`). To keep a gateway running unattended, put it on a Linux box with Compose.

`compose.yaml` pins a release tag, uses host networking (BACnet discovery and change of value need the building network's broadcasts, and the status page listens on the host's loopback), restarts the gateway after a crash and at boot, gives it 30 seconds to stop cleanly, caps Docker's own log files (it keeps them forever on the SD card otherwise) and holds the container to 768 MB. It mounts `config/`, writable, at `/etc/ot-gateway` and runs `/etc/ot-gateway/ot-gateway.json`, so the status page's Settings tab can save the config ([Editing in the status page](status-page.md#editing-in-the-status-page)); without `config/ot-gateway.json` the gateway stops at once and says how to get one. It mounts `config/` alone, never the folder that holds `compose.yaml`, and runs with no Linux capabilities, a read-only root file system and `no-new-privileges`: a gateway that could write next to `compose.yaml` could change it, or add a `compose.override.yaml` or `.env` there, and Compose would start what it wrote at the next `up`.

```text
~/ot-gateway/
  compose.yaml           # yours: the gateway cannot change it
  points.csv             # a points list, when there is one
  config/                # the gateway's, mounted at /etc/ot-gateway
    ot-gateway.json      # the config (and ot-gateway.json.bak, the one before the last save, and
                         # ot-gateway.json.changed-by, what saved it, for the audit log)
    ot-gateway.env       # secrets, yours alone (chmod 600)
```

A folder made before `config/` (`ot-gateway.json` next to `compose.yaml`) is refused by `up`, `restart` and `upgrade` with `code: "compose-config-name"` and the commands that move it: `mkdir -p config && mv ot-gateway.json* config/ && { [ ! -e ot-gateway.env ] || mv ot-gateway.env config/; }` (and any file `mqtt.tls` or `status.tls` names, as their paths are read from the config's folder), then in `compose.yaml` mount `./config` instead of `.` and set `OT_GATEWAY_ENV_FILE: /etc/ot-gateway/ot-gateway.env` under `environment` in place of `env_file` (its tag stays), and check that no `compose.override.yaml` or `.env` lies beside it. Commands run in the folder find `config/ot-gateway.json` by themselves, and `./ot-gateway.json` where a folder without Compose keeps it at the top. Raspberry Pi OS boots with memory limits off, and Compose then warns `Your kernel does not support memory limit capabilities` and runs the gateway without one: add `cgroup_enable=memory` to `/boot/firmware/cmdline.txt`, restart the Pi and recreate the container ([raspberry-pi-install.md](raspberry-pi-install.md), part 5). The systemd unit's 512 MB limit below needs the same.

Without Compose, the same as one command, from the same folder:

```bash
docker run -d --name ot-gateway --network host --restart unless-stopped --log-driver local \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 \
  -v "$PWD/config:/etc/ot-gateway" -v ot-gateway_data:/var/lib/ot-gateway \
  -w /var/lib/ot-gateway -e OT_GATEWAY_ENV_FILE=/etc/ot-gateway/ot-gateway.env ghcr.io/phocal-ai/ot-gateway:v0.46.0 /etc/ot-gateway/ot-gateway.json
```

The gateway reads `config/ot-gateway.env` itself when it is there. Do not pass it with `--env-file`: the gateway takes from the file only what it needs, and the rest belongs in this command, as `-e`.

### The CLI from npm

The `ot-gateway` command, with the whole gateway inside, needs only Node.js 22.18 or newer: no checkout, Docker or git. It is how to try the gateway, set up a config and check on a running one, from the machine on the building network or a laptop plugged in on site.

npm and pnpm both work. `npx ot-gateway` (pnpm: `pnpm dlx ot-gateway`) runs the latest release with nothing installed; `npm i -g ot-gateway` (pnpm: `pnpm add -g ot-gateway`) keeps it installed as `ot-gateway`. The examples write `npx`:

```bash
npx ot-gateway demo                     # the status page on http://127.0.0.1:8080
npx ot-gateway init my-building         # a few questions → my-building/: compose.yaml, config/ot-gateway.json, config/ot-gateway.env
cd my-building && npx ot-gateway check
```

The CLI reads `ot-gateway.env` from the folder it runs in and from its `config/`, and from the folder of the config a command names, so `run`, `watch` and `discover` find the broker password there; a variable already set in the environment wins. A command that names a config in another gateway's folder takes that folder's file alone. From the file the CLI takes secrets and settings, not what belongs to the shell (`PATH`, `SSH_*`, `GITHUB_*`, `OT_GATEWAY_DATA_DIR` and the like), and says which line it left out. The broker password of a config is sent only when it comes from the `ot-gateway.env` next to that config, or the shell sets `MQTT_PASSWORD`; for a variable of another name set in the shell, set `OT_GATEWAY_BROKER_URL` to its broker as well (`code: "broker-password-held"` otherwise). In the gateway's folder the CLI reads files, not links that lead out of it: a config or an env file that is such a link is refused. For scripts and AI agents, every answer is a flag and `--yes` takes the defaults for the rest, so nothing is asked. Without a terminal on stdin (or with `--json`), `init` never waits for an answer: it needs the folder, `--site`, `--broker` and `--points` or `--devices` as flags, or `--yes` for the defaults; given neither, it writes nothing and exits with 2, naming the flags it needs (`"code": "missing-answers"` and `missing` in its JSON). A cancelled `init` exits 1: `npx ot-gateway init site-1 --yes --site site-1 --broker mqtts://broker.example:8883 --username gateway --points points.csv`. `--json` (on every command but `demo`, `run` and `simulate`; `OT_GATEWAY_JSON=1` turns it on for all of them) prints the result as JSON on stdout, and a failure as `{"ok": false, "error": …}` with exit code 1; logs go to stderr. In the `--json` of `status`, `events`, `history`, `messages` and `logs`, every time stays Unix ms, for scripts, and has the same moment next to it as `<key>Local`: ISO 8601 in the CLI's machine time zone, the one its text output uses, with the UTC offset of that moment (`"at": 1795526463109, "atLocal": "2026-11-24T14:21:03.109+01:00"`). The answer names that zone as `timeZone` (IANA, such as `Europe/Vienna`; the Docker wrapper passes the host's zone into its container as `TZ`, from `/etc/timezone` or `/etc/localtime`, and a `TZ` already set wins). An agent quotes the local string to a person rather than converting the ms, since jq's `todate` gives UTC. A counter event's `from` and `to` are readings, not times, and a history bucket's `first` and `last` have no local string, to keep long series small (its start `t` has `tLocal`). `events --follow --json` and `logs --follow --json` lines have the local strings but no `timeZone`; each string carries its offset. `watch --json` lines carry `at` as ISO 8601 in UTC, not Unix ms, with `atLocal` next to it. The HTTP API (`/api/*`) answers Unix ms only. `init`'s JSON carries what it prints after the config: `notes` (where the broker password goes, what the history takes on disk, and on macOS and Windows why not Docker Compose) `next`, the commands to run next as `{"command", "description"}`, and the status page apart from them: `url` and `page`, the sentence that says what to do there (with no devices yet: add them there, or upload a points list). The text prints each description on its own line under its command. When the folder is not the working directory, every command in `next` names the config's path, so they run from where `init` ran. `check --json` carries the same `next`, `url` and `page` for a valid config (leaving out a points template when the folder has a `points.csv`), and for an invalid one `code: "invalid-config"` with every mistake in `issues: [{path, message}]` (`mqtt.url`, `devices.0.points.2.dataType`); a missing config is `code: "no-config"`. A points list's mistakes (`import`, `init --points`) are `issues: [{line, column, value, message}]`. Run over SSH, `init` adds the tunnel that opens the status page on the laptop (`ssh -L 8080:127.0.0.1:<port> <user>@<host>`, then `http://localhost:8080`); the Docker wrapper passes `SSH_CONNECTION` and `USER` into the container for it. Without `--json`, a failed command prints one line on stderr, such as `error: no points to list; points.csv was not written.`, and exits with 1 (2 for a usage mistake); only `run` and `demo` report a failed start as a log line, like the rest of their log. `init --dry-run` and `import --dry-run` write nothing: they show the config and files, or the devices, that would be written. `npx` (or `pnpm dlx`) runs the latest release; `npm install -g ot-gateway` (or `pnpm add -g ot-gateway`) keeps it installed, and then says when a newer release is out: once a day it asks the npm registry next to a command (never holding it up), keeps the answer in `~/.config/ot-gateway/update-check.json` (`$XDG_CONFIG_HOME/ot-gateway` when that is set), and prints one line on stderr after the command (a failed question is kept too, so a machine without internet asks once a day), `Update available: v0.16.3 → v0.46.0. Run npm i -g ot-gateway@latest`, with `pnpm add -g ot-gateway@<that release>` when pnpm installed it (told by the folder the CLI is installed in, symlinks resolved; yarn and bun get theirs, npm is the fallback). For pnpm the line names the release: with pnpm's `minimumReleaseAge` set, `@latest` quietly installs an older release while the new one is younger than that, and the exact version fails with the reason instead (add `ot-gateway` to `minimumReleaseAgeExclude`, or wait). It stays off for `--json`, `mcp`, `run`, `demo`, `simulate`, `watch` and `--follow`, under `npx`, `pnpm dlx`, `bunx` and `yarn dlx`, without a terminal, in CI, in the container image (which `ot-gateway upgrade` moves instead), and with `OT_GATEWAY_NO_UPDATE_CHECK=1`. To run a gateway unattended, use Docker Compose or systemd.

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

Put the broker password in the env file, under the name the config's `mqtt.passwordEnv` gives (in a gateway's folder, `ot-gateway secret set broker-password` does that, [Secrets](change-config.md#secrets)):

```bash
sudoedit /etc/ot-gateway/gateway.env
```

```bash
sudo systemctl restart ot-gateway
```

## Upgrade

Pull the release, rebuild the status page, run the installer again. It builds the new version in `/opt/ot-gateway.new`, checks the config against it, and only then swaps it in for `/opt/ot-gateway` and restarts the service; `/etc/ot-gateway` and the outbox stay. The gateway is down for the few seconds of the restart (it stops cleanly on SIGINT), and nothing waiting in the outbox is lost.

```bash
git fetch --tags && git checkout v0.46.0
```

```bash
pnpm install && pnpm --filter @ot-gateway/web build
```

```bash
sudo packaging/install.sh
```

Read the release notes for config changes first. If the new version refuses the config, the installer says so and changes nothing: the old version keeps running with its files and config. Fix the config and run it again.

With Docker Compose, `ot-gateway upgrade` in the folder does it all: it finds the newest release (`--to v0.15.0` names one, an older one too), pulls it, checks the config with the new release's own `check` (a config it refuses changes nothing), writes its tag into `compose.yaml` with the digest the registry gave for it (`v0.46.0@sha256:…`, so the tag cannot be moved under the site later; a copy loaded with `docker load`, a moving tag such as `dev` and a release before v0.31.0, whose CLI does not read a pin, keep the tag alone), recreates the container and waits until the points that had a value before have one again from the new release. When they do not come (`--timeout`, 120 s by default), it writes the old tag back, recreates the old release and says why, with the new release's last log line; the exit code is 1 and `--json` has `code: "upgrade-rolled-back"`. `ot-gateway upgrade --check` only says whether a newer release is out. Without internet at the time, `docker load` the image first: when the pull fails, the copy on the machine is used. A site that never has internet is [not supported today](faq.md#can-i-run-it-at-a-site-that-never-has-internet). One `upgrade`, `up` or `restart` changes a folder's gateway at a time: each holds `.ot-gateway-upgrade.json` in the folder while it runs, and another one stops with `code: "upgrade-running"`. A Ctrl-C after the tag was written puts the old release back. An upgrade killed halfway (the power cut, `kill -9`) leaves the lock with the release it moved away from; 30 s after its last sign of life the next `upgrade`, `up` or `restart` writes that release back into `compose.yaml`, starts it and says so (`recovered` in `--json`), before it does its own work. The same goes for a rollback that could not write `compose.yaml` back, on a full disk for example (`code: "rollback-failed"`): once the disk takes writes again, the next command puts the old release back. A tag set in `compose.yaml` by hand since then is left as it is. Each of them leaves `.ot-gateway-deploy.json` in `config/` just before it starts a release, and that release's first event says what started it, in `ot-gateway events` and on the status page: `started (v0.27.0, 3 devices); upgraded from v0.26.1 at 08:13`, `back on v0.26.1 at 08:20 after v0.27.0 failed: …` or `back on v0.26.1 at 08:31: an upgrade to v0.27.0 was stopped halfway` (`deploy` on the `gateway-started` event). The gateway tells it only for its own release, within 15 minutes of the write, and only in the first run after it (it knows from `ot-gateway-run.json`), so a later restart does not tell it again. A rollback's message quotes the failed release's last warning or error from its log, on one line. A command that runs on a full disk, where it cannot rewrite the lock, keeps it alive by the lock file's time, which takes no space, so no other command takes it over while it runs; one that cannot write a lock of its own stops with `code: "upgrade-lock-failed"` and leaves a stopped upgrade's lock where it was.

```bash
ot-gateway upgrade
```

By hand, write the new tag into `compose.yaml` and recreate the container, from the folder with `compose.yaml`; going back is the same with the old one. The file keeps the tag, so a later `docker compose up -d` after a config change stays on it. The config, the outbox and the history stay, and the container stops cleanly first:

```bash
sed -i '/^ *image:/s/OT_GATEWAY_TAG:-[^}]*/OT_GATEWAY_TAG:-v0.46.0/' compose.yaml && docker compose up -d
```

### From a `compose.yaml` that mounts the config file (v0.12.0 and earlier)

Until v0.12.0, `compose.yaml` mounted `ot-gateway.json` alone, read-only, at `/etc/ot-gateway/gateway.json`. Such a gateway runs on with a newer image as before, and its Settings tab says the file is read-only. To edit in the status page, move `ot-gateway.json` and `ot-gateway.env` into `config/` and mount that folder instead: in `compose.yaml`, replace the `ot-gateway.json` volume (the `type: bind` entry with `source: ./ot-gateway.json`) with `config/`, and name the config's new path:

```yaml
command: [/etc/ot-gateway/ot-gateway.json]
volumes:
  - ./config:/etc/ot-gateway
  - data:/var/lib/ot-gateway
environment:
  OT_GATEWAY_ENV_FILE: /etc/ot-gateway/ot-gateway.env
```

or fetch the release's `compose.yaml` again (it has all of it, and keeps the tag it names). Never mount the whole folder: the gateway could then change `compose.yaml`. `config/` must be writable by user 1000 (`ls -ln` shows the owner; the first user of a Pi is 1000). Then recreate the container, from the folder:

```bash
docker compose up -d
```

The outbox and the history stay in their volume. `ot-gateway.env` is in the mounted `config/` now too, where the gateway reads it.

### From a `compose.yaml` with `env_file` (v0.42.0 and earlier)

Until v0.42.0, `compose.yaml` passed `config/ot-gateway.env` to the container with `env_file`. Now the gateway reads it itself, and takes from it only what a gateway needs. An existing `compose.yaml` keeps working: `up` and `upgrade` change only its tag and `--debug`. To take the change over, delete the `env_file` block and add this under `environment`:

```yaml
environment:
  OT_GATEWAY_ENV_FILE: /etc/ot-gateway/ot-gateway.env
  PATH: /usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  OPENSSL_CONF: ""
```

then run `ot-gateway up`. The file must be readable by user 1000 (`up` says so when it is not). The gateway takes no proxy, certificate or loader variable from it (`HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`, `NODE_OPTIONS`): put those under `environment` in `compose.yaml`, which is yours. A value Compose used to fill in (`${NAME}`) is now taken as it is written, and one with a `#` needs single quotes (`'abc#123'`), as `ot-gateway secret set` writes it.

### Folders made by v0.43.0 or earlier: one name for all

Until v0.43.0, every folder's `compose.yaml` had the name `ot-gateway`, so starting a second gateway on a machine replaced the first. Nothing changes for a gateway that runs: `upgrade` and `up` leave its name as it is, and with it its outbox and history. To start from the release's `compose.yaml`, move the old one aside in the same folder: `up` takes the name over from it. For a second one, upgrade the first (`ot-gateway upgrade`), then make the new folder with `ot-gateway init`: a new folder starts on the release of the gateway that runs, and only a release after v0.43.0 gives it a name of its own. Or rename the second folder as below.

## Two gateways on one machine

Each gateway has a folder, and `init` gives each its own name in Docker. They share the machine's network, so each needs its own ports too:

```bash
ot-gateway init site-1-b --site site-1 --building b --status-port 8081   # 8080 is the first one's
cd site-1-b && ot-gateway config set bacnet.port 47809                   # only when both read BACnet/IP
ot-gateway up
```

Only one program can have the BACnet/IP port, 47808. Devices that answer a broadcast on 47808 do not reach the gateway on the other port, so give its devices an `address`. Two gateways in one building also need their own `id`, `mqtt.clientId` and device ids ([Recommended setup](recommended-setup.md#one-gateway-per-building)).

`up`, `restart`, `upgrade` and `down` stop with `code: "compose-name-taken"`, before they change anything, when the gateway of another folder has the name in this folder's `compose.yaml`: a copied folder, or two made by v0.43.0 or earlier. The hint has the command that gives this folder a name of its own. A folder that was moved gets the same answer, because its container still belongs to the old path: remove that container with `docker rm -f` and its name, then `up` starts it again with its outbox and history. `docker compose up -d` and `docker compose run` by hand do not check this.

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

## The outbox

`buffer.path` holds values read while the broker was unreachable, in order, until they are delivered. It is not a history: delivered rows are deleted, and the file shrinks again after a long outage.

- **Backup** is not needed for normal operation: an empty or missing file is fine, and the gateway recreates it.
- **Disk full:** the gateway keeps publishing directly while the broker takes values, and buffers again once space is back. Delivered rows it could not delete meanwhile are deleted when it stops; if the disk is still full then, they are sent again after the restart (at least once, never lost), and the log says so.
- **A corrupt file** is moved aside (`buffer.sqlite.corrupt-<time>`) and a new one started. Its rows were values the broker never got; delete it once you no longer need them. A file that never was a database (no SQLite header, no WAL beside it) is left as it is and the gateway runs unbuffered, saying why: `buffer.path` then names some other file.
- **A public test broker** in the config has an outbox of its own beside it, `<buffer.path>-public-broker`. What waits for your own broker stays in `buffer.path` until the config names it again.
- **Deleted while running:** the gateway restores it from its open connection, rows included.
- **A power cut** takes at most about the last 5 seconds of it: the gateway flushes the file to the disk 5 seconds after it changed. When the disk does not take that, the log says `buffer cannot flush its file to the disk` and `ot_gateway_buffer_failures` counts it (`operation="flush"`). [What the gateway guarantees](guarantees.md) has the whole picture.
- **Rows waiting** is on the status page and in `ot_gateway_buffer_rows`.

## The history

`history.path` holds every read of the last day and per-minute rollups for `retentionDays` (7), for the status page's charts. Unlike the outbox it is a history: nothing in it is waiting to be sent, so losing it loses only the charts.

- **Writes** come every 30 s, sooner on a busy gateway, to spare the SD card. A crash loses at most the last 30 s of the charts, a power cut also what the operating system had not yet written to the disk. A chart or `ot-gateway history` is not behind: the reads waiting for the next write are merged into the answer in memory, so asking writes nothing. The gateway goes on reading and publishing while a slow card takes a write. The gateway holds the file alone while it runs: another program can neither query it nor write to it, so copy it after a stop, or ask `/api/history`. The current values on the status page do not wait for this.
- **Size** stays bounded by retention: about 170 MB for a day of 200 points read every 5 s, plus 140 MB per week of rollups ([configuration.md](configuration.md#history)). Old rows are deleted every hour and the file returns the space.
- **Disk full:** up to 20,000 reads wait in memory; beyond that the oldest are dropped and counted in `ot_gateway_history_dropped`. Reading and publishing go on regardless.
- **A corrupt file** (one that starts as a database does, or has its WAL file beside it; any other file is left as it is, and the gateway runs without history) is moved aside (`history.sqlite.corrupt-<time>`) and a new one started, whether it is found at start or goes corrupt while the gateway runs, or the disk fails to keep a part of it; delete the old one. Reads waiting in memory go to the new file. While running this happens at most once an hour, so a failing card does not fill up with copies; until then the reads wait in memory as on a full disk. If no new file can be started, the history stays off until the gateway restarts, and `ot_gateway_history_disabled` is 1.
- **Cannot be opened at all** (a read-only directory, say): the gateway runs without history, logs why once and sets `ot_gateway_history_disabled` to 1.

## The audit log

`ot-gateway-audit.sqlite` (named after the config file) lies in the data folder, whatever `buffer.path` says: who signed in, what changed the config, the commands, every start and stop. It is on by default, bounded to about 70 MB, and [Audit log](audit-log.md) has the rest.

- **Disk full:** up to 2,000 entries of each kind wait in memory. Beyond that they are lost, and an entry says how many. The gateway goes on, and `ot_gateway_audit_dropped` counts them.
- **A corrupt file** is moved aside at the next start (`ot-gateway-audit.sqlite.corrupt-<time>`) and a new one started, which has an entry about it. Keep the old one if you need the record.
- **Cannot be opened at all:** the gateway runs without an audit log, logs why once and sets `ot_gateway_audit_disabled` to 1.

To move a gateway to new hardware with values still waiting, stop the service and copy the file (and any `-wal` file next to it) to the same path on the new one.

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

## More on running a gateway

- [Change the config](change-config.md): by hand or key by key, checked first, and its secrets.
- [The status page](status-page.md): opening it from a laptop or a phone, its tabs, and editing settings there.
- [Check on a gateway](check-a-gateway.md): six questions and the command that answers each, then [Status and events](status-and-events.md), [History and messages](history-and-messages.md), [Logs and bug reports](logs-and-reports.md) and [Health and the machine](health-and-machine.md).
- [Telemetry and debug mode](telemetry.md): metrics, logs and traces to OpenTelemetry, and recordings of a field test.
