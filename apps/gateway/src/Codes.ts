/**
 * Every code a command reports, in one table: what it means, what to do and the one command to run next. `explain`
 * prints from it, and the "Codes" table of docs/troubleshooting.md is checked against it (test/Codes.test.ts), so
 * this is the one place a code is described.
 *
 * To add a code: add a row to `codes` under its area. test/Codes.test.ts fails while a `code: "…"` in this
 * package's source has no row; `ot-gateway explain --markdown` prints the table to paste into the docs.
 *
 * Text here is plain (no Markdown, no `|`): it is printed in a terminal and put in a Markdown table as it is.
 */
import { type Hint, type Protocol, whatToCheck } from "@ot-gateway/api"
import { Result, Schema } from "effect"
import { closestMatch } from "./Suggest.ts"

/** Where the cause lies, most often: the order `explain` and the docs list the codes in. */
export type CodeArea = "config" | "broker" | "gateway" | "deploy" | "device" | "command" | "watch" | "machine" | "cli"

export interface CodeEntry {
  readonly code: string
  readonly area: CodeArea
  /** The commands, topics or pages that report it. */
  readonly reportedBy: ReadonlyArray<string>
  /** What it means, one or two sentences. */
  readonly meaning: string
  /** What to do, most likely first. */
  readonly fix: string
  /** One command to run next, when there is one. */
  readonly next?: string
}

export const areaTitles: Readonly<Record<CodeArea, string>> = {
  config: "The config",
  broker: "The broker",
  gateway: "The running gateway",
  deploy: "Running under Docker Compose (up, down, restart, upgrade)",
  device: "Devices",
  command: "Commands (write and $set/result)",
  watch: "watch",
  machine: "The machine",
  cli: "The command line"
}

/** The areas in the order `explain` and the docs list them. */
const areas: ReadonlyArray<CodeArea> = [
  "config",
  "broker",
  "gateway",
  "deploy",
  "device",
  "command",
  "watch",
  "machine",
  "cli"
]

/** Commands that read the config file before anything else. */
/** Commands that change whether a point takes commands. */
const pointCommands = ["points allow-commands", "points read-only"]
/** Commands that change the config key by key. */
const configEditCommands = ["config set", "config unset", "config remove", "config undo"]
const configCommands = [
  "check",
  "run",
  "doctor",
  "read",
  "write",
  "broker",
  "watch",
  "publish",
  "discover",
  "import",
  ...pointCommands,
  "points tag",
  "config get",
  ...configEditCommands
]
/** Commands that ask the running gateway at its status page. */
const gatewayCommands = ["status", "events", "history", "messages", "logs", "audit", "doctor"]
/** Commands that run the gateway under Docker Compose. */
const deployCommands = ["up", "down", "restart", "upgrade"]
/** Commands that ask a broker about the gateways it knows. */
const fleetCommands = ["gateways list", "gateways status", "gateways points"]
/** Commands that connect to the config's broker. */
const brokerCommands = ["broker", "watch", "publish", "write", "doctor", ...fleetCommands]
/** Where a device's failure class shows up. */
const deviceReporters = ["status", "events", "doctor", "read", "the health topic"]
/** Where a command's result shows up. */
const commandReporters = ["write", "$set/result"]

export const codes: ReadonlyArray<CodeEntry> = [
  // The config
  {
    code: "no-config",
    area: "config",
    reportedBy: configCommands,
    meaning:
      "No config file at the path given (config/ot-gateway.json in this folder when none is named, or ./ot-gateway.json where the folder has it at the top).",
    fix: "Run the command in the gateway's folder, or name its config. To write one, run ot-gateway init; to see the gateway work first, ot-gateway demo.",
    next: "ot-gateway init"
  },
  {
    code: "invalid-config",
    area: "config",
    reportedBy: configCommands,
    meaning:
      "The config file is not valid JSON, or breaks a rule of the config schema; with --json, issues lists each mistake with its path.",
    fix: "Fix each key the message names (docs/configuration.md has every key and its rule), then check again before restarting.",
    next: "ot-gateway check --json"
  },
  {
    code: "unknown-brick-class",
    area: "config",
    reportedBy: ["check", "doctor"],
    meaning:
      "A semantics brick (a point's, a device's or an equipment's) is not a class of the pinned Brick version, so consumers of $meta would trust a class that does not exist. A warning: the gateway still runs.",
    fix: "Write the class check names after did you mean, or one from brickschema.org/ontology, or leave brick out: a wrong class is worse than none. doctor's next is the config set that writes it.",
    next: "ot-gateway check"
  },
  {
    code: "deprecated-brick-class",
    area: "config",
    reportedBy: ["check", "doctor"],
    meaning: "A semantics brick is a class the pinned Brick version deprecates and names a replacement for.",
    fix: "Write the replacement check names; consumers on later Brick versions may no longer know the old class.",
    next: "ot-gateway check"
  },
  {
    code: "unknown-haystack-tag",
    area: "config",
    reportedBy: ["check", "doctor"],
    meaning:
      "A semantics haystack tag is not in the pinned Haystack defs, or is a conjunct (hot-water) written as one tag. A warning: the gateway still runs.",
    fix: "Write the tag check names after did you mean, a conjunct's tags one by one (hot, water), or leave the tag out: an invented tag is worse than none.",
    next: "ot-gateway check"
  },
  {
    code: "semantics-disagree",
    area: "config",
    reportedBy: ["check", "doctor"],
    meaning:
      "Semantics contradict themselves: a Brick equipment class on a point or a point class on equipment, a location, two of sensor, sp and cmd on one point, or a Brick sensor, setpoint or command beside another Haystack kind.",
    fix: "Make them say one thing: a point says what it is (Supply_Air_Temperature_Sensor, sensor), its device or equipment what the machine is (AHU, ahu equip), and where it is stays with the building model.",
    next: "ot-gateway check"
  },
  {
    code: "unknown-key",
    area: "config",
    reportedBy: ["config get", "config set", "config unset", "config remove"],
    meaning:
      "The key, device or point named is not in the config: a key is its path with dots between, a device or point its id.",
    fix: "Use a name the hint lists; config get prints the whole config, and docs/configuration.md has every key.",
    next: "ot-gateway config get"
  },
  {
    code: "writes-not-here",
    area: "config",
    reportedBy: ["config set", "config unset"],
    meaning:
      "The change would make a point writable, set the limits of what a command may write, or move a point that takes commands (another id, register, object, scaling or device address), which config set never does.",
    fix: "Allow commands on one named point with points allow-commands, on purpose; to rename or move a device or point that takes commands, make it read-only first, change it, and allow commands again.",
    next: "ot-gateway points allow-commands heat-pump-1/setpoint --min=15 --max=25"
  },
  {
    code: "path-not-here",
    area: "config",
    reportedBy: ["config set", "config unset"],
    meaning:
      "The change would move the folder the status page is served from (status.webRoot), or put the buffer or history database outside the gateway's data folder, which config set and the status page never do: the page would serve every file in that folder, and the gateway would create or replace a file elsewhere.",
    fix: "Give the database a file name in the data folder, such as ./ot-gateway-buffer.sqlite; for another place, or another web root, edit ot-gateway.json by hand and restart the gateway.",
    next: "ot-gateway config set buffer.path ./ot-gateway-buffer.sqlite"
  },
  {
    code: "no-backup",
    area: "config",
    reportedBy: ["config undo"],
    meaning: "There is no .bak next to the config, so there is no previous config to go back to.",
    fix: "A save from the CLI or the status page keeps the previous config as .bak (not the empty config init writes, the first time); without one, edit the config or restore it from your own backup.",
    next: "ot-gateway check"
  },
  {
    code: "no-status-page",
    area: "config",
    reportedBy: [...gatewayCommands, "upgrade"],
    meaning: "The config has no status block, so its gateway serves no status page or API to ask.",
    fix: 'Add "status": {} to the config and restart the gateway, or pass --url for a status page elsewhere.',
    next: "ot-gateway check"
  },
  {
    code: "missing-answers",
    area: "config",
    reportedBy: ["init"],
    meaning: "init had no terminal to ask and was not given its answers as flags, so it wrote nothing.",
    fix: "Pass the flags it names in missing (--site, --broker, --points), or --yes for the defaults.",
    next: "ot-gateway init . --yes --site my-site --broker mqtt://127.0.0.1:1883"
  },
  {
    code: "debug-flags",
    area: "config",
    reportedBy: ["run", "start"],
    meaning:
      "run or start was given --debug-hours (or run --allow-commands) without --debug, or --debug-hours out of range, so it did not start.",
    fix: "Add --debug, and give --debug-hours more than 0 and at most 72.",
    next: "ot-gateway run --debug"
  },
  {
    code: "debug-recording-missing",
    area: "config",
    reportedBy: ["debug analyze", "debug export", "debug note", "debug fixture"],
    meaning:
      "The folder named is not a debug recording (it has no manifest.json), or there is no recording in debug/ next to the config yet.",
    fix: "Name a folder that ot-gateway run --debug made, in debug/ next to the config; with no folder named, the newest one is taken.",
    next: "ot-gateway run --debug"
  },
  {
    code: "debug-export-exists",
    area: "config",
    reportedBy: ["debug export"],
    meaning:
      "The shared copy's folder, or its .not-ready copy, is there already, from an export before; nothing was written over it.",
    fix: "Remove the old copy, or name another folder with --output.",
    next: "ot-gateway debug export <recording> --output <folder>"
  },
  {
    code: "debug-export-leftovers",
    area: "config",
    reportedBy: ["debug export"],
    meaning:
      "The copy still holds a name or an address of the site that it should have replaced, so it is not ready to share.",
    fix: "The copy is kept beside the recording with .not-ready after its name, never under the shared name. Replace the names it lists by hand in it, or leave that file out, then take .not-ready off its name before it leaves this machine.",
    next: "mv <recording>-shared.not-ready <recording>-shared"
  },
  {
    code: "debug-fixture-not-shared",
    area: "config",
    reportedBy: ["debug fixture"],
    meaning:
      "The recording named is as the site wrote it, with its names and addresses, and has no shared copy beside it: a fixture is made only of a shared copy.",
    fix: "Make the shared copy first, then name it or the recording again.",
    next: "ot-gateway debug export <recording>"
  },
  {
    code: "debug-fixture-name",
    area: "config",
    reportedBy: ["debug fixture"],
    meaning: "The fixture's name has no letter or digit left once it is made a folder name.",
    fix: "Name it after what it shows, in a few words.",
    next: "ot-gateway debug fixture <recording> --name <what-it-shows>"
  },
  {
    code: "debug-fixture-where",
    area: "config",
    reportedBy: ["debug fixture"],
    meaning:
      "The command did not run in a checkout of ot-gateway, so there is no apps/gateway/test/recordings folder to put the fixture in.",
    fix: "Run it from a checkout, or name the folder with --output.",
    next: "ot-gateway debug fixture <recording> --output <folder>"
  },
  {
    code: "debug-fixture-no-key",
    area: "config",
    reportedBy: ["debug fixture"],
    meaning:
      "The recording's key to the site's names (export-map.json) is not beside the shared copy, so the fixture could not be checked for them and was not written.",
    fix: "Name the recording's export-map.json with --key; debug export writes it into the recording.",
    next: "ot-gateway debug fixture <shared copy> --key <recording>/export-map.json"
  },
  {
    code: "debug-fixture-exists",
    area: "config",
    reportedBy: ["debug fixture"],
    meaning: "A fixture of that name is there already; nothing was written over it.",
    fix: "Remove it to make it again, or give the new one another name.",
    next: "ot-gateway debug fixture <recording> --name <other-name>"
  },
  {
    code: "debug-fixture-empty",
    area: "config",
    reportedBy: ["debug fixture"],
    meaning:
      "The recording's config has no BACnet device, or its shared copy holds no answer from one, so there is nothing to replay.",
    fix: "Record a run with at least one BACnet device that answers, and export it again.",
    next: "ot-gateway run --debug"
  },
  {
    code: "debug-fixture-too-large",
    area: "config",
    reportedBy: ["debug fixture"],
    meaning: "Trimmed to what the replay needs, the fixture is still over 2 MB, too much to keep in the repository.",
    fix: "Record a shorter run with only the devices that show the bug, and export it again.",
    next: "ot-gateway run --debug --debug-hours 1"
  },
  {
    code: "debug-fixture-leftovers",
    area: "config",
    reportedBy: ["debug fixture"],
    meaning:
      "The fixture held a name or an address that the recording's key (export-map.json) says is the site's own, so it was removed again.",
    fix: "Export the recording again and check the shared copy before making a fixture of it.",
    next: "ot-gateway debug export <recording> --json"
  },
  {
    code: "debug-recording-off",
    area: "config",
    reportedBy: ["run"],
    meaning:
      "run --debug could not make its recording folder (debug/ next to the config, read-only under systemd), so debug mode runs without a recording.",
    fix: "Run ot-gateway run --debug from a folder the gateway may write to, with the config copied there.",
    next: "ot-gateway run --debug"
  },

  // The broker
  {
    code: "password-unset",
    area: "broker",
    reportedBy: brokerCommands,
    meaning: "The variable mqtt.passwordEnv names is not set or is empty, so nothing was sent to the broker.",
    fix: "Run ot-gateway secret set broker-password in the gateway's folder and type the password (it goes into ot-gateway.env, not shown); under systemd it is in /etc/ot-gateway/gateway.env.",
    next: "ot-gateway secret list"
  },
  {
    code: "no-password-variable",
    area: "broker",
    reportedBy: ["secret set"],
    meaning:
      "The config names no variable for the broker password (mqtt.passwordEnv), so the gateway would not read one.",
    fix: "Name the login first: config set mqtt.username, then config set mqtt.passwordEnv MQTT_PASSWORD, then set the secret.",
    next: "ot-gateway config set mqtt.passwordEnv MQTT_PASSWORD"
  },
  {
    code: "edit-token-too-short",
    area: "gateway",
    reportedBy: ["secret set"],
    meaning:
      "The status page's edit token must be 16 characters or more; with a shorter one the gateway keeps editing off. Nothing was written.",
    fix: "Let the CLI make a long random one.",
    next: "ot-gateway secret set edit-token --generate"
  },
  {
    code: "page-password-too-short",
    area: "gateway",
    reportedBy: ["secret set"],
    meaning: "The status page's password must be eight characters or more. Nothing was written.",
    fix: "Choose a longer one: a few words are easier to type on a phone than a short jumble.",
    next: "ot-gateway secret set page-password"
  },
  {
    code: "secret-empty",
    area: "broker",
    reportedBy: ["secret set"],
    meaning:
      "No value arrived for the secret: nothing was typed, or nothing was piped in within a minute. Nothing was written.",
    fix: "The person who has the secret runs the command in a terminal and types it there; an agent does not ask for it. A script pipes it in.",
    next: "ot-gateway secret set broker-password"
  },
  {
    code: "secret-not-writable",
    area: "broker",
    reportedBy: ["secret set", "secret list"],
    meaning:
      "ot-gateway.env could not be read or written, or the value has a single quote or a line break, which no env file spells the same for Docker Compose, systemd and the CLI.",
    fix: "Run it as a user who may write the gateway's folder; for such a value, use another secret or write its line into the file by hand.",
    next: "ot-gateway secret list"
  },
  {
    code: "broker-unreachable",
    area: "broker",
    reportedBy: brokerCommands,
    meaning:
      "Nothing answered at mqtt.url: the broker is down, the host name is wrong, or it listens on another port or interface.",
    fix: "Check mqtt.url and that the broker runs and listens there (localhost may be 127.0.0.1 or ::1). ot-gateway demo runs a test broker on this machine.",
    next: "ot-gateway broker"
  },
  {
    code: "broker-timeout",
    area: "broker",
    reportedBy: brokerCommands,
    meaning: "Something at mqtt.url took the connection but did not answer as an MQTT broker in time.",
    fix: "A firewall, the wrong port, or TLS on one side only: mqtts:// for TLS, usually port 8883.",
    next: "ot-gateway broker"
  },
  {
    code: "tls-file-unusable",
    area: "broker",
    reportedBy: brokerCommands,
    meaning:
      "A file mqtt.tls names is missing, may not be read, is not PEM, or the key is encrypted or not the certificate's, so nothing was sent to the broker.",
    fix: "Put the CA certificate (caFile) and the client certificate with its key (certFile, keyFile) next to the config as PEM files the gateway's user may read; a relative path starts at the config's folder.",
    next: "ot-gateway broker"
  },
  {
    code: "broker-certificate",
    area: "broker",
    reportedBy: brokerCommands,
    meaning:
      "The broker's certificate did not pass: no trusted CA signed it, it is for another name than mqtt.url has, or it has expired.",
    fix: "For a private CA, name its certificate in mqtt.tls.caFile; for another name, use it in mqtt.url or mqtt.tls.serverName; for an expired one, check this machine's clock, then the broker's certificate.",
    next: "ot-gateway broker"
  },
  {
    code: "client-certificate",
    area: "broker",
    reportedBy: brokerCommands,
    meaning: "The broker asks for a client certificate (mutual TLS) and got none, or does not accept the one it got.",
    fix: "Name the gateway's certificate and its key in mqtt.tls.certFile and mqtt.tls.keyFile; the broker must trust the CA that signed it, and it must not be expired.",
    next: "ot-gateway broker"
  },
  {
    code: "broker-login-refused",
    area: "broker",
    reportedBy: brokerCommands,
    meaning: "The broker turned the login away: a wrong user name or password, or the user is not authorized.",
    fix: "Check mqtt.username and the password in the variable mqtt.passwordEnv names (in ot-gateway.env).",
    next: "ot-gateway broker"
  },
  {
    code: "broker-refused",
    area: "broker",
    reportedBy: brokerCommands,
    meaning: "The broker refused the connection for a reason other than the login; the message gives its reason.",
    fix: "Act on the reason the broker gave: busy, banned, a client id or protocol version it does not take.",
    next: "ot-gateway broker"
  },
  {
    code: "no-round-trip",
    area: "broker",
    reportedBy: ["broker", "write", "doctor"],
    meaning:
      "The broker took a message but did not deliver it back: its access rules let this user publish under {prefix}/# but not subscribe there, or the reverse.",
    fix: "Allow the gateway's user both to publish and to subscribe under {prefix}/#: the gateway reads its own topics, and write reads the command's result.",
    next: "ot-gateway broker"
  },
  {
    code: "broker-lost",
    area: "broker",
    reportedBy: ["watch"],
    meaning: "The broker or the network went away during watch and did not come back.",
    fix: "Check that the broker still runs and the network to it is up.",
    next: "ot-gateway broker"
  },
  {
    code: "broker-limits",
    area: "broker",
    reportedBy: ["doctor"],
    meaning:
      "The broker works, but one of its limits (maximum QoS, packet size, retained messages) leaves something out.",
    fix: "ot-gateway broker lists each limit and what it leaves out; raise it in the broker's settings if it matters here.",
    next: "ot-gateway broker"
  },

  // The running gateway
  {
    code: "gateway-unreachable",
    area: "gateway",
    reportedBy: gatewayCommands,
    meaning:
      "No gateway answered at the status page's address: it is not running, or its page listens on another address or port.",
    fix: "Start it (ot-gateway up in its folder, which runs Docker Compose, or ot-gateway run), name its config, or pass --url for a page elsewhere.",
    next: "ot-gateway up"
  },
  {
    code: "page-login-required",
    area: "gateway",
    reportedBy: gatewayCommands,
    meaning:
      "The status page listens on the network and answers another machine only after a sign-in: this command ran elsewhere than on the gateway, without the page's password.",
    fix: "Set OT_GATEWAY_PAGE_PASSWORD to the page's password for the command and OT_GATEWAY_PAGE_URL to the page's address (in its folder's ot-gateway.env, or the environment): the password goes to that address and no other. Or run it on the gateway itself. A page that is closed has no password yet: ot-gateway secret set page-password on the gateway, then restart it.",
    next: "ot-gateway secret list"
  },
  {
    code: "audit-off",
    area: "gateway",
    reportedBy: ["audit"],
    meaning:
      "The gateway keeps no audit log: OT_GATEWAY_AUDIT=off turns it off, or its file could not be opened or read (the message says which).",
    fix: "Take OT_GATEWAY_AUDIT=off out of ot-gateway.env and restart the gateway. When the file could not be opened, the gateway's log says why: a full or read-only disk, or a second gateway in the same folder.",
    next: "ot-gateway logs --level warn --since all"
  },
  {
    code: "audit-unsupported",
    area: "gateway",
    reportedBy: ["audit"],
    meaning: "The running gateway is from a release before the audit log and keeps none.",
    fix: "Upgrade it. The audit log starts with the first run of the new release; what came before is not in it.",
    next: "ot-gateway upgrade"
  },
  {
    code: "audit-broken",
    area: "gateway",
    reportedBy: ["audit"],
    meaning:
      "The audit log does not hold together: an entry was changed or taken out after the gateway wrote it. The message names the first one.",
    fix: "Treat it as a finding: keep a copy of the audit log's file (its name ends in -audit.sqlite), find out who can write to the gateway's data folder, and compare the record with what your log system received."
  },
  {
    code: "gateway-unreadable",
    area: "gateway",
    reportedBy: gatewayCommands,
    meaning: "A gateway answered in a form this CLI cannot read: it runs another release.",
    fix: "Upgrade the gateway, or run the CLI at the gateway's version; the message names both.",
    next: "ot-gateway --version"
  },
  {
    code: "wrong-gateway",
    area: "gateway",
    reportedBy: [...gatewayCommands, "up", "restart", "upgrade"],
    meaning:
      "Another gateway than the config's answers on its status port (two on one machine, or an old SSH tunnel), so its report would be about the wrong building.",
    fix: "Give one of the two gateways another status.port. To ask whichever gateway answers there, pass --url and no config.",
    next: "ot-gateway status"
  },
  {
    code: "no-broker",
    area: "broker",
    reportedBy: fleetCommands,
    meaning: "A gateways command had no broker to ask: no --broker, and no config in this folder (or at --config).",
    fix: "Pass --broker mqtt://host:1883 (with --username, OT_GATEWAY_BROKER_PASSWORD and OT_GATEWAY_BROKER_URL when the broker needs a login), or run it in a gateway's folder. A URL with credentials in it is refused.",
    next: "ot-gateway gateways list --broker mqtt://127.0.0.1:1883"
  },
  {
    code: "broker-password-held",
    area: "broker",
    reportedBy: [...brokerCommands, ...fleetCommands.filter((command) => !brokerCommands.includes(command)), "run"],
    meaning:
      "The password was not sent. With --broker and --username, OT_GATEWAY_BROKER_PASSWORD goes only to the broker OT_GATEWAY_BROKER_URL names (same scheme, host and port), and that is another broker or not set. With a config, the variable mqtt.passwordEnv names came from the shell or from another gateway's folder, not from the ot-gateway.env next to that config.",
    fix: "For a config, run ot-gateway secret set broker-password in the gateway's folder; MQTT_PASSWORD in the shell works too. If --broker names your broker, set OT_GATEWAY_BROKER_URL to it beside OT_GATEWAY_BROKER_PASSWORD (the environment, or this folder's ot-gateway.env with the password) and run the command again. A broker without a login takes no --username.",
    next: "ot-gateway gateways list --broker mqtts://broker.example:8883 --username viewer"
  },
  {
    code: "subscribe-refused",
    area: "broker",
    reportedBy: fleetCommands,
    meaning:
      "The broker refused to let this login read the topics a gateways command needs: the gateways' health or their points' $meta.",
    fix: "Give the login read access to {prefix}/$gateway/+/health and {prefix}/+/+/$meta (v1/+/+/… with the default prefix) in the broker's access rules, or use a login that has it (--username).",
    next: "ot-gateway gateways list --broker mqtt://host:1883 --username viewer"
  },
  {
    code: "gateway-not-found",
    area: "gateway",
    reportedBy: ["gateways status", "gateways points"],
    meaning:
      "The broker keeps no health of the gateway named, or the name is not its topic prefix and id (v1/site/building/id) or an id: it never connected to this broker, or it is under another prefix.",
    fix: "List the gateways the broker knows and use a name from there; check that the gateway's config names this broker.",
    next: "ot-gateway gateways list"
  },
  {
    code: "health-unreadable",
    area: "gateway",
    reportedBy: fleetCommands,
    meaning:
      "A gateway's retained health is not a message this CLI reads: the gateway runs a newer release, or one from before MQTT contract 2.0, or something else publishes on its health topic. It may well be online.",
    fix: "Bring the CLI and the gateway to the same release (npm i -g ot-gateway@latest, or pnpm add -g ot-gateway@VERSION with the VERSION npm view ot-gateway version prints; ot-gateway upgrade in the gateway's folder), then look at what the topic holds.",
    next: "ot-gateway watch --topic 'v1/+/+/$gateway/#' --seconds 5"
  },
  {
    code: "gateway-ambiguous",
    area: "gateway",
    reportedBy: ["gateways status", "gateways points"],
    meaning: "Several gateways on the broker have the id given, under different topic prefixes.",
    fix: "Name the gateway by its topic prefix and id (v1/site/building/id); the message lists the ones that match.",
    next: "ot-gateway gateways list"
  },
  {
    code: "gateway-offline",
    area: "gateway",
    reportedBy: ["gateways status"],
    meaning:
      "The gateway's retained health says offline: shutdown after a clean stop, connection-lost when the broker sent its last will (the gateway, its machine or its network went away).",
    fix: "On the gateway's machine, check that it runs (ot-gateway status in its folder) and reaches the broker (ot-gateway broker).",
    next: "ot-gateway status"
  },
  {
    code: "gateway-online",
    area: "gateway",
    reportedBy: ["gateways forget"],
    meaning:
      "The gateway to forget is online: its retained health says so. Clearing it would take a running gateway off the broker's list until its next heartbeat.",
    fix: "Stop the gateway on its machine first (ot-gateway stop, or down under Docker Compose), then forget it; a gateway that only moved or was renamed needs no forgetting while it runs.",
    next: "ot-gateway gateways list"
  },
  {
    code: "gateway-unhealthy",
    area: "gateway",
    reportedBy: ["doctor", "gateways status"],
    meaning: "The gateway runs, and something fails: a device, or the broker connection.",
    fix: "The device and broker findings say what fails; ot-gateway events says what changed and when.",
    next: "ot-gateway status"
  },
  {
    code: "certificate-expiring",
    area: "gateway",
    reportedBy: ["doctor"],
    meaning:
      "A certificate for the broker (mqtt.tls) or the status page (status.tls) runs out within 30 days; after that the broker refuses the gateway, the gateway refuses the broker, or browsers refuse the page.",
    fix: "Get a new certificate from whoever issued this one, put it in place of the file the message names, with its key, and restart the gateway.",
    next: "ot-gateway doctor"
  },
  {
    code: "certificate-expired",
    area: "gateway",
    reportedBy: ["doctor"],
    meaning: "A certificate for the broker (mqtt.tls) or the status page (status.tls) has run out.",
    fix: "Check this machine's clock first. Then put a new certificate in place of the file the message names, with its key, and restart the gateway.",
    next: "ot-gateway doctor"
  },
  {
    code: "certificate-not-yet-valid",
    area: "gateway",
    reportedBy: ["doctor"],
    meaning: "A certificate for the broker (mqtt.tls) or the status page (status.tls) is valid only from a later day.",
    fix: "Check this machine's clock first; otherwise the certificate was issued for later.",
    next: "ot-gateway doctor"
  },
  {
    code: "certificate-not-in-use",
    area: "gateway",
    reportedBy: ["doctor"],
    meaning: "A certificate file was replaced, and the running gateway still uses the one it read when it started.",
    fix: "Restart the gateway: it reads its certificates only when it starts.",
    next: "ot-gateway restart"
  },
  {
    code: "sc-certificate-files",
    area: "device",
    reportedBy: ["doctor"],
    meaning:
      "A certificate file of bacnet.sc cannot be used: missing, unreadable, not PEM, an encrypted key or a key of another certificate.",
    fix: "The message names the key and the file. bacnet.sc takes PEM files next to the config: caFile the site's CA, certFile and keyFile the gateway's certificate and its key, the key not encrypted.",
    next: "ot-gateway doctor"
  },
  {
    code: "sc-certificate-untrusted",
    area: "device",
    reportedBy: ["doctor"],
    meaning:
      "The gateway's BACnet/SC certificate was not issued by the CA in bacnet.sc.caFile, so the hub will refuse it.",
    fix: "Ask the site's integrator for a certificate from the site's CA, or for the CA that issued this one.",
    next: "ot-gateway doctor"
  },
  {
    code: "sc-certificate-expiring",
    area: "device",
    reportedBy: ["doctor"],
    meaning:
      "The gateway's BACnet/SC certificate, or the site's CA, runs out within 30 days; after that the hub takes the gateway no more.",
    fix: "Ask the site's integrator for a new certificate from the site's CA, put it in place of the old one and restart the gateway.",
    next: "ot-gateway doctor"
  },
  {
    code: "sc-certificate-expired",
    area: "device",
    reportedBy: ["doctor"],
    meaning:
      "The gateway's BACnet/SC certificate, or the site's CA, has run out: the hub takes the gateway no more, and no BACnet/SC device is read.",
    fix: "Ask the site's integrator for a new certificate from the site's CA, put it in place of the old one and restart the gateway.",
    next: "ot-gateway doctor"
  },
  {
    code: "sc-certificate-not-yet-valid",
    area: "device",
    reportedBy: ["doctor"],
    meaning: "The gateway's BACnet/SC certificate, or the site's CA, is valid only from a later day.",
    fix: "Check this machine's clock first; otherwise the certificate was issued for later.",
    next: "ot-gateway doctor"
  },
  {
    code: "sc-hub-unreachable",
    area: "device",
    reportedBy: ["doctor", "discover"],
    meaning:
      "The BACnet/SC hub did not take the gateway: it could not be reached, the TLS handshake failed, or it refused the connection.",
    fix: "The message gives the reason. Check the hub URIs in bacnet.sc, a firewall on the hub's TCP port, and that the certificate and the CA are the site's.",
    next: "ot-gateway doctor"
  },
  {
    code: "sc-hub-failover",
    area: "device",
    reportedBy: ["doctor"],
    meaning: "The gateway is on the failover BACnet/SC hub, because the primary did not take it.",
    fix: "Find out why the primary hub is down; the gateway goes back to it on its own when it answers again.",
    next: "ot-gateway doctor"
  },
  {
    code: "device-not-loaded",
    area: "gateway",
    reportedBy: ["doctor"],
    meaning:
      "The device is in the config, but the running gateway does not read it: the config changed after it started.",
    fix: "Restart the gateway so it loads the config: docker compose restart (or ot-gateway restart, which waits for values) in a Compose folder, ot-gateway stop and start for one that start runs, systemctl restart ot-gateway under systemd.",
    next: "docker compose restart"
  },
  {
    code: "device-not-in-config",
    area: "gateway",
    reportedBy: ["doctor"],
    meaning: "The running gateway reads a device the config no longer has: the config changed after it started.",
    fix: "Restart the gateway so it loads the config: docker compose restart (or ot-gateway restart, which waits for values) in a Compose folder, ot-gateway stop and start for one that start runs, systemctl restart ot-gateway under systemd.",
    next: "docker compose restart"
  },
  {
    code: "device-late",
    area: "gateway",
    reportedBy: ["doctor", "the status page"],
    meaning:
      "The device is not failing, but no read arrived for three poll intervals: a polling cycle is stuck, or waits its turn on a network behind a BACnet router that has more devices than it can answer in an interval. A stuck one becomes cycle-timeout at its deadline.",
    fix: "Behind a BACnet router, raise the devices' pollIntervalMs. Otherwise the gateway's warnings say which request hangs. Check the machine too: host.eventLoopLagMs and host.cpuPercent in ot-gateway status --json.",
    next: "ot-gateway logs --level warn --since 10m"
  },
  {
    code: "doctor-problems",
    area: "gateway",
    reportedBy: ["doctor"],
    meaning: "At least one of doctor's checks failed; each failing line has its own code.",
    fix: "Fix the first failure first: the later checks depend on the earlier ones. ot-gateway explain with a code says more about it.",
    next: "ot-gateway doctor --json"
  },

  // Running under Docker Compose
  {
    code: "docker-desktop",
    area: "deploy",
    reportedBy: ["up", "restart"],
    meaning:
      "Docker Desktop (macOS, Windows) runs containers in a VM whose network cannot reach the building's devices by broadcast, so up stops before starting.",
    fix: "Run the gateway on this machine instead: ot-gateway run in a terminal, or on macOS ot-gateway start to keep it running in the background. --force starts the container anyway, for simulated devices or a broker on this machine.",
    next: "ot-gateway run"
  },
  {
    code: "background-unsupported",
    area: "deploy",
    reportedBy: ["start"],
    meaning: "start runs the gateway as a background process, which this CLI does not do on Windows.",
    fix: "Run the gateway in a terminal of its own, or under Docker on a Linux machine.",
    next: "ot-gateway run"
  },
  {
    code: "background-failed",
    area: "deploy",
    reportedBy: ["start"],
    meaning: "The background process could not be started.",
    fix: "Run the gateway in the foreground once: it prints why it cannot start.",
    next: "ot-gateway run"
  },
  {
    code: "already-running",
    area: "deploy",
    reportedBy: ["start"],
    meaning: "The gateway of this config runs in the background already (its .ot-gateway.pid names a live process).",
    fix: "Stop it first, then start it again to pick up a changed config.",
    next: "ot-gateway stop"
  },
  {
    code: "gateway-exited",
    area: "deploy",
    reportedBy: ["start"],
    meaning: "The gateway started in the background and exited before every point had a value.",
    fix: "Run it in the foreground once: it prints why it stopped (a status port in use, a config the broker refuses).",
    next: "ot-gateway run"
  },
  {
    code: "guide-missing",
    area: "cli",
    reportedBy: ["guide"],
    meaning: "The setup guide is not part of this installation: a package or image built without it.",
    fix: "Read it online: https://github.com/phocal-ai/ot-gateway/blob/main/.claude/skills/setup/SKILL.md, or install the latest release."
  },
  {
    code: "pid-unconfirmed",
    area: "deploy",
    reportedBy: ["stop"],
    meaning:
      "The pid the background gateway was started with is alive, but ps could not say what it runs, so stop left it alone.",
    fix: "Check what the pid runs (ps), and stop it yourself if it is the gateway."
  },
  {
    code: "compose-config-name",
    area: "deploy",
    reportedBy: ["up", "restart", "upgrade"],
    meaning:
      "compose.yaml runs ./config/ot-gateway.json and mounts config/ alone, and the config named is elsewhere: another name, or ot-gateway.json next to compose.yaml, where a folder made before config/ has it. Or ot-gateway.json is a folder, or the gateway's folder lies inside another gateway's config/.",
    fix: "Move the config, its env file and any file mqtt.tls or status.tls names into config/ (mkdir -p config && mv ot-gateway.json* config/, and mv ot-gateway.env config/ when there is one), then in compose.yaml mount ./config instead of the folder and set OT_GATEWAY_ENV_FILE to /etc/ot-gateway/ot-gateway.env under environment, keeping its tag, and check that no compose.override.yaml or .env lies beside it."
  },
  {
    code: "env-file-unusable",
    area: "deploy",
    reportedBy: ["up", "restart", "upgrade"],
    meaning:
      "config/ot-gateway.env is a link or not a regular file, or the gateway's user in the container (1000) may not read it.",
    fix: "Put the file itself there, not a link; for a file the gateway may not read, let group 1000 read it (sudo chgrp 1000 config/ot-gateway.env && sudo chmod 640 config/ot-gateway.env). If you did not make the link, find out who did first."
  },
  {
    code: "no-compose",
    area: "deploy",
    reportedBy: ["down", "restart", "upgrade"],
    meaning: "No compose.yaml in the config's folder, so no gateway runs from there under Compose.",
    fix: "ot-gateway up writes it, as init does, and starts the gateway.",
    next: "ot-gateway up"
  },
  {
    code: "docker-missing",
    area: "deploy",
    reportedBy: deployCommands,
    meaning: "docker could not be started: Docker is not installed, or not on the PATH.",
    fix: "Install Docker Engine with its Compose plugin (docs/raspberry-pi-install.md, step 5).",
    next: "curl -fsSL https://get.docker.com | sh"
  },
  {
    code: "docker-permission",
    area: "deploy",
    reportedBy: deployCommands,
    meaning: "Docker refused access: this user may not use the Docker daemon.",
    fix: 'Add the user to the docker group (sudo usermod -aG docker "$USER"), then log out and in again.',
    next: "newgrp docker"
  },
  {
    code: "docker-not-running",
    area: "deploy",
    reportedBy: deployCommands,
    meaning: "The Docker daemon is not running.",
    fix: "Start it, and enable it so it starts at boot.",
    next: "sudo systemctl enable --now docker"
  },
  {
    code: "compose-missing",
    area: "deploy",
    reportedBy: deployCommands,
    meaning: "docker has no compose command.",
    fix: "Install the Docker Compose plugin (docker compose, not the old docker-compose).",
    next: "sudo apt-get install -y docker-compose-plugin"
  },
  {
    code: "compose-failed",
    area: "deploy",
    reportedBy: deployCommands,
    meaning: "docker compose up or down failed; the message has its last words.",
    fix: "Its output says why: a port in use, an image that cannot be pulled, a compose.yaml that does not parse.",
    next: "docker compose logs gateway --since 10m"
  },
  {
    code: "docker-timeout",
    area: "deploy",
    reportedBy: deployCommands,
    meaning: "A docker command did not finish in time: a pull over a slow uplink, or a daemon that hangs.",
    fix: "Check that the daemon answers, then try again.",
    next: "docker ps"
  },
  {
    code: "gateway-not-answering",
    area: "deploy",
    reportedBy: ["up", "restart", "upgrade"],
    meaning:
      "The gateway's container did not answer on its status port in time: it may be restarting after a failed start.",
    fix: "Its log says why.",
    next: "docker compose logs gateway --since 10m"
  },
  {
    code: "old-release",
    area: "deploy",
    reportedBy: ["upgrade"],
    meaning: "The status port still answers as the old release: the new container did not take over.",
    fix: "Its log says why.",
    next: "docker compose logs gateway --since 10m"
  },
  {
    code: "device-failing",
    area: "deploy",
    reportedBy: ["up", "restart", "upgrade"],
    meaning: "The gateway runs, but a device is failing, so not every point has a value.",
    fix: "The message names the device and its error; the hint is the first thing to check for it.",
    next: "ot-gateway status"
  },
  {
    code: "compose-no-tag",
    area: "deploy",
    reportedBy: ["upgrade"],
    meaning: "compose.yaml names no image:${OT_GATEWAY_TAG:-tag}, so upgrade does not know where the release is set.",
    fix: "Edit its image line by hand, or start from the release's compose.yaml (move yours aside, then up writes one)."
  },
  {
    code: "compose-no-command",
    area: "deploy",
    reportedBy: ["up", "restart"],
    meaning:
      "up --debug writes --debug into the gateway's command in compose.yaml, and this compose.yaml has no command: [...] on one line to write it into.",
    fix: 'Add --debug, --debug-hours and the hours ("72") to the command by hand, or start from the release\'s compose.yaml (move yours aside, then up writes one).'
  },
  {
    code: "compose-name-taken",
    area: "deploy",
    reportedBy: ["up", "restart", "upgrade", "down"],
    meaning:
      "The gateway of another folder on this machine has the Docker name that this folder's compose.yaml names, so the command would replace or stop that gateway: a copied folder, or two folders made by v0.43.0 or earlier. Nothing was changed.",
    fix: "Give this folder a name of its own in compose.yaml, at name: and container_name: (the message has the command); it then starts with an empty outbox and history. For a folder that was moved, remove the old container instead (docker rm -f and its name), which keeps both.",
    next: "docker ps"
  },
  {
    code: "compose-renamed",
    area: "deploy",
    reportedBy: ["up", "restart", "upgrade", "down"],
    meaning:
      "This folder's gateway runs under another Docker name than its compose.yaml has now, so the command would leave it running and start a second one with the same config. Nothing was changed.",
    fix: "Put the old name back at name: and container_name: in compose.yaml, which keeps the outbox and history, or remove the old container first (docker rm -f and its name).",
    next: "docker ps"
  },
  {
    code: "tag-overridden",
    area: "deploy",
    reportedBy: ["upgrade"],
    meaning:
      "OT_GATEWAY_TAG is set in the environment or ot-gateway.env, so writing a tag into compose.yaml changes nothing.",
    fix: "Remove OT_GATEWAY_TAG, then upgrade again.",
    next: "unset OT_GATEWAY_TAG"
  },
  {
    code: "release-lookup-failed",
    area: "deploy",
    reportedBy: ["upgrade"],
    meaning: "upgrade could not ask GitHub for the newest release: no internet from this machine, or its rate limit.",
    fix: "Name the release with --to.",
    next: "ot-gateway upgrade --to v1.2.3"
  },
  {
    code: "pull-failed",
    area: "deploy",
    reportedBy: ["upgrade"],
    meaning: "The new release's image could not be pulled.",
    fix: "Check the internet connection and the tag; nothing changed, the old release still runs.",
    next: "docker pull ghcr.io/phocal-ai/ot-gateway"
  },
  {
    code: "config-rejected",
    area: "deploy",
    reportedBy: ["upgrade"],
    meaning: "The new release does not take this config, so nothing changed and the old release still runs.",
    fix: "The message says which key; the release notes say what changed in the config.",
    next: "ot-gateway check"
  },
  {
    code: "upgrade-rolled-back",
    area: "deploy",
    reportedBy: ["upgrade"],
    meaning: "The new release started but values did not flow, so upgrade put the old release back.",
    fix: "Nothing else changed. The message has the new release's last log words, and the release notes may say what changed.",
    next: "ot-gateway status"
  },
  {
    code: "rollback-failed",
    area: "deploy",
    reportedBy: ["upgrade"],
    meaning: "The new release failed, and the old one could not be put back or did not come back.",
    fix: "When compose.yaml could not be written back, for example on a full disk: fix that, wait half a minute, then run up, which puts the old release back. When the old release did not come back, its log says why.",
    next: "ot-gateway up"
  },
  {
    code: "upgrade-running",
    area: "deploy",
    reportedBy: ["upgrade", "up", "restart"],
    meaning:
      "Another upgrade, up or restart is changing this folder's gateway, so this one stopped and changed nothing.",
    fix: "Run it again once the other has ended. A lock whose command is gone (killed, a power cut) goes stale 30 s after its last sign of life, and the next command puts back what it had changed.",
    next: "ot-gateway status"
  },
  {
    code: "upgrade-lock-failed",
    area: "deploy",
    reportedBy: ["upgrade", "up", "restart"],
    meaning:
      "The upgrade lock (.ot-gateway-upgrade.json) could not be written in the gateway's folder, so nothing changed.",
    fix: "The folder must be writable for the user that runs ot-gateway, with space left on its disk (df -h). A lock a stopped upgrade left stays in place, so the next command still puts back what it had changed.",
    next: "ls -la"
  },

  // Devices
  {
    code: "connection",
    area: "device",
    reportedBy: deviceReporters,
    meaning: "The gateway cannot connect to the device, or the connection broke.",
    fix: "Check the device's address and port in the config, a firewall or VLAN in between, and whether the device takes only one client (many Modbus devices allow one or two).",
    next: "ot-gateway status"
  },
  {
    code: "timeout",
    area: "device",
    reportedBy: [...deviceReporters, ...commandReporters],
    meaning: "The device did not answer in time. For a command, the device may have applied it anyway.",
    fix: "Modbus: the unit id (each device behind a Modbus gateway has its own), or a serial bus too slow for the poll interval. BACnet: the device instance and UDP 47808, or a device whose address changed (DHCP, a new link-local address after a reboot): discover again, it names the new address and the command that sets it. For a command, read the point back before sending it again.",
    next: "ot-gateway read"
  },
  {
    code: "protocol",
    area: "device",
    reportedBy: [...deviceReporters, ...commandReporters],
    meaning: "The device answered with a refusal: a Modbus exception or a BACnet error, which the message names.",
    fix: "Usually the address or table: register maps often count from 1 (40001) where the config counts from 0. For a command, the device refused the write.",
    next: "ot-gateway probe <host> <register>"
  },
  {
    code: "invalid-response",
    area: "device",
    reportedBy: deviceReporters,
    meaning: "The device answers, but with something the gateway cannot use.",
    fix: "Check the register map (address, type and length), the byte order of 32-bit values, and whether another device answers at this address or unit id.",
    next: "ot-gateway probe <host> <register>"
  },
  {
    code: "configuration",
    area: "device",
    reportedBy: deviceReporters,
    meaning:
      "The config does not work for this device: an object it does not have, another device answering at its address, or the gateway's own BACnet/IP port cannot be opened.",
    fix: "The error says what; ot-gateway check validates the config file, and ot-gateway discover lists the BACnet devices that answer.",
    next: "ot-gateway check"
  },
  {
    code: "not-implemented",
    area: "device",
    reportedBy: deviceReporters,
    meaning: "The gateway does not support something this device's config asks for.",
    fix: "The error says what: leave that point out, or read it another way.",
    next: "ot-gateway logs --level warn"
  },
  {
    code: "cycle-timeout",
    area: "device",
    reportedBy: ["status", "events", "the health topic"],
    meaning: "A polling cycle did not finish within its deadline: a read hangs.",
    fix: "A very slow device needs a longer poll interval; a device with many points, fewer points or a longer interval.",
    next: "ot-gateway logs --level warn --since 10m"
  },
  {
    code: "crashed",
    area: "device",
    reportedBy: ["status", "events", "the health topic"],
    meaning: "The device's pipeline stopped on an unexpected error, a bug in ot-gateway; it restarts with backoff.",
    fix: "The gateway's errors have the cause. Please report it with ot-gateway support.",
    next: "ot-gateway logs --level error"
  },
  {
    code: "no-devices",
    area: "device",
    reportedBy: ["read"],
    meaning: "The config has no devices to read.",
    fix: "ot-gateway discover finds BACnet devices; ot-gateway import adds the devices of a points list.",
    next: "ot-gateway discover"
  },
  {
    code: "no-device",
    area: "device",
    reportedBy: ["read"],
    meaning: "No device with that id in the config.",
    fix: "Use a device id from the config; the hint lists them.",
    next: "ot-gateway check"
  },
  {
    code: "no-point",
    area: "device",
    reportedBy: ["read"],
    meaning: "The device has no point with that id in the config.",
    fix: "Use a point id of that device; the hint lists them.",
    next: "ot-gateway check"
  },
  {
    code: "bacnet-port",
    area: "device",
    reportedBy: ["read"],
    meaning: "read found no free UDP port to ask BACnet/IP devices from.",
    fix: "Another program may hold every port it tried: a running gateway, the demo or a BACnet tool.",
    next: "ot-gateway status"
  },
  {
    code: "none-found",
    area: "device",
    reportedBy: ["discover modbus"],
    meaning:
      "discover modbus found no Modbus unit on the range: nothing took a connection on the port, or what did answered as no unit.",
    fix: "Check the range and the port (502 unless the datasheet says otherwise), that this machine reaches that network, and that no firewall drops it; the hint names what answered.",
    next: "ot-gateway discover modbus <range> --port 502"
  },
  {
    code: "profile",
    area: "device",
    reportedBy: ["discover modbus"],
    meaning: "The profile --profile names is not in the library, or the file it names is not a valid profile.",
    fix: "Name a library profile by its id, as profiles list shows them, or a site's own register map by its path ending in .json; profiles schema says what one holds.",
    next: "ot-gateway profiles list"
  },
  {
    code: "none-to-save",
    area: "device",
    reportedBy: ["discover modbus"],
    meaning:
      "discover modbus --save all found Modbus units, but none with a profile: none said it is a model of the library, and --profile named none, so nothing was saved.",
    fix: "Give the units their register map with --profile, a library model by its id or a site's own map as a .json file; or write a points list from the datasheet with --points-list.",
    next: "ot-gateway discover modbus <range> --profile <id or file.json> --save all"
  },
  {
    code: "points-list-exists",
    area: "device",
    reportedBy: ["discover modbus"],
    meaning: "The --points-list file exists already, so nothing was written over it.",
    fix: "Add --append to add the units found to it (rows it has are skipped), or name another file.",
    next: "ot-gateway discover modbus <range> --points-list points.csv --append"
  },
  {
    code: "points-list-invalid",
    area: "device",
    reportedBy: ["discover modbus"],
    meaning: "The --points-list file to append to is not a points list the CLI can read, so nothing was written.",
    fix: "Fix the file the message names, or write the units to a new file.",
    next: "ot-gateway import points.csv --dry-run"
  },
  {
    code: "points-list-ede",
    area: "device",
    reportedBy: ["discover modbus"],
    meaning: "The --points-list file to append to is a BACnet EDE file, not a points list, so nothing was written.",
    fix: "Turn it into a points list first with ot-gateway points from-ede, then append to that.",
    next: "ot-gateway points from-ede building.ede.csv"
  },
  {
    code: "bacnet-port-in-use",
    area: "device",
    reportedBy: ["doctor", "doctor network"],
    meaning:
      "Another program on this machine holds the BACnet/IP port (UDP 47808 unless bacnet.port says otherwise). When doctor finds a read or discover at work there, or this config's gateway, it is a warning.",
    fix: "Another ot-gateway command gives the port back when it finishes: run doctor again then. Otherwise stop the program (a second gateway, the demo or a BACnet tool), or set bacnet.port to a free port; devices that answer a broadcast on 47808 then need a fixed address. doctor network sends no Who-Is while the port is held: ask a running gateway with status.",
    next: "ss -ulpn"
  },
  {
    code: "bbmd-refused",
    area: "device",
    reportedBy: ["doctor", "discover", "logs"],
    meaning:
      "The gateway asked the BBMD at bacnet.bbmdAddress (or discover --bbmd) to register it as a foreign device, and the BBMD answered no. Its broadcasts then reach no other subnet, so devices without an address are not found.",
    fix: "Allow foreign devices in the BBMD's settings; its foreign device table may also be full. Or do without the registration: give each device its address, which needs no broadcast.",
    next: "ot-gateway doctor"
  },
  {
    code: "bbmd-no-answer",
    area: "device",
    reportedBy: ["doctor", "discover", "logs"],
    meaning:
      "The gateway registers as a foreign device (bacnet.foreignDevice, or discover --bbmd), and nothing answered at the BBMD's address. Devices without an address on other subnets are not found until it does; the gateway keeps trying.",
    fix: "Check that bacnet.bbmdAddress is a BBMD and not just a device, its port (47808 unless it says), that this machine has a route to it, and that no firewall drops UDP to it or its answer.",
    next: "ot-gateway doctor"
  },
  {
    code: "bacnet-port-unavailable",
    area: "device",
    reportedBy: ["doctor", "doctor network"],
    meaning: "The BACnet/IP port cannot be opened for a reason other than another program holding it.",
    fix: "Is bacnet.bindAddress an address of this machine? At boot the network may not be up yet.",
    next: "ot-gateway check"
  },
  {
    code: "bacnet-no-answer",
    area: "device",
    reportedBy: ["doctor network"],
    meaning:
      "The config has BACnet devices without an address, found by broadcast, and none answered a Who-Is sent to the broadcast of every network of this machine. Devices configured with an address are not expected to answer a broadcast.",
    fix: "Check that the devices are powered and on one of the networks doctor network lists (a VLAN needs its own interface on this machine), that BACnet/IP is on for them, and that devices on other subnets have a BBMD; then ask one device by its address.",
    next: "ot-gateway discover --address 192.168.1.40"
  },
  {
    code: "bacnet-broadcast-off-network",
    area: "device",
    reportedBy: ["doctor", "doctor network"],
    meaning:
      "BACnet devices without an address are found through bacnet.broadcastAddress, and it is neither the default (255.255.255.255) nor the broadcast of a network this machine is on, and no BBMD is set: the Who-Is reaches them only when a router forwards directed broadcasts to that subnet. The config may come from another machine, or the network changed; a remote directed broadcast can also be deliberate.",
    fix: "When the devices are on one of this machine's networks, set bacnet.broadcastAddress to its broadcast (the hint and doctor network list them), or give each device its address.",
    next: "ot-gateway doctor network"
  },
  {
    code: "bacnet-several-networks",
    area: "device",
    reportedBy: ["doctor", "doctor network"],
    meaning:
      "Some BACnet devices have no address in the config, bacnet.broadcastAddress is the default, and this machine is on several networks: the running gateway looks for those devices through the default route's network only.",
    fix: "Give each device its address (discover lists where each one answered; config set devices.ID.address sets one), or set bacnet.broadcastAddress to the broadcast of their network.",
    next: "ot-gateway discover"
  },

  // Commands
  {
    code: "unknown-point",
    area: "command",
    reportedBy: [...commandReporters, ...pointCommands],
    meaning: "No such device or point in the config (of this CLI, or of the running gateway).",
    fix: "Use a device/point from the config; the hint lists them (for write, the writable ones). When write names one this config has, the running gateway runs another config: restart it.",
    next: "ot-gateway check"
  },
  {
    code: "not-writable",
    area: "command",
    reportedBy: commandReporters,
    meaning:
      "The point lacks writable: true, or the gateway runs in read-only debug mode (run --debug, the message says so), so the guard refused the command before it reached the device.",
    fix: "Allow commands on it with ot-gateway points allow-commands (with --min and --max for a number), or on the status page, and restart the gateway; in debug mode, end it first (under Docker Compose: ot-gateway up without --debug), or run it with --allow-commands next to --debug.",
    next: "ot-gateway check"
  },
  {
    code: "invalid-limits",
    area: "command",
    reportedBy: ["points allow-commands"],
    meaning:
      "A point that takes a number needs the lowest and the highest value a command may set, lowest first; a switch takes none.",
    fix: "Name both with --min and --max in the point's unit, as the person who runs the building gave them; leave both out for a switch.",
    next: "ot-gateway points allow-commands heat-pump-1/setpoint --min=15 --max=25"
  },
  {
    code: "config-not-saved",
    area: "command",
    reportedBy: [...pointCommands, ...configEditCommands],
    meaning:
      "The config file could not be written, or changed while the command ran, so it is as it was and no point changed.",
    fix: "Run the command again; when it names a file it may not write, run it as a user who may write the config and its folder.",
    next: "ot-gateway check"
  },
  {
    code: "wrong-type",
    area: "command",
    reportedBy: commandReporters,
    meaning:
      "The value does not fit the point: true or false for a binary point, a number otherwise, a whole number from 1 for a multi-state one, null only for BACnet.",
    fix: "Send a value of the point's type.",
    next: "ot-gateway write <device/point> <value>"
  },
  {
    code: "out-of-range",
    area: "command",
    reportedBy: commandReporters,
    meaning: "The value is outside the point's limits, so the guard refused it.",
    fix: "Send a value within limits.min and limits.max, or change the limits in the config.",
    next: "ot-gateway write <device/point> <value>"
  },
  {
    code: "retained",
    area: "command",
    reportedBy: ["$set/result"],
    meaning: "The command was published with the retain flag; commands must be live.",
    fix: "Clear the retained message (publish an empty retained one) and send the command without retain.",
    next: "ot-gateway publish <topic> --retain"
  },
  {
    code: "expired",
    area: "command",
    reportedBy: commandReporters,
    meaning: "The command waited more than 10 s (or its MQTT message expiry) behind other commands to the same device.",
    fix: "Usually the device is slow or not answering; check it, then try again.",
    next: "ot-gateway status"
  },
  {
    code: "invalid-payload",
    area: "command",
    reportedBy: ["$set/result"],
    meaning: 'The payload is not exactly {"value": ...}, with nothing else beside it.',
    fix: 'Send {"value": ...} alone; ot-gateway write builds it for you.',
    next: "ot-gateway contract command"
  },
  {
    code: "device-unavailable",
    area: "command",
    reportedBy: commandReporters,
    meaning: "The device is not running on the gateway (failing to connect, or restarting), so nothing was written.",
    fix: "Find out why the device fails first.",
    next: "ot-gateway status"
  },
  {
    code: "command-refused",
    area: "command",
    reportedBy: ["write"],
    meaning: "The broker's access rules did not let the command through; nothing was sent to the device.",
    fix: "Allow this user to publish on {prefix}/+/+/$set (the gateway's topic prefix, v1/site/building by default).",
    next: "ot-gateway broker"
  },
  {
    code: "command-unconfirmed",
    area: "command",
    reportedBy: ["write"],
    meaning: "The connection broke before the broker confirmed the command, so it may have arrived.",
    fix: "Read the point back before sending it again.",
    next: "ot-gateway read <device/point>"
  },
  {
    code: "no-result",
    area: "command",
    reportedBy: ["write"],
    meaning:
      "No gateway answered the command within --timeout (25 s): it is not running, runs another config, or uses another broker.",
    fix: "Check that the gateway runs with this config and broker. The command may still have been applied: read the point back before trying again.",
    next: "ot-gateway status"
  },
  {
    code: "invalid-result",
    area: "command",
    reportedBy: ["write"],
    meaning:
      "The answer on the result topic is not a command result: an older gateway, or another program publishing there.",
    fix: "ot-gateway watch --check shows what is off the MQTT contract.",
    next: "ot-gateway watch --check"
  },

  // watch
  {
    code: "values-missing",
    area: "watch",
    reportedBy: ["watch", "up", "restart", "upgrade"],
    meaning: "watch --until-values ended before every point due within the watch sent a value; missing lists them.",
    fix: "ot-gateway status says why a device fails; the gateway must be running. A point that publishes on change only sends its first value at start.",
    next: "ot-gateway status"
  },
  {
    code: "values-not-due",
    area: "watch",
    reportedBy: ["watch"],
    meaning:
      "watch --until-values saw no value, and none was due: every point is sent less often than the watch lasted; the summary's later lists them.",
    fix: "ot-gateway status shows whether the gateway reads them and their last value. --seconds as long as their interval waits for the first one sent.",
    next: "ot-gateway status"
  },
  {
    code: "off-contract",
    area: "watch",
    reportedBy: ["watch"],
    meaning: "watch --check saw messages that do not follow the MQTT contract; each is printed with what is wrong.",
    fix: "ot-gateway contract lists the fields. A gateway newer than this CLI may send fields a later contract added: compare the versions.",
    next: "ot-gateway contract"
  },
  {
    code: "nothing-checked",
    area: "watch",
    reportedBy: ["watch"],
    meaning: "watch --check saw no message under the config's topic prefix, so nothing was checked.",
    fix: "Is the gateway running? --check looks only at topics under the config's topic prefix.",
    next: "ot-gateway status"
  },
  {
    code: "nothing-to-wait-for",
    area: "watch",
    reportedBy: ["watch"],
    meaning: "The --topic filter covers none of the config's points, so --until-values has nothing to wait for.",
    fix: "Leave out --topic, or name a filter under the config's topic prefix.",
    next: "ot-gateway watch --until-values"
  },

  // The machine
  {
    code: "disk-low",
    area: "machine",
    reportedBy: ["doctor"],
    meaning: "Little free space where the buffer and the history write.",
    fix: "Free space (old logs, docker system prune), or move the data with OT_GATEWAY_DATA_DIR. When the disk is full, the buffer stops keeping values and the history stops writing.",
    next: "df -h"
  },
  {
    code: "clock-behind",
    area: "machine",
    reportedBy: ["doctor"],
    meaning: "This machine's clock is before the config's last change, so every ts the gateway publishes is wrong too.",
    fix: "A Raspberry Pi has no real-time clock and needs NTP after each boot: make an NTP server reachable from this network.",
    next: "timedatectl status"
  },

  {
    code: "telemetry-off",
    area: "machine",
    reportedBy: ["telemetry test", "doctor"],
    meaning:
      "No OTEL_EXPORTER_OTLP_ENDPOINT with an otlp exporter is set in ot-gateway.env or the environment, so no metrics, logs or traces leave this machine. The gateway runs as before.",
    fix: "For Grafana Cloud, telemetry grafana writes the variables; for another OpenTelemetry backend, set them in ot-gateway.env (observability/README.md).",
    next: "ot-gateway telemetry grafana --endpoint URL --instance ID"
  },
  {
    code: "telemetry-endpoint-invalid",
    area: "machine",
    reportedBy: ["telemetry grafana", "telemetry test"],
    meaning: "The OTLP endpoint is not an http(s) URL, or holds a user name or password. Nothing was written.",
    fix: "Copy the endpoint from Grafana Cloud, your stack, OpenTelemetry, Configure: https://otlp-gateway-prod-REGION.grafana.net/otlp.",
    next: "ot-gateway telemetry grafana --endpoint URL --instance ID"
  },
  {
    code: "telemetry-instance-invalid",
    area: "machine",
    reportedBy: ["telemetry grafana"],
    meaning: "The Grafana Cloud instance id is not digits. Nothing was written.",
    fix: "Copy the Instance ID from Grafana Cloud, your stack, OpenTelemetry, Configure.",
    next: "ot-gateway telemetry grafana --endpoint URL --instance ID"
  },
  {
    code: "telemetry-refused",
    area: "machine",
    reportedBy: ["telemetry test"],
    meaning:
      "The OTLP endpoint refused the credential (HTTP 401 or 403): the gateway's telemetry would be dropped too.",
    fix: "The instance id and the token do not match, or the token was revoked or lacks logs:write, metrics:write and traces:write. Make a new token for this gateway and write it again.",
    next: "ot-gateway telemetry grafana --endpoint URL --instance ID"
  },
  {
    code: "telemetry-not-found",
    area: "machine",
    reportedBy: ["telemetry test"],
    meaning: "The OTLP endpoint has no OTLP receiver at that address (HTTP 404).",
    fix: "For Grafana Cloud the endpoint ends in /otlp; the gateway adds /v1/logs, /v1/metrics and /v1/traces itself.",
    next: "ot-gateway telemetry grafana --endpoint URL --instance ID"
  },
  {
    code: "telemetry-rejected",
    area: "machine",
    reportedBy: ["telemetry test"],
    meaning:
      "The endpoint answered, but did not take the line as OTLP (HTTP 400, 413, 415, a redirect): it is not an OTLP/HTTP receiver, or a proxy in between changed the request.",
    fix: "Use the OTLP endpoint of your stack's OpenTelemetry page for Grafana Cloud, or your collector's OTLP/HTTP port (4318).",
    next: "ot-gateway telemetry grafana --endpoint URL --instance ID"
  },
  {
    code: "telemetry-unreachable",
    area: "machine",
    reportedBy: ["telemetry test"],
    meaning:
      "The OTLP endpoint could not be reached, did not answer within 10 s, or failed or was busy on its side (HTTP 5xx, 408, 429).",
    fix: "This machine must reach the endpoint over HTTPS (port 443); a site firewall may only let the broker out. A collector problem passes by itself.",
    next: "ot-gateway telemetry test"
  },
  {
    code: "no-lan",
    area: "machine",
    reportedBy: ["doctor", "doctor network"],
    meaning:
      "This machine has point-to-point links only (a VPN), no LAN, and the config has BACnet devices without an address: those are found by broadcast, which a point-to-point link does not carry.",
    fix: "Give each device its address (config set devices.ID.address), or connect this machine to the devices' network.",
    next: "ot-gateway doctor network"
  },
  {
    code: "no-network",
    area: "machine",
    reportedBy: ["doctor", "doctor network"],
    meaning: "This machine has no IPv4 network besides loopback, so no device can be reached from it.",
    fix: "Connect a cable or Wi-Fi and give the interface an address (DHCP, or a fixed one). On a cable straight to one device, both ends take a 169.254 address by themselves within about a minute.",
    next: "ot-gateway doctor network"
  },

  // The command line
  {
    code: "unknown-interface",
    area: "cli",
    reportedBy: ["discover"],
    meaning: "--interface names no network of this machine; the message lists the ones it has, each with its address.",
    fix: "Give one of the names listed (eth0.20, en7), or leave --interface out to ask every network.",
    next: "ot-gateway doctor network"
  },
  {
    code: "usage",
    area: "cli",
    reportedBy: ["every command"],
    meaning: "An unknown command or flag, or a missing or malformed argument. Exit code 2.",
    fix: "The command's --help lists its arguments and flags, with examples.",
    next: "ot-gateway --help"
  },
  {
    code: "output-too-large",
    area: "cli",
    reportedBy: ["mcp"],
    meaning: "An MCP tool's command printed more than 4 MB: the result ends where it was cut.",
    fix: "Ask for less: one device, a shorter time, a lower count.",
    next: "ot-gateway events --since 1h"
  },
  {
    code: "output-not-a-list",
    area: "cli",
    reportedBy: ["points export", "devices export", "topics export", "gateways export", "simulate modbus"],
    meaning:
      "The --output path is not a .csv or .json file, or it is hidden or in a hidden folder (such as ~/.ssh), so nothing was written.",
    fix: "Name a .csv or .json file in a folder such as ~/Downloads.",
    next: "ot-gateway points export --output ~/Downloads/points.csv"
  },
  {
    code: "output-exists",
    area: "cli",
    reportedBy: ["points export", "devices export", "topics export", "gateways export"],
    meaning: "The --output file exists already, so nothing was written over it.",
    fix: "Add --force to write over it, or name another file.",
    next: "ot-gateway points export --output ~/Downloads/points.csv --force"
  },
  {
    code: "output-folder-missing",
    area: "cli",
    reportedBy: ["points export", "devices export", "topics export", "gateways export"],
    meaning:
      "The folder of the --output file does not exist, so nothing was written; folders are not made, so a typo shows.",
    fix: "Name a folder that exists (~ is the home folder: ~/Downloads/points.csv), or make the folder first.",
    next: "ot-gateway points export --output ~/Downloads/points.csv"
  },
  {
    code: "output-unwritable",
    area: "cli",
    reportedBy: ["points export", "devices export", "topics export", "gateways export"],
    meaning: "The --output file cannot be written: the path is a folder, or the folder is not writable for this user.",
    fix: "Name a file (not a folder) in a folder you can write to.",
    next: "ot-gateway points export --output ~/Downloads/points.csv"
  },
  {
    code: "output-outside-folder",
    area: "cli",
    reportedBy: ["points export", "devices export", "topics export", "gateways export"],
    meaning:
      "The CLI runs in Docker (the wrapper), which shares only the current folder with the host, so a file anywhere else would be lost with the container. Nothing was written.",
    fix: "Write the file into the current folder, then move it where it belongs.",
    next: "ot-gateway points export --output points.csv"
  },
  {
    code: "deadline",
    area: "cli",
    reportedBy: ["mcp"],
    meaning: "A tool call took longer than its deadline (15 minutes, its wait for a turn included) and was stopped.",
    fix: "Ask for less at once: fewer points or devices, a shorter --seconds for watch. What it printed before it stopped comes first in the result.",
    next: "ot-gateway status"
  },
  {
    code: "bug",
    area: "cli",
    reportedBy: ["mcp"],
    meaning: "A command failed in a way it does not expect, a bug in ot-gateway; the error carries the whole cause.",
    fix: "Please report it: ot-gateway report draft writes the issue text without site names or addresses, report send files it once you have read it.",
    next: "ot-gateway report draft --help"
  },
  {
    code: "report-draft-invalid",
    area: "cli",
    reportedBy: ["report draft", "report send"],
    meaning:
      "The report has no title or text, is longer than an issue takes here (16,000 characters), could not be written, the file given to report send is not a draft of report draft, or the config is not JSON, so the names in it cannot be replaced before filing.",
    fix: "Give report draft a title and the lines that show the failure, not the whole log; give report send the file report draft wrote.",
    next: "ot-gateway report draft --help"
  },
  {
    code: "report-unconfirmed",
    area: "cli",
    reportedBy: ["report send"],
    meaning: "The GitHub CLI (gh) did not finish within 30 seconds, so it is not known whether the report was filed.",
    fix: "Look at the repository's newest issues (the hint has the link) before sending again, so the report is not filed twice."
  },
  {
    code: "report-not-filed",
    area: "cli",
    reportedBy: ["report send"],
    meaning: "The GitHub CLI (gh) did not file the report: not signed in any more, no internet, or GitHub refused it.",
    fix: "Open the issue form in a browser instead: report send with --link prints the link, with the text filled in.",
    next: "ot-gateway report send <draft> --link"
  },
  {
    code: "unknown-code",
    area: "cli",
    reportedBy: ["explain"],
    meaning: "explain does not know this code.",
    fix: "Copy the code as the command printed it; ot-gateway explain with no code lists every one.",
    next: "ot-gateway explain"
  }
]

/** `explain` was asked about a code it does not know. */
export class UnknownCode extends Schema.TaggedError<UnknownCode>()("UnknownCode", {
  message: Schema.String,
  code: Schema.Literal("unknown-code"),
  hint: Schema.String
}) {}

const byCode = new Map(codes.map((entry) => [entry.code, entry]))

/** The entry for `code`, as typed; also `rejected out-of-range` or `failed timeout`, as a command result reads. */
export const findCode = (code: string): CodeEntry | undefined => {
  const word = code.trim().toLowerCase()
  return byCode.get(word) ?? byCode.get(word.replace(/^(rejected|failed)\s+/, ""))
}

/** The entry for `code`, or `UnknownCode` naming the closest known one. */
export const explainCode = (code: string) => {
  const entry = findCode(code)
  if (entry !== undefined) return Result.succeed(entry)
  const closest = closestMatch(code.trim(), byCode.keys())
  return Result.fail(
    new UnknownCode({
      code: "unknown-code",
      message: `no code ${JSON.stringify(code)}${closest === undefined ? "" : `; did you mean ${closest}?`}`,
      hint: "ot-gateway explain lists every code"
    })
  )
}

/** The failure classes a device is `failing` with (the health topic's `reason`), which the status page has checks for. */
export const failureClasses: ReadonlySet<string> = new Set([
  "connection",
  "timeout",
  "protocol",
  "invalid-response",
  "configuration",
  "not-implemented",
  "cycle-timeout",
  "crashed"
])

const protocols: ReadonlyArray<readonly [Protocol, string]> = [
  ["modbus-tcp", "Modbus TCP"],
  ["bacnet-ip", "BACnet/IP"]
]

/** What to check per protocol for a device's failure class, as the status page has it; none for another code. */
export const deviceChecks = (entry: CodeEntry): ReadonlyArray<readonly [Protocol, Hint]> =>
  !failureClasses.has(entry.code)
    ? []
    : protocols.map(([protocol]) => [protocol, whatToCheck(protocol, entry.code, undefined)] as const)

/** `ot-gateway <rest>` as the user runs the CLI (`npx ot-gateway`, `pnpm ot-gateway`). */
const asInvoked = (command: string, cli: string) =>
  command.startsWith("ot-gateway") ? `${cli}${command.slice("ot-gateway".length)}` : command

/** A line's label in `formatCode`, and the indent of the lines under it. */
const label = (text: string) => `  ${text.padEnd(13)}`
const indent = " ".repeat(15)

/** One code as `explain <code>` prints it. */
export const formatCode = (entry: CodeEntry, cli = "ot-gateway") => {
  const checks = deviceChecks(entry)
  return [
    `${entry.code}: ${entry.meaning}`,
    "",
    `${label("what to do")}${entry.fix}`,
    ...checks.flatMap(([protocol, hint]) => [
      `${label(protocols.find(([each]) => each === protocol)?.[1] ?? protocol)}${hint.meaning}`,
      ...hint.checks.map((check) => `${indent}- ${check}`)
    ]),
    ...(entry.next === undefined ? [] : [`${label("next")}${asInvoked(entry.next, cli)}`]),
    `${label("reported by")}${entry.reportedBy.join(", ")}`
  ].join("\n")
}

/** Every code, one line each under its area, as `explain` with no code prints them. */
export const formatCodeList = () => {
  const width = Math.max(...codes.map((entry) => entry.code.length))
  return areas
    .flatMap((area) => {
      const rows = codes.filter((entry) => entry.area === area)
      return rows.length === 0
        ? []
        : [areaTitles[area], ...rows.map((entry) => `  ${entry.code.padEnd(width)}  ${entry.meaning}`), ""]
    })
    .join("\n")
    .trimEnd()
}

/** One code as `explain --json` gives it: the entry, with the per-protocol checks of a device's failure class. */
export const codeJson = (entry: CodeEntry, cli = "ot-gateway") => {
  const checks = deviceChecks(entry)
  return {
    ...entry,
    ...(entry.next === undefined ? {} : { next: asInvoked(entry.next, cli) }),
    ...(checks.length === 0 ? {} : { checks: Object.fromEntries(checks) })
  }
}

/** The docs' table of codes (docs/troubleshooting.md, "Codes"), one row per code in the order above. */
export const codesTable = () =>
  [
    "| Code | Reported by | Meaning | What to do |",
    "| --- | --- | --- | --- |",
    ...codes.map(
      (entry) =>
        `| \`${entry.code}\` | ${entry.reportedBy.join(", ")} | ${entry.meaning} | ${entry.fix}${entry.next === undefined ? "" : ` Next: \`${entry.next}\``} |`
    )
  ].join("\n")
