/**
 * The `ot-gateway` command line, on `effect/cli`:
 *
 *   ot-gateway demo                 the gateway with a test broker and simulated devices, in one process
 *   ot-gateway init [config]        answer a few questions, get a config (config defaults to ot-gateway.json)
 *   ot-gateway run [config]         run the gateway (config defaults to ot-gateway.json)
 *   ot-gateway check [config]       validate a config without connecting to anything
 *   ot-gateway doctor [config]      every check in order (config, broker, gateway, network, devices, port, disk, clock)
 *   ot-gateway doctor network [config]  this machine's networks and the BACnet devices on each, no config needed
 *   ot-gateway up [config]          start the folder's gateway with Docker Compose, wait until every point has a value
 *   ot-gateway down [config]        stop it (docker compose down)
 *   ot-gateway restart [config]     recreate its container (or stop and start the background gateway), wait until every point has a value
 *   ot-gateway upgrade [config]     to the newest release, back again when values stop (--check: is one out)
 *   ot-gateway discover [config]    find BACnet devices and print a draft of their config
 *   ot-gateway discover modbus <range>  find Modbus TCP devices and unit ids on a range, read-only and rate-limited
 *   ot-gateway import <list> [config]  add the devices of a points list (CSV) to the config
 *   ot-gateway points export [config]  the config's devices as a points list again, for import (CSV or JSON)
 *   ot-gateway devices export [config]  the config's devices, one row each; topics export: its topic map
 *   ot-gateway diff [config]        what the config changes on the broker against the running gateway (or --against a file)
 *   ot-gateway contract [message]   the MQTT contract: its topics and payloads (--json: the JSON Schemas)
 *   ot-gateway watch [config]       print what arrives at the config's broker (--check: what is off the contract)
 *   ot-gateway broker [config]      which MQTT the config's broker speaks, what it allows, a round trip
 *   ot-gateway publish <topic> [payload]  one message to the config's broker (empty and --retain clears)
 *   ot-gateway write <device/point> <value> [config]  a guarded command through the broker, and its result
 *   ot-gateway status [config]      the running gateway's status, one line per device (exit 1 when failing)
 *   ot-gateway events [config]      what changed lately: devices failing and recovering, the broker lost and back
 *   ot-gateway history <device/point> [config]  what a point did lately, from the gateway's history
 *   ot-gateway messages [device/point] [config]  what the gateway published per topic since it started (--since: the last minutes)
 *   ot-gateway logs [config]        the running gateway's recent log lines: warnings and errors, and info
 *   ot-gateway audit [config]       who signed in, what changed the config, every command (--output: to a file)
 *   ot-gateway read [device[/point]] [config]  read every configured point (or the ones named) once, without a running gateway
 *   ot-gateway probe <host[:port]> <register>  read Modbus registers once and show every type and byte order they read as
 *   ot-gateway simulate bacnet      a simulated BACnet/IP device (a room, five objects) on the LAN, to try against
 *                                   (--network, --mac: behind a BACnet router; --bbmd: a BBMD for foreign devices)
 *   ot-gateway simulate modbus      the same room as a Modbus TCP device (--points-list <ip>: its points list)
 *   ot-gateway simulate sc          a BACnet/SC hub with the same room on it (--certs <folder>: the demo certificates)
 *   ot-gateway mcp                  these commands as MCP tools over stdio, for agents without a shell (McpTools.ts)
 *
 * A config is a positional argument after the others, as `ot-gateway.json` in this folder when left out. `publish`
 * is the exception, since its positionals are the topic and the payload: it takes `--config`, and refuses a payload
 * that is the path of a JSON file, which is a config meant for `--config` (with `--retain` it would otherwise stay
 * on the broker). `status`, `events`, `history`, `messages` and `logs` take `--config` too, the same as the positional; without
 * either and without `./ot-gateway.json`, they say on stderr which address they ask instead.
 *
 * The forms from before the subcommands keep working, because the systemd unit, the image and scripts use
 * them: `ot-gateway path.json` runs, `--check path.json` checks and `--discover path.json` discovers.
 */
import {
  findInVocabulary,
  semanticsWarnings,
  taggedCount,
  vocabularyMissing,
  vocabularyVersions,
  warningLine
} from "./SemanticsCheck.ts"
import { covPointIds, type Device, type GatewayConfig, mqttPasswordWarning } from "@ot-gateway/core"
import { endpointText } from "@ot-gateway/modbus"
import {
  Config,
  Console,
  Duration,
  Effect,
  FileSystem,
  Logger,
  Option,
  Path,
  Redacted,
  References,
  Result,
  Stream
} from "effect"
import { Stdio } from "effect/Stdio"
import type { ChildProcessSpawner } from "effect/process"
import { Argument, CliOutput, Command, CommandSpec, Flag, Prompt } from "effect/cli"
import { networkInterfaces } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { discoverScFound, scLeftOutLines, scOverviewLines } from "./DiscoverSc.ts"
import { mergeDiscovered, type Ungrouped, writeMerged } from "./DiscoverSave.ts"
import { pointAlarmWhen } from "./Alarms.ts"
import { acceptsConnections, pickPublicBroker, randomDemoSite, runDemo } from "./Demo.ts"
import { simulateBacnet, SimulateError } from "./Simulate.ts"
import { HEAT_PUMP_OBJECTS, heatPumpMapping } from "./SimulateHeatPump.ts"
import { configRelative, SC_INSTANCE, SC_PORT, scBlock, simulateSc, writeDemoCertificates } from "./SimulateSc.ts"
import {
  containerNetwork,
  isListenAddress,
  modbusRoomPointsList,
  OTHER_PORT,
  pointsListTarget,
  simulateModbus
} from "./SimulateModbus.ts"
import { makeDebugRecording } from "./DebugRecording.ts"
import { analyzeFolder, DebugFailed, formatAnalysis } from "./DebugAnalyze.ts"
import { addNote, exportRecording, formatExport, pickRecording } from "./DebugExport.ts"
import { formatFixture, makeFixture } from "./RecordingFixture.ts"
import { replayBacnet } from "./SimulateReplay.ts"
import {
  DEFAULT_DEBUG_HOURS,
  type DebugOptions,
  debugFlagsProblem,
  MAX_DEBUG_HOURS,
  withDebugMode
} from "./DebugRun.ts"
import { doctorProblems, formatDoctor, runDoctor } from "./Doctor.ts"
import { printableNetworkReport, runNetworkDoctor } from "./NetworkDoctor.ts"
import { backgroundRuns, processesLayer, restartBackground, startBackground, stopBackground } from "./Background.ts"
import { mcpPreface, readSetupGuide } from "./SetupGuide.ts"
import { udpPortHolders } from "./PortHolders.ts"
import { existsSync } from "node:fs"
import { dockerLayer, down, isDockerTag, nextLine, restartsInBackground, up, upgrade } from "./Deploy.ts"
import { DEPLOY_FILE } from "./DeployRecord.ts"
import { makeConfigStore, type Recovered } from "./ConfigStore.ts"
import {
  broadcastToSave,
  discover,
  DiscoverError,
  discoverFound,
  discoverToPointsList,
  discoveryDefaults,
  foundOverview,
  LISTEN_SECONDS,
  overviewLines,
  type PointsListWritten,
  selectDrafts
} from "./Discover.ts"
import { describeTranslation, edeToPointsList } from "./Ede.ts"
import { describeSuggestion, type EquipmentSuggestion, suggestEquipment } from "./EquipmentSuggest.ts"
import {
  DEFAULT_RATE,
  foundUnits,
  formatScan,
  MAX_RATE,
  MODBUS_PORT,
  ModbusDiscoverError,
  modbusRangeHint,
  nothingFound,
  parseRange,
  parseUnitIds,
  scanJson,
  scanCommand,
  scanModbus,
  scanToPointsList
} from "./ModbusDiscover.ts"
import {
  defaultModbusRange,
  draftOverview,
  modbusDrafts,
  pinnedDraft,
  selectModbusDrafts
} from "./ModbusDiscoverSave.ts"
import { clearCommands, diffConfigs, diffReport, diffTitle, formatDiff, sideOfConfig } from "./Diff.ts"
import {
  describeNotCarried,
  exportColumnChoices,
  exportCsv,
  exportJson,
  exportPointsList,
  visibleFolder,
  writeExport
} from "./PointsExport.ts"
import { type ExportList, exportDevices, exportGateways, exportTopics } from "./Exports.ts"
import {
  formatConfigChange,
  formatConfigGet,
  formatConfigUndo,
  getConfigValue,
  removeFromConfig,
  setConfigValue,
  undoConfig
} from "./ConfigEdit.ts"
import { formatPointCommands, setPointCommands } from "./PointCommands.ts"
import { envFileName, loadEnvFile } from "./EnvFile.ts"
import { formatSecretList, formatSecretSet, listSecrets, SecretFailed, secretTarget, setSecret } from "./Secret.ts"
import { defaultConfigPath, describeUnits, importPointsList, pointsListSource } from "./Import.ts"
import { describeMatch, matchMapping } from "./PointsMatch.ts"
import { PointsListError } from "./PointsList.ts"
import { describeTagging, type Tagging } from "./AutoTag.ts"
import { formatPointsTag, tagConfigPoints } from "./PointsTag.ts"
import { composeFolderOf, configFolderName, writeFolderFiles } from "./Folder.ts"
import {
  discoverInteractively,
  initNext,
  initSummary,
  initTarget,
  suggestedModbusRange,
  isInteractive,
  nextSteps,
  runInit,
  sshSession,
  startNowQuestion
} from "./Init.ts"
import { invocation } from "./Invocation.ts"
import { type LanInterface, lanInterfaces, unknownInterface } from "./Networks.ts"
import {
  briefPointsListSchemaJson,
  describePointsListSchema,
  pointsListJsonSchema,
  pointsListSchema,
  pointsListTemplate
} from "./PointsSchema.ts"
import { eventsReport, fetchStatusFor, intervalText, parseSince, statusOutcome } from "./StatusReport.ts"
import { chooseConfig, DEFAULT_STATUS_URL, resolveTarget, statusUrlOf } from "./GatewayTarget.ts"
import { isLoopbackAddress } from "./EditGuard.ts"
import { historyReport, parseSelection } from "./HistoryReport.ts"
import { MESSAGE_WINDOW_MS, messagesReport } from "./MessagesReport.ts"
import { auditReport, verifyAuditFile } from "./AuditReport.ts"
import { logsReport } from "./LogsReport.ts"
import { watch } from "./Watch.ts"
import {
  DEFAULT_WAIT_SECONDS,
  fleetBroker,
  formatGatewayList,
  forgetGateway,
  formatForgotten,
  formatGatewayPoints,
  formatGatewayStatus,
  gatewayPoints,
  gatewayStatus,
  listGateways,
  statusFailure
} from "./Fleet.ts"
import { formatWritten, parseTarget, writePoint } from "./Write.ts"
import { contractJson, contractMessageNames, describeContract, describeContractMessage } from "./ContractReport.ts"
import {
  DEFAULT_READ_SECONDS,
  formatReadReport,
  formatReadSummary,
  incompleteMessage,
  parseReadSelection,
  readOnce,
  readingsToSend,
  ReadIncomplete,
  selectDevices
} from "./ReadOnce.ts"
import { printJsonWithLocalTimes } from "./JsonTimes.ts"
import { defaultCount, formatProbeReport, parseEndpoint, probe, ProbeError, probeJson, probeTables } from "./Probe.ts"
import {
  BrokerCommandError,
  type BrokerReport,
  checkBroker,
  formatBrokerReport,
  formatPublished,
  publishOnce,
  publishReadings,
  roundTripFailure,
  configPasswordHeld
} from "./Broker.ts"
import { auditFilePath, auditFolder, auditOff } from "./Audit.ts"
import { runGateway } from "./Gateway.ts"
import { liveHostSources } from "./Host.ts"
import { ownLeftover } from "./Leftover.ts"
import {
  ConfigFileError,
  configFileSource,
  databasePathHeld,
  dataDirectory,
  loadConfig,
  loadFolderEnv,
  mistakeKinds
} from "./LoadConfig.ts"
import { closestMatch } from "./Suggest.ts"
import {
  describeProfile,
  describeProfileFormat,
  libraryProfiles,
  profileJsonSchema,
  resolveProfile
} from "./Profile.ts"
import { telemetryLayer, withFailedCyclesKept } from "./Telemetry.ts"
import {
  formatTelemetrySet,
  formatTelemetryTest,
  grafanaVariables,
  setupGrafana,
  TelemetryFailed,
  testTelemetry
} from "./TelemetrySetup.ts"
import {
  failureFields,
  failureLine,
  localTimeZone,
  jsonText,
  printJson,
  printResult,
  shellArgument,
  stderrConsole,
  UsageMistake,
  AgentHints,
  agentHint,
  isJsonFlag,
  jsonFromEnvironment,
  ThroughMcp,
  writeOut
} from "./Output.ts"
import { installedScript, runsFromPackageCache, updateCommand } from "./UpdateNotice.ts"
import { readVersion } from "./Version.ts"
import { humanLogger, runView } from "./RunView.ts"
import { inColumn, plainUi, terminalUi, type Ui } from "./Ui.ts"
import { count as countOf, firstOf, LISTED, named, plural } from "./Words.ts"
import { codeJson, codes, codesTable, explainCode, formatCode, formatCodeList } from "./Codes.ts"
import { draftReport, formatDraft, formatSend, gitHubLayer, reportFileName, sendReport } from "./Report.ts"
import { formatSupportSummary, supportBundle, supportFileName } from "./Support.ts"
import type { NodeServices } from "@effect/platform-node/NodeServices"
import { serveMcp } from "./Mcp.ts"
import { mcpTools } from "./McpTools.ts"

const optionalEnv = (name: string) => Config.String(name).pipe(Config.option, Config.map(Option.getOrUndefined))

/** Whether the CLI runs over SSH, and as whom: init's next steps then add the tunnel to the status page. */
const sshEnvironment = Config.all({
  SSH_CONNECTION: optionalEnv("SSH_CONNECTION"),
  SSH_CLIENT: optionalEnv("SSH_CLIENT"),
  USER: optionalEnv("USER"),
  LOGNAME: optionalEnv("LOGNAME")
})

/**
 * How a device's points are read, as configured: polled every `pollIntervalMs`, or for a BACnet device with `cov`,
 * by change of value with polling as the fallback. Configuration intent: whether the device sends change-of-value
 * notifications only the running gateway finds out, and they may come more often than the poll interval.
 */
export const readingLabel = (device: Device) => {
  const cov = covPointIds(device).length
  const polled = `every ${device.pollIntervalMs} ms`
  if (cov === 0) return polled
  const which = cov === device.points.length ? "COV" : `${cov} by COV`
  return `${which} where the device supports it, polled ${polled} otherwise`
}

/**
 * A file the config names, as `check` shows it: under the working directory as `./name`, else as it is. In the
 * Docker wrapper the working directory is the user's folder mounted at /work, a path they never see.
 */
export const shownPath = (path: string, cwd: string) => {
  const inside = relative(cwd, path)
  const outside = inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)
  return inside !== "" && !outside ? `./${inside}` : path
}

/** How a device's points are read, short: `every 5 s`, `COV, else every 5 s`, `2 by COV, else every 5 s`. */
const readingShort = (device: Device) => {
  const cov = covPointIds(device).length
  const polled = `every ${intervalText(device.pollIntervalMs)}`
  if (cov === 0) return polled
  return `${cov === device.points.length ? "COV" : `${countOf(cov)} by COV`}, else ${polled}`
}

/** Where a device is: `10.0.0.5:502 unit 1`, `device 1001 at 192.168.0.171`, `simulated`. */
const whereOf = (device: Device) =>
  device.protocol === "modbus-tcp"
    ? `${device.host}:${device.port} unit ${device.unitId}`
    : device.protocol === "bacnet-ip"
      ? `device ${device.deviceInstance}${device.address === undefined ? ", found by broadcast" : ` at ${device.address}`}${device.network === undefined ? "" : ` (network ${device.network}, mac ${device.mac ?? ""})`}`
      : device.protocol === "bacnet-sc"
        ? `device ${device.deviceInstance} on the BACnet/SC hub${device.vmac === undefined ? "" : ` at ${device.vmac}`}`
        : "simulated"

/** A device in a few words: `bacnet-ip device 1001 at 192.168.0.171, 3 points, COV, else every 5 s`. */
const deviceText = (device: Device) => {
  const writable = device.points.filter((point) => point.writable).length
  const alarms = alarmPointIds(device).length
  return [
    `${device.protocol} ${whereOf(device)}`,
    plural(device.points.length, "point"),
    ...(writable > 0 ? [`${countOf(writable)} writable`] : []),
    ...(alarms > 0 ? [plural(alarms, "alarm")] : []),
    readingShort(device)
  ].join(", ")
}

const pointsOf = (some: ReadonlyArray<Device>) => some.reduce((sum, device) => sum + device.points.length, 0)
const writableOf = (some: ReadonlyArray<Device>) =>
  some.reduce((sum, device) => sum + device.points.filter((point) => point.writable).length, 0)

/** `12 devices, 24 points, 1 writable`. */
const counted = (some: ReadonlyArray<Device>) => {
  const writable = writableOf(some)
  return `${plural(some.length, "device")}, ${plural(pointsOf(some), "point")}${writable > 0 ? `, ${countOf(writable)} writable` : ""}`
}

/** A line of `check`: a mark, a label and what it says, as `doctor` prints its findings. */
interface CheckRow {
  readonly mark: "✓" | "!" | "✗" | "–"
  readonly label: string
  readonly text: string
  /** Lines under it, in its text column: a device each. */
  readonly under?: ReadonlyArray<string>
}

/**
 * The devices in one row: none yet (to do), or how many devices and points in total. In a terminal (`brief`) that is
 * all, however few, without protocols; otherwise (--all, a pipe) a line for each device under it: its id, then its protocol.
 */
const devicesRow = (devices: ReadonlyArray<Device>, brief: boolean): CheckRow => {
  if (devices.length === 0) return { mark: "!", label: "devices", text: "none yet: ot-gateway discover finds them" }
  if (brief) return { mark: "✓", label: "devices", text: counted(devices) }
  const width = Math.max(0, ...devices.map((device) => device.id.length))
  return {
    mark: "✓",
    label: "devices",
    text: counted(devices),
    under: devices.map((device) => `${device.id.padEnd(width)}  ${deviceText(device)}`)
  }
}

/** The rows of a valid config: the gateway, its broker, buffer, history, status page and devices. */
const checkRows = (config: GatewayConfig, brief: boolean, cwd: string): ReadonlyArray<CheckRow> => {
  const passwordWarning = mqttPasswordWarning(config.mqtt)
  const status = config.status
  return [
    { mark: "✓", label: "config", text: `${config.site}/${config.building} gateway ${config.id}` },
    passwordWarning === undefined
      ? { mark: "✓", label: "broker", text: config.mqtt.url }
      : { mark: "!", label: "broker", text: `${config.mqtt.url}: ${passwordWarning}` },
    config.buffer === undefined
      ? { mark: "!", label: "buffer", text: "none: values read while the broker is down are lost" }
      : { mark: "✓", label: "buffer", text: shownPath(config.buffer.path, cwd) },
    config.history === undefined
      ? { mark: "–", label: "history", text: "none: no history page or ot-gateway history" }
      : {
          mark: "✓",
          label: "history",
          text: `${shownPath(config.history.path, cwd)}, per-minute values for ${plural(config.history.retentionDays, "day")}`
        },
    status === undefined
      ? { mark: "–", label: "status", text: "no status page: status, events and doctor cannot ask the gateway" }
      : status.tls !== undefined && !isLoopbackAddress(status.bindAddress)
        ? {
            mark: "✓",
            label: "status",
            text: `https on port ${status.tls.port} of ${status.bindAddress === "0.0.0.0" ? "every address of this machine" : status.bindAddress}, http://127.0.0.1:${status.port} here`
          }
        : status.bindAddress === "0.0.0.0"
          ? {
              mark: "✓",
              label: "status",
              text: `port ${status.port} on every address of this machine (http://localhost:${status.port} here)`
            }
          : { mark: "✓", label: "status", text: `http://${status.bindAddress}:${status.port}` },
    devicesRow(config.devices, brief),
    ...semanticsRow(config)
  ]
}

/**
 * The semantics, when the config has any: a warning row for each class or tag the pinned Brick and Haystack
 * vocabularies do not have, or one ✓ row saying they all are (SemanticsCheck.ts).
 */
const semanticsRow = (config: GatewayConfig): ReadonlyArray<CheckRow> => {
  const tagged = taggedCount(config)
  if (tagged === 0) return []
  const missing = vocabularyMissing()
  if (missing !== undefined) return [{ mark: "!", label: "semantics", text: `not checked: ${missing}` }]
  const warnings = semanticsWarnings(config)
  const { brickVersion, haystackVersion } = vocabularyVersions()
  const vocabularies = `Brick ${brickVersion}, Haystack ${haystackVersion}`
  if (warnings.length === 0)
    return [{ mark: "✓", label: "semantics", text: `${plural(tagged, "place")} tagged, all in ${vocabularies}` }]
  return warnings.map((warning) => ({
    mark: "!",
    label: "semantics",
    text: warningLine(warning),
    under: [warning.hint]
  }))
}

/** Rows as `doctor` prints them: the mark, the label padded, the text; the lines under a row in its text column. */
const formatRows = (rows: ReadonlyArray<CheckRow>) => {
  const width = Math.max(0, ...rows.map((row) => row.label.length))
  return rows.flatMap((row) => [
    `${row.mark} ${row.label.padEnd(width)}  ${row.text}`,
    ...(row.under ?? []).map((line) => `  ${" ".repeat(width)}    ${line}`)
  ])
}

/**
 * What `check` prints, the way `doctor` does: a line for the gateway, its broker, buffer, history, status page and
 * devices, a mark in front (`!` for what start-up would warn about), then the verdict. `brief` (a terminal) counts
 * the devices, however few, in total; otherwise each device has a line. `next` ends it with the command to run.
 */
export const describeConfig = (
  config: GatewayConfig,
  options: { readonly brief?: boolean; readonly next?: string } = {},
  cwd = process.cwd()
) => {
  const rows = checkRows(config, options.brief ?? false, cwd)
  const warnings = rows.filter((row) => row.mark === "!").length
  const verdict = `Config ok${warnings > 0 ? `, ${plural(warnings, "warning")}` : ""}.`
  return [...formatRows(rows), "", options.next === undefined ? verdict : `${verdict} Next: ${options.next}`].join("\n")
}

/**
 * An invalid config as `check` shows it in a terminal: one `✗ config` line with how many mistakes. A few are listed
 * each with its path; many are grouped by what is wrong, a few paths each, since a points list with one bad column
 * makes the same mistake on every row (`check --json` lists every mistake with its path).
 */
export const describeMistakes = (
  path: string,
  issues: ReadonlyArray<{ readonly path?: string; readonly message: string }>
) => {
  const indent = "          "
  const head = `✗ config  ${path} is not valid: ${plural(issues.length, "mistake")}`
  if (issues.length <= LISTED) {
    const width = Math.max(0, ...issues.map((issue) => (issue.path ?? "").length))
    return [
      head,
      ...issues.map((issue) =>
        issue.path === undefined
          ? `${indent}${issue.message}`
          : `${indent}${issue.path.padEnd(width)}  ${issue.message}`
      )
    ].join("\n")
  }
  const { shown, more } = firstOf(mistakeKinds(issues))
  return [
    head,
    ...shown.map(([message, paths]) =>
      paths.length === 0 ? `${indent}${message}` : `${indent}${message}: ${named(paths, 3)}`
    ),
    ...(more > 0 ? [`${indent}and ${plural(more, "other kind")}`] : []),
    `${indent}check --json lists every mistake with its path`
  ].join("\n")
}

/** What `check --json` prints for a valid config: the same as `describeConfig`, for scripts and agents. */
export const configSummary = (config: GatewayConfig) => {
  const passwordWarning = mqttPasswordWarning(config.mqtt)
  const semantics = semanticsWarnings(config)
  return {
    ok: true as const,
    site: config.site,
    building: config.building,
    gateway: config.id,
    broker: config.mqtt.url,
    buffer: config.buffer?.path ?? null,
    history: config.history?.path ?? null,
    warnings: [
      ...(passwordWarning === undefined ? [] : [passwordWarning]),
      ...(config.buffer === undefined ? ["no buffer: values read while the broker is down are lost"] : []),
      ...semantics.map(warningLine)
    ],
    semantics,
    devices: config.devices.map(deviceSummary)
  }
}

/** The alarm points of a device (`alarmWhen`, or semantics that say alarm: `pointAlarmWhen`), in config order. */
const alarmPointIds = (device: Device) =>
  device.points.flatMap((point) => (pointAlarmWhen(point) === undefined ? [] : [point.id]))

/**
 * One device in `check --json` and `import --json`: `alarmPoints` are the alarm points (`alarmWhen`, a points list's
 * `alarm` column, or a Brick class `Alarm` or `*_Alarm` or the Haystack tag `alarm`), `covPoints` are the points asked for by change of value (BACnet
 * present values with `cov` on), polled every `pollIntervalMs` while the device does not notify; the rest are polled.
 */
export const deviceSummary = (device: Device) => ({
  id: device.id,
  protocol: device.protocol,
  points: device.points.length,
  writable: device.points.filter((point) => point.writable).length,
  pollIntervalMs: device.pollIntervalMs,
  covPoints: covPointIds(device),
  alarmPoints: alarmPointIds(device),
  reading: readingLabel(device)
})

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print the result as JSON, for scripts and agents; a failure too, as {ok: false, error}"),
  Flag.withDefault(false)
)

/** In a terminal, every device on its own line rather than a sum and the failing ones: what a pipe gets anyway. */
const allFlag = Flag.Boolean("all").pipe(
  Flag.withDescription(
    "In a terminal, list every device (or point) rather than a summary and the ones that need a look; a pipe and --json always get every one"
  ),
  Flag.withDefault(false)
)

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * With --json, a failure is JSON on stdout as well; it still fails, so the exit code stays 1. A command that prints
 * JSON lines (`watch`) passes `lines`, so its failure is one line too and the output stays NDJSON to the end.
 */
const jsonFailure =
  (json: boolean, fields: Readonly<Record<string, unknown>> = {}, options: { readonly lines?: boolean } = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    json
      ? effect.pipe(
          Effect.tapError((error) => {
            // The address a flag named stays as given; the error's (the config's status page) fills in a null.
            const { url, ...known } = failureFields(error)
            const asked = typeof fields["url"] === "string" ? {} : url === undefined ? {} : { url }
            const failure = { ok: false, ...fields, ...asked, error: errorText(error), ...known }
            return options.lines === true ? printResult(jsonText(failure)) : printJson(failure)
          })
        )
      : effect

const dryRunFlag = (description: string) =>
  Flag.Boolean("dry-run").pipe(Flag.withDescription(description), Flag.withDefault(false))

/** Whether `run` shows a person the overview and the changes (RunView.ts) instead of the log: both ends a terminal. */
export const humanRun = (verbose: boolean, stdoutIsTTY: boolean | undefined, stderrIsTTY: boolean | undefined) =>
  !verbose && stdoutIsTTY === true && stderrIsTTY === true

/**
 * The gateway for `config`, with host monitoring and telemetry, until it is stopped. With the file it came from,
 * the status page can edit it. Untraced: a span here would open before telemetry is provided, so it would never be
 * exported, and the gateway's start-up trace would have no root.
 */
const runConfigured = Effect.fnUntraced(function* (
  loaded: GatewayConfig,
  path?: string,
  human = false,
  debug?: DebugOptions
) {
  const version = yield* readVersion
  const configFile = path === undefined ? undefined : yield* configFileSource(path)
  // tla:config-save begin (test/tla/config-save/ConfigSave.tla: Start, a page save cut off before it ended)
  const recovered =
    configFile === undefined
      ? Option.none<Recovered>()
      : yield* Effect.flatMap(makeConfigStore(configFile.path), (store) => store.recoverPending)
  // The previous config is back in the file: run that, not the one read before.
  const config = Option.isSome(recovered) && path !== undefined ? yield* loadConfig(path) : loaded
  // tla:config-save end
  // On the machine that also runs it under Compose, the container may write this config: the shell's variables are
  // not all its to name. Elsewhere (systemd, the container) what started the gateway set them for it.
  const underCompose = path !== undefined && existsSync(join(composeFolderOf(path), "compose.yaml"))
  const held = underCompose ? configPasswordHeld(config.mqtt) : undefined
  if (held !== undefined) return yield* held
  const databases = underCompose ? databasePathHeld(config, path) : undefined
  if (databases !== undefined) return yield* databases
  const ui = terminalUi()
  const pageUrl = config.status === undefined ? undefined : statusUrlOf(config.status)
  if (human) yield* Console.error(ui.header("ot-gateway run", version))
  const startedAt = Date.now()
  // Debug mode records next to the config, in a folder of its own for each run.
  const recordings = recordingsOf(path ?? DEFAULT_CONFIG)
  const running = Effect.scoped(
    Effect.gen(function* () {
      const host = yield* liveHostSources
      const recording =
        debug === undefined
          ? undefined
          : yield* makeDebugRecording({
              parent: recordings,
              config,
              configPath: path,
              version,
              hours: debug.hours,
              env: process.env
            })
      const gateway = withFailedCyclesKept(
        runGateway(config, {
          host,
          ...(recording === undefined ? {} : { onApply: recording.applied }),
          version,
          ...(configFile === undefined ? {} : { configFile }),
          ...(Option.isSome(recovered) ? { recovered: recovered.value.message } : {}),
          ...(configFile === undefined
            ? {}
            : {
                audit: {
                  file: auditFilePath(
                    configFile.path,
                    yield* Path.Path,
                    yield* auditFolder(yield* dataDirectory, dirname(configFile.path))
                  ),
                  off: yield* Effect.orElseSucceed(auditOff, () => false)
                }
              }),
          ...(path === undefined ? {} : { deployFile: join(dirname(resolve(path)), DEPLOY_FILE) }),
          ...(human ? { watch: runView(ui, config, pageUrl) } : {})
        })
      )
      return yield* recording === undefined ? gateway : recording.record(gateway)
    })
  ).pipe(Effect.provide(telemetryLayer(config, version)))
  // The person's logger replaces the one on stderr, outside telemetry's, which adds to it; the ring adds to both.
  const shown = human ? running.pipe(Effect.provide(Logger.layer([humanLogger(ui)]))) : running
  return yield* debug === undefined ? shown : shown.pipe(withDebugMode(debug, process.env, startedAt, recordings))
})

const DEFAULT_CONFIG = defaultConfigPath

const configPath = Argument.String("config").pipe(
  Argument.withDescription("Path of the gateway's JSON config"),
  Argument.withDefault(DEFAULT_CONFIG)
)

const run = Command.make(
  "run",
  {
    config: configPath,
    verbose: Flag.Boolean("verbose").pipe(
      Flag.withDescription(
        "Print the gateway's log, as under Docker or in a pipe, instead of the overview and the changes a terminal gets"
      ),
      Flag.withDefault(false)
    ),
    debug: Flag.Boolean("debug").pipe(
      Flag.withDescription(
        "For a field test: trace every cycle, time each BACnet request with what came back, log at debug, and refuse commands; ends on its own after --debug-hours"
      ),
      Flag.withDefault(false)
    ),
    debugHours: Flag.Finite("debug-hours").pipe(
      Flag.withDescription(
        `How long --debug lasts, in hours (default ${DEFAULT_DEBUG_HOURS}, at most ${MAX_DEBUG_HOURS})`
      ),
      Flag.optional
    ),
    allowCommands: Flag.Boolean("allow-commands").pipe(
      Flag.withDescription("With --debug, write commands as without it instead of refusing them"),
      Flag.withDefault(false)
    )
  },
  ({ config, verbose, debug, debugHours, allowCommands }) =>
    Effect.suspend(() => {
      const problem = debugFlagsProblem({ debug, hours: Option.getOrUndefined(debugHours), allowCommands })
      const runDebug = `ot-gateway run${config === DEFAULT_CONFIG ? "" : ` ${config}`} --debug`
      return problem === undefined
        ? Effect.void
        : Effect.fail(new UsageMistake({ code: "debug-flags", message: problem, missing: [], hint: runDebug }))
    }).pipe(
      Effect.andThen(loadConfig(config)),
      // `ot-gateway chek` reaches run as a config path (the form from before subcommands): name the command meant.
      Effect.catchTag("ConfigFileError", (error) => {
        const meant = config.includes(".") || config.includes("/") ? undefined : closestMatch(config, subcommands)
        return Effect.fail(
          meant === undefined
            ? error
            : new ConfigFileError({
                path: config,
                message: `${config} is not a command; did you mean ot-gateway ${meant}?`
              })
        )
      }),
      Effect.flatMap((loaded) =>
        runConfigured(
          loaded,
          config,
          humanRun(verbose, process.stdout.isTTY, process.stderr.isTTY),
          debug ? { hours: Option.getOrElse(debugHours, () => DEFAULT_DEBUG_HOURS), allowCommands } : undefined
        )
      )
    )
).pipe(
  Command.withDescription(
    "Run the gateway: poll the devices in the config and publish to its broker. In a terminal it shows an overview and then what changes; elsewhere (Docker, a pipe, --verbose) its log"
  ),
  Command.withExamples([
    { command: "ot-gateway run /etc/ot-gateway/gateway.json", description: "Run a config" },
    { command: "ot-gateway run --verbose", description: "The gateway's log instead of the overview" },
    {
      command: "ot-gateway run --debug",
      description: "A field test: every request timed and traced, read-only, 8 hours"
    }
  ])
)

/**
 * What to run after a valid `check --json`: init's next steps for the config's folder (the broker, the points,
 * starting it, the status page), without the check itself. Only in the JSON: the text ends with `Config ok`, which
 * the image's smoke test looks for.
 */
const checkNext = Effect.fn("checkNext")(function* (path: string, config: GatewayConfig) {
  const fs = yield* FileSystem.FileSystem
  const folder = dirname(path)
  const top = composeFolderOf(path)
  const present = yield* Effect.forEach(["compose.yaml", "ot-gateway.env", "points.csv"], (file) =>
    Effect.gen(function* () {
      // compose.yaml and points.csv are in the folder above config/, the env file next to the config.
      const at = join(file === "ot-gateway.env" ? folder : top, file)
      return (yield* fs.exists(at)) ? [at] : []
    }).pipe(
      // Not knowing leaves the file out of the advice (run rather than Compose), which still works.
      Effect.catchTag("PlatformError", (error) =>
        Effect.as(Effect.logDebug(`check: could not look for ${file}`, error.message), [])
      )
    )
  )
  const kept = present.flat().filter((file) => !file.endsWith("points.csv"))
  const hasList = present.flat().some((file) => file.endsWith("points.csv"))
  const command = yield* invocation
  const context = { ssh: sshSession(yield* sshEnvironment), platform: process.platform, cwd: process.cwd(), command }
  const { next, url, page } = initNext(path, config, { written: [], kept }, context)
  // A points.csv there is the user's list: never suggest writing the template over it.
  return {
    next: next.filter(
      (step) => !step.command.startsWith(`${command} check`) && !(hasList && step.command.includes("points template"))
    ),
    url,
    page
  }
})

const check = Command.make("check", { config: configPath, all: allFlag, json: jsonFlag }, ({ config, all, json }) =>
  Effect.gen(function* () {
    const brief = process.stdout.isTTY && !all
    const decoded = yield* loadConfig(config).pipe(
      // A terminal gets the mistakes the way doctor prints a finding; a pipe and --json the error as before.
      Effect.catchTag("ConfigFileError", (error) =>
        // A person at a terminal gets the mistakes grouped, on stderr as every failure; a pipe and --json the error.
        !json && process.stderr.isTTY && error.code === "invalid-config" && error.issues !== undefined
          ? Console.error(describeMistakes(error.path, error.issues)).pipe(
              Effect.andThen(Effect.sync(() => (process.exitCode = 1))),
              Effect.as(undefined)
            )
          : Effect.fail(error)
      )
    )
    if (decoded === undefined) return
    if (!json) {
      const cli = yield* invocation
      const next = `${cli} doctor${config === DEFAULT_CONFIG ? "" : ` ${shellArgument(config)}`}`
      return yield* Console.log(describeConfig(decoded, { brief, next }))
    }
    const { next, url, page } = yield* checkNext(config, decoded)
    yield* printJson({ ...configSummary(decoded), next, url, page })
  }).pipe(jsonFailure(json, { path: config }))
).pipe(
  Command.withDescription(
    "Validate a config without connecting to anything; lists every mistake with its path, and warns on a Brick class or Haystack tag that is not in the pinned vocabularies (--json: issues [{path, message}]; for a valid config warnings, semantics [{code, value, message, hint, didYouMean, paths, fixes}], and next, what to run after it)"
  )
)

/** What `discover --points-list` prints on stdout: with --json its outcome; without, stderr has said it already. */
export const pointsListOutcome = (json: boolean) => (written: PointsListWritten) =>
  json ? printJson({ ok: true, ...written }) : Effect.void

/**
 * The config `discover` asks with. No config yet is the usual first step, so with none in this folder it asks with
 * the BACnet/IP defaults and says so. A config named elsewhere that is not there, or one that is wrong, still fails:
 * a typo must not scan with other settings than the config's.
 */
const configForDiscovery = Effect.fn("configForDiscovery")(function* (path: string) {
  const loaded = yield* loadConfig(path).pipe(
    Effect.map(Option.some),
    Effect.catchTag("ConfigFileError", (error) =>
      error.code === "no-config" && path === DEFAULT_CONFIG ? Effect.succeedNone : Effect.fail(error)
    )
  )
  if (Option.isSome(loaded)) return { config: loaded.value, noConfig: false }
  yield* Console.error(
    `no ${path} here: asking with the BACnet/IP defaults (UDP 47808, a Who-Is to every network of this machine)`
  )
  return { config: yield* discoveryDefaults, noConfig: true }
})

/** The scan's progress on stderr, at most every tenth of the addresses, so a /24 says where it is. */
const scanProgress = (done: number, total: number) =>
  total >= 20 && (done === total || done % Math.ceil(total / 10) === 0)
    ? Console.error(`  ${done}/${total} addresses asked`)
    : Effect.void

const modbusUsage = (message: string, hint: string) => new ModbusDiscoverError({ message, code: "usage", hint })

/**
 * `discover modbus --save <all|ids>`, as `discover --save` for BACnet: the scan's units drafted as devices, the ones
 * the selection names merged into the config (ModbusDiscoverSave.ts says what `all` takes), and what was added. A dry
 * run writes nothing. The config must be there: init writes it first, as for BACnet.
 */
const discoverModbusSave = Effect.fn("discoverModbusSave")(function* (
  path: string,
  selection: string,
  report: Parameters<typeof foundUnits>[0],
  options: { readonly dryRun: boolean; readonly json: boolean }
) {
  const fs = yield* FileSystem.FileSystem
  const cli = yield* invocation
  if (!(yield* fs.exists(path))) {
    return yield* new ModbusDiscoverError({
      code: "no-config",
      message: `no ${path} to save into`,
      hint: `write one first with ${cli} init . --site <site> --broker <url> --devices none, then discover modbus --save again`
    })
  }
  const fileText = yield* fs.readFileString(path)
  const config = yield* loadConfig(path)
  // The drafts are rows from a profile, which may be a site's own file: a row the points list refuses names it.
  const drafts = yield* modbusDrafts(report, config).pipe(
    Effect.catchTag("PointsListError", (error) =>
      Effect.fail(
        new ModbusDiscoverError({
          code: "profile",
          message: `a profile's points do not make a device: ${error.message}; ${path} is as it was`,
          hint: "check the profile with ot-gateway profiles show <id or file.json> (ot-gateway profiles schema)"
        })
      )
    )
  )
  const selected = selectModbusDrafts(drafts, selection)
  if (Result.isFailure(selected)) {
    return yield* new ModbusDiscoverError({
      code: "usage",
      message: `${selected.failure}; ${path} is as it was`,
      hint: "--save all, or the ids the scan lists"
    })
  }
  const { picked, unchanged, leftOut } = selected.success
  const argument = path === DEFAULT_CONFIG ? "" : ` ${shellArgument(path)}`
  const configFlag = path === DEFAULT_CONFIG ? "" : ` --config ${shellArgument(path)}`
  // Units with a register but no known points: the command that saves one by its id, and how to name its registers.
  const listed = (some: ReadonlyArray<(typeof leftOut)[number]>) =>
    some.map((draft) => `${draft.device.id} (${endpointText(draft.unit)} unit ${draft.unit.unitId})`).join(", ")
  const unprofiled = leftOut.filter((draft) => !draft.known)
  // Later units of an address that answered alike on every unit id, with points known: maybe one device, saved once.
  const repeats = leftOut.filter((draft) => draft.known && draft.alike)
  const leftOutHint =
    [
      ...(unprofiled.length === 0
        ? []
        : [
            `${listed(unprofiled)} ${unprofiled.length === 1 ? "needs" : "need"} a profile, so all left ${unprofiled.length === 1 ? "it" : "them"} out: give ${unprofiled.length === 1 ? "its" : "their"} register map with ${scanCommand({ ...report, profileName: undefined }, `${configFlag} --profile <id or file.json> --save all`, cli)} (ot-gateway profiles list; a site's own map is a .json file), or write a points list from the datasheet with --points-list`
          ]),
      ...(repeats.length === 0
        ? []
        : [
            `${listed(repeats)} answered as the first unit of ${repeats.length === 1 ? "its" : "their"} address does, as one device that ignores the unit id answers on any, so all left ${repeats.length === 1 ? "it" : "them"} out: when ${repeats.length === 1 ? "it is a device" : "they are devices"} of ${repeats.length === 1 ? "its" : "their"} own (meters behind a gateway can read alike), save by id with ${scanCommand(report, `${configFlag} --save ${repeats.map(pinnedDraft).join(",")}`, cli)}`
          ])
    ].join("; ") || undefined
  if (picked.length === 0 && unchanged.length === 0) {
    return yield* new ModbusDiscoverError({
      code: "none-to-save",
      message: `no unit with a profile answered; ${path} is as it was`,
      hint:
        leftOutHint ??
        "a unit is saved with its profile's points: recognized by what it says it is, or named with --profile <id or file.json>"
    })
  }
  const merged = yield* mergeDiscovered(
    path,
    fileText,
    picked.map((draft) => draft.device)
  )
  const writes = !options.dryRun && picked.length > 0
  if (writes) yield* writeMerged(path, fileText, merged)
  // The merge gives a device whose id another device of the config has the next free one: report that one.
  const savedAs = new Map(picked.map((draft, index) => [draft, merged.added[index] ?? draft.device.id]))
  const next =
    options.dryRun && picked.length > 0
      ? // The units this run listed, each at its address: the next scan saves these or says one is gone.
        [scanCommand(report, `${configFlag} --save ${shellArgument(picked.map(pinnedDraft).join(","))}`, cli)]
      : [`${cli} read${argument}`, startCommand(cli, argument, process.platform)]
  const result = {
    ok: true,
    dryRun: options.dryRun,
    path,
    range: report.range,
    scanned: report.scanned,
    saved: writes,
    added: picked.length > 0 ? merged.added : [],
    extended: picked.length > 0 ? merged.extended : [],
    ungrouped: picked.length > 0 ? merged.ungrouped : [],
    unchanged,
    points: picked.reduce((total, draft) => total + draft.device.points.length, 0),
    ...taggingReport(merged.tagging, writes),
    devices: [...picked, ...drafts.filter((draft) => draft.configured !== undefined)].map((draft) => {
      const overview = draftOverview(draft, writes && savedAs.has(draft))
      return { ...overview, id: savedAs.get(draft) ?? overview.id }
    }),
    leftOut: leftOut.map((draft) => draftOverview(draft, false)),
    ...(leftOutHint === undefined ? {} : { warnings: [leftOutHint] }),
    next
  }
  if (options.json) return yield* printJson(result)
  return yield* Console.log(
    [
      ...(options.dryRun && picked.length > 0
        ? [
            `dry run, ${path} is as it was. It would add:`,
            ...picked.map(
              (draft) =>
                `  ${savedAs.get(draft) ?? draft.device.id}: ${draft.unit.name}${draft.unit.profile === undefined ? " (a placeholder point)" : ""}, ${plural(draft.device.points.length, "point")} at ${draft.unit.host}:${draft.unit.port} unit ${draft.unit.unitId}`
            )
          ]
        : writes
          ? [
              ...savedLines(merged.config, merged.added, merged.extended, plainUi, merged.ungrouped),
              ...taggingLines(merged.tagging)
            ]
          : []),
      ...(unchanged.length === 0 ? [] : [`in ${path} already: ${unchanged.join(", ")}`]),
      ...(leftOutHint === undefined ? [] : [`note: ${leftOutHint}`]),
      ...next.map((command) => `next: ${command}`)
    ].join("\n")
  )
})

/**
 * `discover sc`: the BACnet/SC devices on the config's hub, as an overview and drafts (`--json`: both), and with
 * `--save all|<ids>` saved into the config as `discover --save` saves BACnet/IP devices.
 */
const discoverScCommand = Command.make(
  "sc",
  {
    config: configPath,
    wait: Flag.Int("wait").pipe(
      Flag.withDescription(
        `Listen for devices at least this many seconds (default ${LISTEN_SECONDS}); longer while new ones still answer, at most 30`
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    save: Flag.String("save").pipe(
      Flag.withDescription(
        "Save the devices found into the config, all of them (all) or the ones named by id or instance, comma-separated"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    dryRun: dryRunFlag("With --save: say what would be saved, and write nothing"),
    json: jsonFlag
  },
  ({ config, wait, save, dryRun, json }) =>
    Effect.gen(function* () {
      if (wait !== undefined && (!Number.isInteger(wait) || wait < 1 || wait > 30)) {
        return yield* new DiscoverError({ message: `--wait takes 1 to 30 seconds, not ${wait}` })
      }
      if (dryRun && save === undefined) {
        return yield* new DiscoverError({ message: "--dry-run goes with --save; discover sc alone writes nothing" })
      }
      const cli = yield* invocation
      const fs = yield* FileSystem.FileSystem
      if (!(yield* fs.exists(config))) {
        return yield* new DiscoverError({
          message: `no ${config}: discover sc asks the hub that bacnet.sc in the config names; write one first with ${cli} init`
        })
      }
      const fileText = yield* fs.readFileString(config)
      const decoded = yield* loadConfig(config)
      const { drafts, found, leftOut, more } = yield* discoverScFound(decoded, { wait })
      const argument = config === DEFAULT_CONFIG ? "" : ` ${shellArgument(config)}`
      // What answered and is not drafted goes to stderr, so a person sees it and stdout stays the result.
      if (!json) yield* Effect.forEach(scLeftOutLines(leftOut, more), (line) => Console.error(`  ${line}`))
      if (save === undefined) {
        const usable = drafts.filter((draft) => draft.points.length > 0)
        const next = usable.length === 0 ? [] : [`${cli} discover sc${argument} --save all`]
        if (json) return yield* printJson({ ok: true, devices: drafts, found, leftOut, more, next })
        return yield* Console.log(
          [
            found.length === 0
              ? leftOut.length + more.length === 0
                ? "no BACnet/SC device answered Who-Is through the hub"
                : "no BACnet/SC device on the hub could be drafted (above: why)"
              : `${plural(found.length, "BACnet/SC device")} on the hub:`,
            ...scOverviewLines(found).map((line) => `  ${line}`),
            ...next.map((command) => `next: ${command}`)
          ].join("\n")
        )
      }
      const configured = new Set(decoded.devices.map((device) => device.id))
      const selected = selectDrafts(drafts, save, configured)
      if (Result.isFailure(selected)) {
        return yield* new DiscoverError({ message: `${selected.failure}; ${config} is as it was` })
      }
      const { picked, unchanged } = selected.success
      if (picked.length === 0 && unchanged.length === 0) {
        return yield* new DiscoverError({
          message: `no device with new points to read answered; ${config} is as it was`
        })
      }
      const merged = yield* mergeDiscovered(config, fileText, picked)
      const writes = !dryRun && picked.length > 0
      if (writes) yield* writeMerged(config, fileText, merged)
      const next = dryRun
        ? [`${cli} discover sc${argument} --save ${shellArgument(save)}`]
        : [`${cli} read${argument}`, startCommand(cli, argument, process.platform)]
      const chosen = new Set(picked.map((device) => device.id))
      const report = {
        ok: true,
        dryRun,
        path: config,
        saved: writes,
        added: picked.length > 0 ? merged.added : [],
        extended: picked.length > 0 ? merged.extended : [],
        ungrouped: picked.length > 0 ? merged.ungrouped : [],
        unchanged,
        points: picked.reduce((total, device) => total + device.points.length, 0),
        ...taggingReport(merged.tagging, writes),
        devices: found.filter((device) => chosen.has(device.id)),
        leftOut,
        more,
        next
      }
      if (json) return yield* printJson(report)
      return yield* Console.log(
        [
          ...(dryRun
            ? [
                `dry run, ${config} is as it was. It would add:`,
                ...scOverviewLines(report.devices).map((line) => `  ${line}`)
              ]
            : writes
              ? [
                  ...savedLines(merged.config, merged.added, merged.extended, plainUi, merged.ungrouped),
                  ...taggingLines(merged.tagging)
                ]
              : []),
          ...(unchanged.length === 0 ? [] : [`in ${config} already, with every point: ${unchanged.join(", ")}`]),
          ...next.map((command) => `next: ${command}`)
        ].join("\n")
      )
    }).pipe(jsonFailure(json, { path: config }))
).pipe(
  Command.withDescription(
    "Find the BACnet/SC devices on the hub that bacnet.sc in the config names: Who-Is to every node through the hub, each device's name and objects, drafts found by Who-Is through the hub (--json), saved into the config with --save all|<ids> (--dry-run)"
  ),
  Command.withExamples([
    { command: "ot-gateway discover sc", description: "The BACnet/SC devices on the config's hub" },
    { command: "ot-gateway discover sc --save all", description: "Save every one that answers into ot-gateway.json" }
  ])
)

const discoverModbusCommand = Command.make(
  "modbus",
  {
    range: Argument.String("range").pipe(
      Argument.withDescription(
        "The addresses to ask: 192.168.1.20, 192.168.1.20:5020, 192.168.1.0/24, 192.168.1.10-40, or several with commas; without one, each network of this machine (its /24 when larger)"
      ),
      Argument.optional,
      Argument.map(Option.getOrUndefined)
    ),
    port: Flag.Int("port").pipe(
      Flag.withDescription(`The TCP port to ask on, where the range does not give one (${MODBUS_PORT}, Modbus TCP's)`),
      Flag.withDefault(MODBUS_PORT)
    ),
    unitIds: Flag.String("unit-ids").pipe(
      Flag.withDescription(
        "The unit ids to ask on each address, as 1, 1,2,5 or 1-247 (behind a Modbus gateway); by default 1, and 255 and 0 when 1 is silent"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    rate: Flag.Int("rate").pipe(
      Flag.withDescription(`At most this many requests a second across the scan (1 to ${MAX_RATE})`),
      Flag.withDefault(DEFAULT_RATE)
    ),
    pointsList: Flag.String("points-list").pipe(
      Flag.withDescription("Write the units found as a points list (CSV) to this file, to fill in and import"),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    append: Flag.Boolean("append").pipe(
      Flag.withDescription("Add to the --points-list file when it exists (rows it has are skipped)"),
      Flag.withDefault(false)
    ),
    profile: Flag.String("profile").pipe(
      Flag.withDescription(
        "The register map of every unit found that the library does not recognize by what it says it is: a model's id from the library (ot-gateway profiles list) or a site's own profile file (./bms-controller.json)"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    save: Flag.String("save").pipe(
      Flag.withDescription(
        "Without asking: save the units found into the config, as discover --save does for BACnet: all (every unit with a profile, recognized or given with --profile) or the ids the scan lists, comma-separated, each as <id>@<endpoint>/<unit id> to take it only at that address (a unit without a profile named by id is saved with its placeholder point)"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    dryRun: dryRunFlag("With --save: say what would be saved, and write nothing"),
    config: Flag.String("config").pipe(
      Flag.withDescription(`With --save: the config to save into (default ${DEFAULT_CONFIG})`),
      Flag.withDefault(DEFAULT_CONFIG)
    ),
    json: jsonFlag
  },
  ({
    range: rangeArgument,
    port,
    unitIds,
    rate,
    pointsList,
    append,
    profile: profileName,
    save,
    dryRun,
    config,
    json
  }) =>
    Effect.gen(function* () {
      if (append && pointsList === undefined) {
        return yield* modbusUsage("--append adds to the file --points-list names", "give both")
      }
      if (save !== undefined && pointsList !== undefined) {
        return yield* modbusUsage("--save saves into the config and --points-list writes a list", "give one")
      }
      if (dryRun && save === undefined) {
        return yield* modbusUsage("--dry-run goes with --save", "discover modbus alone writes nothing")
      }
      // The library a unit's identification is matched against, and the map --profile names, before any address is asked.
      const profiles = yield* libraryProfiles()
      const profile =
        profileName === undefined
          ? undefined
          : yield* resolveProfile(profileName, { relativeTo: process.cwd() }).pipe(
              Effect.catchTag("ProfileError", (error) =>
                Effect.fail(
                  new ModbusDiscoverError({
                    code: "profile",
                    message: error.message,
                    hint: "ot-gateway profiles list names the library's; a site's own is a .json path (ot-gateway profiles schema)"
                  })
                )
              )
            )
      if (save !== undefined) {
        // As for BACnet, the config is there before the scan: a scan that ends in "no config" is time lost.
        const fs = yield* FileSystem.FileSystem
        if (!(yield* fs.exists(config))) {
          return yield* new ModbusDiscoverError({
            code: "no-config",
            message: `no ${config} to save into`,
            hint: `write one first with ${yield* invocation} init . --site <site> --broker <url> --devices none, then discover modbus --save again`
          })
        }
        yield* loadConfig(config)
      }
      const range = rangeArgument ?? defaultModbusRange(lanInterfaces(networkInterfaces()))
      if (range === undefined) {
        return yield* modbusUsage(
          "this machine is on no network to scan",
          "give the addresses: discover modbus 192.168.1.0/24, or the device's own address"
        )
      }
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return yield* modbusUsage(`--port takes 1 to 65535, not ${port}`, `Modbus TCP is ${MODBUS_PORT}`)
      }
      if (!Number.isInteger(rate) || rate < 1 || rate > MAX_RATE) {
        return yield* modbusUsage(
          `--rate takes 1 to ${MAX_RATE}, not ${rate}`,
          `${DEFAULT_RATE} unless the network is slow`
        )
      }
      const targets = parseRange(range, port)
      if (Result.isFailure(targets)) return yield* modbusUsage(targets.failure, modbusRangeHint)
      const ids = unitIds === undefined ? undefined : parseUnitIds(unitIds)
      if (ids !== undefined && Result.isFailure(ids))
        return yield* modbusUsage(`--unit-ids ${ids.failure}`, "--unit-ids 1-247")
      const asked = ids === undefined ? undefined : ids.success
      const perAddress =
        asked === undefined ? "unit id 1 (255 and 0 where 1 is silent)" : plural(asked.length, "unit id")
      yield* Console.error(
        `asking ${plural(targets.success.length, "address", "addresses")}, ${perAddress} each, at most ${rate} requests a second; read-only`
      )
      const report = yield* scanModbus(
        { range, targets: targets.success, unitIds: asked, rate, askedPort: port, profiles, profile, profileName },
        { onDone: scanProgress }
      )
      const command = yield* invocation
      if (pointsList !== undefined) {
        // A config in this folder takes the list with import; without one, init starts from it.
        const fs = yield* FileSystem.FileSystem
        const hasConfig = yield* fs.exists(DEFAULT_CONFIG)
        const { written, message } = yield* scanToPointsList(report, pointsList, {
          append,
          command,
          noConfig: !hasConfig,
          configPath: hasConfig ? DEFAULT_CONFIG : undefined
        })
        yield* Console.error(message)
        return yield* json
          ? printJson({ ...scanJson(report, { command }), points: written, next: written.next ?? null })
          : Effect.void
      }
      if (foundUnits(report).length === 0) return yield* nothingFound(report, { command })
      if (save !== undefined) return yield* discoverModbusSave(config, save, report, { dryRun, json })
      yield* json ? printJson(scanJson(report, { command })) : printResult(formatScan(report, { command }))
    }).pipe(jsonFailure(json, { range: rangeArgument ?? null }))
).pipe(
  Command.withDescription(
    "Find Modbus TCP devices and their unit ids on a range of addresses (each network of this machine when none is given), read-only (one register read per unit) and rate-limited; draft their points list rows, or save them into the config with --save all|<ids> as discover --save does for BACnet"
  ),
  Command.withExamples([
    {
      command: "ot-gateway discover modbus --save all",
      description: "Save the demo room found on this machine's networks into ot-gateway.json"
    },
    { command: "ot-gateway discover modbus 192.168.1.0/24", description: "Every address of a /24 on port 502" },
    {
      command: "ot-gateway discover modbus 192.168.1.0/24 --points-list modbus.csv",
      description: "Write the units found as a points list to fill in"
    },
    {
      command: "ot-gateway discover modbus 192.168.1.60 --unit-ids 1-247",
      description: "The meters behind one Modbus gateway"
    }
  ])
)

/**
 * `discover` for a person at a terminal: what to look for (BACnet/IP on every network of this machine, or the one
 * `--interface` names; a Modbus scan, one device by address, a points list), the points to read, what the save changes
 * on the broker when the config has devices already, the save (devices it has get the new points), then the commands
 * for reading once and starting the gateway. It stops there: reading and running are their own commands.
 */
const discoverAndSave = Effect.fn("discoverAndSave")(function* (
  path: string,
  options: {
    readonly address: string | undefined
    readonly interface: string | undefined
    readonly bbmd: string | undefined
    readonly wait: number | undefined
    readonly lans: ReadonlyArray<LanInterface>
    readonly whoIs?: boolean
  },
  ui: Ui
) {
  const fs = yield* FileSystem.FileSystem
  const cli = yield* invocation
  // The file as it is before any question: the save merges into it and refuses when it changed meanwhile.
  const fileText = yield* fs.readFileString(path)
  const config = yield* loadConfig(path)
  const { devices: picked, ...found } = yield* discoverInteractively(config, () => suggestedModbusRange(options.lans), {
    address: options.address,
    ...(options.whoIs === true ? { whoIs: true } : {}),
    wait: options.wait,
    lans: options.lans,
    interface: options.interface,
    bbmd: options.bbmd,
    configPath: path,
    command: cli
  })
  // A configured device that answered at another address: set it before reading, or the read fails there.
  const readdress = found.moved.filter((device) => !device.writable)
  const moves = readdress.map((device) =>
    ui.note(`${device.id} answered at ${device.to}: once you know that is it, ${device.command}`)
  )
  if (picked.length === 0) {
    yield* Console.log([ui.note(`nothing to save; ${path} is as it was`), ...moves].join("\n"))
    return
  }
  const network = broadcastToSave(picked, found, config)
  if (network.warning !== undefined) yield* Console.log(ui.note(network.warning))
  const merged = yield* mergeDiscovered(path, fileText, picked, network.broadcast)
  const argument = path === DEFAULT_CONFIG ? "" : ` ${shellArgument(path)}`
  // A config with devices already runs somewhere, perhaps: what the save changes on the broker, as diff shows it.
  if (config.devices.length > 0) {
    const diff = diffConfigs(sideOfConfig(merged.before), sideOfConfig(merged.config))
    yield* Console.log(
      `\n${ui.indent(formatDiff(diff, "What saving changes on the broker:", { command: cli, config: path === DEFAULT_CONFIG ? undefined : path }, { brief: true }))}\n`
    )
  }
  const suggestions = equipmentSuggestions(picked)
  if (suggestions.length > 0) yield* Console.log(suggestions.map((each) => ui.note(suggestionNote(each))).join("\n"))
  const points = picked.reduce((total, device) => total + device.points.length, 0)
  const save = yield* Prompt.Confirm({
    message: `Save ${picked.length} device${picked.length === 1 ? "" : "s"} and ${points} point${points === 1 ? "" : "s"} to ${path}?`,
    initial: true
  })
  if (!save) {
    yield* Console.log(ui.note(`nothing saved; ${path} is as it was`))
    return
  }
  yield* writeMerged(path, fileText, merged)
  yield* Console.log(
    [
      "",
      ...savedLines(merged.config, merged.added, merged.extended, ui, merged.ungrouped),
      ...taggingLines(merged.tagging).map((line) => ui.note(line)),
      ...moves,
      ""
    ].join("\n")
  )
  yield* savedNext(argument, ui)
})

/** What a save tagged, as a line under what it saved (AutoTag.ts); none when every point had semantics. */
const taggingLines = (tagging: Pick<Tagging<unknown>, "tagged" | "untagged" | "equipment">) => {
  const line = describeTagging(tagging)
  return line === undefined ? [] : [line]
}

/** The same in a `--json` answer: the points tagged with their class, tags and why, and those left untagged. */
const taggingReport = (tagging: Pick<Tagging<unknown>, "tagged" | "untagged" | "equipment">, saved: boolean) =>
  saved ? { tagged: tagging.tagged, untagged: tagging.untagged, taggedEquipment: tagging.equipment } : {}

/**
 * The command that starts the gateway of a config for good on this platform: Docker Compose on Linux, a background
 * process on macOS (Docker Desktop reaches no device on the LAN), and a terminal of its own on Windows.
 */
export const startCommand = (cli: string, argument: string, platform: string) => {
  if (platform === "darwin") return `${cli} start${argument}`
  // compose.yaml runs ./ot-gateway.json: a config named otherwise runs in a terminal.
  const composed = argument === "" || /ot-gateway\.json'?$/.test(argument)
  return platform === "win32" || !composed ? `${cli} run${argument}` : `${cli} up${argument}`
}

/**
 * `discover --save <all|ids>` for agents and scripts: discover, keep the devices the selection names (ids or
 * instances, as the overview lists them), merge them into the config as the terminal's save does, and say what was
 * added. Who-Is goes to every network of this machine, as in a terminal. A dry run writes nothing. The selection is
 * checked against what answered: a name that matches no device fails, nothing saved.
 */
const discoverSaveSelected = Effect.fn("discoverSaveSelected")(function* (
  path: string,
  selection: string,
  options: {
    readonly address: string | undefined
    readonly interface: string | undefined
    readonly bbmd: string | undefined
    readonly wait: number | undefined
    readonly dryRun: boolean
    readonly json: boolean
    readonly lans: ReadonlyArray<LanInterface>
  }
) {
  const fs = yield* FileSystem.FileSystem
  const cli = yield* invocation
  if (!(yield* fs.exists(path))) {
    return yield* new DiscoverError({
      message: `no ${path} to save into: write one first with ${cli} init . --site <site> --broker <url> --devices none, then discover --save again`
    })
  }
  const fileText = yield* fs.readFileString(path)
  const config = yield* loadConfig(path)
  const found = yield* discoverFound(config, undefined, {
    address: options.address,
    interface: options.interface,
    bbmd: options.bbmd,
    wait: options.wait,
    configPath: path,
    lans: options.lans,
    command: cli
  })
  const { drafts, names } = found
  const configured = new Set(config.devices.map((device) => device.id))
  const selected = selectDrafts(drafts, selection, configured)
  if (Result.isFailure(selected)) {
    return yield* new DiscoverError({ message: `${selected.failure}; ${path} is as it was` })
  }
  const { picked, unchanged } = selected.success
  if (picked.length === 0 && unchanged.length === 0) {
    const moves = found.moved.map(
      (device) =>
        `${device.id} answered at ${device.to}: ${device.writable ? "its points take commands, so a person checks that address and moves it" : `once a person has checked that address, ${device.command}`}`
    )
    return yield* new DiscoverError({
      message: `no device with new points to read answered; ${path} is as it was${moves.length === 0 ? "" : `; moved: ${moves.join("; ")}`}`
    })
  }
  const network = broadcastToSave(picked, found, config)
  if (network.warning !== undefined && !options.json) yield* Console.error(`note: ${network.warning}`)
  const merged = yield* mergeDiscovered(path, fileText, picked, network.broadcast)
  // Nothing new (every device named is saved already): the file stays as it is, and that is a success.
  const writes = !options.dryRun && picked.length > 0
  if (writes) yield* writeMerged(path, fileText, merged)
  const argument = path === DEFAULT_CONFIG ? "" : ` ${shellArgument(path)}`
  const points = picked.reduce((total, device) => total + device.points.length, 0)
  const next = [`${cli} read${argument}`, startCommand(cli, argument, process.platform)]
  const chosen = new Set(picked.map((device) => device.id))
  const report = {
    ok: true,
    dryRun: options.dryRun,
    path,
    saved: writes,
    added: picked.length > 0 ? merged.added : [],
    extended: picked.length > 0 ? merged.extended : [],
    ungrouped: picked.length > 0 ? merged.ungrouped : [],
    unchanged,
    points,
    ...taggingReport(merged.tagging, writes),
    // inConfig as the file is after this command: a device it just saved is in it.
    devices: foundOverview(
      drafts.filter((draft) => chosen.has(draft.id)),
      names,
      writes ? new Set([...configured, ...chosen]) : configured,
      found.networks
    ),
    moved: found.moved,
    // Suggested from the object names, never saved: see equipmentSuggestions.
    equipment: equipmentSuggestions(picked),
    ...(network.warning === undefined ? {} : { warnings: [network.warning] }),
    next: options.dryRun
      ? [
          `${cli} discover${argument}${options.address === undefined ? "" : ` --address ${shellArgument(options.address)}`}${options.interface === undefined ? "" : ` --interface ${shellArgument(options.interface)}`}${options.bbmd === undefined ? "" : ` --bbmd ${shellArgument(options.bbmd)}`} --save ${shellArgument(selection)}`
        ]
      : next
  }
  if (options.json) return yield* printJson(report)
  const ui = plainUi
  return yield* Console.log(
    [
      ...(options.dryRun
        ? [`dry run, ${path} is as it was. It would add:`, ...overviewLines(report.devices).map((line) => `  ${line}`)]
        : writes
          ? [
              ...savedLines(merged.config, merged.added, merged.extended, ui, merged.ungrouped),
              ...taggingLines(merged.tagging)
            ]
          : []),
      ...(unchanged.length === 0 ? [] : [`in ${path} already, with every point: ${unchanged.join(", ")}`]),
      ...report.equipment.map((suggestion) => `note: ${suggestionNote(suggestion)}`),
      ...report.next.map((command) => `next: ${command}`)
    ].join("\n")
  )
})

/**
 * The equipment the object names of the devices about to be saved suggest (EquipmentSuggest.ts): shown with the
 * save and in its --json, never saved with it. Grouping points is the person's call.
 */
const equipmentSuggestions = (
  picked: ReadonlyArray<{ readonly id: string; readonly points: ReadonlyArray<{ readonly name: string }> }>
): ReadonlyArray<EquipmentSuggestion> =>
  picked.flatMap((device) => {
    const suggestion = suggestEquipment(
      device.id,
      device.points.map((point) => point.name)
    )
    return suggestion === undefined ? [] : [suggestion]
  })

/** A suggestion as a note: what it is, and that the save leaves it out. */
const suggestionNote = (suggestion: EquipmentSuggestion) =>
  `${describeSuggestion(suggestion)}; not saved: group them with an equipment list in the config (docs/configuration.md, "Equipment") once the grouping is right`

/**
 * What the save added, one line per device: how often it is read and how many points commands may write, from the
 * saved config (a points list or the simulated device brings its own), and how to make a setpoint writable.
 */
export const savedLines = (
  saved: GatewayConfig,
  added: ReadonlyArray<string>,
  extended: ReadonlyArray<string>,
  ui: Ui = plainUi,
  ungrouped: ReadonlyArray<Ungrouped> = []
): ReadonlyArray<string> => {
  const describe = (id: string) => {
    const device = saved.devices.find((each) => each.id === id)
    if (device === undefined) return { text: "", writable: 0 }
    const writable = device.points.filter((point) => point.writable).length
    return {
      text: `read every ${device.pollIntervalMs / 1000} s, ${writable === 0 ? "none" : writable} writable`,
      writable
    }
  }
  const lines = [
    ...added.map((id) => ({ verb: `Added ${id}`, ...describe(id) })),
    ...extended.map((id) => ({ verb: `Added points to ${id}`, ...describe(id) }))
  ]
  const hint = lines.every((line) => line.writable === 0)
    ? [ui.note("a setpoint takes commands after ot-gateway points allow-commands <device/point>")]
    : []
  const left = ungrouped.map((each) =>
    ui.todo(
      `Left out ${each.points.length === 1 ? "1 point" : `${each.points.length} points`} of ${each.device} (${each.points.join(", ")}): it groups its points into equipment, so each names one with equip; add them with ot-gateway import or config set`
    )
  )
  return [...lines.map((line) => ui.done(`${line.verb}: ${line.text}`)), ...left, ...hint]
}

/** After a save, the commands for what comes next: discover stops here, in init's style. */
const savedNext = Effect.fn("savedNext")(function* (argument: string, ui: Ui) {
  const cli = yield* invocation
  yield* Console.log(
    [
      ui.rows([
        ["Read once", ui.command(`${cli} read${argument}`), "add --publish to send the values to the broker too"],
        [
          "Start it",
          ui.command(`${cli} run${argument}`),
          process.platform === "darwin"
            ? `or in the background: ${cli} start${argument}`
            : process.platform === "win32"
              ? ""
              : `or in Docker: ${cli} up`
        ],
        ["All commands", ui.command(`${cli} --help`)]
      ]),
      ""
    ].join("\n")
  )
})

/** The flags of `discover`, which `discover bacnet` takes as they are. */
const discoverFlags = {
  config: configPath,
  pointsList: Flag.String("points-list").pipe(
    Flag.withDescription("Write the devices found as a points list (CSV) to this file, to trim and import"),
    Flag.optional
  ),
  append: Flag.Boolean("append").pipe(
    Flag.withDescription(
      "Add to the --points-list file when it exists (its columns, separator and rows kept; rows it has are skipped)"
    ),
    Flag.withDefault(false)
  ),
  address: Flag.String("address").pipe(
    Flag.withDescription(
      "Ask only the device at this ip or ip:port, instead of a broadcast: one on another subnet or another port"
    ),
    Flag.optional
  ),
  interface: Flag.String("interface").pipe(
    Flag.withDescription(
      "Ask only the network of this interface of this machine (eth0.20, en7), instead of every network it is on"
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined)
  ),
  bbmd: Flag.String("bbmd").pipe(
    Flag.withDescription(
      "Register with the BBMD at this ip or ip:port as a foreign device for this discovery, so its networks hear the Who-Is: for a machine on a subnet without a BBMD (an isolated VLAN, a VPN)"
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined)
  ),
  wait: Flag.Int("wait").pipe(
    Flag.withDescription(
      `Listen for BACnet devices at least this many seconds (default ${LISTEN_SECONDS}); longer while new ones still answer, at most 30`
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined)
  ),
  save: Flag.String("save").pipe(
    Flag.withDescription(
      "Without asking: save the BACnet devices found into the config, all of them (all) or the ones named by id or instance, comma-separated, as the overview (found) lists them"
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined)
  ),
  dryRun: dryRunFlag("With --save: say what would be saved, and write nothing"),
  json: jsonFlag
}

/** `discover` under `name`, its flags and handler typed together. */
const makeDiscover = (name: string) =>
  Command.make(
    name,
    discoverFlags,
    ({ config, pointsList, append, address, interface: iface, bbmd, wait, save, dryRun, json }) =>
      Effect.gen(function* () {
        if (append && Option.isNone(pointsList)) {
          return yield* new DiscoverError({ message: "--append adds to the file --points-list names; give both" })
        }
        if (iface !== undefined && Option.isSome(address)) {
          return yield* new DiscoverError({
            message: "--interface asks every device on one network and --address one device: give one of them, not both"
          })
        }
        // Every network of this machine is asked, unless the config names a broadcast or --interface one network.
        const lans = lanInterfaces(networkInterfaces())
        if (iface !== undefined && !lans.some((lan) => lan.name === iface)) {
          return yield* unknownInterface(iface, lans, yield* invocation)
        }
        if (wait !== undefined && (!Number.isInteger(wait) || wait < 1 || wait > 30)) {
          return yield* new DiscoverError({ message: `--wait takes 1 to 30 seconds, not ${wait}` })
        }
        if (save !== undefined && Option.isSome(pointsList)) {
          return yield* new DiscoverError({
            message: "--save saves into the config and --points-list writes a list: give one"
          })
        }
        if (dryRun && save === undefined) {
          return yield* new DiscoverError({ message: "--dry-run goes with --save; discover alone writes nothing" })
        }
        if (save !== undefined) {
          return yield* discoverSaveSelected(config, save, {
            address: Option.getOrUndefined(address),
            interface: iface,
            bbmd,
            wait,
            dryRun,
            json,
            lans
          })
        }
        // A person at a terminal picks what to keep and saves it into the config; scripts and agents get the draft.
        // Without a config there is nothing to save into: the draft, as before, and init named as the way to one.
        const fs = yield* FileSystem.FileSystem
        if (!json && Option.isNone(pointsList) && process.stdin.isTTY && process.stdout.isTTY) {
          if (yield* fs.exists(config)) {
            const ui = terminalUi()
            yield* Console.error(
              ui.header(`ot-gateway ${name === "bacnet" ? "discover bacnet" : "discover"}`, yield* readVersion)
            )
            return yield* discoverAndSave(
              config,
              // discover bacnet names its protocol: it asks the network at once, as init's --devices discover does.
              { address: Option.getOrUndefined(address), interface: iface, bbmd, wait, lans, whoIs: name === "bacnet" },
              ui
            ).pipe(inColumn(ui))
          }
          yield* Console.error(
            `no ${config} here, so the devices found are printed, not saved: ${yield* invocation} init sets up the broker and the site, then discover saves the devices you pick`
          )
        }
        const found = yield* configForDiscovery(config)
        const decoded = found.config
        const options = {
          address: Option.getOrUndefined(address),
          interface: iface,
          bbmd,
          wait,
          append,
          lans,
          configPath: found.noConfig ? undefined : config,
          noConfig: found.noConfig,
          command: yield* invocation
        }
        return Option.isSome(pointsList)
          ? yield* Effect.flatMap(
              discoverToPointsList(decoded, pointsList.value, undefined, options),
              pointsListOutcome(json)
            )
          : yield* discover(decoded, undefined, options)
      }).pipe(jsonFailure(json, { path: config }))
  )

/**
 * `discover bacnet`: plain `discover` by its protocol's name, so the two protocols read alike
 * (`discover bacnet --save all`, `discover modbus --save all`). Plain `discover` stays, as scripts and the guide use it.
 */
const discoverBacnetCommand = makeDiscover("bacnet").pipe(
  Command.withDescription(
    "Find BACnet/IP devices: discover by its protocol's name, with the same flags (--save all|<ids>, --dry-run, --address, --interface, --points-list, --json)"
  ),
  Command.withExamples([
    {
      command: "ot-gateway discover bacnet --save all",
      description: "Save every BACnet device that answers into ot-gateway.json"
    },
    { command: "ot-gateway discover bacnet --json", description: "Agents: the overview (found) to show first" }
  ])
)

const discoverCommand = makeDiscover("discover").pipe(
  Command.withDescription(
    "Find devices. BACnet/IP asks every network of this machine (or the one --interface names; a config's own bacnet.broadcastAddress is kept). In a terminal: choose BACnet/IP or a Modbus TCP scan (or a points list), pick the points to read, see what changes and save them into the config, then read them once or start the gateway. Otherwise (--json, a pipe, no config yet): print the BACnet devices found, an overview of each (found, with the network each answered on) and their draft entries; nothing is written until --save all or --save <ids>"
  ),
  Command.withExamples([
    {
      command: "ot-gateway discover",
      description: "In a terminal: pick what to keep and save it into ot-gateway.json"
    },
    { command: "ot-gateway discover --points-list points.csv", description: "Write it as a points list to trim" },
    {
      command: "ot-gateway discover --points-list points.csv --append",
      description: "Add it to a points list you have, rows it has already skipped"
    },
    {
      command: "ot-gateway discover --json",
      description: "Agents: the overview (found) to show, then discover --save all or --save <id>,<id>"
    },
    { command: "ot-gateway discover --save boiler,ahu-1", description: "Save the devices named, without asking" },
    {
      command: "ot-gateway discover --address 10.20.3.40:47809",
      description: "Ask one device whose address a device list gives"
    },
    { command: "ot-gateway discover --interface eth0.20", description: "Ask only the network of one interface" }
  ]),
  Command.withSubcommands([discoverBacnetCommand, discoverModbusCommand, discoverScCommand])
)

const demo = Command.make(
  "demo",
  {
    listen: Flag.String("listen").pipe(
      Flag.withDescription("Address of the status page: 127.0.0.1, or 0.0.0.0 to reach it through a published port"),
      Flag.withFallbackConfig(Config.String("OT_GATEWAY_DEMO_LISTEN")),
      Flag.withDefault("127.0.0.1")
    ),
    public: Flag.Boolean("public").pipe(
      Flag.withDescription(
        "Publish the simulated data to a public test broker (broker.hivemq.com, …), to watch it from any MQTT client"
      ),
      Flag.withDefault(false)
    )
  },
  (flags) =>
    Effect.gen(function* () {
      const remote = flags.public
        ? { broker: yield* pickPublicBroker(acceptsConnections), site: yield* randomDemoSite }
        : undefined
      yield* runDemo({ listen: flags.listen, public: remote }, runConfigured)
    }).pipe(
      Effect.scoped,
      // Nothing has run yet: one plain line, like a one-shot command's answer, not a log line.
      Effect.catchTag("DemoPortInUse", (error) =>
        Console.error(failureLine(error.message)).pipe(Effect.andThen(Effect.sync(() => (process.exitCode = 1))))
      )
    )
).pipe(
  Command.withDescription("See it work: the gateway with a test MQTT broker and simulated devices, in one process"),
  Command.withExamples([
    { command: "ot-gateway demo", description: "Run the demo; the status page is at http://localhost:8080" },
    { command: "ot-gateway demo --public", description: "The same, published to a public test broker" }
  ])
)

/** The line before a gateway starts in the terminal: where its status page is, and how it stops. */
const statusPageLine = (ui: Ui, url: string) => ui.rows([["Status page", ui.command(url), "Ctrl-C stops the gateway"]])

const optionalFlag = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional, Flag.map(Option.getOrUndefined))

/**
 * What `init` would have asked that no flag answers, as the flags to add: the folder, the site, the broker and where
 * the devices come from. The building and the rest have defaults that need no cleaning up.
 */
export const missingInitAnswers = (
  directory: string | undefined,
  given: {
    readonly site: string | undefined
    readonly broker: string | undefined
    readonly points: string | undefined
    readonly devices: string | undefined
  }
): ReadonlyArray<string> => [
  ...(directory === undefined ? ["<folder> (. for this one)"] : []),
  ...(given.site === undefined ? ["--site"] : []),
  ...(given.broker === undefined ? ["--broker"] : []),
  ...(given.points === undefined && given.devices === undefined
    ? ["--points <list> or --devices simulated|discover|none"]
    : [])
]

/**
 * The `init` line to run without a terminal, with the answers it needs: the folder, site, broker and devices given
 * kept as they were and an example for the rest, so it names the folder the user chose (`init . --site …`). Other
 * flags (`--building`, `--status-port`, …) are left to add again.
 */
export const initExample = (
  command: string,
  directory: string | undefined,
  given: {
    readonly site: string | undefined
    readonly broker: string | undefined
    readonly points: string | undefined
    readonly devices: string | undefined
  }
) => {
  const devices =
    given.points !== undefined
      ? `--points ${shellArgument(given.points)}`
      : given.devices !== undefined
        ? `--devices ${shellArgument(given.devices)}`
        : "--points points.csv"
  return [
    `${command} init ${shellArgument(directory ?? "site-1")}`,
    `--site ${shellArgument(given.site ?? "site-1")}`,
    `--broker ${shellArgument(given.broker ?? "mqtts://broker.example:8883")}`,
    devices
  ].join(" ")
}

const init = Command.make(
  "init",
  {
    directory: Argument.String("directory").pipe(
      Argument.withDescription("The gateway's folder, created if missing (. for this one); asked for when left out"),
      Argument.optional,
      Argument.map(Option.getOrUndefined)
    ),
    site: optionalFlag("site", "The site, the first topic segment (a slug: site-1)"),
    building: optionalFlag("building", "The building, the second topic segment"),
    broker: optionalFlag("broker", "The MQTT broker URL, mqtts:// for TLS"),
    username: optionalFlag("username", "The broker username"),
    passwordEnv: optionalFlag("password-env", "The env variable for the broker password (default MQTT_PASSWORD)"),
    devices: Flag.Literals("devices", ["simulated", "discover", "none"]).pipe(
      Flag.withDescription("Where the devices come from: a simulated one, BACnet discovery, or none yet"),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    points: optionalFlag("points", "A points list (CSV or JSON) to take the devices from"),
    broadcast: optionalFlag("broadcast", "The broadcast address for BACnet discovery, when there are several networks"),
    yes: Flag.Boolean("yes").pipe(
      Flag.withAlias("y"),
      Flag.withDescription(
        "Ask nothing: the defaults for whatever no flag gives (without a terminal, init needs this or the flags)"
      ),
      Flag.withDefault(false)
    ),
    force: Flag.Boolean("force").pipe(Flag.withDescription("Replace an existing config"), Flag.withDefault(false)),
    statusPort: Flag.Int("status-port").pipe(
      Flag.withDescription("The status page's port (default 8080), when another program has 8080"),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    history: Flag.Boolean("history").pipe(
      Flag.withDescription(
        "Keep every read on the gateway for the status page's charts and /api/history (on; --no-history leaves it out)"
      ),
      Flag.withDefault(true)
    ),
    dryRun: dryRunFlag("Work out the config and the files, print them, and write nothing"),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Ask nothing and print the result as JSON (a failure too), for scripts and agents"),
      Flag.withDefault(false)
    )
  },
  ({ directory, json, ...given }) =>
    Effect.gen(function* () {
      // Without a terminal (an AI agent, a script, CI) there is nobody to answer: ask nothing, as with --yes.
      const interactive = !json && isInteractive(given.yes, process.stdin.isTTY)
      // Nobody to ask and no --yes: writing the defaults would leave a folder of placeholders (my-site, a broker on
      // localhost, a simulated device) to clean up. A dry run writes nothing, so it may fill them in to show them.
      if (!interactive && !given.yes && !given.dryRun) {
        const missing = missingInitAnswers(directory, given)
        if (missing.length > 0) {
          return yield* new UsageMistake({
            code: "missing-answers",
            message: `no terminal to ask, so init needs its answers as flags: ${missing.join(", ")}; or --yes for the defaults (site my-site, a broker on localhost, a simulated device). Nothing was written`,
            missing,
            hint: initExample(yield* invocation, directory, given)
          })
        }
      }
      const flags = { ...given, yes: !interactive }
      // A person gets one column: the prompts, notes and results line up (Ui.ts). Scripts get the plain text.
      const ui = terminalUi()
      const asked = interactive ? inColumn(ui) : <A, E, R>(effect: Effect.Effect<A, E, R>) => effect
      if (interactive) yield* Console.error(ui.header("ot-gateway init", yield* readVersion))
      const config = yield* asked(initTarget(directory, flags.yes))
      const written = yield* asked(runInit(config, flags))
      if (written === undefined) return yield* Console.log(ui.done(`Kept ${config} as it is`))
      const folder = yield* writeFolderFiles(config, written, {
        dryRun: flags.dryRun,
        timeZone: localTimeZone(),
        platform: process.platform
      })
      const files = { ...folder, written: [config, ...folder.written] }
      const context = {
        ssh: sshSession(yield* sshEnvironment),
        platform: process.platform,
        cwd: process.cwd(),
        command: yield* invocation
      }
      if (json) {
        const { notes, next, url, page } = initNext(config, written, files, context)
        return yield* printJson({
          ...configSummary(written),
          dryRun: flags.dryRun,
          path: config,
          files: { [flags.dryRun ? "wouldWrite" : "written"]: files.written, kept: files.kept },
          ...(folder.noCompose === undefined ? {} : { noCompose: folder.noCompose }),
          ...(flags.dryRun ? { config: written } : {}),
          notes,
          next,
          url,
          page
        })
      }
      if (flags.dryRun) {
        yield* Console.log(`${JSON.stringify(written, null, 2)}\n`)
        yield* Console.log(describeConfig(written))
        return yield* Console.log(
          [`dry run, nothing written. It would write:`, ...files.written.map((file) => `  ${file}`)].join("\n")
        )
      }
      if (!interactive) {
        // Scripts and agents get the whole account: the config, every file, the notes and the next commands.
        yield* Console.log(describeConfig(written))
        return yield* Console.log(nextSteps(config, written, files, context))
      }
      // A person gets a few lines to scan, then the one next step: start it now, as create-cloudflare offers to deploy.
      // The folder's ot-gateway.env may hold the broker password already (a folder init kept it in).
      yield* loadFolderEnv(config)
      const summary = initSummary(config, written, files, context, process.env, ui)
      yield* Console.log(["", ...summary.lines].join("\n"))
      const question = startNowQuestion(written, process.env)
      if (question === undefined || !(yield* asked(Prompt.Confirm({ message: question, initial: true })))) {
        return yield* Console.log(["", ...summary.later, ""].join("\n"))
      }
      const loaded = yield* loadConfig(config)
      const human = humanRun(false, process.stdout.isTTY, process.stderr.isTTY)
      if (!human) yield* Console.log(`\n${statusPageLine(ui, initNext(config, written, files, context).url)}\n`)
      return yield* runConfigured(loaded, config, human).pipe(Effect.provideService(References.MinimumLogLevel, "Info"))
    }).pipe(
      jsonFailure(json),
      Effect.catchTag("QuitError", () =>
        Console.error(terminalUi().failed("init cancelled, nothing written")).pipe(
          Effect.andThen(Effect.sync(() => (process.exitCode = 1)))
        )
      )
    )
).pipe(
  Command.withDescription(
    "Answer a few questions (site, broker, devices) and get the gateway's folder: ot-gateway.json, ot-gateway.env and, on Linux, compose.yaml (on macOS and Windows the gateway runs with start, since Docker Desktop reaches no device on the LAN)"
  ),
  Command.withExamples([
    {
      command: "ot-gateway init site-1",
      description: "Make the folder site-1 and write the gateway's files in it"
    },
    { command: "ot-gateway init .", description: "Write them in this folder" },
    {
      command: "ot-gateway init site-1 --yes --site site-1 --broker mqtts://broker.example:8883 --points points.csv",
      description: "The same without questions, for scripts and agents"
    },
    { command: "ot-gateway init site-1 --json --dry-run --site site-1", description: "Only show it, as JSON" }
  ])
)

/** A list given as text instead of a file: for an agent that has the list but no file system (the MCP tools). */
const listTextFlag = Flag.String("text").pipe(
  Flag.withDescription(
    "The list itself (CSV, JSON rows or EDE) instead of a file, with - in place of the file's name: for agents without a file to write"
  ),
  Flag.optional,
  Flag.map(Option.getOrUndefined)
)

const importCommand = Command.make(
  "import",
  {
    list: Argument.String("points-list").pipe(
      Argument.withDescription(
        "A CSV with a device and a point column, one row per point, or the same as a JSON array of rows"
      )
    ),
    // Optional rather than defaulted: a dry run that names no config may check the list on its own.
    config: Argument.String("config").pipe(
      Argument.withDescription(
        `Path of the gateway's JSON config (default ${defaultConfigPath}); it must exist, ot-gateway init writes one`
      ),
      Argument.optional,
      Argument.map(Option.getOrUndefined)
    ),
    dryRun: dryRunFlag(
      "Check the list and print its devices instead of adding them; without a config named or here, on their own"
    ),
    text: listTextFlag,
    replace: Flag.Boolean("replace").pipe(
      Flag.withDescription(
        "A device of the list that is in the config already takes its place, as the list says it now: for a list changed after its import. What a list cannot carry (a writable point, its limits) goes with the old device; Brick and Haystack semantics the list gives none of stay"
      ),
      Flag.withDefault(false)
    ),
    all: allFlag,
    json: jsonFlag
  },
  ({ list, config, dryRun, text, replace, all, json }) =>
    Effect.gen(function* () {
      const {
        added,
        decoded,
        config: written,
        against,
        units,
        replaced,
        tagging,
        keptSemantics
      } = yield* importPointsList(list, config, {
        dryRun,
        command: yield* invocation,
        text,
        replace
      })
      const points = added.reduce((total, device) => total + device.points.length, 0)
      const alone = `no ${defaultConfigPath} here, so the devices were checked on their own; name a config to check them against it`
      if (json) {
        return yield* printJson({
          ok: true,
          dryRun,
          path: against ?? null,
          ...(against === undefined ? { note: alone } : {}),
          points,
          units,
          replaced,
          keptSemantics,
          tagged: tagging.tagged,
          untagged: tagging.untagged,
          taggedEquipment: tagging.equipment,
          devices: added,
          summary: decoded.map(deviceSummary)
        })
      }
      if (against === undefined) yield* Console.error(alone)
      // A dry run prints the devices as JSON on stdout, so the units go to stderr there.
      const unitLines = describeUnits(units)
      const keptLine =
        keptSemantics === 0
          ? undefined
          : `kept the tags of ${plural(keptSemantics, "point, equipment or device", "points, equipment and devices")} the list gives none`
      const tagLine = [keptLine, describeTagging(tagging)].filter((line) => line !== undefined).join("\n") || undefined
      if (written === undefined) {
        if (unitLines.length > 0) yield* Console.error(unitLines.join("\n"))
        if (tagLine !== undefined) yield* Console.error(tagLine)
        return yield* printJson({ devices: added })
      }
      const fresh = added.length - replaced.length
      yield* Console.log(
        replaced.length === 0
          ? `added ${plural(added.length, "device")} with ${plural(points, "point")} to ${against}, none writable`
          : `${fresh === 0 ? "" : `added ${plural(fresh, "device")} and `}replaced ${replaced.join(", ")} in ${against} as the list says ${replaced.length === 1 ? "it" : "them"}: ${plural(points, "point")}, none writable`
      )
      if (unitLines.length > 0) yield* Console.log(unitLines.join("\n"))
      if (tagLine !== undefined) yield* Console.log(tagLine)
      yield* Console.log(describeConfig(written, { brief: process.stdout.isTTY && !all }))
    }).pipe(jsonFailure(json, { path: config ?? defaultConfigPath }))
).pipe(
  Command.withDescription(
    "Add the devices of a points list (CSV or JSON: device, point, host, register, type, unit, …) to the config"
  ),
  Command.withExamples([
    { command: "ot-gateway import points.csv", description: "Add them to ot-gateway.json" },
    { command: "ot-gateway import points.csv site-1/ot-gateway.json", description: "Add them to another config" },
    { command: "ot-gateway import points.csv --dry-run", description: "Only check and print them" },
    {
      command: "ot-gateway import points.csv --replace",
      description: "A changed list again: its devices replace theirs"
    },
    { command: "ot-gateway import points.json --dry-run --json", description: "The same for a JSON list, for agents" }
  ])
)

const schemaCommand = Command.make(
  "schema",
  {
    json: jsonFlag,
    all: Flag.Boolean("all").pipe(
      Flag.withDescription(
        "In a terminal, every column in full rather than one line each; a pipe and --json always get them in full"
      ),
      Flag.withDefault(false)
    ),
    brief: Flag.Boolean("brief").pipe(
      Flag.withDescription(
        "One line per column (name, scope, required, first sentence, values; no aliases), in a pipe and with --json too"
      ),
      Flag.withDefault(false)
    ),
    jsonSchema: Flag.Boolean("json-schema").pipe(
      Flag.withDescription("The JSON form of the list as a JSON Schema (draft 2020-12), to check a list against"),
      Flag.withDefault(false)
    )
  },
  ({ json, all, brief, jsonSchema }) =>
    jsonSchema
      ? printJson(pointsListJsonSchema())
      : json
        ? brief
          ? printResult(briefPointsListSchemaJson())
          : printJson(pointsListSchema())
        : Console.log(
            describePointsListSchema({ brief: brief || (process.stdout.isTTY && !all), allHint: !brief && !all })
          )
).pipe(
  Command.withDescription("The points list's columns, rules and allowed values"),
  Command.withExamples([
    { command: "ot-gateway points schema", description: "Every column, one line each in a terminal (--all: in full)" },
    { command: "ot-gateway points schema --brief --json", description: "The columns in short, for agents" },
    { command: "ot-gateway points schema --json", description: "Everything, with the column names import also reads" },
    { command: "ot-gateway points schema --json-schema", description: "The JSON form's JSON Schema" }
  ])
)

const templateCommand = Command.make(
  "template",
  {
    protocol: Flag.ChoiceWithValue("protocol", [
      ["modbus", "modbus"],
      ["bacnet", "bacnet"],
      ["modbus-tcp", "modbus"],
      ["bacnet-ip", "bacnet"]
    ] as const).pipe(
      Flag.withDescription("Only this protocol's example rows and the columns they can use"),
      Flag.optional
    ),
    json: jsonFlag
  },
  ({ protocol, json }) => {
    const csv = pointsListTemplate(Option.getOrUndefined(protocol))
    return json ? printJson({ ok: true, protocol: Option.getOrElse(protocol, () => "all"), csv }) : writeOut(csv)
  }
).pipe(
  Command.withDescription(
    "A points list with example rows, as CSV on stdout: every column, or one protocol's (--json: the same as csv)"
  ),
  Command.withExamples([
    { command: "ot-gateway points template > points.csv", description: "Start a list to fill in" },
    { command: "ot-gateway points template --protocol modbus > points.csv", description: "Only Modbus TCP" },
    { command: "ot-gateway points template --protocol bacnet > points.csv", description: "Only BACnet/IP" }
  ])
)

const fromEdeCommand = Command.make(
  "from-ede",
  {
    file: Argument.String("ede-file").pipe(
      Argument.withDescription("A BACnet EDE file (CSV, semicolons); - with --text for the file's text itself")
    ),
    text: listTextFlag,
    equipment: Flag.Boolean("equipment").pipe(
      Flag.withDescription(
        "Write the equipment the object names suggest (AHU1.SAT, AHU1.RAT: ahu-1) as the list's equip column, to read before import; without it they are only named"
      ),
      Flag.withDefault(false)
    ),
    json: jsonFlag
  },
  ({ file, text, equipment, json }) =>
    Effect.gen(function* () {
      const given = yield* pointsListSource(file, text, "EDE file")
      const translation = yield* edeToPointsList(given.text, { equipment, semantics: true })
      if (json) {
        return yield* printJson({
          ok: true,
          devices: translation.devices,
          points: translation.points,
          skipped: translation.skipped,
          equipment: translation.equipment,
          equipmentWritten: equipment && translation.equipment.length > 0,
          csv: translation.list
        })
      }
      yield* Console.error(describeTranslation(given.source, translation))
      for (const suggestion of translation.equipment) {
        yield* Console.error(
          `${describeSuggestion(suggestion)}${equipment ? "; written as the equip column" : "; --equipment writes them as the equip column"}`
        )
      }
      yield* writeOut(translation.list)
    }).pipe(jsonFailure(json))
).pipe(
  Command.withDescription(
    "A BACnet EDE file as a points list on stdout, to trim before import (import reads EDE too). Equipment the object names suggest (AHU1.SAT → ahu-1) is named on stderr, and written as the equip column only with --equipment. --json: csv, devices, points, skipped, equipment [{device, equipment [{id, name, points}], ungrouped}]"
  ),
  Command.withExamples([
    { command: "ot-gateway points from-ede building.csv > points.csv", description: "Translate it, then trim it" }
  ])
)

const pointsMatchCommand = Command.make(
  "match",
  {
    found: Argument.String("found-list").pipe(
      Argument.withDescription("The points list discover --points-list wrote: every object of the devices found")
    ),
    mapping: Argument.String("mapping-file").pipe(
      Argument.withDescription(
        "The site's mapping (CSV, any separator; save Excel as CSV): a BACnet object name column, and the key (AKS) and description columns where it has them"
      )
    ),
    json: jsonFlag
  },
  ({ found, mapping, json }) =>
    Effect.gen(function* () {
      const foundList = yield* pointsListSource(found, undefined, "found list")
      const mappingFile = yield* pointsListSource(mapping, undefined, "mapping file")
      const match = matchMapping(foundList.text, mappingFile.text)
      if (!match.ok) return yield* new PointsListError({ message: `${mapping}: ${match.message}` })
      if (json) {
        return yield* printJson({
          ok: true,
          matched: match.matched,
          missing: match.missing,
          ambiguous: match.ambiguous,
          unmapped: match.unmapped,
          columns: match.columns,
          csv: match.list
        })
      }
      for (const line of describeMatch(match, mapping)) yield* Console.error(line)
      yield* writeOut(match.list)
    }).pipe(jsonFailure(json))
).pipe(
  Command.withDescription(
    "A site's mapping file (BACnet object name, its key such as an AKS code, a description) joined to the objects discover found, by object name, as a points list on stdout: the key as the point, the mapping's description, the found object's device, type and instance. Objects the mapping does not name are left out; names it has that were not found are named on stderr. Import then tags the points from key and description. --json: csv, matched, missing, ambiguous, unmapped, columns"
  ),
  Command.withExamples([
    {
      command:
        "ot-gateway discover --points-list found.csv && ot-gateway points match found.csv mapping.csv > points.csv",
      description: "Find the devices, then keep and name the points the mapping lists"
    }
  ])
)

/** `--format` of every export: CSV for a spreadsheet, or JSON, an array of rows (`what` says of what). */
const exportFormat = (what: string) =>
  Flag.Literals("format", ["csv", "json"] as const).pipe(
    Flag.withDescription(`csv (default), or json: ${what}`),
    Flag.withDefault("csv" as const)
  )

/** `--output` of every export, with an example file. */
const exportOutput = (example: string) =>
  Flag.String("output").pipe(
    Flag.withAlias("o"),
    Flag.withDescription(
      `Write the list to this file (~ is the home folder: ${example}) instead of stdout; the folder must exist. Under the Docker wrapper only a file in the current folder`
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined)
  )

const exportForce = Flag.Boolean("force").pipe(
  Flag.withDescription("With --output, write over a file that is there"),
  Flag.withDefault(false)
)

/**
 * A list of `devices export`, `topics export` or `gateways export` delivered: on stdout, or in the `--output` file
 * with one line on what was written; with `--json` its columns and, when it went into no file, its rows and the CSV.
 */
const deliverExport = Effect.fnUntraced(function* (
  list: ExportList,
  options: {
    readonly format: "csv" | "json"
    readonly output: string | undefined
    readonly force: boolean
    readonly json: boolean
    /** What the list is of, for the summary: `3 devices from ot-gateway.json`. */
    readonly summary: string
    /** Fields of `--json` before the list: the config or broker it came from. */
    readonly source: Record<string, unknown>
  }
) {
  const text = options.format === "json" ? exportJson(list) : exportCsv(list)
  const written =
    options.output === undefined
      ? undefined
      : yield* writeExport(options.output, text, { force: options.force, visibleFolder: yield* visibleFolder })
  if (options.json) {
    return yield* printJson({
      ok: true,
      ...options.source,
      format: options.format,
      ...(written === undefined ? {} : { output: written.path, bytes: written.bytes }),
      columns: list.columns,
      count: list.rows.length,
      // In a file, the rows are there: the answer names it and stays short, whatever the size of the site.
      ...(written === undefined ? { rows: list.rows } : {}),
      ...(options.format === "csv" && written === undefined ? { csv: text } : {})
    })
  }
  if (written === undefined) yield* writeOut(text)
  const summary = `✓ ${options.summary}${written === undefined ? "" : ` in ${written.path}`}`
  yield* written === undefined ? Console.error(summary) : printResult(summary)
})

const exportCommand = Command.make(
  "export",
  {
    config: configPath,
    format: exportFormat("the points list's JSON form, an array of rows"),
    protocol: Flag.Literals("protocol", ["bacnet", "modbus"] as const).pipe(
      Flag.withDescription("Only the BACnet or only the Modbus devices"),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    columns: Flag.Literals("columns", exportColumnChoices).pipe(
      Flag.withDescription(
        "import (default): the columns import reads, defaults left out; all: every column, defaults too, and protocol, writable, min, max, priority and topic (import ignores those); common: every point of every protocol with only what they share (name, protocol, unit, writable, limits, topic, publishing), not for import"
      ),
      Flag.withDefault("import" as const)
    ),
    output: exportOutput("~/Downloads/bacnet-points.csv"),
    force: exportForce,
    json: jsonFlag
  },
  ({ config, format, protocol, columns, output, force, json }) =>
    Effect.gen(function* () {
      const decoded = yield* loadConfig(config)
      const list = exportPointsList(decoded, { protocol, columns })
      const text = format === "json" ? exportJson(list) : exportCsv(list)
      const written =
        output === undefined
          ? undefined
          : yield* writeExport(output, text, { force, visibleFolder: yield* visibleFolder })
      const file = written?.path ?? (format === "json" ? "points.json" : "points.csv")
      const next =
        columns === "common"
          ? []
          : [
              {
                command: `${yield* invocation} import ${shellArgument(file)} --dry-run`,
                description: "Check the list; import adds its devices to a config that does not have them yet"
              }
            ]
      if (json) {
        return yield* printJson({
          ok: true,
          path: config,
          format,
          ...(protocol === undefined ? {} : { protocol }),
          columnSet: columns,
          ...(written === undefined ? {} : { output: written.path, bytes: written.bytes }),
          devices: list.devices,
          points: list.rows.length,
          columns: list.columns,
          // In a file, the rows are there: the answer names it and stays short, whatever the size of the site.
          ...(written === undefined ? { rows: list.rows } : {}),
          ...(format === "csv" && written === undefined ? { csv: text } : {}),
          notCarried: list.notCarried,
          next
        })
      }
      if (written === undefined) yield* writeOut(text)
      const summary = [
        `✓ ${plural(list.rows.length, "point")} of ${plural(list.devices, "device")} from ${config}${written === undefined ? "" : ` in ${written.path}`}`,
        ...describeNotCarried(list.notCarried),
        ...next.map((step) => `next: ${step.command}`)
      ].join("\n")
      yield* written === undefined ? Console.error(summary) : printResult(summary)
    }).pipe(jsonFailure(json, { path: config }))
).pipe(
  Command.withDescription(
    "The config's devices as a points list (CSV, or --format json) on stdout or in a file (--output), the columns import reads, so the list follows edits made in the config or on the status page. --protocol bacnet|modbus keeps one protocol; --columns all writes every column with the MQTT topic and whether a point is writable, --columns common every point with only what all protocols share. What a list cannot say (writable points, semantics, a register's bit, …) is named on stderr; --json: points, columns, rows (with --output the file's path instead of the rows) and notCarried [{kind, device, point, detail, skipped}]"
  ),
  Command.withExamples([
    { command: "ot-gateway points export > points.csv", description: "The list of ot-gateway.json" },
    {
      command: "ot-gateway points export --protocol bacnet --columns all -o ~/Downloads/bacnet-points.csv",
      description: "The BACnet points with every column, the topic and limits too, to a file"
    },
    {
      command: "ot-gateway points export --columns common -o ~/Downloads/points.csv",
      description: "Every point of every protocol: name, unit, writable, topic"
    },
    { command: "ot-gateway points export site-1/ot-gateway.json --format json > points.json", description: "As JSON" },
    { command: "ot-gateway points export --json", description: "The rows and what the list leaves out, for agents" }
  ])
)

const devicesExportCommand = Command.make(
  "export",
  {
    config: configPath,
    format: exportFormat("an array of rows, one per device"),
    output: exportOutput("~/Downloads/devices.csv"),
    force: exportForce,
    json: jsonFlag
  },
  ({ config, format, output, force, json }) =>
    Effect.gen(function* () {
      const decoded = yield* loadConfig(config)
      const list = exportDevices(decoded)
      yield* deliverExport(list, {
        format,
        output,
        force,
        json,
        summary: `${plural(list.rows.length, "device")} from ${config}`,
        source: { path: config }
      })
    }).pipe(jsonFailure(json, { path: config }))
).pipe(
  Command.withDescription(
    "The config's devices as a list (CSV, or --format json) on stdout or in a file (--output), one row each: device, protocol, where it is (host, port, unit_id or device_instance, address), interval_s, publish, how many points and how many writable, and the topics its values arrive on. No values; --json: columns, count and rows (with --output the file's path instead of the rows)"
  ),
  Command.withExamples([
    { command: "ot-gateway devices export > devices.csv", description: "The devices of ot-gateway.json" },
    { command: "ot-gateway devices export -o ~/Downloads/devices.csv", description: "To a file" },
    { command: "ot-gateway devices export --json", description: "The rows, for agents" }
  ])
)

const devicesCommand = Command.make("devices").pipe(
  Command.withDescription("The config's devices: export lists them, one row each (the points are in points export)"),
  Command.withSubcommands([devicesExportCommand])
)

const topicsExportCommand = Command.make(
  "export",
  {
    config: configPath,
    format: exportFormat("an array of rows, one per topic"),
    output: exportOutput("~/Downloads/topics.csv"),
    force: exportForce,
    json: jsonFlag
  },
  ({ config, format, output, force, json }) =>
    Effect.gen(function* () {
      const decoded = yield* loadConfig(config)
      const list = exportTopics(decoded)
      yield* deliverExport(list, {
        format,
        output,
        force,
        json,
        summary: `${plural(list.rows.length, "topic")} of ${plural(decoded.devices.length, "device")} from ${config}`,
        source: { path: config }
      })
    }).pipe(jsonFailure(json, { path: config }))
).pipe(
  Command.withDescription(
    "The config's topic map (CSV, or --format json) on stdout or in a file (--output): one row per MQTT topic the gateway publishes or listens on, the health topic and each point's value, $meta and, when writable, $set and $set/result. Each row: topic, message (value, meta, health, command, command-result), direction, retained, qos, and for a point device, point, name, unit, value (number or boolean), writable, publish (sample, aggregate, change). The payloads are in ot-gateway contract. No values; --json: columns, count and rows (with --output the file's path instead of the rows)"
  ),
  Command.withExamples([
    { command: "ot-gateway topics export > topics.csv", description: "The topic map of ot-gateway.json" },
    { command: "ot-gateway topics export -o ~/Downloads/topics.csv", description: "To a file, for the integrator" },
    { command: "ot-gateway topics export --format json", description: "As JSON" }
  ])
)

const topicsCommand = Command.make("topics").pipe(
  Command.withDescription(
    "The MQTT topics the config's gateway uses: export maps each to its point, unit and whether it takes commands"
  ),
  Command.withSubcommands([topicsExportCommand])
)

const commandsTarget = Argument.String("point").pipe(
  Argument.withDescription("One point as device/point, as in the config: heat-pump-1/setpoint"),
  Argument.filter(
    (text) => parseTarget(text) !== undefined,
    () => "name one device/point"
  )
)

const limitFlag = (name: "min" | "max", which: string) =>
  Flag.Finite(name).pipe(
    Flag.withDescription(
      `The ${which} value a command may set, in the point's unit (after scaling); a number needs both, a switch neither`
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined)
  )

const pointCommandsDryRun = dryRunFlag("Check the change and print what it would do, without writing the config")

const allowCommandsCommand = Command.make(
  "allow-commands",
  {
    target: commandsTarget,
    config: configPath,
    min: limitFlag("min", "lowest"),
    max: limitFlag("max", "highest"),
    dryRun: pointCommandsDryRun,
    json: jsonFlag
  },
  ({ target, config, min, max, dryRun, json }) =>
    Effect.gen(function* () {
      const report = yield* setPointCommands(
        config,
        parseTarget(target) ?? { device: "", point: "" },
        { allow: true, min, max },
        { dryRun, command: yield* invocation }
      )
      yield* json ? printJson(report) : Console.log(formatPointCommands(report))
    }).pipe(jsonFailure(json, { path: config, point: target }))
).pipe(
  Command.withDescription(
    "Let one point take commands on its $set topic: writes writable and, for a number, the limits a command may set into the config, checked first. One point per call, on purpose; nothing is sent to the device, and the running gateway takes it with a restart. --json: point, source, setTopic, limits, changed, next"
  ),
  Command.withExamples([
    {
      command: "ot-gateway points allow-commands heat-pump-1/setpoint --min=15 --max=25",
      description: "A setpoint, 15 to 25 in its unit"
    },
    { command: "ot-gateway points allow-commands plant/pump-enable", description: "A switch: on or off, no limits" },
    {
      command: "ot-gateway points allow-commands heat-pump-1/setpoint --min=15 --max=25 --dry-run --json",
      description: "Only check it, for agents"
    }
  ])
)

const readOnlyCommand = Command.make(
  "read-only",
  { target: commandsTarget, config: configPath, dryRun: pointCommandsDryRun, json: jsonFlag },
  ({ target, config, dryRun, json }) =>
    Effect.gen(function* () {
      const report = yield* setPointCommands(
        config,
        parseTarget(target) ?? { device: "", point: "" },
        { allow: false },
        { dryRun, command: yield* invocation }
      )
      yield* json ? printJson(report) : Console.log(formatPointCommands(report))
    }).pipe(jsonFailure(json, { path: config, point: target }))
).pipe(
  Command.withDescription(
    "Make one point read-only again: takes writable and its limits out of the config, so the gateway refuses commands on it after a restart"
  ),
  Command.withExamples([
    { command: "ot-gateway points read-only heat-pump-1/setpoint", description: "No more commands on the setpoint" }
  ])
)

const configFileFlag = Flag.String("config").pipe(
  Flag.withDescription(`Path of the gateway's JSON config (default ${defaultConfigPath})`),
  Flag.withDefault(defaultConfigPath)
)

const configKey = Argument.String("key").pipe(
  Argument.withDescription(
    "A key by its path, dots between; devices and points by id: mqtt.url, devices.heat-pump-1.pollIntervalMs, devices.heat-pump-1.points.setpoint.unit"
  )
)

const configDryRun = dryRunFlag("Check the change and print what it would do, without writing the config")

const configGetCommand = Command.make(
  "get",
  {
    key: configKey.pipe(Argument.withDefault("")),
    config: configFileFlag,
    json: jsonFlag
  },
  ({ key, config, json }) =>
    Effect.gen(function* () {
      const report = yield* getConfigValue(config, key, { command: yield* invocation })
      yield* json ? printJson(report) : Console.log(formatConfigGet(report))
    }).pipe(jsonFailure(json, { path: config, key }))
).pipe(
  Command.withDescription(
    "A key's value in the config, or the whole config without a key. --json: value (as the file has it), set (whether it has it) and effective (what the gateway runs with, defaults filled in)"
  ),
  Command.withExamples([
    { command: "ot-gateway config get mqtt.url", description: "The broker" },
    {
      command: "ot-gateway config get devices.heat-pump-1.pollIntervalMs --json",
      description: "How often a device is read, its default when the file does not say"
    }
  ])
)

const configSetCommand = Command.make(
  "set",
  {
    key: configKey,
    value: Argument.String("value").pipe(
      Argument.withDescription(
        "The value: JSON when it reads as JSON (5000, true, '{\"factor\": 0.1}'), text otherwise (mqtts://broker:8883)"
      ),
      Argument.optional,
      Argument.map(Option.getOrUndefined)
    ),
    valueFlag: Flag.String("value").pipe(
      Flag.withDescription("The value as a flag, for one that starts with -: --value=-40"),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    also: Flag.String("with").pipe(
      Flag.withDescription(
        "A second key of the same edit, as key=value, for two keys the config only takes together: --with=devices.vav.mac=12"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    config: configFileFlag,
    dryRun: configDryRun,
    json: jsonFlag
  },
  ({ key, value, valueFlag, also, config, dryRun, json }) =>
    Effect.gen(function* () {
      const set = valueFlag ?? value
      if (set === undefined || (value !== undefined && valueFlag !== undefined)) {
        return yield* new UsageMistake({
          message: "config set takes one value, after the key or as --value",
          code: "usage",
          missing: ["value"],
          hint: "ot-gateway config set <key> <value>, or --value=<value> for one that starts with -"
        })
      }
      const report = yield* setConfigValue(config, key, { set }, { dryRun, command: yield* invocation, with: also })
      yield* json ? printJson(report) : Console.log(formatConfigChange(report))
    }).pipe(jsonFailure(json, { path: config, key }))
).pipe(
  Command.withDescription(
    "Set one key of the config, checked with the gateway's schema before the file is written (the previous one is kept as .bak). It never makes a point writable: that is points allow-commands. --json: before, after, effective, changed, changes, next"
  ),
  Command.withExamples([
    { command: "ot-gateway config set mqtt.url mqtts://broker.example:8883", description: "Another broker" },
    {
      command: "ot-gateway config set devices.heat-pump-1.pollIntervalMs 10000",
      description: "Read a device every 10 s"
    },
    {
      command: "ot-gateway config set devices.vav.network 2001 --with=devices.vav.mac=12",
      description: "A BACnet controller behind a router: its network and MAC, which only go in together"
    },
    {
      command: "ot-gateway config set devices.heat-pump-1.points.setpoint.unit unit:DEG_C --dry-run --json",
      description: "Only check a point's unit, for agents"
    }
  ])
)

const configUnsetCommand = Command.make(
  "unset",
  { key: configKey, config: configFileFlag, dryRun: configDryRun, json: jsonFlag },
  ({ key, config, dryRun, json }) =>
    Effect.gen(function* () {
      const report = yield* setConfigValue(config, key, { unset: true }, { dryRun, command: yield* invocation })
      yield* json ? printJson(report) : Console.log(formatConfigChange(report))
    }).pipe(jsonFailure(json, { path: config, key }))
).pipe(
  Command.withDescription("Take one key out of the config, so its default applies again"),
  Command.withExamples([
    { command: "ot-gateway config unset devices.heat-pump-1.pollIntervalMs", description: "Back to every 5 s" }
  ])
)

const configRemoveCommand = Command.make(
  "remove",
  {
    target: Argument.String("target").pipe(
      Argument.withDescription("A device, or one of its points as device/point: heat-pump-1, heat-pump-1/setpoint")
    ),
    config: configFileFlag,
    dryRun: configDryRun,
    json: jsonFlag
  },
  ({ target, config, dryRun, json }) =>
    Effect.gen(function* () {
      const report = yield* removeFromConfig(config, target, { dryRun, command: yield* invocation })
      yield* json ? printJson(report) : Console.log(formatConfigChange(report))
    }).pipe(jsonFailure(json, { path: config, target }))
).pipe(
  Command.withDescription(
    "Take a device, or one point of a device, out of the config (the previous file is kept as .bak). Its topics go silent after the restart; diff names the retained messages left on the broker"
  ),
  Command.withExamples([
    { command: "ot-gateway config remove heat-pump-1/return-temp", description: "One point" },
    { command: "ot-gateway config remove heat-pump-1 --dry-run", description: "A device, only checked" }
  ])
)

const configUndoCommand = Command.make(
  "undo",
  { config: configFileFlag, dryRun: configDryRun, json: jsonFlag },
  ({ config, dryRun, json }) =>
    Effect.gen(function* () {
      const report = yield* undoConfig(config, { dryRun, command: yield* invocation })
      yield* json ? printJson(report) : Console.log(formatConfigUndo(report))
    }).pipe(jsonFailure(json, { path: config }))
).pipe(
  Command.withDescription(
    "Put the previous config back: the file and its .bak (what the last save from this CLI, import or the status page replaced) change places, so undo again brings the change back"
  )
)

const configCommand = Command.make("config").pipe(
  Command.withDescription(
    "Read and change the config key by key, checked before it is written: get, set, unset, remove a device or point, undo"
  ),
  Command.withSubcommands([
    configGetCommand,
    configSetCommand,
    configUnsetCommand,
    configRemoveCommand,
    configUndoCommand
  ])
)

/** The most a secret piped in may be: a password or a token, not a file. */
const SECRET_BYTES = 64 * 1024

/**
 * A secret from stdin, when it is not a terminal: everything piped in, without the line break `echo` adds. A stdin
 * that stays open and silent for a minute (an agent's shell) is no value, which the command says; once a byte
 * came, a slow source (a secret store that asks for its own passphrase) is read to its end. More than a password
 * is refused, not cut.
 */
const secretFromStdin = (name: string) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio
    let total = 0
    const read = stdio.stdin.pipe(
      Stream.takeUntil((chunk) => (total += chunk.length) > SECRET_BYTES),
      Stream.runCollect,
      Effect.catchTag("PlatformError", () => Effect.succeed<Array<Uint8Array>>([]))
    )
    const silent = Effect.sleep("60 seconds").pipe(
      Effect.andThen(Effect.suspend(() => (total === 0 ? Effect.succeed<Array<Uint8Array>>([]) : Effect.never)))
    )
    const chunks = yield* Effect.raceFirst(read, silent)
    if (total > SECRET_BYTES) {
      return yield* new SecretFailed({
        message: `the value piped in for ${name} is over 64 KiB, more than a password or a token: nothing was written`,
        code: "secret-not-writable",
        hint: "pipe in the secret itself, not a file that holds it"
      })
    }
    const bytes = new Uint8Array(total)
    let at = 0
    for (const chunk of chunks) {
      bytes.set(chunk, at)
      at += chunk.length
    }
    return new TextDecoder().decode(bytes).replace(/\r?\n$/, "")
  })

const secretSetCommand = Command.make(
  "set",
  {
    name: Argument.String("secret").pipe(
      Argument.withDescription(
        "broker-password (the variable mqtt.passwordEnv names), page-password or edit-token (the status page's), or a variable's name"
      )
    ),
    config: configFileFlag,
    generate: Flag.Boolean("generate").pipe(
      Flag.withDescription("Make a long random value instead of asking for one: for edit-token"),
      Flag.withDefault(false)
    ),
    json: jsonFlag
  },
  ({ name, config, generate, json }) =>
    Effect.gen(function* () {
      const command = yield* invocation
      // Before anything is asked: a name or a config that cannot take the secret is said first.
      yield* secretTarget(config, name, command)
      const value = generate
        ? ({ generate: true } as const)
        : process.stdin.isTTY
          ? { value: Redacted.value(yield* Prompt.Password({ message: `${name}, not shown:` })) }
          : { value: yield* secretFromStdin(name) }
      const report = yield* setSecret(config, name, value, { command })
      yield* json ? printJson(report) : Console.log(formatSecretSet(report))
    }).pipe(jsonFailure(json, { path: config, secret: name }))
).pipe(
  Command.withDescription(
    "Put a secret into ot-gateway.env next to the config: asked without echo in a terminal, read from stdin otherwise, never an argument and never printed. --json: variable, file, replaced, next"
  ),
  Command.withExamples([
    { command: "ot-gateway secret set broker-password", description: "Asks for the broker password, not shown" },
    {
      command: 'printf %s "$MQTT_PASSWORD" | ot-gateway secret set broker-password',
      description: "From a script or a secret store"
    },
    {
      command: "ot-gateway secret set page-password",
      description: "The password a status page on the network asks a phone or a laptop for (status.bindAddress)"
    },
    {
      command: "ot-gateway secret set edit-token --generate",
      description: "A random token, so the status page can save the config over the network"
    }
  ])
)

const secretListConfig = Argument.String("config").pipe(
  Argument.withDescription(`Path of the gateway's JSON config, the same as --config (default ${defaultConfigPath})`),
  Argument.optional,
  Argument.map(Option.getOrUndefined)
)

const secretListConfigFlag = Flag.String("config").pipe(
  Flag.withDescription(`Path of the gateway's JSON config (default ${defaultConfigPath})`),
  Flag.optional,
  Flag.map(Option.getOrUndefined)
)

const secretListCommand = Command.make(
  "list",
  { config: secretListConfig, configFlag: secretListConfigFlag, json: jsonFlag },
  ({ config: argument, configFlag, json }) => {
    // The config as an argument too, as status and doctor take it; the flag stays for the scripts that use it.
    const config = argument ?? configFlag ?? defaultConfigPath
    return Effect.gen(function* () {
      if (argument !== undefined && configFlag !== undefined && argument !== configFlag) {
        return yield* new UsageMistake({
          message: `two configs were named: ${argument} and --config ${configFlag}`,
          code: "usage",
          missing: [],
          hint: "name the config once, as the argument or with --config"
        })
      }
      const report = yield* listSecrets(config, { command: yield* invocation })
      yield* json ? printJson(report) : Console.log(formatSecretList(report))
    }).pipe(jsonFailure(json, { path: config }))
  }
).pipe(
  Command.withDescription(
    "Which secrets the config needs and which ot-gateway.env has, by name only, never a value. --json: secrets [{secret, variable, needed, set}], missing, next"
  )
)

const telemetryGrafanaCommand = Command.make(
  "grafana",
  {
    config: configFileFlag,
    endpoint: Flag.String("endpoint").pipe(
      Flag.withDescription(
        "Grafana Cloud's OTLP endpoint (your stack, OpenTelemetry, Configure): https://otlp-gateway-prod-<region>.grafana.net/otlp"
      )
    ),
    instance: Flag.String("instance").pipe(Flag.withDescription("The stack's instance id, on the same page (digits)")),
    json: jsonFlag
  },
  ({ config, endpoint, instance, json }) =>
    Effect.gen(function* () {
      const command = yield* invocation
      // Before the token is asked: a config, an endpoint or an instance id that cannot work is said first.
      yield* loadConfig(config)
      const checked = grafanaVariables(endpoint, instance, "x")
      if (checked instanceof TelemetryFailed) return yield* checked
      const token = process.stdin.isTTY
        ? Redacted.value(
            yield* Prompt.Password({ message: "token (logs:write, metrics:write, traces:write), not shown:" })
          )
        : yield* secretFromStdin("the token")
      const report = yield* setupGrafana(config, { endpoint, instanceId: instance, token }, { command })
      yield* json ? printJson(report) : Console.log(formatTelemetrySet(report))
    }).pipe(jsonFailure(json, { path: config }))
).pipe(
  Command.withDescription(
    "Send this gateway's metrics, logs and traces to Grafana Cloud: the OTLP variables into ot-gateway.env, the token asked without echo or read from stdin, never printed. --json: file, variables, host, next"
  ),
  Command.withExamples([
    {
      command:
        "ot-gateway telemetry grafana --endpoint https://otlp-gateway-prod-eu-west-2.grafana.net/otlp --instance 123456",
      description: "Asks for the token, not shown"
    },
    {
      command: 'printf %s "$GRAFANA_TOKEN" | ot-gateway telemetry grafana --endpoint … --instance 123456',
      description: "From a script or a secret store"
    }
  ])
)

const telemetryTestCommand = Command.make("test", { config: configPath, json: jsonFlag }, ({ config, json }) =>
  Effect.gen(function* () {
    const report = yield* testTelemetry(config, process.env, Date.now(), { command: yield* invocation })
    yield* json ? printJson(report) : Console.log(formatTelemetryTest(report))
  }).pipe(jsonFailure(json, { path: config }))
).pipe(
  Command.withDescription(
    "Send one log line to where this gateway's telemetry goes, and say whether it was taken (exit 1 with code and hint when not). --json: host, status, query, next"
  )
)

const telemetryCommand = Command.make("telemetry").pipe(
  Command.withDescription(
    "This gateway's metrics, logs and traces in Grafana: grafana writes the variables, test checks they are taken"
  ),
  Command.withSubcommands([telemetryGrafanaCommand, telemetryTestCommand])
)

const secretCommand = Command.make("secret").pipe(
  Command.withDescription(
    "The broker password and the edit token in ot-gateway.env, kept out of the config and off the screen: set, list"
  ),
  Command.withSubcommands([secretSetCommand, secretListCommand])
)

const profilesList = Command.make("list", { json: jsonFlag }, ({ json }) =>
  Effect.gen(function* () {
    const profiles = yield* libraryProfiles()
    if (json) {
      return yield* printJson(
        profiles.map(({ id, vendor, model, verified, points }) => ({
          id,
          vendor,
          model,
          verified,
          points: points.length
        }))
      )
    }
    const width = Math.max(...profiles.map((profile) => profile.id.length)) + 2
    yield* Console.log(
      profiles
        .map(
          (profile) =>
            `${profile.id.padEnd(width)}${profile.vendor} ${profile.model}, ${profile.points.length} points${profile.verified ? "" : ", from its register map (not yet checked on a device)"}`
        )
        .join("\n")
    )
  }).pipe(jsonFailure(json))
).pipe(Command.withDescription("The device profiles a points list can name in its profile column"))

const profilesShow = Command.make(
  "show",
  {
    profile: Argument.String("profile").pipe(Argument.withDescription("A profile id, or a path ending in .json")),
    json: jsonFlag
  },
  ({ profile, json }) =>
    Effect.gen(function* () {
      const found = yield* resolveProfile(profile, { relativeTo: process.cwd() })
      if (json) return yield* printJson(found)
      yield* Console.log(describeProfile(found))
    }).pipe(jsonFailure(json))
).pipe(
  Command.withDescription("One profile's points: names, registers, types and units"),
  // `get`, as other CLIs name reading one thing.
  Command.withAlias("get"),
  Command.withExamples([{ command: "ot-gateway profiles show eastron-sdm630", description: "The SDM630's points" }])
)

const profilesSchema = Command.make("schema", { json: jsonFlag }, ({ json }) =>
  json ? printJson(profileJsonSchema()) : Console.log(describeProfileFormat())
).pipe(Command.withDescription("The profile format, to write one from a register map"))

const profiles = Command.make("profiles").pipe(
  Command.withDescription("Device profiles: a Modbus model's registers, named once and reused by points lists"),
  Command.withSubcommands([profilesList, profilesShow, profilesSchema])
)

const pointsTagCommand = Command.make(
  "tag",
  {
    config: configPath,
    dryRun: dryRunFlag("Print what each point would get, without writing the config"),
    all: allFlag,
    json: jsonFlag
  },
  ({ config, dryRun, all, json }) =>
    Effect.gen(function* () {
      const report = yield* tagConfigPoints(config, { dryRun, command: yield* invocation })
      yield* json ? printJson(report) : Console.log(formatPointsTag(report, { brief: process.stdout.isTTY && !all }))
    }).pipe(jsonFailure(json, { path: config }))
).pipe(
  Command.withDescription(
    "Give the config's points without semantics a Brick class and Haystack tags from what their name, description, unit and object type say for certain; points with semantics keep theirs. import, init and discover do it on their own. --json: tagged (with brick, haystack, because), untagged, changed, next"
  ),
  Command.withExamples([
    { command: "ot-gateway points tag --dry-run", description: "What each point would get, and why" },
    { command: "ot-gateway points tag", description: "Write them into ot-gateway.json (the old file is the .bak)" }
  ])
)

/** A titled list of names, indented, or nothing when there are none. */
const titledBlock = (title: string, names: ReadonlyArray<string>) =>
  names.length === 0 ? [] : [`${title}:`, ...names.map((name) => `  ${name}`)]

const pointsVocabularyCommand = Command.make(
  "vocabulary",
  {
    words: Argument.String("words").pipe(
      Argument.withDescription(
        "Words of the class or tag looked for, in English: hot water temperature, tank, setpoint"
      ),
      Argument.variadic()
    ),
    json: jsonFlag
  },
  ({ words, json }) =>
    Effect.gen(function* () {
      const missing = vocabularyMissing()
      if (missing !== undefined) return yield* new PointsListError({ message: missing })
      const found = findInVocabulary(words)
      if (json) return yield* printJson({ ok: true, ...found })
      const lines = [
        ...titledBlock(`Brick ${found.brickVersion} point classes`, found.points),
        ...titledBlock(`Brick ${found.brickVersion} equipment classes`, found.equipment),
        ...titledBlock(`Haystack ${found.haystackVersion} tags`, found.tags)
      ]
      yield* Console.log(
        lines.length === 0
          ? `nothing in Brick ${found.brickVersion} or Haystack ${found.haystackVersion} holds ${words.length === 0 ? "no words: name some" : words.join(" ")}`
          : [...lines, ...(found.more ? ["more fit: add a word to narrow it"] : [])].join("\n")
      )
    }).pipe(jsonFailure(json, {}))
).pipe(
  Command.withDescription(
    "Look up Brick classes and Haystack tags in the vocabularies the gateway checks against: the point and equipment classes whose name holds every word, and the tags that hold one. For tagging points by hand, with classes and tags that exist. --json: brickVersion, haystackVersion, points, equipment, tags, more"
  ),
  Command.withExamples([
    { command: "ot-gateway points vocabulary hot water temperature", description: "Classes for a tank's temperature" },
    { command: "ot-gateway points vocabulary tank --json", description: "Storage tank classes and tags, as JSON" }
  ])
)

const points = Command.make("points").pipe(
  Command.withDescription(
    "Points: the points list, the CSV (or JSON) that import and init read (its schema, a template, an export), which points take commands, and their Brick and Haystack semantics"
  ),
  Command.withSubcommands([
    schemaCommand,
    templateCommand,
    fromEdeCommand,
    pointsMatchCommand,
    exportCommand,
    allowCommandsCommand,
    readOnlyCommand,
    pointsTagCommand,
    pointsVocabularyCommand
  ])
)

const contractCommand = Command.make(
  "contract",
  {
    message: Argument.Literals("message", contractMessageNames).pipe(
      Argument.withDescription(
        `One message's fields, or with --json its JSON Schema: ${contractMessageNames.join(", ")}`
      ),
      Argument.optional,
      Argument.map(Option.getOrUndefined)
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription(
        "Print it as JSON: {ok, version, url, topics, schemas}, or with a message that message's JSON Schema alone"
      ),
      Flag.withDefault(false)
    )
  },
  ({ message, json }) =>
    message === undefined
      ? json
        ? printJson(contractJson())
        : Console.log(describeContract())
      : json
        ? printJson(contractJson().schemas[message])
        : Console.log(describeContractMessage(message))
).pipe(
  Command.withDescription(
    "The MQTT contract: every topic the gateway publishes or listens on and its payload, as JSON Schemas; no config needed"
  ),
  Command.withExamples([
    { command: "ot-gateway contract", description: "The topics and messages, for people" },
    { command: "ot-gateway contract health", description: "The health message's fields" },
    { command: "ot-gateway contract --json", description: "Everything with the JSON Schemas, for agents" },
    { command: "ot-gateway contract value --json > value.schema.json", description: "One message's JSON Schema" }
  ])
)

const watchCommand = Command.make(
  "watch",
  {
    config: configPath,
    topic: Flag.String("topic").pipe(
      Flag.withDescription("A topic filter instead of the gateway's {prefix}/# (# for everything on the broker)"),
      Flag.optional
    ),
    seconds: Flag.Int("seconds").pipe(
      Flag.withDescription("Stop after this many seconds instead of at Ctrl-C, for scripts and agents"),
      Flag.filter(
        (seconds) => seconds >= 1,
        (seconds) => `--seconds takes 1 or more, not ${seconds}`
      ),
      Flag.optional
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription(
        "One JSON object per message and line (NDJSON): at, topic, retained, payload; a watch that ends by itself ends with {event: summary}"
      ),
      Flag.withDefault(false)
    ),
    untilValues: Flag.Boolean("until-values").pipe(
      Flag.withDescription(
        "Stop once every configured point sent a value; exit 1 naming the ones that did not within --seconds (default: the slowest poll interval and 30 s, at least 60 s)"
      ),
      Flag.withDefault(false)
    ),
    check: Flag.Boolean("check").pipe(
      Flag.withDescription(
        "Check each message under the topic prefix against the MQTT contract, print only those off it with what is wrong; a watch that ends by itself exits 1 when one was"
      ),
      Flag.withDefault(false)
    )
  },
  ({ config, topic, seconds, json, untilValues, check: againstContract }) =>
    Effect.flatMap(loadConfig(config), (decoded) =>
      watch(decoded, {
        topic: Option.getOrUndefined(topic),
        seconds: Option.getOrUndefined(seconds),
        json,
        untilValues,
        check: againstContract
      })
    ).pipe(jsonFailure(json, { path: config }, { lines: true }))
).pipe(
  Command.withDescription("Print what arrives at the config's broker under its topic prefix, as it arrives"),
  Command.withExamples([
    { command: "ot-gateway watch", description: "Watch the broker in ot-gateway.json" },
    { command: "ot-gateway watch --topic 'v1/site-1/building-a/heat-pump-1/#'", description: "Only one device" },
    { command: "ot-gateway watch --seconds 10", description: "Ten seconds of it, then stop" },
    { command: "ot-gateway watch --seconds 10 --json", description: "The same as JSON lines, for scripts and agents" },
    { command: "ot-gateway watch --until-values --json", description: "Wait until every point sent a value" },
    { command: "ot-gateway watch --check --seconds 60", description: "A minute of messages against the MQTT contract" }
  ])
)

/** The flags every `gateways` command takes: which broker, and how long to wait for its retained messages. */
const fleetFlags = {
  broker: Flag.String("broker").pipe(
    Flag.withDescription(
      "The broker to ask, mqtt://host:1883 or mqtts://host:8883, instead of the one in ./ot-gateway.json (or --config)"
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined)
  ),
  username: Flag.String("username").pipe(
    Flag.withDescription(
      "The login for --broker; the password is read from OT_GATEWAY_BROKER_PASSWORD and sent only to the broker OT_GATEWAY_BROKER_URL names"
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined)
  ),
  config: Flag.String("config").pipe(
    Flag.withDescription("The config whose broker to ask when there is no --broker"),
    Flag.withDefault(DEFAULT_CONFIG)
  ),
  wait: Flag.Int("wait").pipe(
    Flag.withDescription(`Seconds to wait for the broker's retained messages (default ${DEFAULT_WAIT_SECONDS})`),
    Flag.filter(
      (seconds) => seconds >= 1 && seconds <= 60,
      (seconds) => `--wait takes 1 to 60, not ${seconds}`
    ),
    Flag.withDefault(DEFAULT_WAIT_SECONDS)
  ),
  json: jsonFlag
}

const gatewayArgument = Argument.String("gateway").pipe(
  Argument.withDescription(
    "The gateway as its topic prefix and id (v1/site/building/id), or its id alone when no other gateway has it"
  )
)

const gatewaysList = Command.make("list", fleetFlags, ({ broker, username, config, wait, json }) =>
  fleetBroker({ broker, username, config }).pipe(
    Effect.flatMap((settings) => listGateways(settings, Duration.seconds(wait))),
    jsonFailure(json),
    Effect.flatMap((report) =>
      json ? printJsonWithLocalTimes(report) : Console.log(formatGatewayList(report, Date.now()))
    )
  )
).pipe(
  Command.withAlias("ls"),
  Command.withDescription("Every gateway whose health the broker keeps: online or offline, and its devices by status")
)

const gatewaysStatus = Command.make(
  "status",
  { gateway: gatewayArgument, ...fleetFlags, all: allFlag },
  ({ gateway, broker, username, config, wait, all, json }) =>
    fleetBroker({ broker, username, config }).pipe(
      Effect.flatMap((settings) => gatewayStatus(settings, gateway, Duration.seconds(wait))),
      jsonFailure(json, { gateway }),
      Effect.flatMap(
        Effect.fnUntraced(function* (report) {
          const failure = statusFailure(report.gateway)
          yield* json
            ? printJsonWithLocalTimes(
                failure === undefined ? report : { ...report, code: failure.code, hint: failure.hint }
              )
            : Console.log(formatGatewayStatus(report.gateway, Date.now(), { brief: process.stdout.isTTY && !all }))
          if (failure !== undefined) return yield* failure
        })
      )
    )
).pipe(
  Command.withDescription(
    "One gateway's health from the broker: each device's status and why it fails, and its machine; exit 1 when it is offline or a device fails"
  )
)

const gatewaysPoints = Command.make(
  "points",
  { gateway: gatewayArgument, ...fleetFlags, all: allFlag },
  ({ gateway, broker, username, config, wait, all, json }) =>
    fleetBroker({ broker, username, config }).pipe(
      Effect.flatMap((settings) => gatewayPoints(settings, gateway, Duration.seconds(wait))),
      jsonFailure(json, { gateway }),
      Effect.flatMap((report) =>
        json ? printJson(report) : Console.log(formatGatewayPoints(report, { brief: process.stdout.isTTY && !all }))
      )
    )
).pipe(
  Command.withDescription("One gateway's points from their retained $meta on the broker: topic, name, unit, writable")
)

const gatewaysForget = Command.make(
  "forget",
  {
    gateway: gatewayArgument,
    ...fleetFlags,
    dryRun: dryRunFlag("Clear nothing and name the topics it would clear")
  },
  ({ gateway, broker, username, config, wait, dryRun, json }) =>
    fleetBroker({ broker, username, config }).pipe(
      Effect.flatMap((settings) => forgetGateway(settings, gateway, Duration.seconds(wait), { dryRun })),
      jsonFailure(json, { gateway }),
      Effect.flatMap((report) => (json ? printJson(report) : Console.log(formatForgotten(report))))
    )
).pipe(
  Command.withDescription(
    "Take a gateway that is gone for good off the broker's list: clears its retained health and its points' retained $meta. Refused while it is online. --json: gateway, was, cleared, points"
  ),
  Command.withExamples([
    {
      command: "ot-gateway gateways forget my-site/main/old --dry-run",
      description: "The topics it would clear"
    },
    { command: "ot-gateway gateways forget my-site/main/old", description: "Clear them" }
  ])
)

const gatewaysExport = Command.make(
  "export",
  {
    ...fleetFlags,
    format: exportFormat("an array of rows, one per gateway"),
    output: exportOutput("~/Downloads/gateways.csv"),
    force: exportForce
  },
  ({ broker, username, config, wait, format, output, force, json }) =>
    Effect.gen(function* () {
      const settings = yield* fleetBroker({ broker, username, config })
      const report = yield* listGateways(settings, Duration.seconds(wait))
      yield* deliverExport(exportGateways(report.gateways), {
        format,
        output,
        force,
        json,
        summary: `${plural(report.gateways.length, "gateway")} on ${report.broker}`,
        source: { broker: report.broker }
      })
    }).pipe(jsonFailure(json))
).pipe(
  Command.withDescription(
    "Every gateway whose health the broker keeps as a list (CSV, or --format json) on stdout or in a file (--output), one row each: gateway (prefix/id), status, reason, contract, since and heartbeat (ISO 8601, UTC), devices and how many are ok, failing, starting, and its health topic. --json: columns, count and rows (with --output the file's path instead of the rows)"
  )
)

const gatewaysCommand = Command.make("gateways").pipe(
  Command.withDescription(
    "The gateways a broker knows, from the health and $meta they keep there: no config or status page needed (--broker)"
  ),
  Command.withSubcommands([gatewaysList, gatewaysStatus, gatewaysPoints, gatewaysExport, gatewaysForget]),
  Command.withExamples([
    { command: "ot-gateway gateways list --broker mqtt://broker.local:1883", description: "Every gateway on a broker" },
    { command: "ot-gateway gateways status v1/site-1/building-a/main", description: "One gateway, device by device" },
    { command: "ot-gateway gateways points main --json", description: "Its points, for scripts and agents" },
    { command: "ot-gateway gateways export -o ~/Downloads/gateways.csv", description: "Every gateway as a CSV" }
  ])
)

/**
 * `broker`'s report, as JSON or text, then a failure when its message did not come back, so the exit code is 1.
 * The failure comes after the output and outside `jsonFailure`, so the report is printed once and is the JSON; a
 * failed report carries the failure's `code` and `hint` as any other failure's JSON does.
 */
export const brokerOutcome = (json: boolean) =>
  Effect.fnUntraced(function* (report: BrokerReport) {
    const failure = report.ok ? undefined : roundTripFailure(report)
    yield* json
      ? printJson(failure === undefined ? report : { ...report, code: failure.code, hint: failure.hint })
      : Console.log(formatBrokerReport(report))
    if (failure !== undefined) return yield* failure
  })

const brokerCommand = Command.make("broker", { config: configPath, json: jsonFlag }, ({ config, json }) =>
  loadConfig(config).pipe(
    Effect.flatMap(checkBroker),
    jsonFailure(json, { path: config }),
    Effect.flatMap(brokerOutcome(json))
  )
).pipe(
  Command.withDescription(
    "Connect to the config's broker: the MQTT it speaks (5 or 3.1.1), what it allows, and a message there and back"
  ),
  Command.withExamples([
    { command: "ot-gateway broker", description: "Check the broker in ot-gateway.json" },
    { command: "ot-gateway broker /etc/ot-gateway/gateway.json --json", description: "Another config, as JSON" }
  ])
)

/**
 * `publish <topic> config.json` reads the path as the payload, the config being a flag here: a payload that names
 * an existing `.json` file is refused, naming `--config`, before anything is sent.
 */
export const refuseConfigAsPayload = Effect.fnUntraced(function* (payload: string) {
  const trimmed = payload.trim()
  if (!trimmed.toLowerCase().endsWith(".json") || /[\s{}"]/.test(trimmed)) return
  const fs = yield* FileSystem.FileSystem
  const isFile = yield* fs.stat(trimmed).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.catchTag("PlatformError", () => Effect.succeed(false))
  )
  if (!isFile) return
  return yield* new BrokerCommandError({
    message: `${trimmed} is a file, not a message: publish takes the config as --config ${trimmed} (ot-gateway publish <topic> [payload] --config ${trimmed}). Nothing was sent.`
  })
})

/**
 * `messages [points] [config]`: the config positional after the points, or the only positional when it ends in
 * `.json`, or `--config`; two different ones are a mistake.
 */
export const messagesArguments = (
  pointsText: string | undefined,
  positional: string | undefined,
  flag: string | undefined
): { readonly points?: string; readonly config?: string } | { readonly error: string } => {
  const pointsIsConfig =
    positional === undefined && pointsText !== undefined && pointsText.toLowerCase().endsWith(".json")
  const config = pointsIsConfig ? pointsText : positional
  const selection = pointsIsConfig ? undefined : pointsText
  if (config !== undefined && flag !== undefined && config !== flag) {
    return { error: `two configs: ${config} and --config ${flag}; name one` }
  }
  const chosen = config ?? flag
  return {
    ...(selection === undefined ? {} : { points: selection }),
    ...(chosen === undefined ? {} : { config: chosen })
  }
}

const publishCommand = Command.make(
  "publish",
  {
    topic: Argument.String("topic").pipe(Argument.withDescription("The topic, without wildcards")),
    payload: Argument.String("payload").pipe(
      Argument.withDescription("The message; empty when left out"),
      Argument.withDefault("")
    ),
    config: Flag.String("config").pipe(
      Flag.withDescription("Path of the gateway's JSON config"),
      Flag.withDefault(DEFAULT_CONFIG)
    ),
    retain: Flag.Boolean("retain").pipe(
      Flag.withDescription(
        "Ask the broker to keep it for later subscribers; an empty retained message clears the topic"
      ),
      Flag.withDefault(false)
    ),
    qos: Flag.ChoiceWithValue("qos", [
      ["0", 0],
      ["1", 1]
    ] as const).pipe(
      Flag.withDescription("0 sends and forgets, 1 waits until the broker confirmed it"),
      Flag.withDefault(1 as const)
    ),
    json: jsonFlag
  },
  ({ topic, payload, config, retain, qos, json }) =>
    refuseConfigAsPayload(payload).pipe(
      Effect.andThen(loadConfig(config)),
      // An agent clears what this gateway left behind, and nothing else on the broker.
      Effect.tap((decoded) =>
        Effect.flatMap(ThroughMcp, (throughMcp) => (throughMcp ? ownLeftover(decoded, config, topic) : Effect.void))
      ),
      Effect.flatMap((decoded) => publishOnce(decoded, topic, payload, { retain, qos })),
      Effect.flatMap((result) => (json ? printJson(result) : Console.log(formatPublished(result)))),
      jsonFailure(json, { topic })
    )
).pipe(
  Command.withDescription("Send one message to the config's broker, as the gateway's user"),
  Command.withExamples([
    { command: "ot-gateway publish my-site/main/test hello", description: "A message, QoS 1" },
    {
      command: "ot-gateway publish 'my-site/main/old-device/temp/$meta' --retain",
      description: "Clear a retained message the broker keeps for a device that is gone"
    }
  ])
)

const urlFlag = Flag.String("url").pipe(
  Flag.withDescription(
    `Ask the status page at this address instead of the one the config's status block gives (without a config: ${DEFAULT_STATUS_URL}); the page password goes only to the address OT_GATEWAY_PAGE_URL names`
  ),
  Flag.optional,
  Flag.map(Option.getOrUndefined)
)

/** The config of the gateway to ask, for status, events and history: optional, as `ot-gateway.json` is found. */
const targetConfig = Argument.String("config").pipe(
  Argument.withDescription(
    `Path of the gateway's JSON config (default ${defaultConfigPath} when it is in this folder): its status block says where to ask, its site, building and id which gateway should answer`
  ),
  Argument.optional,
  Argument.map(Option.getOrUndefined)
)

/** `--config`, the same as naming the config as the argument: status, events, history and messages take both. */
const targetConfigFlag = Flag.String("config").pipe(
  Flag.withDescription(
    `Path of the gateway's JSON config, the same as naming it as the argument (default ${defaultConfigPath} when it is in this folder)`
  ),
  Flag.optional,
  Flag.map(Option.getOrUndefined)
)

/** The gateway status, events and history ask: the config named either way, or `--url`, or the defaults. */
const targetFrom = (positional: string | undefined, flag: string | undefined, url: string | undefined) =>
  chooseConfig(positional, flag).pipe(Effect.flatMap((config) => resolveTarget({ config, url })))

const diffCommand = Command.make(
  "diff",
  {
    config: configPath,
    against: Flag.String("against").pipe(
      Flag.withDescription(
        "Compare with this config file (the one before; ot-gateway.json.bak after a save on the status page) instead of the running gateway"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    url: urlFlag,
    all: allFlag,
    json: jsonFlag
  },
  ({ config, against, url, all, json }) =>
    Effect.gen(function* () {
      if (against !== undefined && url !== undefined) {
        return yield* new UsageMistake({
          message: "--against compares with a file and --url with a running gateway: give one of them",
          code: "usage",
          missing: [],
          hint: "ot-gateway diff --help"
        })
      }
      const report = yield* diffReport(config, { against, url })
      const context = {
        command: yield* invocation,
        config: config === DEFAULT_CONFIG ? undefined : config,
        against
      }
      const next = clearCommands(report.diff, context).map((command) => ({
        command,
        description: "After the change: clear a retained message nobody publishes any more"
      }))
      if (json) return yield* printJson({ ok: true, path: config, against: report.against, ...report.diff, next })
      yield* Console.log(formatDiff(report.diff, diffTitle(report), context, { brief: process.stdout.isTTY && !all }))
    }).pipe(jsonFailure(json, { path: config }))
).pipe(
  Command.withDescription(
    "What a config change does on the broker before it is applied, against the running gateway (or --against an older file): topics new (+), silent (-) and moved (→: a point or device renamed, or the topic prefix changed), points that take commands now (!), $meta that changes (~), settings that change, and the retained messages left behind with the command to clear each. --json: changed, added, removed, moved, writable, meta, settings, stale, next"
  ),
  Command.withExamples([
    { command: "ot-gateway diff", description: "ot-gateway.json against the gateway running now" },
    {
      command: "ot-gateway diff ot-gateway.json --against ot-gateway.json.bak",
      description: "Against the config before the last save"
    },
    { command: "ot-gateway diff --json", description: "The same as JSON, for agents" }
  ])
)

const writeCommand = Command.make(
  "write",
  {
    target: Argument.String("point").pipe(
      Argument.withDescription("device/point, as in the config: demo-room/temperature-setpoint"),
      Argument.filter(
        (text) => parseTarget(text) !== undefined,
        () => "name a device/point"
      )
    ),
    value: Argument.String("value").pipe(
      Argument.withDescription(
        "A number in the point's unit, true or false (on/off) for a switch, null to release a BACnet priority slot"
      )
    ),
    config: Argument.String("config").pipe(
      Argument.withDescription(
        `Path of the gateway's JSON config (default ${defaultConfigPath}): its broker, site, building and points`
      ),
      Argument.optional,
      Argument.map(Option.getOrUndefined)
    ),
    configFlag: Flag.String("config").pipe(
      Flag.withDescription("Path of the gateway's JSON config, the same as naming it as the argument"),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription(
        "Seconds to wait for the gateway's result (default 25: up to 10 for its turn, 10 for the write)"
      ),
      Flag.filter(
        (seconds) => seconds >= 1 && seconds <= 300,
        (seconds) => `--timeout takes 1 to 300, not ${seconds}`
      ),
      Flag.withDefault(25)
    ),
    json: jsonFlag
  },
  ({ target, value, config, configFlag, timeout, json }) =>
    chooseConfig(config, configFlag).pipe(
      Effect.flatMap((path) => loadConfig(path ?? defaultConfigPath)),
      Effect.flatMap((decoded) =>
        writePoint(decoded, parseTarget(target) ?? { device: "", point: "" }, value, {
          timeout: Duration.seconds(timeout)
        })
      ),
      Effect.flatMap((report) => (json ? printJson(report) : Console.log(formatWritten(report)))),
      jsonFailure(json, { point: target, value })
    )
).pipe(
  Command.withDescription(
    "Write a point through the gateway, as a consumer would: a guarded command on its $set topic, then its result (exit 1 when not written)"
  ),
  Command.withExamples([
    {
      command: "ot-gateway write demo-room/temperature-setpoint 21.5",
      description: "Set a setpoint, wait for the result"
    },
    { command: "ot-gateway write plant/pump-enable on --json", description: "Switch a point on, the outcome as JSON" }
  ])
)

const secondsFlag = (description: string) =>
  Flag.Int("seconds").pipe(
    Flag.withDescription(description),
    Flag.filter(
      (seconds) => seconds >= 1,
      (seconds) => `--seconds takes 1 or more, not ${seconds}`
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined)
  )

// The report is printed before the failure that sets the exit code, and outside `jsonFailure`, so `--json` prints
// one document: the status with `ok: false`.
const status = Command.make(
  "status",
  {
    config: targetConfig,
    configFlag: targetConfigFlag,
    url: urlFlag,
    all: allFlag,
    json: jsonFlag,
    failOnAlarm: Flag.Boolean("fail-on-alarm").pipe(
      Flag.withDescription("Also exit with 1 while an alarm point is active, for scripts that act on alarms"),
      Flag.withDefault(false)
    )
  },
  ({ config, configFlag, url, all, json, failOnAlarm }) =>
    targetFrom(config, configFlag, url).pipe(
      Effect.flatMap((target) => fetchStatusFor(target, { json })),
      jsonFailure(json, { url: url ?? null, path: config ?? configFlag ?? null }),
      Effect.flatMap(({ status: report, recent }) =>
        statusOutcome(json, { failOnAlarm, brief: process.stdout.isTTY && !all })(report, recent)
      )
    )
).pipe(
  Command.withDescription(
    "The running gateway's status: its name first, its broker, buffer and one line per device, with what to check first for a failing one (in a terminal the devices are counted and only the ones not ok listed; --all lists each). Exits with 1 when a device is failing or the broker is not connected, or when another gateway than the config's answers; an active alarm only with --fail-on-alarm"
  ),
  Command.withExamples([
    { command: "ot-gateway status", description: "The gateway of ot-gateway.json in this folder" },
    { command: "ot-gateway status site-1/ot-gateway.json", description: "The gateway of another config" },
    {
      command: "ot-gateway status --json",
      description: "Everything /api/status says, with ok, alarmsActive and hints"
    },
    { command: "ot-gateway status --fail-on-alarm", description: "Exit with 1 while an alarm is active, for scripts" },
    { command: "ot-gateway status --url http://10.0.0.20:8080", description: "A gateway elsewhere on the LAN" }
  ])
)

const sinceFlag = (fallback: string, all: boolean) =>
  Flag.String("since").pipe(
    Flag.withDescription(
      all
        ? "How far back: 30s, 10m, 2h, 1d, or all (the gateway keeps its latest 500 events)"
        : "How far back: 30s, 10m, 2h or 1d (reads are kept a day, per-minute values for retentionDays)"
    ),
    Flag.filter(
      (since) => parseSince(since) !== undefined && (all || since !== "all"),
      (since) => `--since takes 30s, 10m, 2h, 1d${all ? " or all" : ""}, not ${since}`
    ),
    Flag.withDefault(fallback)
  )

const eventsCommand = Command.make(
  "events",
  {
    config: targetConfig,
    configFlag: targetConfigFlag,
    url: urlFlag,
    since: sinceFlag("1h", true),
    follow: Flag.Boolean("follow").pipe(
      Flag.withAlias("f"),
      Flag.withDescription("Then print each new event as it comes, until Ctrl-C (or --seconds)"),
      Flag.withDefault(false)
    ),
    seconds: secondsFlag("With --follow, stop after this many seconds instead of at Ctrl-C, for scripts and agents"),
    json: jsonFlag
  },
  ({ config, configFlag, url, since, follow, seconds, json }) =>
    targetFrom(config, configFlag, url).pipe(
      Effect.flatMap((target) =>
        eventsReport(target, {
          since,
          sinceMs: parseSince(since) ?? Number.POSITIVE_INFINITY,
          json,
          follow: follow || seconds !== undefined,
          seconds
        })
      ),
      jsonFailure(json, { url: url ?? null, path: config ?? configFlag ?? null })
    )
).pipe(
  Command.withDescription(
    "What changed lately in the running gateway, oldest first: devices failing and recovering, the broker lost and back, the buffer drained; then, without --follow, the commands of that time (--json: commands)"
  ),
  Command.withExamples([
    { command: "ot-gateway events", description: "The last hour" },
    { command: "ot-gateway events --follow", description: "The last hour, then each new event as it comes" },
    { command: "ot-gateway events --since 10m --follow --seconds 60 --json", description: "A minute of it, NDJSON" },
    { command: "ot-gateway events --since all --json", description: "Everything it keeps, as JSON" }
  ])
)

const historyCommand = Command.make(
  "history",
  {
    points: Argument.String("points").pipe(
      Argument.withDescription(
        "device/point, a device for all its points, or several of either comma-separated: energy-meter-1/active-power"
      ),
      Argument.filter(
        (text) => parseSelection(text) !== undefined,
        () => "name a device/point, or a device"
      )
    ),
    config: targetConfig,
    configFlag: targetConfigFlag,
    url: urlFlag,
    since: sinceFlag("10m", false),
    buckets: Flag.Int("buckets").pipe(
      Flag.withDescription("About how many buckets the range is cut into (default 10, at most 2000)"),
      Flag.filter(
        (buckets) => buckets >= 1 && buckets <= 2000,
        (buckets) => `--buckets takes 1 to 2000, not ${buckets}`
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    json: jsonFlag
  },
  ({ points: selection, config, configFlag, url, since, buckets, json }) =>
    targetFrom(config, configFlag, url).pipe(
      Effect.flatMap((target) =>
        historyReport(target, parseSelection(selection) ?? [], {
          since,
          sinceMs: parseSince(since) ?? 600_000,
          buckets,
          json
        })
      ),
      jsonFailure(json, { url: url ?? null, path: config ?? configFlag ?? null })
    )
).pipe(
  Command.withDescription(
    "What points did lately, from the running gateway's history: per bucket the average with its unit, minimum, maximum and reads, and the gaps, in local time"
  ),
  Command.withExamples([
    { command: "ot-gateway history energy-meter-1/active-power", description: "The last 10 minutes, a line a minute" },
    { command: "ot-gateway history energy-meter-1 --since 1h --buckets 4", description: "Every point of a device" },
    { command: "ot-gateway history energy-meter-1/active-power --json", description: "The series as JSON" }
  ])
)

const messagesCommand = Command.make(
  "messages",
  {
    points: Argument.String("points").pipe(
      Argument.withDescription(
        "device/point, a device for all its topics, or several of either comma-separated; every topic when left out"
      ),
      Argument.optional,
      Argument.map(Option.getOrUndefined)
    ),
    positionalConfig: targetConfig,
    config: targetConfigFlag,
    url: urlFlag,
    since: Flag.String("since").pipe(
      Flag.withDescription(
        `Count only the last 30s, 10m or up to ${MESSAGE_WINDOW_MS / 60_000}m (the gateway keeps a count per topic per minute for an hour); since its start when left out`
      ),
      Flag.filter(
        (since) => {
          const ms = parseSince(since)
          return since !== "all" && ms !== undefined && ms <= MESSAGE_WINDOW_MS
        },
        (since) => `--since takes 30s, 10m or up to ${MESSAGE_WINDOW_MS / 60_000}m, not ${since}`
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    all: allFlag,
    json: jsonFlag
  },
  ({ points: pointsArgument, positionalConfig, config: configFlag, url, since, all, json }) => {
    const chosen = messagesArguments(pointsArgument, positionalConfig, configFlag)
    const config = "error" in chosen ? undefined : chosen.config
    return Effect.gen(function* () {
      if ("error" in chosen) return yield* new BrokerCommandError({ message: chosen.error })
      const target = yield* resolveTarget({ config, url })
      const selection = chosen.points === undefined ? [] : (parseSelection(chosen.points) ?? [])
      return yield* messagesReport(target, selection, {
        json,
        brief: process.stdout.isTTY && !all,
        since,
        sinceMs: since === undefined ? undefined : parseSince(since)
      })
    }).pipe(jsonFailure(json, { url: url ?? null, path: config ?? null }))
  }
).pipe(
  Command.withDescription(
    "How many messages the running gateway published per topic since it started (or in the last --since, up to an hour), how many reached the broker, and the last one"
  ),
  Command.withExamples([
    { command: "ot-gateway messages", description: "Every topic under the gateway's topic prefix" },
    { command: "ot-gateway messages energy-meter-1/active-power", description: "One point's value and $meta topics" },
    { command: "ot-gateway messages energy-meter-1 --json", description: "A device's topics as JSON" },
    { command: "ot-gateway messages --since 5m", description: "Only the last 5 minutes, in whole minutes" },
    {
      command: "ot-gateway messages energy-meter-1 site-1/ot-gateway.json",
      description: "The gateway of another config"
    }
  ])
)

const logsCommand = Command.make(
  "logs",
  {
    config: targetConfig,
    configFlag: targetConfigFlag,
    url: urlFlag,
    level: Flag.Literals("level", ["info", "warn", "error"]).pipe(
      Flag.withDescription("The least severe level to print: info (everything kept), warn or error"),
      Flag.withDefault("info")
    ),
    since: Flag.String("since").pipe(
      Flag.withDescription(
        "How far back: 30s, 10m, 2h, 1d, or all (the gateway keeps its latest 300 warnings and errors and 200 info lines, in memory since it started)"
      ),
      Flag.filter(
        (since) => parseSince(since) !== undefined,
        (since) => `--since takes 30s, 10m, 2h, 1d or all, not ${since}`
      ),
      Flag.withDefault("1h")
    ),
    follow: Flag.Boolean("follow").pipe(
      Flag.withAlias("f"),
      Flag.withDescription("Then print each new line as it comes, until Ctrl-C (or --seconds)"),
      Flag.withDefault(false)
    ),
    seconds: secondsFlag("With --follow, stop after this many seconds instead of at Ctrl-C, for scripts and agents"),
    json: jsonFlag
  },
  ({ config, configFlag, url, level, since, follow, seconds, json }) =>
    targetFrom(config, configFlag, url).pipe(
      Effect.flatMap((target) =>
        logsReport(target, {
          since,
          sinceMs: parseSince(since) ?? Number.POSITIVE_INFINITY,
          level,
          json,
          follow: follow || seconds !== undefined,
          seconds
        })
      ),
      jsonFailure(json, { url: url ?? null, path: config ?? configFlag ?? null })
    )
).pipe(
  Command.withDescription(
    "The running gateway's recent log lines, oldest first, from the ring it keeps in memory: the warnings and errors behind status and events (a decode problem, a refused write, a config that did not apply), without docker logs. Secrets are redacted, long lines cut"
  ),
  Command.withExamples([
    { command: "ot-gateway logs", description: "The last hour" },
    { command: "ot-gateway logs --level warn --since 10m", description: "Warnings and errors of the last 10 minutes" },
    { command: "ot-gateway logs --follow", description: "The last hour, then each new line as it comes" },
    { command: "ot-gateway logs --since all --json", description: "Everything it keeps, as JSON" }
  ])
)

const auditCommand = Command.make(
  "audit",
  {
    config: targetConfig,
    configFlag: targetConfigFlag,
    url: urlFlag,
    since: Flag.String("since").pipe(
      Flag.withDescription(
        "How far back: 10m, 2h, 30d, or all (up to 100,000 commands, and 10,000 each of config changes, starts and stops, sign-ins and refusals). Default: 7d, and all with --output"
      ),
      Flag.filter(
        (since) => parseSince(since) !== undefined,
        (since) => `--since takes 30s, 10m, 2h, 30d or all, not ${since}`
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    output: Flag.String("output").pipe(
      Flag.withAlias("o"),
      Flag.withDescription(
        "Write the record to this file to hand it over: .csv for a table, .json for what --verify checks"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    force: exportForce,
    verify: Flag.String("verify").pipe(
      Flag.withDescription(
        "Check a .json file --output wrote instead of asking a gateway: no entry changed, none missing in between"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    json: jsonFlag
  },
  ({ config, configFlag, url, since, output, force, verify, json }) =>
    Effect.gen(function* () {
      if (verify !== undefined) return yield* verifyAuditFile(verify, json)
      const window = since ?? (output === undefined ? "7d" : "all")
      yield* auditReport(yield* targetFrom(config, configFlag, url), {
        since: window,
        sinceMs: parseSince(window) ?? Number.POSITIVE_INFINITY,
        json,
        output,
        force,
        visibleFolder: yield* visibleFolder,
        asked: { config: config ?? configFlag, url }
      })
    }).pipe(jsonFailure(json, { url: url ?? null, path: config ?? configFlag ?? null }))
).pipe(
  Command.withDescription(
    "The running gateway's audit log, oldest first: who signed in to the status page and from where, every config change and where it was made, the commands and what became of them, every start, stop and upgrade. Kept on the gateway's disk across restarts, without setting anything up; each run checks that no entry was changed and none is missing in between (exit 1, audit-broken, when one was). --output writes it to a file for an auditor or IT"
  ),
  Command.withExamples([
    { command: "ot-gateway audit", description: "The last 7 days" },
    { command: "ot-gateway audit --output audit.csv", description: "Everything, as a table for an auditor" },
    { command: "ot-gateway audit --output audit.json", description: "Everything, with what --verify checks" },
    { command: "ot-gateway audit --verify audit.json", description: "Was an entry in that file changed or taken out?" },
    { command: "ot-gateway audit --since 30d --json", description: "The last 30 days, for scripts and agents" }
  ])
)

/**
 * `read`'s arguments: the points and the config, either order. A word ending in `.json` is the config (`read
 * site-1/ot-gateway.json`, `read room site-1/ot-gateway.json`, `read site-1/ot-gateway.json room`); `--config` names
 * it too.
 */
const isJsonPath = (word: string | undefined) => word !== undefined && word.toLowerCase().endsWith(".json")

export const readArguments = (
  first: string | undefined,
  second: string | undefined,
  flag: string | undefined
): { readonly points?: string; readonly config: string } | { readonly error: string } => {
  if (isJsonPath(first) && isJsonPath(second)) return { error: `two configs: ${first} and ${second}; name one` }
  const [config, selection] = isJsonPath(first) ? [first, second] : [second, first]
  if (config !== undefined && flag !== undefined && config !== flag) {
    return { error: `two configs: ${config} and --config ${flag}; name one` }
  }
  return { ...(selection === undefined ? {} : { points: selection }), config: config ?? flag ?? DEFAULT_CONFIG }
}

const readCommand = Command.make(
  "read",
  {
    points: Argument.String("points").pipe(
      Argument.withDescription(
        "device/point, a device for all its points, or several of either comma-separated; every point when left out"
      ),
      Argument.optional,
      Argument.map(Option.getOrUndefined)
    ),
    positionalConfig: Argument.String("config").pipe(
      Argument.withDescription(`Path of the gateway's JSON config (default ${DEFAULT_CONFIG})`),
      Argument.optional,
      Argument.map(Option.getOrUndefined)
    ),
    config: Flag.String("config").pipe(
      Flag.withDescription("Path of the gateway's JSON config, the same as naming it as an argument"),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription(
        `Seconds each device may take, connecting and finding it included (default ${DEFAULT_READ_SECONDS})`
      ),
      Flag.filter(
        (seconds) => seconds >= 1 && seconds <= 600,
        (seconds) => `--timeout takes 1 to 600 seconds, not ${seconds}`
      ),
      Flag.withDefault(DEFAULT_READ_SECONDS)
    ),
    publish: Flag.Boolean("publish").pipe(
      Flag.withDescription(
        "Also send the values read to the config's broker once, as the gateway would (not retained); without it nothing is sent"
      ),
      Flag.withDefault(false)
    ),
    all: allFlag,
    json: jsonFlag
  },
  ({ points: first, positionalConfig, config: configFlag, timeout, publish, all, json }) => {
    const chosen = readArguments(first, positionalConfig, configFlag)
    return Effect.gen(function* () {
      if ("error" in chosen) {
        return yield* new UsageMistake({
          code: "usage",
          message: chosen.error,
          missing: [],
          hint: "ot-gateway read --help"
        })
      }
      const decoded = yield* loadConfig(chosen.config)
      const selection = chosen.points === undefined ? [] : parseReadSelection(chosen.points)
      if (selection === undefined) {
        return yield* new UsageMistake({
          code: "usage",
          message: `no device or point named in "${chosen.points ?? ""}"; leave it out to read every point`,
          missing: [],
          hint: "ot-gateway read --help"
        })
      }
      const devices = yield* selectDevices(decoded, selection)
      if (!json && process.stderr.isTTY) {
        const total = devices.reduce((sum, device) => sum + device.points.length, 0)
        yield* Console.error(`Reading ${plural(total, "point")} of ${plural(devices.length, "device")} once …`)
      }
      // The report says what failed and why; the drivers' warnings about it would only repeat it, unformatted.
      const report = yield* readOnce(decoded, devices, { timeout: Duration.seconds(timeout) }).pipe(
        Effect.provideService(References.MinimumLogLevel, "Error")
      )
      const chose = selection.length > 0
      if (!publish) return { report, sent: undefined, chose }
      const { readings, skipped } = readingsToSend(decoded, report)
      if (readings.length === 0) {
        return { report, sent: { _tag: "nothing" as const, skipped, broker: decoded.mqtt.url }, chose }
      }
      // The values are shown either way; a broker that cannot take them is said after them. Its client's own
      // warnings would only repeat that, between the values.
      const sent = yield* publishReadings(decoded, readings, report.at).pipe(
        Effect.map((done) => ({ _tag: "done" as const, skipped, ...done })),
        Effect.catchTag("BrokerCommandError", (error) =>
          Effect.succeed({ _tag: "unreachable" as const, error, broker: decoded.mqtt.url })
        ),
        Effect.provideService(References.MinimumLogLevel, "Error")
      )
      return { report, sent, chose }
    }).pipe(
      jsonFailure(json, { path: "error" in chosen ? null : chosen.config }),
      Effect.flatMap(({ report, sent, chose }) =>
        Effect.gen(function* () {
          const failure =
            sent === undefined || sent._tag === "nothing"
              ? undefined
              : sent._tag === "unreachable"
                ? sent.error
                : sent.failed.length === 0
                  ? undefined
                  : new BrokerCommandError({
                      message: `${countOf(sent.failed.length)} of ${plural(sent.failed.length + sent.sent, "value")} not sent: ${sent.failed
                        .slice(0, 3)
                        .map((each) => `${each.topic}: ${each.message}`)
                        .join("; ")}${sent.failed.length > 3 ? `; and ${countOf(sent.failed.length - 3)} more` : ""}`,
                      hint: "ot-gateway broker checks the connection; the broker's access rules (ACL) must allow publishing to these topics"
                    })
          const published =
            sent === undefined
              ? undefined
              : {
                  ok: failure === undefined,
                  broker: sent.broker,
                  sent: sent._tag === "done" ? sent.sent : 0,
                  ...(sent._tag === "unreachable" || sent.skipped === 0 ? {} : { skipped: sent.skipped }),
                  ...(sent._tag === "done" && sent.failed.length > 0 ? { failed: sent.failed } : {}),
                  ...(failure === undefined
                    ? {}
                    : {
                        message: failure.message,
                        ...(failure.code === undefined ? {} : { code: failure.code }),
                        ...(failure.hint === undefined ? {} : { hint: failure.hint })
                      })
                }
          if (json) {
            yield* printJsonWithLocalTimes({
              ...report,
              ok: report.ok && failure === undefined,
              ...(published === undefined ? {} : { published })
            })
          } else {
            // A terminal shows how many were read and what failed, or every value of the ones named.
            const brief = process.stdout.isTTY && !all && !chose
            yield* printResult(brief ? formatReadSummary(report) : formatReadReport(report))
            if (published !== undefined && failure === undefined) {
              const aggregated =
                published.skipped === undefined
                  ? ""
                  : `; ${plural(published.skipped, "aggregated point")} left to the gateway`
              yield* printResult(
                published.sent === 0
                  ? `nothing sent: no value was read${aggregated}`
                  : `sent ${plural(published.sent, "value")} to ${published.broker}${aggregated}`
              )
            }
          }
          if (failure !== undefined) {
            return yield* new BrokerCommandError({
              message: sent?._tag === "unreachable" ? `values not sent: ${failure.message}` : failure.message,
              ...(failure.code === undefined ? {} : { code: failure.code }),
              ...(failure.hint === undefined ? {} : { hint: failure.hint })
            })
          }
          if (!report.ok) return yield* new ReadIncomplete({ message: incompleteMessage(report) })
        })
      )
    )
  }
).pipe(
  Command.withDescription(
    "Read every configured point (or the ones named) once through the gateway's drivers and exit, without a running gateway or a broker (--publish also sends the values to the broker once); exits with 1 when a point was not read. Read-only: it never writes to a device"
  ),
  Command.withExamples([
    { command: "ot-gateway read", description: "Every point of ot-gateway.json in this folder" },
    { command: "ot-gateway read demo-room", description: "Every point of one device" },
    {
      command: "ot-gateway read demo-room/setpoint,meter",
      description: "One point, and every point of another device"
    },
    { command: "ot-gateway read --publish", description: "Every point, and the values sent to the broker once" },
    { command: "ot-gateway read site-1/ot-gateway.json --json", description: "Another config, as JSON" }
  ])
)

const probeCommand = Command.make(
  "probe",
  {
    device: Argument.String("device").pipe(
      Argument.withDescription(
        "The device's host or host:port, as the points list's host and port (port 502 when left out)"
      )
    ),
    register: Argument.Int("register").pipe(
      Argument.withDescription(
        "The 0-based address, as the points list's register column: a datasheet's 40101 is usually holding register 100"
      )
    ),
    unitId: Flag.Int("unit-id").pipe(
      Flag.withAlias("u"),
      Flag.withDescription("The Modbus unit (slave) id, as the points list's unit_id column"),
      Flag.withDefault(1)
    ),
    table: Flag.Literals("table", probeTables).pipe(
      Flag.withAlias("t"),
      Flag.withDescription("The register table, as the points list's table column"),
      Flag.withDefault("holding")
    ),
    count: Flag.Int("count").pipe(
      Flag.withAlias("n"),
      Flag.withDescription(
        "How many registers (or bits) to read: 2 by default, enough for 32-bit types (1 for coil and discrete); 4 adds the 64-bit ones"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    json: jsonFlag
  },
  ({ device, register, unitId, table, count, json }) =>
    Effect.gen(function* () {
      const endpoint = parseEndpoint(device)
      if (endpoint === undefined) {
        return yield* new ProbeError({
          reason: "usage",
          message: `${device} is not a host or host:port (192.168.1.50, 192.168.1.50:5020, [fd00::5]:502)`
        })
      }
      const report = yield* probe({
        ...endpoint,
        unitId,
        table,
        address: register,
        count: count ?? defaultCount(table)
      })
      yield* json ? printJson(probeJson(report)) : printResult(formatProbeReport(report))
    }).pipe(
      Effect.tapError((error) =>
        json
          ? printJson({
              ok: false,
              device,
              reason: error.reason,
              ...(error.exceptionCode === undefined ? {} : { exceptionCode: error.exceptionCode }),
              error: error.message
            })
          : Effect.void
      )
    )
).pipe(
  Command.withDescription(
    "Read Modbus registers once and show every type and byte order they read as, with a points list row to copy; read-only, it never writes"
  ),
  Command.withExamples([
    { command: "ot-gateway probe 192.168.1.50 100", description: "Holding registers 100 and 101 of unit 1" },
    {
      command: "ot-gateway probe 192.168.1.50:5020 0 --table input --count 4",
      description: "Input registers 0 to 3, 64-bit types too"
    },
    {
      command: "ot-gateway probe 192.168.1.60 342 --unit-id 2 --json",
      description: "A meter behind a Modbus gateway, as JSON"
    }
  ])
)

/** Where `run --debug` puts its recordings for `config`: debug/ next to it. */
const recordingsOf = (config: string) => join(dirname(resolve(config)), "debug")

const recordingArgument = Argument.String("recording").pipe(
  Argument.withDescription("A recording's folder (default: the newest in debug/ next to the config)"),
  Argument.optional,
  Argument.map(Option.getOrUndefined)
)

const debugAnalyzeCommand = Command.make(
  "analyze",
  { recording: recordingArgument, config: configFileFlag, json: jsonFlag },
  ({ recording, config, json }) =>
    Effect.gen(function* () {
      const folder = yield* pickRecording(recordingsOf(config), recording)
      const analysis = yield* analyzeFolder(folder)
      yield* json ? printJson(analysis) : Console.log(formatAnalysis(analysis))
    }).pipe(jsonFailure(json, { recording: recording ?? null }))
).pipe(
  Command.withDescription(
    "What a debug recording says went wrong: failing and slow requests per device, failed cycles, unreadable datagrams, resends, warnings, memory, the notes. --json: findings [{kind, subject, severity, title, detail, evidence}], requests, cycles, devices, notes, counts"
  ),
  Command.withExamples([
    { command: "ot-gateway debug analyze", description: "The newest recording next to ./ot-gateway.json" },
    { command: "ot-gateway debug analyze debug/2026-12-15-062059 --json", description: "One recording, for an agent" }
  ])
)

const debugExportCommand = Command.make(
  "export",
  {
    recording: recordingArgument,
    config: configFileFlag,
    output: Flag.String("output").pipe(
      Flag.withDescription("Where the shared copy goes (default: the recording's folder with -shared)"),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    json: jsonFlag
  },
  ({ recording, config, output, json }) =>
    Effect.gen(function* () {
      const folder = yield* pickRecording(recordingsOf(config), recording)
      const report = yield* exportRecording(folder, output)
      yield* json ? printJson({ ok: report.leftovers.length === 0, ...report }) : Console.log(formatExport(report))
      if (report.leftovers.length > 0) {
        return yield* new DebugFailed({
          message: `the copy in ${report.shared} still holds ${report.leftovers.length} of the site's names or addresses`,
          code: "debug-export-leftovers",
          hint: "replace them by hand in the copy, or leave that file out, before it leaves this machine"
        })
      }
    }).pipe(
      // The report was printed whole; the failure only sets the exit code.
      Effect.catchTag("DebugFailed", (error) =>
        error.code === "debug-export-leftovers" ? Effect.sync(() => (process.exitCode = 1)) : Effect.fail(error)
      ),
      jsonFailure(json, { recording: recording ?? null })
    )
).pipe(
  Command.withDescription(
    "A copy of a debug recording that can leave the building: the config's names, every IPv4 address and the text in BACnet answers replaced, the key back kept in the recording (export-map.json). Exit 1 when a name is left in it, and the copy stays as <folder>-shared.not-ready. --json: shared, shareAs, map, names, addresses, strings, files, leftovers"
  ),
  Command.withExamples([
    { command: "ot-gateway debug export", description: "The newest recording, as <folder>-shared beside it" },
    {
      command: "ot-gateway debug export debug/2026-12-15-062059 --output ~/Desktop/field-test",
      description: "One recording, to a folder of your choice"
    }
  ])
)

const debugNoteCommand = Command.make(
  "note",
  {
    text: Argument.String("text").pipe(
      Argument.withDescription("What you did or saw, in quotes"),
      Argument.variadic({ min: 1 })
    ),
    config: configFileFlag,
    recording: Flag.String("recording").pipe(
      Flag.withDescription("The recording's folder (default: the newest in debug/ next to the config)"),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    json: jsonFlag
  },
  ({ text, config, recording, json }) =>
    Effect.gen(function* () {
      const note = yield* addNote(recordingsOf(config), text.join(" "), recording)
      yield* json ? printJson(note) : Console.log(`Noted at ${note.t} in ${note.folder}`)
    }).pipe(jsonFailure(json, { recording: recording ?? null }))
).pipe(
  Command.withDescription(
    "Write down what you did or saw during a field test, with the time, into the running recording, so the analysis lines it up with what the gateway saw. --json: folder, t, text"
  ),
  Command.withExamples([
    {
      command: 'ot-gateway debug note "unplugged the router to the 2nd floor"',
      description: "Into the newest recording"
    },
    { command: 'ot-gateway debug note "AHU display shows 21.5 supply temp"', description: "A value to compare" }
  ])
)

const debugFixtureCommand = Command.make(
  "fixture",
  {
    recording: recordingArgument,
    config: configFileFlag,
    name: Flag.String("name").pipe(
      Flag.withDescription("The fixture's name, after what it shows (default: the recording's folder)"),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    output: Flag.String("output").pipe(
      Flag.withDescription("Where the fixture goes (default: apps/gateway/test/recordings/<name> in this checkout)"),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    key: Flag.String("key").pipe(
      Flag.withDescription(
        "The recording's export-map.json, when the shared copy is not beside its recording (default: <recording>/export-map.json)"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    json: jsonFlag
  },
  ({ recording, config, name, output, key, json }) =>
    Effect.gen(function* () {
      const folder = yield* pickRecording(recordingsOf(config), recording)
      const report = yield* makeFixture(folder, {
        ...(name === undefined ? {} : { name }),
        ...(output === undefined ? {} : { output }),
        ...(key === undefined ? {} : { key })
      })
      yield* json ? printJson(report) : Console.log(formatFixture(report))
    }).pipe(jsonFailure(json, { recording: recording ?? null }))
).pipe(
  Command.withDescription(
    "A recording's BACnet devices as a regression test, in a checkout: its shared copy (debug export) trimmed to the requests and answers a replay needs, in apps/gateway/test/recordings/, which the tests replay on every run. --json: fixture, from, devices, points, frames, bytes, next"
  ),
  Command.withExamples([
    {
      command: "ot-gateway debug fixture debug/2026-12-15-062059 --name rpm-abort-on-one-object",
      description: "From the shared copy beside the recording"
    }
  ])
)

const debugCommand = Command.make("debug").pipe(
  Command.withDescription(
    "The recordings of run --debug: analyze what went wrong, note what you did, export a copy that can leave the building, turn it into a regression test"
  ),
  Command.withSubcommands([debugAnalyzeCommand, debugNoteCommand, debugExportCommand, debugFixtureCommand])
)

const simulateBacnetCommand = Command.make(
  "bacnet",
  {
    instance: Flag.Int("instance").pipe(
      Flag.withDescription("The device instance, 0 to 4194302 (two devices on one network need different ones)"),
      Flag.withDefault(1001)
    ),
    port: Flag.Int("port").pipe(
      Flag.withDescription(
        "The UDP port; 47808 to be found by a broadcast Who-Is, another one when a gateway on this machine holds it"
      ),
      Flag.withDefault(47_808)
    ),
    listen: Flag.String("listen").pipe(
      Flag.withDescription(
        "The IPv4 address to listen on (default 0.0.0.0, every interface, which receives broadcasts; with --replay 127.0.0.1, this machine only)"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    readPropertyOnly: Flag.Boolean("read-property-only").pipe(
      Flag.withDescription(
        "Answer like an older device: ReadProperty and WriteProperty only, ReadPropertyMultiple and SubscribeCOV rejected"
      ),
      Flag.withDefault(false)
    ),
    plant: Flag.Literals("plant", ["room", "heat-pump"] as const).pipe(
      Flag.withDescription(
        "What the device is: room (the demo room), or heat-pump, a heat pump plant's controller (heat pump, heating buffer tank, floor heating, hot water tank) with plant-key object names, to rehearse a site that hands over a mapping file"
      ),
      Flag.withDefault("room" as const)
    ),
    mapping: Flag.String("mapping").pipe(
      Flag.withDescription(
        "With --plant heat-pump: write the mapping file a site would hand over for it (object name, AKS, description, equipment; CSV with semicolons) to this file, and exit"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    network: Flag.Int("network").pipe(
      Flag.withDescription(
        "Answer as a device behind a BACnet router: the number of its network, 1 to 65534, with --mac (this machine is the router)"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    mac: Flag.String("mac").pipe(
      Flag.withDescription(
        "With --network: the device's MAC address there, 12 for MS/TP station 12, or hex bytes with colons"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    bbmd: Flag.Boolean("bbmd").pipe(
      Flag.withDescription(
        "Also be a BBMD that takes foreign devices, to try discover --bbmd and bacnet.foreignDevice from another subnet"
      ),
      Flag.withDefault(false)
    ),
    replay: Flag.String("replay").pipe(
      Flag.withDescription(
        "Answer as the devices of a debug recording (run --debug), or its shared copy: every request with the answer recorded for it"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    )
  },
  ({ instance, port, listen: listenFlag, readPropertyOnly, plant, mapping, network, mac, bbmd, replay }) =>
    Effect.gen(function* () {
      // A recording is replayed for a gateway on this machine; the simulated room is there to be found by others.
      const listen = listenFlag ?? (replay === undefined ? "0.0.0.0" : "127.0.0.1")
      if (mapping !== undefined) {
        if (plant !== "heat-pump") {
          return yield* new SimulateError({ message: "--mapping goes with --plant heat-pump: the room has no mapping" })
        }
        const fs = yield* FileSystem.FileSystem
        // Never over a file that is there: mapping.csv is also what a site's own mapping is likely called.
        if (yield* fs.exists(mapping).pipe(Effect.orElseSucceed(() => true))) {
          return yield* new SimulateError({
            message: `${mapping} exists; give another file name (the simulated plant's mapping is written only to a new file)`
          })
        }
        const cli = yield* invocation
        yield* fs
          .writeFileString(mapping, heatPumpMapping())
          .pipe(
            Effect.catchTag("PlatformError", (error) =>
              Effect.fail(new SimulateError({ message: `could not write ${mapping}: ${error.message}` }))
            )
          )
        return yield* Console.log(
          `wrote the heat pump plant's mapping (${HEAT_PUMP_OBJECTS.length} objects) to ${mapping}. Next: ${cli} discover --points-list found.csv, then ${cli} points match found.csv ${shellArgument(mapping)} > points.csv`
        )
      }
      if ((network === undefined) !== (mac === undefined)) {
        return yield* new SimulateError({
          message: "--network and --mac go together: a device behind a router has both (--network 2001 --mac 12)"
        })
      }
      if (network !== undefined && (!Number.isInteger(network) || network < 1 || network > 65_534)) {
        return yield* new SimulateError({ message: `--network takes 1 to 65534, not ${network}` })
      }
      if (!Number.isInteger(instance) || instance < 0 || instance > 4_194_302) {
        return yield* new SimulateError({ message: `--instance takes 0 to 4194302, not ${instance}` })
      }
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        return yield* new SimulateError({ message: `--port takes 1 to 65535, not ${port}` })
      }
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(listen) || listen.split(".").some((octet) => Number(octet) > 255)) {
        return yield* new SimulateError({
          message: `--listen takes an IPv4 address (BACnet/IP is IPv4 only), not ${listen}`
        })
      }
      if (replay !== undefined) {
        // The recording says which devices answer and how: flags that shape the simulated room have no say.
        const unused = [
          instance === 1001 ? undefined : "--instance",
          readPropertyOnly ? "--read-property-only" : undefined,
          network === undefined ? undefined : "--network and --mac",
          bbmd ? "--bbmd" : undefined
        ].filter((flag) => flag !== undefined)
        if (unused.length > 0) {
          return yield* new SimulateError({
            message: `--replay answers as the recorded devices: ${unused.join(", ")} ${unused.length === 1 ? "does" : "do"} not apply to it (only --port and --listen do)`
          })
        }
        return yield* replayBacnet({ folder: replay, port, listen }).pipe(
          Effect.mapError((error) => new SimulateError({ message: error.message }))
        )
      }
      return yield* simulateBacnet({
        instance,
        port,
        listen,
        readPropertyOnly,
        bbmd,
        plant,
        ...(network === undefined || mac === undefined ? {} : { behindRouter: { network, mac } })
      })
    }).pipe(
      Effect.scoped,
      // Nothing has run yet: one plain line, like a one-shot command's answer, not a log line.
      Effect.catchTag("SimulateError", (error) =>
        Console.error(failureLine(error.message)).pipe(Effect.andThen(Effect.sync(() => (process.exitCode = 1))))
      )
    )
).pipe(
  Command.withDescription(
    "A simulated BACnet/IP device on this machine's network: a room with a temperature, a writable setpoint and its heating, to discover, read and write from another machine"
  ),
  Command.withExamples([
    { command: "ot-gateway simulate bacnet", description: "Device 1001 on UDP 47808, found by discover on the LAN" },
    {
      command: "ot-gateway simulate bacnet --port 47810 --instance 1002",
      description: "Next to a gateway on this machine; discover it with --address <ip>:47810"
    },
    {
      command: "ot-gateway simulate bacnet --read-property-only",
      description: "An older device: the gateway reads it point by point with ReadProperty and polls every value"
    },
    {
      command: "ot-gateway simulate bacnet --network 2001 --mac 12",
      description: "As an MS/TP controller behind a router: discover writes its network and mac beside the address"
    },
    {
      command: "ot-gateway simulate bacnet --bbmd",
      description: "Also a BBMD that takes foreign devices: find it from another subnet with discover --bbmd <ip>"
    },
    {
      command: "ot-gateway simulate bacnet --replay debug/2026-12-15-062059 --port 47810",
      description: "The building's devices again, from a field test's recording, to run a bug again at a desk"
    }
  ])
)

const simulateModbusCommand = Command.make(
  "modbus",
  {
    port: Flag.Int("port").pipe(
      Flag.withDescription(
        `The TCP port; ${MODBUS_PORT} (the default) to be found by discover modbus, ${OTHER_PORT} where ${MODBUS_PORT} is not allowed (Linux, not as root) or taken`
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    unitId: Flag.Int("unit-id").pipe(Flag.withDescription("The unit id it answers as, 0 to 255"), Flag.withDefault(1)),
    listen: Flag.String("listen").pipe(
      Flag.withDescription("The IP address to listen on: 0.0.0.0, every IPv4 interface"),
      Flag.withDefault("0.0.0.0")
    ),
    pointsList: Flag.String("points-list").pipe(
      Flag.withDescription(
        "Instead of running the device, its points list (CSV) for import, for the device at this address (host or host:port; --unit-id too), on stdout or in --output"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    output: exportOutput("points.csv"),
    force: exportForce
  },
  ({ port: portFlag, unitId, listen, pointsList, output, force }) =>
    Effect.gen(function* () {
      const port = portFlag ?? MODBUS_PORT
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        return yield* new SimulateError({ message: `--port takes 1 to 65535, not ${port}` })
      }
      if (!Number.isInteger(unitId) || unitId < 0 || unitId > 255) {
        return yield* new SimulateError({ message: `--unit-id takes 0 to 255, not ${unitId}` })
      }
      if (pointsList === undefined && output !== undefined) {
        return yield* new SimulateError({
          message: "--output writes the points list: give the device's address with --points-list <address>"
        })
      }
      if (pointsList !== undefined) {
        const target = pointsListTarget(pointsList, portFlag)
        if (target._tag === "Invalid") return yield* new SimulateError({ message: target.message })
        if (target._tag === "Conflict") {
          return yield* new UsageMistake({
            message: target.message,
            code: "usage",
            missing: [],
            hint: "give the port in --points-list (192.168.1.20:1502) or with --port, not both"
          })
        }
        const csv = modbusRoomPointsList(target.host, target.port, unitId)
        // Written by the command, not by a shell redirect, which on Windows PowerShell is UTF-16 that import cannot read.
        if (output === undefined) return yield* writeOut(csv)
        const written = yield* writeExport(output, csv, { force, visibleFolder: yield* visibleFolder })
        yield* printResult(`✓ the demo room's points list in ${written.path}`)
        return yield* printResult(`next: ${yield* invocation} import ${shellArgument(written.path)} --dry-run`)
      }
      if (!isListenAddress(listen)) {
        return yield* new SimulateError({ message: `--listen takes an IP address, not ${listen}` })
      }
      const inContainerNetwork = yield* containerNetwork
      return yield* simulateModbus({ port, unitId, listen }, undefined, () => ({
        lans: lanInterfaces(networkInterfaces()),
        containerNetwork: inContainerNetwork
      }))
    }).pipe(
      Effect.scoped,
      // Nothing has run yet: one plain line, like a one-shot command's answer, not a log line.
      Effect.catchTag("SimulateError", (error) =>
        Console.error(failureLine(error.message)).pipe(Effect.andThen(Effect.sync(() => (process.exitCode = 1))))
      )
    )
).pipe(
  Command.withDescription(
    "A simulated Modbus TCP device on this machine's network: the same room as simulate bacnet (temperature, writable setpoint, heating, power, energy) at fixed registers, to find, read and write from another machine"
  ),
  Command.withExamples([
    { command: "ot-gateway simulate modbus", description: "Unit 1 on TCP 502, found by discover modbus on the LAN" },
    {
      command: "ot-gateway simulate modbus --port 1502",
      description: "Where 502 is not allowed or taken; probe and discover it at <ip>:1502"
    },
    {
      command: "ot-gateway simulate modbus --points-list 192.168.1.20 --output points.csv",
      description: "Its points list for import, the device at 192.168.1.20"
    }
  ])
)

const simulateScCommand = Command.make(
  "sc",
  {
    instance: Flag.Int("instance").pipe(
      Flag.withDescription("The room's device instance, 0 to 4194302"),
      Flag.withDefault(SC_INSTANCE)
    ),
    port: Flag.Int("port").pipe(
      Flag.withDescription(`The hub's TCP port, wss://<this machine>:${SC_PORT} by default`),
      Flag.withDefault(SC_PORT)
    ),
    listen: Flag.String("listen").pipe(
      Flag.withDescription("The IP address the hub listens on: 0.0.0.0, every IPv4 interface"),
      Flag.withDefault("0.0.0.0")
    ),
    certs: Flag.String("certs").pipe(
      Flag.withDescription(
        "Instead of running the hub, write the demo CA and a gateway certificate and key into this folder, for bacnet.sc on the gateway's machine"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("With --certs: replace files there that are not the demo's"),
      Flag.withDefault(false)
    )
  },
  ({ instance, port, listen, certs, force }) =>
    Effect.gen(function* () {
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        return yield* new SimulateError({ message: `--port takes 1 to 65535, not ${port}` })
      }
      if (certs !== undefined) {
        const written = yield* writeDemoCertificates(certs, force)
        for (const file of written) yield* printResult(`✓ ${file}`)
        // The config's folder: config/ as init writes it, or here for a folder with ot-gateway.json at the top.
        const sc = scBlock("<hub address>", port, configRelative(certs, process.cwd(), dirname(DEFAULT_CONFIG)))
        yield* printResult(
          "The demo CA and a gateway certificate, the same in every copy of ot-gateway: for simulate sc only, never a site."
        )
        yield* printResult(
          "Into the config, with the hub's address that simulate sc prints (paths from the config's folder):"
        )
        const cli = yield* invocation
        yield* printResult(`next: ${cli} config set bacnet.sc ${shellArgument(JSON.stringify(sc))}`)
        return yield* printResult(`next: ${cli} discover sc --save all`)
      }
      if (force) {
        return yield* new SimulateError({ message: "--force goes with --certs <folder>" })
      }
      if (!Number.isInteger(instance) || instance < 0 || instance > 4_194_302) {
        return yield* new SimulateError({ message: `--instance takes 0 to 4194302, not ${instance}` })
      }
      if (!isListenAddress(listen)) {
        return yield* new SimulateError({ message: `--listen takes an IP address, not ${listen}` })
      }
      const inContainerNetwork = yield* containerNetwork
      return yield* simulateSc({ instance, port, listen }, () => ({
        lans: lanInterfaces(networkInterfaces()),
        containerNetwork: inContainerNetwork
      }))
    }).pipe(
      Effect.scoped,
      // Nothing has run yet: one plain line, like a one-shot command's answer, not a log line.
      Effect.catchTag("SimulateError", (error) =>
        Console.error(failureLine(error.message)).pipe(Effect.andThen(Effect.sync(() => (process.exitCode = 1))))
      )
    )
).pipe(
  Command.withDescription(
    "A simulated BACnet/SC site on this machine: a hub (TLS 1.3, demo certificates) with the room of simulate bacnet on it as a node, to discover, read and write through the hub from another machine"
  ),
  Command.withExamples([
    {
      command: "ot-gateway simulate sc",
      description: `The hub on wss://<this machine>:${SC_PORT} and device ${SC_INSTANCE} on it`
    },
    {
      command: "ot-gateway simulate sc --certs config/sc",
      description: "On the gateway's machine: the demo CA and a gateway certificate for bacnet.sc"
    }
  ])
)

const doctorNetworkCommand = Command.make(
  "network",
  {
    config: Argument.String("config").pipe(
      Argument.withDescription(
        "Path of the gateway's JSON config, whose bacnet block is checked too (default ot-gateway.json when it is here; none needed)"
      ),
      Argument.optional,
      Argument.map(Option.getOrUndefined)
    ),
    all: allFlag,
    json: jsonFlag
  },
  ({ config, all, json }) =>
    Effect.gen(function* () {
      const cli = yield* invocation
      const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()
      const report = yield* runNetworkDoctor(config ?? DEFAULT_CONFIG, config !== undefined, {
        cli,
        portHolders: (port) => udpPortHolders(port).pipe(Effect.provide(services))
      })
      yield* json
        ? printJson(report)
        : Console.log(formatDoctor(printableNetworkReport(report), { brief: process.stdout.isTTY, all, cli }))
      const problems = doctorProblems(printableNetworkReport(report))
      if (problems !== undefined) return yield* problems
    })
).pipe(
  Command.withDescription(
    "This machine's networks as BACnet discovery sees them, without a config: each LAN with its subnet and broadcast (a 169.254 link-local one is a direct cable), each VPN link (no broadcast), then one read-only Who-Is to every LAN in a 2-second window and how many BACnet devices answered on each. With ./ot-gateway.json or the config named, also its bacnet.broadcastAddress against these networks. Start here when discover finds nothing. --json: findings [{check, status, subject, message, code, hint, next}]. Exits with 1 when one fails"
  ),
  Command.withExamples([
    {
      command: "ot-gateway doctor network",
      description: "Every network of this machine, and the BACnet devices on each"
    },
    {
      command: "ot-gateway doctor network site-1/ot-gateway.json --json",
      description: "With a config's bacnet block, as JSON"
    }
  ])
)

const doctorCommand = Command.make(
  "doctor",
  { config: configPath, all: allFlag, json: jsonFlag },
  ({ config, all, json }) =>
    Effect.gen(function* () {
      const cli = yield* invocation
      const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()
      const report = yield* runDoctor(config, {
        cli,
        portHolders: (port) => udpPortHolders(port).pipe(Effect.provide(services))
      })
      // A terminal gets one line per check, the devices summed up, and the one command to run; a pipe or a log every
      // device and the hint for each problem too.
      yield* json ? printJson(report) : Console.log(formatDoctor(report, { brief: process.stdout.isTTY, all, cli }))
      const problems = doctorProblems(report)
      if (problems !== undefined) return yield* problems
    })
).pipe(
  Command.withDescription(
    "Run every check in order: the config, the broker (a round trip), the running gateway, with BACnet devices whether this machine's networks reach them (bacnet.broadcastAddress), each device (read-only: its first point, or a Who-Is for its instance, when the gateway does not run), the BACnet/IP port, the disk and the clock. One line per finding and the command to run next; --json: findings [{check, status, subject, message, code, hint, next}]. Exits with 1 when one fails. doctor network: this machine's networks and the BACnet devices on each"
  ),
  Command.withExamples([
    { command: "ot-gateway doctor", description: "Check ot-gateway.json in this folder and everything it names" },
    { command: "ot-gateway doctor site-1/ot-gateway.json --json", description: "Another config, as JSON" },
    { command: "ot-gateway doctor network", description: "This machine's networks, and the BACnet devices on each" }
  ]),
  Command.withSubcommands([doctorNetworkCommand])
)

const explainCommand = Command.make(
  "explain",
  {
    code: Argument.String("code").pipe(
      Argument.withDescription(
        "A code as a command printed it (broker-unreachable), or a command result (rejected out-of-range); none lists every code"
      ),
      Argument.optional,
      Argument.map(Option.getOrUndefined)
    ),
    markdown: Flag.Boolean("markdown").pipe(
      Flag.withDescription(
        "Print every code as the Markdown table in docs/troubleshooting.md, to paste there after adding a code"
      ),
      Flag.withDefault(false)
    ),
    json: jsonFlag
  },
  ({ code, markdown, json }) =>
    Effect.gen(function* () {
      const cli = yield* invocation
      if (markdown) return yield* printResult(codesTable())
      if (code === undefined) {
        return yield* json
          ? printJson({ ok: true, codes: codes.map((entry) => codeJson(entry, cli)) })
          : printResult(formatCodeList())
      }
      const entry = yield* Effect.fromResult(explainCode(code))
      yield* json ? printJson({ ok: true, ...codeJson(entry, cli) }) : printResult(formatCode(entry, cli))
    }).pipe(jsonFailure(json, { asked: code ?? null }))
).pipe(
  Command.withDescription(
    "What a code means, what to do about it and the command to run next: any code a command prints, in its --json code, a doctor finding or a command result. With no code, every code by area"
  ),
  Command.withExamples([
    { command: "ot-gateway explain broker-login-refused", description: "One code" },
    { command: "ot-gateway explain timeout --json", description: "As JSON, with what to check per protocol" },
    { command: "ot-gateway explain", description: "Every code, one line each" }
  ])
)

const supportCommand = Command.make(
  "support",
  {
    config: targetConfig,
    configFlag: targetConfigFlag,
    url: urlFlag,
    output: Flag.String("output").pipe(
      Flag.withAlias("o"),
      Flag.withDescription(
        "Where to write the bundle (default ot-gateway-support-<date>-<time>.md in this folder); - prints it instead (with --json: {ok, text, sections})"
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    json: jsonFlag
  },
  ({ config, configFlag, url, output, json }) =>
    Effect.gen(function* () {
      const now = Date.now()
      const bundle = yield* supportBundle({ config: yield* chooseConfig(config, configFlag), url, now })
      const sections = bundle.sections.map(({ name, ok, note }) => ({ name, ok, note }))
      if (output === "-") {
        return yield* json ? printJson({ ok: true, text: bundle.text, sections }) : printResult(bundle.text.trimEnd())
      }
      const path = output ?? supportFileName(now)
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(path, bundle.text)
      yield* json
        ? printJson({
            ok: true,
            path,
            bytes: Buffer.byteLength(bundle.text),
            sections
          })
        : printResult(formatSupportSummary(path, bundle))
    }).pipe(jsonFailure(json, { path: config ?? configFlag ?? null }))
).pipe(
  Command.withDescription(
    "Write one file for an issue report: versions and host, the config (redacted), which settings variables are set, and the running gateway's status, last 24 hours of events and the log lines it keeps. Secrets are redacted; device addresses and names are not. Sections it cannot fill say why, so it works while the gateway is down too"
  ),
  Command.withExamples([
    { command: "ot-gateway support", description: "The gateway of ot-gateway.json in this folder" },
    { command: "ot-gateway support site-1/ot-gateway.json -o report.md", description: "Another config, to report.md" },
    { command: "ot-gateway support --output -", description: "Print it instead of writing a file" }
  ])
)

const reportText = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional, Flag.map(Option.getOrUndefined))

const reportDraftCommand = Command.make(
  "draft",
  {
    config: targetConfig,
    configFlag: targetConfigFlag,
    title: Flag.String("title").pipe(Flag.withDescription("The bug in one line, as the issue's title")),
    what: Flag.String("what").pipe(
      Flag.withDescription("What happened: the lines of output that show the failure, not the whole log")
    ),
    expected: reportText("expected", "What should have happened instead"),
    steps: reportText("steps", "The commands that lead to it, in order, so that someone else can see it too"),
    ruledOut: reportText(
      "ruled-out",
      "What was checked and is not the cause: wiring, addresses, the config, an older release"
    ),
    failed: reportText("command", "The command that failed, as it was run"),
    printed: reportText("code", "The code the command printed, when it printed one"),
    error: reportText("error", "The error's message, one line"),
    model: reportText("model", "The device's vendor, model and firmware, when the bug is about a device"),
    device: reportText("device", "The config's device the bug is about, by its id: its protocol is added"),
    output: Flag.String("output").pipe(
      Flag.withAlias("o"),
      Flag.withDescription("Where to write the draft (default ot-gateway-report-<date>-<time>.md in this folder)"),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    json: jsonFlag
  },
  ({
    config,
    configFlag,
    title,
    what,
    expected,
    steps,
    ruledOut,
    failed,
    printed,
    error,
    model,
    device,
    output,
    json
  }) =>
    Effect.gen(function* () {
      const draft = yield* draftReport({
        input: { title, what, expected, steps, ruledOut, command: failed, code: printed, error, model, device },
        config: yield* chooseConfig(config, configFlag),
        cli: yield* invocation,
        output: output ?? reportFileName(Date.now())
      })
      yield* json ? printJson({ ok: true, filed: false, ...draft }) : printResult(formatDraft(draft))
    }).pipe(Effect.provide(gitHubLayer), jsonFailure(json, { path: config ?? configFlag ?? null }))
).pipe(
  Command.withDescription(
    "Write up a bug in ot-gateway itself as an issue text, in a file, and file nothing: site, device and point names, addresses and secrets are replaced by placeholders, the versions are added, and it says whether a newer release is out, what the code means and which issues report the same already. Show the user the text before report send"
  ),
  Command.withExamples([
    {
      command:
        'ot-gateway report draft --title "read fails on a float64 input register" --what "$(cat output.txt)" --command "ot-gateway read meter/energy" --code invalid-response',
      description: "A draft from a failed command"
    }
  ])
)

const reportSendCommand = Command.make(
  "send",
  {
    draft: Argument.String("draft").pipe(Argument.withDescription("The draft report draft wrote")),
    config: targetConfigFlag,
    to: Flag.Int("to").pipe(
      Flag.withDescription(
        "Add the report as a comment to this issue, which reports the same bug, instead of a new one"
      ),
      Flag.filter(
        (issue) => issue >= 1,
        (issue) => `--to takes an issue's number, not ${issue}`
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    yes: Flag.Boolean("yes").pipe(
      Flag.withDescription(
        "File it, with --digest: the user has read the text and agreed. Without them, send only shows what it would file and where"
      ),
      Flag.withDefault(false)
    ),
    digest: Flag.String("digest").pipe(
      Flag.withDescription("What send printed with the text the user read: only that text is filed"),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    link: Flag.Boolean("link").pipe(
      Flag.withDescription("Print a link that opens the issue form filled in, instead of filing with the GitHub CLI"),
      Flag.withDefault(false)
    ),
    json: jsonFlag
  },
  ({ draft, config, to, yes, digest, link, json }) =>
    Effect.gen(function* () {
      const result = yield* sendReport({ draft, config, to, yes, digest, link, cli: yield* invocation })
      yield* json ? printJson({ ok: true, ...result }) : printResult(formatSend(result))
    }).pipe(Effect.provide(gitHubLayer), jsonFailure(json, { path: draft }))
).pipe(
  Command.withDescription(
    "File a draft of report draft as a public issue on GitHub, after the user has read it: with the GitHub CLI (gh) signed in, --yes and the --digest of the text it is filed under the user's account, otherwise a link opens the issue form filled in. The draft is checked for names and addresses once more first"
  ),
  Command.withExamples([
    {
      command: "ot-gateway report send ot-gateway-report-20261127-101500.md",
      description: "What it would file, and how"
    },
    {
      command: "ot-gateway report send ot-gateway-report-20261127-101500.md --yes --digest 3f9a0c51d27be846",
      description: "File the text it showed"
    },
    {
      command: "ot-gateway report send draft.md --to 212",
      description: "The same as a comment on the issue that reports it"
    }
  ])
)

const reportCommand = Command.make("report").pipe(
  Command.withDescription(
    "Report a bug in ot-gateway itself: draft writes the issue text without site names, addresses or secrets, send files it once the user has read it. Nothing is sent without --yes"
  ),
  Command.withSubcommands([reportDraftCommand, reportSendCommand])
)

/** `guide setup`: the setup guide (SetupGuide.ts); `--mcp` starts it with how its commands map to the MCP tools. */
const guideCommand = Command.make(
  "guide",
  {
    name: Argument.Literals("name", ["setup"]).pipe(
      Argument.withDescription("The guide: setup, from nothing to a running gateway"),
      Argument.withDefault("setup" as const)
    ),
    mcp: Flag.Boolean("mcp").pipe(
      Flag.withDescription("Start with how the guide's otg commands map to the tools of ot-gateway mcp"),
      Flag.withDefault(false)
    ),
    json: jsonFlag
  },
  ({ json, mcp }) =>
    Effect.gen(function* () {
      const guide = yield* readSetupGuide
      const text = mcp ? `${mcpPreface}\n${guide}` : guide
      yield* json ? printJson({ ok: true, name: "setup", text }) : printResult(text)
    }).pipe(jsonFailure(json))
).pipe(
  Command.withDescription(
    "Print the setup guide an agent follows to take a user from nothing to a running gateway (the /setup skill; ot-gateway mcp serves it as the setup prompt and the setup_guide tool)"
  ),
  Command.withExamples([{ command: "ot-gateway guide setup", description: "The setup guide, as Markdown" }])
)

/**
 * `mcp`: the commands as MCP tools on stdin and stdout. Its type is written out because a tool call runs `runCli`,
 * whose type is the CLI's, this command included.
 */
const mcpCommand = Command.make("mcp", {}, (): Effect.Effect<void, never, NodeServices> =>
  Effect.gen(function* () {
    const version = yield* readVersion
    // stdout is the protocol's: what is printed besides goes to stderr.
    const log = yield* Console.Console
    // Without the guide the tools still work: the server offers no prompt and says why on stderr.
    const guide = yield* readSetupGuide.pipe(
      Effect.map(Option.some),
      Effect.catch((error) =>
        Effect.as(
          Effect.sync(() => log.error(`ot-gateway mcp: no setup prompt: ${error.message}`)),
          Option.none<string>()
        )
      )
    )
    yield* serveMcp({
      tools: mcpTools,
      prompts: Option.match(guide, {
        onNone: () => [],
        onSome: (text) => [
          {
            name: "setup",
            title: "Set up an OT Gateway",
            description:
              "Take the user from nothing to a gateway publishing their devices' values: the steps, the questions to ask and the rules (never write to a device, no secrets in the config)",
            text: `${mcpPreface}\n${text}`
          }
        ]
      }),
      version,
      // The server outlives a `secret set` the user runs beside it: each call reads the folder's env file again.
      run: (argv): Effect.Effect<unknown, unknown, NodeServices> =>
        Effect.andThen(
          Effect.sync(() => {
            // A file here wins over one of another folder that a call before this one read.
            const over = { overOthersBut: process.env["OT_GATEWAY_ENV_FILE"] }
            loadEnvFile(join(configFolderName, envFileName), process.env, over)
            loadEnvFile(envFileName, process.env, over)
          }),
          runCli(argv).pipe(Effect.provideService(ThroughMcp, true))
        ),
      log
    })
  }).pipe(Effect.updateService(Console.Console, stderrConsole))
).pipe(
  Command.withDescription(
    "Serve these commands as MCP tools over stdio (check, doctor, status, read, write, watch, …), for agents that do not run a shell; each tool's result is the command's --json"
  ),
  Command.withExamples([
    { command: "ot-gateway mcp", description: "Started by an MCP client, in the gateway's folder" },
    { command: "claude mcp add ot-gateway -- npx ot-gateway mcp", description: "Add it to Claude Code" }
  ])
)

const deployTarget = Argument.String("config").pipe(
  Argument.withDescription(
    `The gateway's JSON config, or its folder (default ./${DEFAULT_CONFIG}); compose.yaml is next to it`
  ),
  Argument.withDefault(DEFAULT_CONFIG)
)

const waitSeconds = Flag.Int("timeout").pipe(
  Flag.withDescription("Seconds to wait until every point has a value (default 120)"),
  Flag.filter(
    (seconds) => seconds >= 1 && seconds <= 3600,
    (seconds) => `--timeout takes 1 to 3600, not ${seconds}`
  ),
  Flag.withDefault(120)
)

const forceFlag = Flag.Boolean("force").pipe(
  Flag.withDescription(
    "Go ahead on Docker Desktop (macOS, Windows), which reaches no devices on the LAN: for simulated devices or a broker here"
  ),
  Flag.withDefault(false)
)

const noWaitFlag = Flag.Boolean("no-wait").pipe(
  Flag.withDescription("Return once Compose has started it, without waiting for values"),
  Flag.withDefault(false)
)

/** What up, down, restart and upgrade need of this machine: how the CLI was run, the platform and the folder. */
const deployContext = Effect.map(invocation, (cli) => ({ cli, platform: process.platform, cwd: process.cwd() }))

/** A report for a person: the lines printed on the way, then its warnings and the command to run next. */
const deployDone = (
  json: boolean,
  report: { readonly next: string | null; readonly warnings?: ReadonlyArray<string> }
) => {
  if (json) return printJson(report)
  const lines = [...(report.warnings ?? []).map((warning) => `! ${warning}`), ...nextLine(report.next)]
  return lines.length === 0 ? Effect.void : Console.log(lines.join("\n"))
}

/** `--debug-hours` as a hint repeats it: the hours given when they are allowed, the most there are when too many. */
const debugHoursHint = (hours: number | undefined) =>
  hours === undefined || !(hours > 0)
    ? ""
    : ` --debug-hours ${Number.isFinite(hours) && hours <= MAX_DEBUG_HOURS ? hours : MAX_DEBUG_HOURS}`

const upOrRestart = (recreate: boolean) =>
  Command.make(
    recreate ? "restart" : "up",
    {
      config: deployTarget,
      timeout: waitSeconds,
      noWait: noWaitFlag,
      force: forceFlag,
      debug: Flag.Boolean("debug").pipe(
        Flag.withDescription(
          "For a field test: run --debug (every BACnet request traced and recorded to debug/ next to the config, commands refused), written into compose.yaml, so under Docker Compose a reboot and a restart keep it; up without it ends it"
        ),
        Flag.withDefault(false)
      ),
      debugHours: Flag.Finite("debug-hours").pipe(
        Flag.withDescription(
          `How long --debug lasts after each start, in hours (default ${DEFAULT_DEBUG_HOURS}, at most ${MAX_DEBUG_HOURS})`
        ),
        Flag.optional
      ),
      json: jsonFlag
    },
    ({ config, timeout, noWait, force, debug, debugHours, json }) =>
      Effect.gen(function* () {
        const hours = Option.getOrUndefined(debugHours)
        const problem = debugFlagsProblem({ debug, hours, allowCommands: false })
        const context = yield* deployContext
        if (problem !== undefined) {
          return yield* new UsageMistake({
            code: "debug-flags",
            message: problem,
            missing: [],
            hint: `${context.cli} ${recreate ? "restart" : "up"}${config === DEFAULT_CONFIG ? "" : ` ${shellArgument(config)}`} --debug${debugHoursHint(hours)}`
          })
        }
        const wait = {
          wait: !noWait,
          timeout: Duration.seconds(timeout),
          debugHours: debug ? (hours ?? DEFAULT_DEBUG_HOURS) : undefined
        }
        // The gateway that start runs in the background (the way on macOS) restarts as a process: stop, then start.
        // --force keeps asking for the container, as it does for up.
        // On macOS without one running only where the folder has no compose.yaml: with one, its gateway may run as a
        // container (up --force), and a second gateway next to it would fight it for its topics.
        const background =
          recreate &&
          !force &&
          (yield* restartsInBackground(config, { ...context, ...wait, recorded: yield* backgroundRuns(config) }))
        const report = background
          ? yield* restartBackground(config, { ...context, ...wait })
          : yield* up(config, { ...context, recreate, force, ...wait })
        yield* deployDone(json, report)
      }).pipe(
        Effect.provide(dockerLayer),
        Effect.provide(processesLayer),
        jsonFailure(json, { action: recreate ? "restart" : "up", config })
      )
  )

const upCommand = upOrRestart(false).pipe(
  Command.withDescription(
    "Start the gateway of this folder with Docker Compose and wait until every point has a value: checks the config, writes compose.yaml when there is none, docker compose up -d. Exit 1 with code, hint and next when values do not flow"
  ),
  Command.withExamples([
    { command: "ot-gateway up", description: "Start ./ot-gateway.json's gateway, wait for values" },
    { command: "ot-gateway up site-1 --json", description: "The gateway of the folder site-1, the outcome as JSON" },
    {
      command: "ot-gateway up --debug --debug-hours 72",
      description: "For a field test on a Pi: debug mode for 72 h after each start, recording to config/debug/"
    }
  ])
)

const restartCommand = upOrRestart(true).pipe(
  Command.withDescription(
    "Restart the gateway of this folder so it reads the config and ot-gateway.env again, and wait until every point has a value: its container is recreated under Docker Compose; the gateway that start runs in the background (the way on macOS) is stopped and started"
  ),
  Command.withExamples([
    {
      command: "ot-gateway restart",
      description: "After editing ot-gateway.env or the config (under Docker Compose, debug mode stays as it is)"
    }
  ])
)

const downCommand = Command.make("down", { config: deployTarget, json: jsonFlag }, ({ config, json }) =>
  Effect.gen(function* () {
    const report = yield* down(config, yield* deployContext)
    yield* deployDone(json, report)
  }).pipe(Effect.provide(dockerLayer), jsonFailure(json, { action: "down", config }))
).pipe(
  Command.withDescription(
    "Stop the gateway of this folder (docker compose down); the outbox and history stay in their volume"
  ),
  Command.withExamples([{ command: "ot-gateway down", description: "Stop ./ot-gateway.json's gateway" }])
)

const startBackgroundCommand = Command.make(
  "start",
  {
    config: deployTarget,
    timeout: waitSeconds,
    noWait: noWaitFlag,
    debug: Flag.Boolean("debug").pipe(
      Flag.withDescription(
        "For a field test: run --debug in the background (every BACnet request traced and recorded to debug/ next to the config, commands refused)"
      ),
      Flag.withDefault(false)
    ),
    debugHours: Flag.Finite("debug-hours").pipe(
      Flag.withDescription(
        `How long --debug lasts, in hours (default ${DEFAULT_DEBUG_HOURS}, at most ${MAX_DEBUG_HOURS})`
      ),
      Flag.optional
    ),
    json: jsonFlag
  },
  ({ config, timeout, noWait, debug, debugHours, json }) =>
    Effect.gen(function* () {
      const hours = Option.getOrUndefined(debugHours)
      const problem = debugFlagsProblem({ debug, hours, allowCommands: false })
      if (problem !== undefined) {
        return yield* new UsageMistake({
          code: "debug-flags",
          message: problem,
          missing: [],
          hint: `ot-gateway start${config === DEFAULT_CONFIG ? "" : ` ${config}`} --debug${debugHoursHint(hours)}`
        })
      }
      const context = yield* deployContext
      const report = yield* startBackground(config, {
        ...context,
        wait: !noWait,
        timeout: Duration.seconds(timeout),
        ...(debug ? { debugHours: hours ?? DEFAULT_DEBUG_HOURS } : {})
      })
      yield* deployDone(json, report)
    }).pipe(Effect.provide(processesLayer), jsonFailure(json, { action: "start", config }))
).pipe(
  Command.withDescription(
    "Start the gateway of this folder in the background on this machine and wait until every point has a value: the way on macOS, where Docker Desktop reaches no device on the LAN. It runs until stop, a crash or a reboot (on Linux, up keeps it running). Exit 1 with code, hint and next when values do not flow"
  ),
  Command.withExamples([
    {
      command: "ot-gateway start",
      description: "Start ./ot-gateway.json's gateway in the background, wait for values"
    },
    { command: "ot-gateway start --debug", description: "For a field test: in debug mode, recording to debug/" },
    { command: "ot-gateway stop", description: "Stop it again" }
  ])
)

const stopCommand = Command.make("stop", { config: deployTarget, json: jsonFlag }, ({ config, json }) =>
  Effect.gen(function* () {
    const report = yield* stopBackground(config, yield* deployContext)
    yield* deployDone(json, report)
  }).pipe(Effect.provide(processesLayer), jsonFailure(json, { action: "stop", config }))
).pipe(
  Command.withDescription(
    "Stop the gateway that start runs in the background for this folder (its outbox and history stay); nothing to do when none runs"
  ),
  Command.withExamples([{ command: "ot-gateway stop", description: "Stop ./ot-gateway.json's background gateway" }])
)

const upgradeCommand = Command.make(
  "upgrade",
  {
    config: deployTarget,
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Only say whether a newer release is out; change nothing"),
      Flag.withDefault(false)
    ),
    to: Flag.String("to").pipe(
      Flag.withDescription("The release to move to (v0.16.0), an older one too; the newest when left out"),
      Flag.filter(
        (tag) => isDockerTag(tag),
        (tag) => `--to takes a release tag such as v0.16.0, not ${tag}`
      ),
      Flag.optional,
      Flag.map(Option.getOrUndefined)
    ),
    timeout: waitSeconds,
    force: forceFlag,
    json: jsonFlag
  },
  ({ config, check: checkOnly, to, timeout, force, json }) =>
    Effect.gen(function* () {
      const context = yield* deployContext
      const envTag = yield* Config.String("OT_GATEWAY_TAG").pipe(Config.option, Config.map(Option.getOrUndefined))
      // A CLI installed as a package (not the image, which the wrapper and Compose pin) can answer --check for itself.
      const fs = yield* FileSystem.FileSystem
      const inContainer = yield* fs.exists("/.dockerenv").pipe(Effect.orElseSucceed(() => false))
      const installed = inContainer
        ? undefined
        : {
            version: yield* readVersion,
            // Run from a cache (npx, pnpm dlx) there is no install to update: no command, the line says @latest.
            update: runsFromPackageCache(installedScript()) ? null : updateCommand(installedScript())
          }
      const report = yield* upgrade(config, {
        ...context,
        installed,
        check: checkOnly,
        to,
        envTag,
        force,
        timeout: Duration.seconds(timeout)
      })
      yield* deployDone(json, report)
    }).pipe(Effect.provide(dockerLayer), jsonFailure(json, { action: checkOnly ? "upgrade-check" : "upgrade", config }))
).pipe(
  Command.withDescription(
    "Move the gateway of this folder to the newest release: pull it, check the config with it, switch compose.yaml's tag, wait until values flow again, and go back to the old release when they do not. --check only says whether one is out"
  ),
  Command.withExamples([
    { command: "ot-gateway upgrade --check", description: "Is a newer release out?" },
    { command: "ot-gateway upgrade", description: "Move to it, back again when values stop" },
    { command: "ot-gateway upgrade --to v0.15.0", description: "Back to an older release" }
  ])
)

const simulate = Command.make("simulate").pipe(
  Command.withDescription("Simulated devices on the network, to try the gateway against without a building"),
  Command.withSubcommands([simulateBacnetCommand, simulateModbusCommand, simulateScCommand])
)

/** The top of `--help`: what it is, then the short way through for agents, which read help first. */
export const rootDescription = [
  "OT Gateway: Modbus TCP, BACnet/IP and BACnet/SC in, MQTT 5 or 3.1.1 out, safe commands back",
  "",
  "  For AI agents: nothing asks without a terminal, and --json prints results and failures as JSON (OT_GATEWAY_JSON=1: on every command).",
  "    diff --json                      what a config change does on the broker before it is applied: topics, writable points, stale $meta",
  "    points export --json             the config's devices as a points list again, and what a list cannot carry",
  "    points export --columns all -o ~/Downloads/points.csv   every point with its topic in a file (--protocol bacnet|modbus)",
  "    devices export, topics export    the config's devices, and its topic map (topic, point, unit, writable), as CSV or --format json",
  "    config set <key> <value> --json  one key of the config, checked before it is written (get, unset, remove <device[/point]>, undo; --dry-run)",
  "    secret list --json               which secrets the config needs and which are set, by name; the user sets one with secret set broker-password",
  "    points allow-commands <device/point> --min=15 --max=25 --json   one point takes commands (read-only undoes it): only when the user names it",
  "    points schema --json             the points list's columns: translate any list or EDE file into it (CSV, or JSON rows: --json-schema)",
  "    profiles list --json             Modbus models a points list row takes the registers of by name",
  "    import <list> --dry-run --json   check a points list, row by row",
  "    init <folder> --dry-run --json   the folder init would write (with --site, --broker, --points <list>)",
  "    discover --json                  the BACnet devices on the LAN, no address needed: found, one entry each to show; then discover --save all|<id>,<id>",
  "    start --json                     on macOS: the gateway in the background until every point has a value (stop stops it); on Linux: up",
  "    check --json                     every mistake in a config, with its path",
  "    broker --json                    the broker: MQTT version, limits, a round trip",
  "    gateways list --json             every gateway on the broker (--broker <url>, no config needed); gateways status|points <gateway>, gateways export, gateways forget <gateway>",
  "    status --json                    the running gateway, device by device, with what to check; exits 1 when something fails",
  "    events --since 1h --json         what broke, since when and why, and when it came back (--follow: as it happens)",
  "    history <device/point> --json    what a point did lately: min, max, average per bucket, and the gaps",
  "    messages [<device/point>] --json how many messages went out per topic since start (--since 10m: lately), and reached the broker",
  "    logs --level warn --since 1h     the gateway's recent warnings and errors in detail, without docker logs (--follow, --json)",
  "    audit --json                     who signed in, what changed the config, every command, start and upgrade (--output audit.csv: for an auditor)",
  "    probe <host> <register> --json   read Modbus registers once: every type and byte order, to pick the points list's type and byte_order",
  "  status, events, history, messages, logs and audit ask the gateway of ./ot-gateway.json (or the config named, or --config) at its status port.",
  "  Their --json gives each time as Unix ms and as <key>Local, this machine's local time with its UTC offset (timeZone names the zone)."
].join("\n")

export const cli = Command.make("ot-gateway").pipe(
  Command.withDescription(rootDescription),
  Command.withSubcommands([
    demo,
    init,
    run,
    check,
    doctorCommand,
    upCommand,
    downCommand,
    restartCommand,
    upgradeCommand,
    startBackgroundCommand,
    stopCommand,
    discoverCommand,
    importCommand,
    configCommand,
    secretCommand,
    telemetryCommand,
    diffCommand,
    points,
    devicesCommand,
    topicsCommand,
    profiles,
    contractCommand,
    watchCommand,
    gatewaysCommand,
    brokerCommand,
    publishCommand,
    writeCommand,
    status,
    eventsCommand,
    historyCommand,
    messagesCommand,
    logsCommand,
    auditCommand,
    readCommand,
    probeCommand,
    explainCommand,
    supportCommand,
    reportCommand,
    debugCommand,
    simulate,
    guideCommand,
    mcpCommand
  ])
)

const subcommands = new Set([
  "demo",
  "init",
  "run",
  "check",
  "doctor",
  "up",
  "down",
  "restart",
  "upgrade",
  "start",
  "stop",
  "discover",
  "import",
  "config",
  "secret",
  "telemetry",
  "diff",
  "points",
  "devices",
  "topics",
  "profiles",
  "contract",
  "watch",
  "gateways",
  "broker",
  "publish",
  "write",
  "status",
  "events",
  "history",
  "messages",
  "logs",
  "audit",
  "read",
  "probe",
  "explain",
  "support",
  "report",
  "debug",
  "simulate",
  "guide",
  "mcp"
])

/**
 * The arguments for `cli`, with the forms from before the subcommands translated: no arguments or a config path
 * is `run`, and `--check` or `--discover` anywhere is that subcommand.
 */
export const toCliArgs = (argv: ReadonlyArray<string>): ReadonlyArray<string> => {
  const [first] = argv
  if (first !== undefined && (subcommands.has(first) || (first.startsWith("-") && !legacyFlags.has(first)))) {
    return argv
  }
  // A word that is not a path (`ot-gateway stauts`) is a mistyped command, which the CLI reports, not a config.
  if (
    first !== undefined &&
    !legacyFlags.has(first) &&
    !looksLikePath(first) &&
    !argv.some((arg) => legacyFlags.has(arg))
  ) {
    return argv
  }
  for (const flag of legacyFlags) {
    if (argv.includes(flag)) return [flag.slice(2), ...argv.filter((arg) => arg !== flag)]
  }
  return ["run", ...argv]
}

const legacyFlags = new Set(["--check", "--discover"])

/** A config path as the forms before the subcommands took it: a file name with an extension, or a directory. */
const looksLikePath = (arg: string) => arg.includes("/") || arg.includes("\\") || arg.includes(".")

/**
 * What `--version` prints: a release as its tag (`ot-gateway v0.12.0`, with the `v` added to a bare number), and any
 * other build as it is (`ot-gateway dev`, `ot-gateway c78bb4e09-dirty`). The CLI's own formatter puts a `v` before
 * every version, which turns a local build into `vdev`.
 */
export const versionLine = (name: string, version: string) =>
  `${name} ${/^\d+\.\d/.test(version) ? `v${version}` : version}`

/**
 * The command `args` (as `toCliArgs` gives them) runs, as its path from `ot-gateway` down: the words that name a
 * subcommand, flags and their values skipped. `["--log-level", "debug", "status"]` is `["ot-gateway", "status"]`.
 */
export const commandPath = (args: ReadonlyArray<string>): ReadonlyArray<string> => {
  const path: Array<string> = [cli.name]
  let index = 0
  while (index < args.length) {
    const arg = args[index] ?? ""
    const spec = CommandSpec.resolve(cli, path)
    if (arg === "--" || Option.isNone(spec)) break
    if (arg.startsWith("-")) {
      // A flag that takes a value has it in the next argument, unless it is written `--flag=value`.
      const name = arg.replace(/^-+/, "")
      const flag = spec.value.flags.find((each) => each.name === name || each.aliases.includes(name))
      index += flag !== undefined && flag.typeName !== "boolean" && !arg.includes("=") ? 2 : 1
      continue
    }
    const sub = spec.value.subcommands.find((each) => each.name === arg || each.alias === arg)
    if (sub === undefined) break
    path.push(sub.name)
    index += 1
  }
  return path
}

/** Whether the command at `path` (from `ot-gateway` down) takes `--json`. */
export const takesJson = (path: ReadonlyArray<string>) =>
  Option.match(CommandSpec.resolve(cli, path), {
    onNone: () => false,
    onSome: (spec) => spec.flags.some((flag) => flag.name === "json")
  })

/**
 * Commands whose output is a points list a person redirects into a file (`points template > points.csv`): they
 * take `--json` when it is typed, and `OT_GATEWAY_JSON` leaves them as they are, so the file stays a list.
 */
const listPrinters = new Set(["points template", "points from-ede"])
const printsAList = (path: ReadonlyArray<string>) => listPrinters.has(path.slice(1).join(" "))

/** Arguments that print help or the version, which stay text whatever `OT_GATEWAY_JSON` says. */
const helpFlags = new Set(["--help", "-h", "--version", "-v"])

/**
 * `argv` with `--json` added when `OT_GATEWAY_JSON` asks for it and the command takes it: one setting for an agent's
 * whole session instead of the flag on every command. A command without `--json` (run, demo), one that prints a
 * points list (`listPrinters`), `--help`, and a `--json` typed out (`--json=false` for text once) stay as typed.
 */
export const withJsonFromEnvironment = (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>
): ReadonlyArray<string> => {
  if (
    !jsonFromEnvironment(env) ||
    argv.some((arg) => isJsonFlag(arg) || helpFlags.has(arg)) ||
    !takesJson(commandPath(toCliArgs(argv))) ||
    printsAList(commandPath(toCliArgs(argv)))
  ) {
    return argv
  }
  const end = argv.indexOf("--")
  return end === -1 ? [...argv, "--json"] : [...argv.slice(0, end), "--json", ...argv.slice(end)]
}

/**
 * The CLI's output, with `--version` printed by `versionLine`; help and errors as the CLI prints them. Under an agent
 * (`AgentHints`), a command's help ends with `agentHint` when the command takes `--json`.
 */
const presenter: CliOutput.Presenter = {
  present: (event) =>
    event._tag === "Version"
      ? Console.log(versionLine(event.name, event.version))
      : CliOutput.defaultPresenter
          .present(event)
          .pipe(
            Effect.andThen(
              event._tag === "Help" && takesJson(event.commandPath)
                ? Effect.flatMap(AgentHints, (hints) => (hints ? Console.log(`\n${agentHint}`) : Effect.void))
                : Effect.void
            )
          )
}

/** Runs the command line for `argv` (without node and the script). */
export const runCli = (argv: ReadonlyArray<string>) => {
  const args = toCliArgs(argv)
  const program = Effect.flatMap(readVersion, (version) => Command.runWith(cli, { version })(args)).pipe(
    Effect.provideService(CliOutput.Presenter, presenter)
  )
  // A one-shot command prints its result; the client's info lines (connected, subscribed) would bury it.
  // `--log-level info` brings them back, since the CLI's own setting is applied inside this one.
  return longRunning.has(args[0] ?? "") ? program : Effect.provideService(program, References.MinimumLogLevel, "Warn")
}

/**
 * The arguments to run for `argv` as typed: a bare `ot-gateway` in a terminal with no `ot-gateway.json` here starts
 * `init`, as a bare `vercel` sets up a project it does not know yet. Without a terminal, or with a config, it stays
 * `run`, which the image and the systemd unit rely on.
 */
export const withFirstRun = (
  argv: ReadonlyArray<string>,
  where: { readonly terminal: boolean; readonly configHere: boolean }
): ReadonlyArray<string> => (argv.length === 0 && where.terminal && !where.configHere ? ["init"] : argv)

/** The commands that run until stopped and log what they do, as the gateway does. */
const longRunning = new Set(["run", "demo", "simulate"])

/** Whether `argv` (without node and the script) runs until stopped, the forms from before the subcommands too. */
export const isLongRunning = (argv: ReadonlyArray<string>) => {
  const args = toCliArgs(argv)
  // `simulate modbus --points-list` prints a points list and `simulate sc --certs` writes files, then each ends, as a
  // one-shot command does.
  const printsList = args.some(
    (arg) =>
      arg === "--points-list" || arg.startsWith("--points-list=") || arg === "--certs" || arg.startsWith("--certs=")
  )
  return longRunning.has(args[0] ?? "") && !(args[0] === "simulate" && printsList)
}
