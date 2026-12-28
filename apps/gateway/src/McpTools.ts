/**
 * The tools `ot-gateway mcp` offers: each one a CLI command with `--json`, so a tool's result is the JSON that
 * command prints and its guards are the command's own (`write` goes through the gateway's command guard, as
 * `ot-gateway write` does). A tool is a name, what an agent reads about it, its arguments as a Schema, and the
 * command line they make.
 *
 * Commands that only read are one tool, `otg`, which takes the command line itself (`readCommands`): one general
 * tool instead of a narrow one per command, so an agent need not pick among dozens of near-identical tools and
 * every flag of a read-only command is there. It refuses any other command and every flag that writes a file,
 * sends or runs until stopped. A command that changes something is a tool of its own with typed arguments, so its
 * guard (a dry run unless told otherwise, a destructive hint, one call at a time) stays in code. To offer a new
 * read-only command, add it to `readCommands`; any other, as one `defineTool` entry in `mcpTools`.
 *
 * Arguments of the other tools are decoded here, at the boundary: unknown keys are refused, and no argument can become a flag. A
 * flag's value is passed as `--name=value`, and a positional that starts with `-` is refused, so `{"config":
 * "--points-list=/etc/passwd"}` is a mistake, not a file written.
 *
 * Commands that run until stopped (`run`, `demo`, `simulate`) are not offered, and neither is `secret set`: a
 * secret is typed by the user into the command, so it never passes through an agent's conversation. Of `publish`
 * only clearing a retained message is one (`clear_retained`): a message of an agent's own on the gateway's
 * topics could pass for a value.
 *
 * `points_allow_commands` is the one tool that makes a point writable: one point, named, a dry run unless told
 * otherwise, and marked destructive so a client asks its user first.
 */
import { Effect, type JsonSchema, Schema } from "effect"

/** What an agent may assume about a tool (MCP `ToolAnnotations`). */
export interface ToolAnnotations {
  readonly readOnlyHint: boolean
  readonly destructiveHint: boolean
  readonly idempotentHint: boolean
  readonly openWorldHint: boolean
}

/** Arguments a tool refused: unknown keys, a wrong type, a value out of range. */
export class InvalidToolArguments extends Schema.TaggedError<InvalidToolArguments>()("InvalidToolArguments", {
  message: Schema.String
}) {}

/** A tool as the server lists and calls it. */
export interface McpTool {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly inputSchema: unknown
  readonly annotations: ToolAnnotations
  /** The CLI arguments (without `--json`) for the arguments an agent sent, decoded first. */
  readonly argv: (input: unknown) => Effect.Effect<ReadonlyArray<string>, InvalidToolArguments>
}

/** Reads nothing outside this machine's files and changes nothing. */
const local: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
}
/** Asks the broker, the gateway or devices, and changes nothing. */
const asks: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }

/**
 * A tool from its arguments' fields: the JSON Schema listed to agents and the decoder are made from the same
 * Schema, so they cannot disagree.
 */
export const defineTool = <
  const Fields extends Readonly<Record<string, Schema.Top & { readonly DecodingServices: never }>>
>(spec: {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly input: Fields
  readonly annotations: ToolAnnotations
  /** The command's arguments, or why this input names none. */
  readonly argv: (
    input: Schema.Struct<Fields>["Type"]
  ) => ReadonlyArray<string | undefined | false> | InvalidToolArguments
}): McpTool => {
  const schema = Schema.Struct(spec.input)
  const decode = Schema.decodeUnknownEffect(schema)
  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    inputSchema: objectSchema(Schema.toJsonSchemaDocument(schema).schema),
    annotations: spec.annotations,
    argv: (input) =>
      decode(input ?? {}, { onExcessProperty: "error", errors: "all" }).pipe(
        Effect.mapError((error) => new InvalidToolArguments({ message: error.message })),
        Effect.flatMap((decoded) => {
          const argv = spec.argv(decoded)
          return argv instanceof InvalidToolArguments
            ? Effect.fail(argv)
            : Effect.succeed(argv.filter((arg): arg is string => typeof arg === "string"))
        })
      )
  }
}

/**
 * A tool's input schema as MCP wants it: always an object (a struct with no fields generates "not null"), and no
 * keys but its own, as the decoder refuses them.
 */
const objectSchema = (generated: JsonSchema.JsonSchema) => ({
  type: "object",
  properties: {},
  ...(generated["type"] === "object" ? generated : {}),
  additionalProperties: false
})

/** Why `given` does not name one source: exactly one of its keys is to be there. */
const oneOf = (given: Readonly<Record<string, unknown>>): InvalidToolArguments | undefined => {
  const named = Object.keys(given).filter((key) => given[key] !== undefined)
  const keys = Object.keys(given).join(", ")
  return named.length === 1
    ? undefined
    : new InvalidToolArguments({
        message: named.length === 0 ? `give one of ${keys}` : `give one of ${keys}, not ${named.join(" and ")} together`
      })
}

/** `--name=value`, or nothing when the value is left out (or a boolean flag is false). */
export const flag = (name: string, value: string | number | boolean | undefined): string | undefined =>
  value === undefined || value === false ? undefined : value === true ? `--${name}` : `--${name}=${value}`

const notAFlag = Schema.isPattern(/^[^-]/, { message: "must not start with -" })

const text = (description: string) => Schema.String.check(notAFlag).annotate({ description })
const optionalText = (description: string) => Schema.optionalKey(text(description))
const flagText = (description: string) => Schema.optionalKey(Schema.String.annotate({ description }))
const count = (description: string, minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum })).annotate({ description })

/** start, up and restart in debug mode for a field test. */
const debugInput = {
  debug: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Run in debug mode for a field test (run --debug), recording to debug/"
    })
  ),
  debugHours: Schema.optionalKey(count("With debug: how many hours debug mode lasts (default 8)", 1, 72))
}

/**
 * Changes what runs on this machine, and asks the gateway afterwards. Destructive: it runs the folder named, in place
 * of the gateway that runs there, and with debug the gateway takes no commands.
 */
const deploys: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true
}

const waitSeconds = count("Seconds to wait until every point has a value (default 120)", 1, 3600)

const configArgument = optionalText("Path of the gateway's JSON config (default ./config/ot-gateway.json)")
const urlArgument = flagText(
  "Ask the status page at this address instead of the one the config gives; the page password goes only to the address OT_GATEWAY_PAGE_URL names"
)

/**
 * A value for `write`: a number in the point's unit, true or false for a switch, null to release a BACnet priority
 * slot, or the CLI's words for them (on, off).
 */
const WriteValue = Schema.Union([Schema.Finite, Schema.Boolean, Schema.Null, Schema.String.check(notAFlag)]).annotate({
  description:
    "A number in the point's unit, true or false (on/off) for a switch, null to release a BACnet priority slot"
})

const writeValueArgument = (value: number | boolean | null | string) => (value === null ? "null" : String(value))

/** Which broker a `gateways` tool asks, and how long it waits for retained messages. */
const fleetInput = {
  broker: optionalText("The broker, mqtt://host:1883 or mqtts://host:8883; the config's broker when left out"),
  username: optionalText(
    "The broker login; its password is read from OT_GATEWAY_BROKER_PASSWORD and sent only to the broker OT_GATEWAY_BROKER_URL names"
  ),
  config: optionalText("The config whose broker to ask when there is no broker (default ./config/ot-gateway.json)"),
  wait: Schema.optionalKey(count("Seconds to wait for the broker's retained messages (default 2)", 1, 60))
}

const fleetArgv = (input: {
  readonly broker?: string
  readonly username?: string
  readonly config?: string
  readonly wait?: number
}) => [
  flag("broker", input.broker),
  flag("username", input.username),
  flag("config", input.config),
  flag("wait", input.wait)
]

/** What every export tool takes besides where its list comes from: the format, and a file to write. */
const exportFileInput = (example: string) => ({
  format: Schema.optionalKey(
    Schema.Literals(["csv", "json"]).annotate({ description: "csv (default: rows and the csv text) or json" })
  ),
  output: optionalText(
    `A file to write the list to, ~ for the home folder (${example}); its folder must exist. Without it the list is only returned`
  ),
  force: Schema.optionalKey(Schema.Boolean.annotate({ description: "Write over a file at output that is there" }))
})

const exportInput = (example: string) => ({ config: configArgument, ...exportFileInput(example) })

const exportArgv = (input: {
  readonly format?: "csv" | "json"
  readonly output?: string
  readonly force?: boolean
}) => [flag("format", input.format), flag("output", input.output), flag("force", input.force)]

/** A tool that writes a file the user names: with force over one that is there, which may be anything they have. */
const writesFile = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const

/**
 * The commands the `otg` tool runs: every one that reads and changes nothing, by its words before the arguments.
 * A command that writes, sends or starts something stays a tool of its own, with its guard (dry runs by default,
 * a destructive hint for the client to ask its user, one at a time).
 */
const readCommands: ReadonlyArray<ReadonlyArray<string>> = [
  ["check"],
  ["doctor"],
  ["broker"],
  ["status"],
  ["events"],
  ["logs"],
  ["audit"],
  ["history"],
  ["messages"],
  ["read"],
  ["watch"],
  ["discover"],
  ["probe"],
  ["diff"],
  ["contract"],
  ["explain"],
  ["gateways", "list"],
  ["gateways", "ls"],
  ["gateways", "status"],
  ["gateways", "points"],
  ["points", "schema"],
  ["points", "template"],
  ["points", "from-ede"],
  // A site's mapping joined to discovery's list, printed; and the Brick and Haystack names to tag with.
  ["points", "match"],
  ["points", "vocabulary"],
  ["config", "get"],
  ["profiles", "list"],
  ["profiles", "show"],
  ["profiles", "get"],
  ["profiles", "schema"],
  ["secret", "list"],
  // What a run --debug recording says went wrong; it reads the folder only.
  ["debug", "analyze"],
  // One log line to where the gateway's telemetry already goes, as broker sends its round trip.
  ["telemetry", "test"]
]

/**
 * Flags that write a file, send to the broker, save into the config or run until stopped: those are other tools'
 * work (`discover_save`, the exports, `import`) or no tool's (`--follow`).
 */
const writingFlags = new Set([
  "output",
  "points-list",
  "append",
  "save",
  "force",
  "publish",
  "yes",
  "follow",
  "wizard",
  "completions",
  // Help goes to the server's log, not to the result: setup_guide and this tool's description say what there is.
  "help"
])

/** How long a command that listens for a while (`watch`, and `events` or `logs` with `--seconds`) may. */
const MAX_SECONDS = 300

/** Control characters, C1 and DEL included: an argument reaches logs and terminals. */
const isControl = (code: number) => code < 32 || (code >= 127 && code <= 159)

/** The value a flag was given, as `--name=value` or `--name value`. */
const flagValue = (args: ReadonlyArray<string>, name: string): string | undefined => {
  const at = args.findIndex((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`))
  if (at === -1) return undefined
  const arg = args[at] ?? ""
  return arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : (args[at + 1] ?? "")
}

/** The read-only command `args` starts with (its words, never an argument), or nothing. */
export const readCommandOf = (args: ReadonlyArray<string>): ReadonlyArray<string> | undefined =>
  readCommands.find((words) => words.every((word, index) => args[index] === word))

/** Why `args` is no read-only command line, or nothing when it is one. */
export const refuseCommandLine = (args: ReadonlyArray<string>): string | undefined => {
  const [first, second] = args
  const command = readCommandOf(args)
  if (command === undefined) {
    const group = readCommands.filter((words) => words[0] === first && words.length > 1)
    return group.length > 0
      ? `${`${first} ${second ?? ""}`.trim()} is not one of this tool's commands, which are ${group.map((words) => words.join(" ")).join(", ")}; a command that changes something is a tool of its own`
      : `${first ?? "(nothing)"} is not one of this tool's commands (see its description); a command that changes something is a tool of its own`
  }
  const seen = new Set<string>()
  for (const arg of args) {
    if (Array.from({ length: arg.length }, (_, index) => arg.charCodeAt(index)).some(isControl)) {
      return "an argument holds a control character"
    }
    if (arg === "--") return "-- is not taken"
    // A lone - is a value (standard input, as in points from-ede - --text=…), not a flag.
    if (arg.startsWith("-") && !arg.startsWith("--") && arg !== "-") {
      return `${arg}: give flags in their long form (--name or --name=value)`
    }
    const name = arg.startsWith("--") ? arg.slice(2).split("=")[0] : undefined
    if (name === "help")
      return "--help is not shown here: setup_guide and this tool's description say what each command takes"
    if (name !== undefined && writingFlags.has(name)) {
      return `--${name} writes, sends or runs until stopped, which this tool does not; use the tool of its own (setup_guide names them)`
    }
    // A flag given twice could pass the checks below with its first value and run with its second.
    if (name !== undefined) {
      if (seen.has(name)) return `--${name} is given twice`
      seen.add(name)
    }
  }
  const seconds = flagValue(args, "seconds")
  if (seconds !== undefined && !(Number(seconds) >= 1 && Number(seconds) <= MAX_SECONDS)) {
    return `--seconds is 1 to ${MAX_SECONDS}`
  }
  if (command[0] === "watch" && seconds === undefined && !args.includes("--until-values")) {
    return `watch needs --seconds (1 to ${MAX_SECONDS}) or --until-values`
  }
  return undefined
}

export const mcpTools: ReadonlyArray<McpTool> = [
  defineTool({
    name: "otg",
    title: "Run a read-only command",
    description: [
      'Run one ot-gateway command that reads and changes nothing, as the setup guide writes it after `otg`, and get its --json result: args ["status"], ["discover", "--address", "192.168.1.20"], ["read", "meter/power"].',
      `The commands: ${readCommands.map((words) => words.join(" ")).join(", ")}.`,
      "Commands that write a file, change the config, send or start something are tools of their own (init, import, discover_save, config_set, write, start, up and the rest), and their flags (--output, --save, --points-list, --publish, --force) are refused here.",
      "watch needs --seconds (1 to 300) or --until-values (which stops after 300 s here; a point that sends every 15 minutes is not waited for and comes back under later, not missing; code values-not-due when every point is such a one: check status), and events or logs take --seconds up to 300. Times come back as Unix ms with a <key>Local twin in the gateway's time zone: tell the user the local one."
    ].join(" "),
    input: {
      args: Schema.Array(Schema.String).annotate({
        description:
          'The command line after otg, one word per item, without --json: ["history", "meter/power", "--since", "1h"]'
      })
    },
    annotations: asks,
    argv: ({ args }) => {
      // The server adds --json; one the agent copied from the guide is dropped, not refused.
      const line = args.filter((arg) => arg !== "--json")
      const refused = refuseCommandLine(line)
      if (refused !== undefined) return new InvalidToolArguments({ message: refused })
      // Without --seconds, --until-values waits for the slowest point, which can outlast an MCP call's time limit.
      return line[0] === "watch" && flagValue(line, "seconds") === undefined
        ? [...line, `--seconds=${MAX_SECONDS}`]
        : line
    }
  }),
  defineTool({
    name: "gateways_export",
    title: "Export the gateways on a broker as CSV",
    description:
      "Every gateway whose retained health the broker keeps as a CSV (or JSON) list, returned or written to a file (output: ~/Downloads/gateways.csv), one row each: gateway (prefix/id), status, reason, contract, since and heartbeat (ISO 8601, UTC), devices, ok, failing, starting, health_topic. Needs only a broker (broker, or the config's). An existing file is kept unless force",
    input: { ...fleetInput, ...exportFileInput("~/Downloads/gateways.csv") },
    // It writes over the file output names with force, and asks the broker.
    annotations: { ...writesFile, openWorldHint: true },
    argv: (input) => ["gateways", "export", ...fleetArgv(input), ...exportArgv(input)]
  }),
  defineTool({
    name: "write",
    title: "Write a point",
    description:
      "Write a point through the running gateway, as a consumer would: a command on its $set topic, checked by the gateway's command guard (writable points only, within their limits), then its result. isError when not written, with code, hint and written (false, true or unknown)",
    input: {
      point: text("device/point, as in the config: demo-room/temperature-setpoint"),
      value: WriteValue,
      config: configArgument,
      timeout: Schema.optionalKey(count("Seconds to wait for the gateway's result (default 25)", 1, 300))
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    argv: ({ point, value, config, timeout }) => [
      "write",
      point,
      writeValueArgument(value),
      flag("config", config),
      flag("timeout", timeout)
    ]
  }),
  defineTool({
    name: "discover_save",
    title: "Save discovered devices",
    description:
      "Discover again and save the devices the user chose into the config (which init writes first), BACnet (protocol bacnet, the default), Modbus TCP (protocol modbus) or BACnet/SC through the hub of the config's bacnet.sc (protocol bacnet-sc, found by Who-Is through the hub; leftOut names the devices it left out and why). save: all, or ids as discover's found (BACnet, instances too) or discover modbus's devices list them, comma-separated (for Modbus take each device's save, its id with its address: another device that gives the same name is then not saved in its place). For Modbus, a device's points come from a profile, its model's register map: all saves every unit with one, recognized by what the device says it is (a library model, the demo room of simulate modbus among them) or given with profile (a library id, or a site's own map as a .json path, for a controller whose registers an integrator chose); leftOut lists the units all did not save: the ones that need a profile (known false), and the later units of an address whose unit ids all answered alike (alike true: maybe one device that ignores the unit id; when they are meters of their own, save them by id). A unit named by id without a profile is saved with a placeholder point. Modbus scans range, by default each network of this machine. None is writable. A name that matches no device fails and saves nothing. dryRun defaults to true: only say what would be saved. Returns added, extended (points added to a device the config has), ungrouped (points left out of a device that groups its points into equipment: each needs an equip, the user's choice), unchanged, points, devices and next",
    input: {
      save: text("all, or device ids (or BACnet instances) separated by commas: boiler,ahu-1 or 1001,1002"),
      protocol: Schema.optionalKey(
        Schema.Literals(["bacnet", "modbus", "bacnet-sc"]).annotate({
          description: "bacnet (default), modbus, or bacnet-sc (through the hub of the config's bacnet.sc)"
        })
      ),
      config: configArgument,
      address: flagText("BACnet: ask only the device at this ip or ip:port instead of a broadcast"),
      interface: flagText("BACnet: ask only the network of this interface of this machine (eth0.20, en7)"),
      bbmd: flagText(
        "BACnet: register with the BBMD at this ip or ip:port as a foreign device, when this machine's subnet has none"
      ),
      wait: Schema.optionalKey(count("BACnet: listen for answers at least this many seconds (default 3)", 1, 30)),
      range: optionalText(
        "Modbus: the addresses to scan, as 192.168.1.20, 192.168.1.20:1502 or 192.168.1.0/24; default each network of this machine"
      ),
      port: Schema.optionalKey(count("Modbus: the TCP port where the range gives none (default 502)", 1, 65535)),
      profile: optionalText(
        "Modbus: the register map of every unit the library does not recognize, a library id (otg profiles list) or a .json path"
      ),
      dryRun: Schema.optionalKey(
        Schema.Boolean.annotate({ description: "Only say what would be saved, write nothing (default true)" })
      )
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    argv: ({ save, protocol, config, address, interface: iface, bbmd, wait, range, port, profile, dryRun }) => {
      // An input of the other protocol would be dropped without a word, and the scan would ask somewhere else.
      const other =
        protocol === "modbus"
          ? Object.entries({ address, interface: iface, bbmd, wait })
          : protocol === "bacnet-sc"
            ? Object.entries({ address, interface: iface, bbmd, range, port, profile })
            : Object.entries({ range, port, profile })
      const given = other.filter(([, value]) => value !== undefined).map(([key]) => key)
      if (given.length > 0) {
        const named = protocol === "modbus" ? "Modbus" : protocol === "bacnet-sc" ? "BACnet/SC" : "BACnet"
        return new InvalidToolArguments({
          message: `${given.join(", ")} ${given.length === 1 ? "is" : "are"} not for ${named}`
        })
      }
      if (protocol === "bacnet-sc") {
        return ["discover", "sc", config, flag("save", save), flag("wait", wait), flag("dry-run", dryRun ?? true)]
      }
      return protocol === "modbus"
        ? [
            "discover",
            "modbus",
            range,
            flag("config", config),
            flag("save", save),
            flag("port", port),
            flag("profile", profile),
            flag("dry-run", dryRun ?? true)
          ]
        : [
            "discover",
            config,
            flag("save", save),
            flag("address", address),
            flag("interface", iface),
            flag("bbmd", bbmd),
            flag("wait", wait),
            flag("dry-run", dryRun ?? true)
          ]
    }
  }),
  defineTool({
    name: "import",
    title: "Import a points list",
    description:
      "Check a points list and, with dryRun false, add its devices to the config (none writable). The list is a file (pointsList), its text (text: CSV, JSON rows or a BACnet EDE file) or rows (objects with the columns otg points schema lists), so no file has to be written first. replace: a device of the list that is in the config already takes its place as the list says it now (for a list changed after its import; a writable point and its limits go with the old device, while the Brick and Haystack semantics of its points and equipment stay where the list gives none, counted in keptSemantics), and replaced names them. dryRun defaults to true: only check and return the devices",
    input: {
      pointsList: optionalText("Path of the points list, when it is a file"),
      text: Schema.optionalKey(
        Schema.String.annotate({ description: "The list itself instead of a file: CSV, JSON rows or EDE text" })
      ),
      rows: Schema.optionalKey(
        Schema.Array(Schema.Record(Schema.String, Schema.Json)).annotate({
          description: "The list as rows instead of a file: one object per point, keyed by column"
        })
      ),
      config: configArgument,
      dryRun: Schema.optionalKey(
        Schema.Boolean.annotate({ description: "Only check and return the devices (default true)" })
      ),
      replace: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: "Devices of the list that are in the config already replace theirs (default false)"
        })
      )
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    argv: ({ pointsList, text: given, rows, config, dryRun, replace }) => {
      const mistake = oneOf({ pointsList, text: given, rows })
      if (mistake !== undefined) return mistake
      const inline = rows === undefined ? given : JSON.stringify(rows)
      return [
        "import",
        inline === undefined ? pointsList : "-",
        config,
        flag("text", inline),
        flag("dry-run", dryRun ?? true),
        flag("replace", replace)
      ]
    }
  }),
  defineTool({
    name: "points_export",
    title: "Export points as CSV",
    description:
      "The config's points as a CSV (or JSON) list, returned or written to a file on this machine (output: ~/Downloads/bacnet-points.csv). Use it for \"give me the BACnet points as a CSV\": protocol bacnet or modbus keeps one protocol; columns all gives every column with the MQTT topic, writable, min and max, columns common every point of every protocol with only what they share (name, protocol, unit, writable, limits, topic), import (default) the columns import reads, so the list follows edits made in the config. notCarried names what an import list cannot say (writable points, semantics, a register's bit). An existing file is kept unless force",
    input: {
      config: configArgument,
      format: Schema.optionalKey(
        Schema.Literals(["csv", "json"]).annotate({ description: "csv (default: rows and the csv text) or json" })
      ),
      protocol: Schema.optionalKey(
        Schema.Literals(["bacnet", "modbus"]).annotate({ description: "Only the BACnet or only the Modbus devices" })
      ),
      columns: Schema.optionalKey(
        Schema.Literals(["import", "all", "common"]).annotate({
          description:
            "import (default): the columns import reads; all: every column, defaults and topic, writable, min, max too; common: only what every protocol has, not for import"
        })
      ),
      output: optionalText(
        "A file to write the list to, ~ for the home folder (~/Downloads/points.csv); its folder must exist. Without it the list is only returned"
      ),
      force: Schema.optionalKey(Schema.Boolean.annotate({ description: "Write over a file at output that is there" }))
    },
    annotations: writesFile,
    argv: ({ config, format, protocol, columns, output, force }) => [
      "points",
      "export",
      config,
      flag("format", format),
      flag("protocol", protocol),
      flag("columns", columns),
      flag("output", output),
      flag("force", force)
    ]
  }),
  defineTool({
    name: "devices_export",
    title: "Export devices as CSV",
    description:
      "The config's devices as a CSV (or JSON) list, returned or written to a file on this machine (output: ~/Downloads/devices.csv), one row each: device, protocol, host, port, unit_id or device_instance, address, interval_s, publish, points, writable (how many take commands) and topics. No values. An existing file is kept unless force",
    input: exportInput("~/Downloads/devices.csv"),
    annotations: writesFile,
    argv: ({ config, ...input }) => ["devices", "export", config, ...exportArgv(input)]
  }),
  defineTool({
    name: "topics_export",
    title: "Export the topic map as CSV",
    description:
      "The config's MQTT topic map as a CSV (or JSON) list, returned or written to a file (output: ~/Downloads/topics.csv): one row per topic the gateway publishes or listens on, the health topic and each point's value, $meta and, for a writable point, $set and $set/result. Each row: topic, message, direction, retained, qos, device, point, name, unit, value (number or boolean), writable, publish. Use it for \"which topic is which point\"; the payloads are in contract. No values. An existing file is kept unless force",
    input: exportInput("~/Downloads/topics.csv"),
    annotations: writesFile,
    argv: ({ config, ...input }) => ["topics", "export", config, ...exportArgv(input)]
  }),
  defineTool({
    name: "points_allow_commands",
    title: "Let a point take commands",
    description:
      "Make one point writable in the config: it then takes commands on its $set topic, a number only within min and max. Use it only when the user asked for this point by name, and with the limits the user gave: never guess limits, ask. Show the user the device and confirm fields of the dry run and have them say it is the device they mean before dryRun: false. Nothing is sent to the device; the running gateway takes it with restart. dryRun defaults to true: only check and return what would change (point, source, device, confirm, setTopic, limits, changed, next)",
    input: {
      point: text("One point as device/point, as in the config: heat-pump-1/setpoint"),
      min: Schema.optionalKey(
        Schema.Finite.annotate({
          description:
            "The lowest value a command may set, in the point's unit; with max for a number, neither for a switch"
        })
      ),
      max: Schema.optionalKey(Schema.Finite.annotate({ description: "The highest value a command may set" })),
      config: configArgument,
      dryRun: Schema.optionalKey(
        Schema.Boolean.annotate({ description: "Only check and return what would change (default true)" })
      )
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    argv: ({ point, min, max, config, dryRun }) => [
      "points",
      "allow-commands",
      point,
      config,
      flag("min", min),
      flag("max", max),
      flag("dry-run", dryRun ?? true)
    ]
  }),
  defineTool({
    name: "points_read_only",
    title: "Make a point read-only",
    description:
      "Make one point read-only again in the config (writable and its limits taken out): the gateway refuses commands on it after restart. A dry run unless dryRun is false. Returns point, source, changed and next",
    input: {
      point: text("One point as device/point, as in the config: heat-pump-1/setpoint"),
      config: configArgument,
      dryRun: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: "Only check and return what would change (default true: pass false to write the config)"
        })
      )
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    argv: ({ point, config, dryRun }) => ["points", "read-only", point, config, flag("dry-run", dryRun ?? true)]
  }),
  defineTool({
    name: "points_tag",
    title: "Tag points with Brick and Haystack",
    description:
      "Give every point of the config that has no Brick class or Haystack tags the ones its own name, description, unit and object type say for certain (English or German words, AHU1.SAT, Zuluft Temperatur Sollwert); points with semantics keep theirs, points that say too little stay untagged. import, init and discover do this on their own; this is for a config made before. A dry run unless dryRun is false. Returns tagged (device, point, brick, haystack, because), untagged, changed and next",
    input: {
      config: configArgument,
      dryRun: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: "Only check and return what would be tagged (default true: pass false to write the config)"
        })
      )
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    argv: ({ config, dryRun }) => ["points", "tag", config, flag("dry-run", dryRun ?? true)]
  }),
  defineTool({
    name: "config_set",
    title: "Set a config key",
    description:
      "Set one key of the config (value), or take it out so its default applies (unset: true), checked with the gateway's schema before the file is written; the previous file is kept and config_undo puts it back. It never makes a point writable (points_allow_commands does). dryRun defaults to true: only check and return before, after, effective, changes and next. The running gateway takes a saved change with restart",
    input: {
      key: text(
        "The key by its path, dots between, devices and points by id: mqtt.url, devices.heat-pump-1.points.setpoint.unit"
      ),
      value: Schema.optionalKey(
        Schema.Json.annotate({
          description: "The value, as JSON: a text, a number, true or false, an object or a list"
        })
      ),
      unset: Schema.optionalKey(Schema.Boolean.annotate({ description: "Take the key out instead of setting it" })),
      with: flagText(
        "A second key of the same edit, as key=value, for two keys the config only takes together: devices.vav.mac=12 beside devices.vav.network"
      ),
      config: configArgument,
      dryRun: Schema.optionalKey(
        Schema.Boolean.annotate({ description: "Only check and return what would change (default true)" })
      )
    },
    // Destructive: it can move the broker the kept password goes to, or open the page to the network.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    argv: ({ key, value, unset, with: also, config, dryRun }) =>
      unset === true
        ? ["config", "unset", key, flag("config", config), flag("dry-run", dryRun ?? true)]
        : [
            "config",
            "set",
            key,
            // Always as JSON, so the text "5000" stays a text and is not read as a number; left out, the command asks for it.
            flag("value", value === undefined ? undefined : JSON.stringify(value)),
            flag("with", also),
            flag("config", config),
            flag("dry-run", dryRun ?? true)
          ]
  }),
  defineTool({
    name: "config_remove",
    title: "Remove a device or point",
    description:
      "Take a device, or one point of a device (device/point), out of the config. Its topics go silent after restart, and diff names the retained messages left on the broker. dryRun defaults to true: only check and return what would change",
    input: {
      target: text("A device, or one of its points as device/point: heat-pump-1, heat-pump-1/return-temp"),
      config: configArgument,
      dryRun: Schema.optionalKey(
        Schema.Boolean.annotate({ description: "Only check and return what would change (default true)" })
      )
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    argv: ({ target, config, dryRun }) => [
      "config",
      "remove",
      target,
      flag("config", config),
      flag("dry-run", dryRun ?? true)
    ]
  }),
  defineTool({
    name: "config_undo",
    title: "Put the previous config back",
    description:
      "Put the previous config back: the file and its .bak (what the last save replaced) change places, so calling it again brings the change back. changes names what comes back with it, a point that takes commands again too (writes allowed). dryRun defaults to true: only return changes and next",
    input: {
      config: configArgument,
      dryRun: Schema.optionalKey(
        Schema.Boolean.annotate({ description: "Only return what would change (default true)" })
      )
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    argv: ({ config, dryRun }) => ["config", "undo", flag("config", config), flag("dry-run", dryRun ?? true)]
  }),
  defineTool({
    name: "support",
    title: "Support bundle",
    description:
      "One redacted Markdown report for an issue: versions and host, the config, which settings variables are set, and the running gateway's status, last 24 hours of events and log lines. Returns it as text with what each section holds; writes no file",
    input: { config: configArgument, url: urlArgument },
    annotations: asks,
    argv: ({ config, url }) => ["support", flag("config", config), flag("url", url), "--output=-"]
  }),
  defineTool({
    name: "report_draft",
    title: "Draft a bug report",
    description:
      "Write up a bug in ot-gateway itself (not a wiring, address or config problem of the site) as a public issue text, in a file. Files nothing. Site, device and point names, addresses and secrets are replaced by placeholders and the versions are added. Returns the text, existing issues with the same fingerprint (existing) and what to settle first (warnings: a newer release is out, the code is one explain covers). Show the user the text and ask before report_send",
    input: {
      title: Schema.String.annotate({ description: "The bug in one line, as the issue's title" }),
      what: Schema.String.annotate({
        description: "What happened: the lines of output that show the failure, not the whole log"
      }),
      expected: flagText("What should have happened instead"),
      steps: flagText("The commands that lead to it, in order, so that someone else can see it too"),
      ruledOut: flagText("What was checked and is not the cause: wiring, addresses, the config, an older release"),
      command: flagText("The command or tool that failed, as it was run"),
      code: flagText("The code it returned, when it returned one"),
      error: flagText("The error's message, one line"),
      model: flagText("The device's vendor, model and firmware, when the bug is about a device"),
      device: flagText("The config's device the bug is about, by its id: its protocol is added"),
      config: configArgument
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    argv: ({ title, what, expected, steps, ruledOut, command, code, error, model, device, config }) => [
      "report",
      "draft",
      flag("config", config),
      flag("title", title),
      flag("what", what),
      flag("expected", expected),
      flag("steps", steps),
      flag("ruled-out", ruledOut),
      flag("command", command),
      flag("code", code),
      flag("error", error),
      flag("model", model),
      flag("device", device)
    ]
  }),
  defineTool({
    name: "report_send",
    title: "File a bug report",
    description:
      "File a draft of report_draft as a public issue on GitHub. Only with confirmed true does anything leave the machine, and only after the user has read the draft's text and said yes to filing it: with the GitHub CLI (gh) signed in it is filed under the user's account, otherwise the result is a link (url) for the user to open, with the text filled in. Without confirmed it returns what it would file and where, with the digest that stands for that text: call it so first, show the user the text, then file with confirmed and digest. to: the number of an issue that reports the same bug (report_draft's existing), to add a comment there instead",
    input: {
      draft: text("The draft's path, as report_draft returned it (path)"),
      config: flagText("Path of the gateway's JSON config (default ./config/ot-gateway.json)"),
      to: Schema.optionalKey(count("An issue that reports the same bug: add a comment there", 1, 10_000_000)),
      confirmed: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: "The user has read the text and agreed to file it publicly (default false: file nothing)"
        })
      ),
      digest: flagText("The digest this tool returned with the text the user read; another text is not filed"),
      link: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: "Return the link to the filled-in issue form instead of filing with gh"
        })
      )
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    argv: ({ draft, config, to, confirmed, digest, link }) => [
      "report",
      "send",
      draft,
      flag("config", config),
      flag("to", to),
      flag("yes", confirmed),
      flag("digest", digest),
      flag("link", link)
    ]
  }),
  defineTool({
    name: "setup_guide",
    title: "The setup guide",
    description:
      "The steps to take a user from nothing to a gateway publishing their devices' values: what to check, what to ask, the order, and the rules (never write to a device, no secrets in the config). Read it first when setting up a gateway; its otg <command> lines are this server's tools. Returns text: the guide as Markdown, starting with which tool each of its commands is",
    input: {},
    annotations: local,
    argv: () => ["guide", "setup", "--mcp"]
  }),
  defineTool({
    name: "init",
    title: "Write a gateway's folder",
    description:
      "Write a gateway's folder without asking anything: config/ot-gateway.json, config/ot-gateway.env (the broker password's line empty: the user fills it with ot-gateway secret set broker-password) and, on Linux, compose.yaml (on macOS and Windows, whose Docker Desktop reaches no device on the LAN, the gateway runs with start instead). To pick BACnet devices with the user: devices none here, then discover, then discover_save. Give site and broker, and devices or points; without them a run that writes (dryRun false) fails with missing, or pass yes for the defaults (a simulated device, a broker on localhost). dryRun defaults to true: work it out and return it, write nothing; a dry run fills what is not given with those defaults, so what it returns is not yet what the user chose. Returns the config, the files and next",
    input: {
      directory: optionalText("The gateway's folder, created if missing (default .)"),
      site: optionalText("The site, the first topic segment (a slug: site-1)"),
      building: optionalText("The building, the second topic segment"),
      broker: optionalText("The MQTT broker URL, mqtts:// for TLS"),
      username: optionalText("The broker username; its password never goes here"),
      passwordEnv: optionalText("The env variable the broker password is read from (default MQTT_PASSWORD)"),
      devices: Schema.optionalKey(
        Schema.Literals(["simulated", "discover", "none"]).annotate({
          description: "Where the devices come from: a simulated one, BACnet discovery, or none yet"
        })
      ),
      points: optionalText("Path of a points list (CSV or JSON) to take the devices from"),
      broadcast: optionalText("The broadcast address for BACnet discovery, when there are several networks"),
      statusPort: Schema.optionalKey(count("The status page's port (default 8080)", 1, 65_535)),
      history: Schema.optionalKey(
        Schema.Boolean.annotate({ description: "Keep every read for the status page's charts (default true)" })
      ),
      yes: Schema.optionalKey(
        Schema.Boolean.annotate({ description: "Take the defaults for whatever is not given, instead of failing" })
      ),
      force: Schema.optionalKey(Schema.Boolean.annotate({ description: "Replace a config that is there" })),
      dryRun: Schema.optionalKey(
        Schema.Boolean.annotate({ description: "Work it out and return it, write nothing (default true)" })
      )
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    argv: (input) => [
      "init",
      input.directory ?? ".",
      flag("site", input.site),
      flag("building", input.building),
      flag("broker", input.broker),
      flag("username", input.username),
      flag("password-env", input.passwordEnv),
      flag("devices", input.devices),
      flag("points", input.points),
      flag("broadcast", input.broadcast),
      flag("status-port", input.statusPort),
      flag("no-history", input.history === false),
      flag("yes", input.yes),
      flag("force", input.force),
      flag("dry-run", input.dryRun ?? true)
    ]
  }),
  defineTool({
    name: "clear_retained",
    title: "Clear a retained message",
    description:
      "Clear the retained message the broker keeps on one topic (an empty retained message there), as the gateway's user: what diff asks for after a device or point left or was renamed (its stale lists the topics). Only a $meta or health message this gateway itself left (by the config, or the one before it in .bak) and no longer publishes. It sends nothing else: publishing a message of your own is not a tool, and a command to a device goes through write",
    input: { topic: text("The topic, without wildcards, as diff's stale lists it"), config: configArgument },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    argv: ({ topic, config }) => ["publish", topic, flag("config", config), "--retain"]
  }),
  defineTool({
    name: "up",
    title: "Start the gateway",
    description:
      "Start the gateway of the config's folder with Docker Compose (writes compose.yaml when the folder has none) and wait until every point has a value. Linux with Docker only: on macOS use start. debug: true runs it in debug mode for a field test (every BACnet request traced and recorded to config/debug/, commands refused, for debugHours after each start, 8 by default), written into compose.yaml so a reboot and a restart keep it; up without debug ends it. Returns debugHours; isError with code, hint and next when values do not flow",
    input: { config: configArgument, timeout: Schema.optionalKey(waitSeconds), ...debugInput },
    annotations: deploys,
    argv: ({ config, timeout, debug, debugHours }) => [
      "up",
      config,
      flag("timeout", timeout),
      flag("debug", debug),
      flag("debug-hours", debugHours)
    ]
  }),
  defineTool({
    name: "start",
    title: "Start the gateway in the background",
    description:
      "Start the gateway of the config's folder as a background process on this machine and wait until every point has a value: the way on macOS, where Docker Desktop reaches no device on the LAN. It runs until stop, a crash or a reboot. debug: true starts it in debug mode for a field test (every BACnet request traced and recorded to debug/ next to the config, commands refused, for debugHours, 8 by default). Returns pid, url, values and debug; isError with code (already-running, gateway-exited, device-failing, values-missing), hint and next when values do not flow",
    input: { config: configArgument, timeout: Schema.optionalKey(waitSeconds), ...debugInput },
    annotations: deploys,
    argv: ({ config, timeout, debug, debugHours }) => [
      "start",
      config,
      flag("timeout", timeout),
      flag("debug", debug),
      flag("debug-hours", debugHours)
    ]
  }),
  defineTool({
    name: "debug_note",
    title: "Note what happened during a field test",
    description:
      "Write what the user did or saw on site (a cable pulled, a value read off a controller's display), with this machine's time, into the newest run --debug recording next to the config, so debug analyze lines it up with what the gateway saw. Returns folder, t and text",
    input: {
      note: Schema.String.check(notAFlag).annotate({ description: "The note, in the user's words" }),
      config: configArgument
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    argv: ({ note, config }) => ["debug", "note", note, flag("config", config)]
  }),
  defineTool({
    name: "debug_export",
    title: "Make a debug recording shareable",
    description:
      "Write a copy of a run --debug recording (the newest next to the config unless recording names one) beside it as <folder>-shared, with the site's names, every IPv4 address and the text of BACnet answers replaced; the key back stays in the recording. Read the copy before it leaves the machine. Returns shared, shareAs, map, names, addresses, strings, files and leftovers (names still in it: not ready to share, and the copy stays as <shareAs>.not-ready)",
    input: {
      recording: optionalText("The recording's folder (default: the newest in debug/ next to the config)"),
      config: configArgument
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    argv: ({ recording, config }) => ["debug", "export", recording, flag("config", config)]
  }),
  defineTool({
    name: "stop",
    title: "Stop the background gateway",
    description:
      "Stop the gateway that start runs in the background for the config's folder: no values are read or published until it is started again. stopped is false when none ran",
    input: { config: configArgument },
    annotations: { ...deploys, destructiveHint: true },
    argv: ({ config }) => ["stop", config]
  }),
  defineTool({
    name: "restart",
    title: "Restart the gateway",
    description:
      "Restart the gateway so it reads the config and ot-gateway.env again, and wait until every point has a value: under Docker Compose its container is recreated; the gateway that start runs in the background (macOS) is stopped and started. Under Docker Compose, debug mode stays as it is unless debug: true sets new hours; the background gateway (macOS) restarts without it unless debug: true. Values stop for the seconds of the restart",
    input: { config: configArgument, timeout: Schema.optionalKey(waitSeconds), ...debugInput },
    annotations: { ...deploys, destructiveHint: true },
    argv: ({ config, timeout, debug, debugHours }) => [
      "restart",
      config,
      flag("timeout", timeout),
      flag("debug", debug),
      flag("debug-hours", debugHours)
    ]
  }),
  defineTool({
    name: "down",
    title: "Stop the gateway",
    description:
      "Stop the gateway of the config's folder (docker compose down): no values are read or published until it is started again. The outbox and history stay",
    input: { config: configArgument },
    annotations: { ...deploys, destructiveHint: true },
    argv: ({ config }) => ["down", config]
  }),
  defineTool({
    name: "upgrade",
    title: "Upgrade the gateway",
    description:
      "Move the gateway of the config's folder to the newest release (or to): pull it, check the config with it, switch compose.yaml's tag, wait until values flow again, and go back to the old release when they do not (code upgrade-rolled-back). check: only say whether a newer release is out",
    input: {
      config: configArgument,
      check: Schema.optionalKey(
        Schema.Boolean.annotate({ description: "Only say whether a newer release is out; change nothing" })
      ),
      to: Schema.optionalKey(
        Schema.String.check(
          Schema.isPattern(/^[\w][\w.-]{0,127}$/, { message: "a release tag such as v0.16.0" })
        ).annotate({ description: "The release to move to (v0.16.0), an older one too; the newest when left out" })
      ),
      timeout: Schema.optionalKey(waitSeconds)
    },
    annotations: { ...deploys, destructiveHint: true },
    argv: ({ config, check, to, timeout }) => [
      "upgrade",
      config,
      flag("check", check),
      flag("to", to),
      flag("timeout", timeout)
    ]
  })
]

/** Each tool's name once: two with one name would leave one of them out of reach. */
export const toolNamesUnique = (tools: ReadonlyArray<McpTool>) =>
  new Set(tools.map((tool) => tool.name)).size === tools.length
