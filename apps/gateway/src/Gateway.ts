/**
 * The gateway, composed from a parsed config: every device's pipeline under a
 * supervisor, the health reporter, and MQTT behind the SQLite outbox. `main.ts`
 * runs it on Node's network; the simulation (`test/sim`) runs the same
 * composition on an in-memory network under the test clock.
 */
import {
  type BacnetClient,
  covTimingFor,
  makeBacnetDriverFromClient,
  awaitHub,
  makeBacnetNetwork,
  makeBacnetScNetwork
} from "@ot-gateway/bacnet"
import { BufferedPublisher, type BufferedPublisherOptions, openDatabase, type OutboxDatabase } from "@ot-gateway/buffer"
import {
  commandFilter,
  DebugMode,
  covPointIds,
  equipOfPoints,
  cycleTimeoutMs,
  type DriverRegistry,
  makeCommandGuard,
  makeDriverRegistry,
  type Device,
  deviceReadIntervalMs,
  type Driver,
  type GatewayConfig,
  type HealthRegistry,
  healthTopic,
  topicPrefixOf,
  type HistorySink,
  makeHealthRegistry,
  type Network,
  onlinePayload,
  outboxPath,
  type PublishOptions,
  PublishError,
  Publisher,
  runDevice,
  runHealthReporter,
  superviseDevice,
  withMetricAttributes,
  bufferDrained,
  bufferRows,
  bufferWritten,
  configApplies,
  debugModeEnds,
  monotonicMillis
} from "@ot-gateway/core"
import { endpointOf, makeModbusDriverFromClient, makeModbusLinks, type ModbusLink } from "@ot-gateway/modbus"
import { MqttPublisher, readBrokerPassword } from "@ot-gateway/mqtt"
import { makeSimulatorDriver } from "@ot-gateway/simulator"
import { type AuditSource, bacnetPortFailure, ConfigApplyFailed, type ConfigChange } from "@ot-gateway/api"
import { type History, openHistory } from "@ot-gateway/history"
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Metric,
  Option,
  Path,
  Queue,
  Redacted,
  Result,
  Schedule,
  Schema,
  Scope
} from "effect"
import { describeConfigChange, withPasswordChange } from "./ConfigChange.ts"
import { type ConfigFileSource, makeConfigEditor } from "./ConfigEditor.ts"
import { EDIT_TOKEN_VARIABLE, editToken, isLoopbackAddress, MIN_EDIT_TOKEN_LENGTH } from "./EditGuard.ts"
import {
  isUsablePassword,
  MIN_PAGE_PASSWORD_LENGTH,
  PAGE_PASSWORD_VARIABLE,
  type PageAccess,
  pageAccess,
  pagePassword,
  pagePasswordAsSet
} from "./PageLogin.ts"
import {
  certificatesAt,
  type CertificatesRead,
  type CertificatesSaid,
  readCertificates,
  STATUS_PAGE_USE,
  watchCertificates
} from "./Certificates.ts"
import { type CommandRouting, makeCommandRouting } from "./Commands.ts"
import { type AlarmTracker, makeAlarmTracker } from "./Alarms.ts"
import { type CounterTracker, makeCounterTracker } from "./Counters.ts"
import { gatewayEventsLayer, GatewayEvents, type GatewayEventsShape } from "./Events.ts"
import { keepRunning } from "./KeepRunning.ts"
import { readDeployRecord } from "./DeployRecord.ts"
import { gatewayScUuid } from "./ScUuid.ts"
import { runFilePath, trackRun } from "./PreviousRun.ts"
import { GatewayLogs, gatewayLogsLayer, knownSecrets } from "./LogRing.ts"
import { type HeldSecret, PageSecrets, withPageSecrets } from "./PageSecrets.ts"
import { makeOtherGatewaysCheck, type OtherGatewaysCheck } from "./OtherGateways.ts"
import { makeSetupTools } from "./SetupTools.ts"
import { makeStaleMetaCleaner, type StaleMetaCleaner } from "./StaleMeta.ts"
import { type HostMonitor, type HostSources, hostHealth, makeHostMonitor } from "./Host.ts"
import {
  counterTotals,
  historyHandler,
  loadStatusTls,
  makeStatusState,
  serveStatus,
  type StatusState,
  switchableStatus
} from "./Status.ts"
import {
  AUDIT_VARIABLE,
  type AuditLog,
  commandEntry,
  noAuditLog,
  openAuditLog,
  recordAuditOff,
  RequestSource
} from "./Audit.ts"
import { configText, recordStart } from "./AuditStart.ts"
import { savedVia, watchConfigFile } from "./ConfigWatch.ts"
import { reportTelemetry, traceSampleRatio, tracesExported } from "./Telemetry.ts"
import { servedWebRoot } from "./WebAssets.ts"
import { plural } from "./Words.ts"

export interface GatewayOptions {
  /** Reach devices and the broker through this network instead of Node's. */
  readonly network?: Network
  /** Options for the outbox (a simulation injects disk faults through them). */
  readonly buffer?: BufferedPublisherOptions
  /** Told about every message the publisher accepted (stored or sent), after it did. */
  readonly onAccepted?: (topic: string, payload: string, options: PublishOptions | undefined) => void
  /** Watch the process and the machine through these (`liveHostSources`); without them, nothing is sampled. */
  readonly host?: HostSources
  /** Told about every config the status page applies, before it runs (a recording keeps its names). */
  readonly onApply?: (config: GatewayConfig) => void
  /** The gateway's version, for telemetry. */
  readonly version?: string
  /**
   * The file `config` came from: the status page may edit it, and a config saved there runs without a restart.
   * Without it (the demo, a test) the page is read-only.
   */
  readonly configFile?: ConfigFileSource
  /** What the start put right before the config was read (`ConfigStore.recoverPending`): an event and a warning. */
  readonly recovered?: string
  /** `.ot-gateway-deploy.json` next to the config: what started this release, told in the started event. */
  readonly deployFile?: string
  /** Where the audit log is kept (`auditFilePath`), or that it is turned off there. Without it (the demo, a test) none is kept. */
  readonly audit?: { readonly file: string; readonly off: boolean }
  /**
   * Run next to the gateway, in its scope, with its events and its status (when it has a status page): what a person
   * at a terminal sees of `run` (RunView.ts).
   */
  readonly watch?: (view: {
    readonly events: GatewayEventsShape
    readonly status: StatusState | undefined
  }) => Effect.Effect<void>
}

/**
 * Commands on their way to the guard: the drivers of the running devices,
 * and the routing from MQTT to them (none when no point is writable, so the
 * gateway does not even subscribe).
 */
interface Commands {
  readonly drivers: DriverRegistry
  readonly routing: CommandRouting | undefined
}

/** The gateway's BACnet/IP endpoint, once its socket is open; absent without BACnet devices. */
type BacnetNetwork = Deferred.Deferred<BacnetClient> | undefined

/** The gateway's BACnet endpoints: BACnet/IP and the BACnet/SC node, each absent without devices on it. */
interface BacnetNetworks {
  readonly ip: BacnetNetwork
  readonly sc: BacnetNetwork
}

/**
 * Open the BACnet/IP endpoint, retrying with backoff up to every 5 minutes:
 * the port may be held by another program for a while, or the bind address
 * not be assigned yet at boot. Until then the BACnet devices report
 * `connection` in the health topic. Each attempt gets its own scope, so a
 * failed one leaves no socket behind. `opened` learns how the first attempt
 * went, for a config applied from the page that must say at once when its
 * port cannot be opened.
 */
const openBacnet = Effect.fn("openBacnet")(function* (
  config: GatewayConfig,
  health: HealthRegistry,
  endpoint: Deferred.Deferred<BacnetClient>,
  network: Network | undefined,
  opened: Deferred.Deferred<void, string>
) {
  const gatewayScope = yield* Effect.scope
  const bacnetDevices = config.devices.filter((device) => device.protocol === "bacnet-ip")
  const attempt = Effect.gen(function* () {
    const scope = yield* Scope.fork(gatewayScope)
    return yield* makeBacnetNetwork(config.bacnet, network).pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
    )
  })
  const client = yield* attempt.pipe(
    Effect.tapError((error) =>
      Effect.all([
        // Only the first attempt counts: a later outcome leaves a completed Deferred as it is.
        Deferred.fail(opened, `the BACnet/IP port ${config.bacnet.port} cannot be opened: ${error.message}`),
        Effect.map(Clock.currentTimeMillis, (at) =>
          bacnetDevices.forEach((device) =>
            health.recordFailure(device.id, {
              reason: "connection",
              message: bacnetPortFailure(config.bacnet.port, error.message),
              at
            })
          )
        ),
        Effect.logError("could not open the BACnet/IP endpoint, trying again").pipe(
          Effect.annotateLogs({ port: config.bacnet.port, error: error.message })
        )
      ])
    ),
    Effect.retry(Schedule.min([Schedule.exponential("5 seconds"), Schedule.spaced("5 minutes")]))
  )
  yield* Deferred.succeed(opened, undefined)
  yield* Deferred.succeed(endpoint, client)
})

/** How long the BACnet/SC devices wait for the hub at start before they are read anyway. */
const SC_HUB_WAIT = "10 seconds"

/**
 * Start the gateway's BACnet/SC node: its certificate files read and checked, then the hub connector, which keeps
 * connecting to the hubs by itself. A file that cannot be used is a `configuration` failure of every `bacnet-sc`
 * device and is read again with backoff up to every 5 minutes, so a certificate put in place later is taken
 * without a restart.
 */
const openBacnetSc = Effect.fn("openBacnetSc")(function* (
  config: GatewayConfig,
  health: HealthRegistry,
  endpoint: Deferred.Deferred<BacnetClient>,
  network: Network | undefined
) {
  const sc = config.bacnet.sc
  if (sc === undefined) return
  const gatewayScope = yield* Effect.scope
  const scDevices = config.devices.filter((device) => device.protocol === "bacnet-sc")
  const uuid = yield* gatewayScUuid(config)
  const attempt = Effect.gen(function* () {
    const scope = yield* Scope.fork(gatewayScope)
    return yield* makeBacnetScNetwork(sc, {
      uuid,
      requestTimeoutMs: config.bacnet.requestTimeoutMs,
      retries: config.bacnet.retries,
      ...(network === undefined ? {} : { network })
    }).pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
    )
  })
  const { client, connector } = yield* attempt.pipe(
    Effect.tapError((error) =>
      Effect.all([
        Effect.map(Clock.currentTimeMillis, (at) =>
          scDevices.forEach((device) =>
            health.recordFailure(device.id, { reason: "configuration", message: error.message, at })
          )
        ),
        Effect.logError("could not start the BACnet/SC node, trying again").pipe(
          Effect.annotateLogs({ error: error.message })
        )
      ])
    ),
    Effect.retry(Schedule.min([Schedule.exponential("5 seconds"), Schedule.spaced("5 minutes")]))
  )
  // Requests before the hub takes the gateway fail at once: the devices start once it has, or a round has failed.
  yield* awaitHub(connector, SC_HUB_WAIT)
  yield* Deferred.succeed(endpoint, client)
})

const runOne = (
  config: GatewayConfig,
  device: Device,
  sampleRatio: number,
  health: HealthRegistry,
  bacnet: BacnetNetworks,
  network: Network | undefined,
  drivers: DriverRegistry,
  modbusLinks: ReadonlyMap<string, ModbusLink>,
  reads: HistorySink | undefined
) => {
  /** Poll the device, and take commands for it while doing so. */
  const run = (driver: Driver) => Effect.andThen(drivers.register(driver), runDevice(ctx, driver))
  const ctx = {
    site: config.site,
    building: config.building,
    ...(config.topicPrefix === undefined ? {} : { topicPrefix: config.topicPrefix }),
    gateway: config.id,
    // A device of meters read for their reading at the minute is read once a minute (`deviceReadIntervalMs`).
    pollIntervalMs: deviceReadIntervalMs(device),
    cycleTimeoutMs: cycleTimeoutMs(device),
    ...(device.publish === undefined ? {} : { publish: device.publish }),
    traceSampleRatio: sampleRatio,
    health,
    ...(reads === undefined ? {} : { history: reads }),
    covPoints: covPointIds(device),
    equip: equipOfPoints(device)
  }
  switch (device.protocol) {
    case "simulator":
      return runDevice(ctx, makeSimulatorDriver(device))
    case "modbus-tcp": {
      // The connection belongs to the device's endpoint, shared with any other device behind the same gateway.
      const link = modbusLinks.get(endpointOf(device))
      if (link === undefined) return Effect.die(new Error(`no Modbus link for ${device.id}`))
      return run(makeModbusDriverFromClient(device, link.unit(device.unitId)))
    }
    case "bacnet-ip":
    case "bacnet-sc": {
      // All BACnet/IP devices share the gateway's one UDP socket, once it is open; all BACnet/SC devices its one node.
      const endpoint = device.protocol === "bacnet-ip" ? bacnet.ip : bacnet.sc
      if (endpoint === undefined) return Effect.void
      return Deferred.await(endpoint).pipe(
        Effect.flatMap((client) =>
          makeBacnetDriverFromClient(device, client, { cov: covTimingFor(config.bacnet.covLifetimeSeconds) })
        ),
        Effect.flatMap(run),
        Effect.scoped,
        Effect.catchTag("DriverError", (error) =>
          Effect.gen(function* () {
            const at = yield* Clock.currentTimeMillis
            health.recordFailure(device.id, { reason: error.reason, message: error.message, at })
            yield* Effect.logError("BACnet device not started").pipe(
              Effect.annotateLogs({ device: device.id, error: error.message })
            )
          })
        )
      )
    }
  }
}

interface GatewayHealth {
  readonly topic: string
  readonly registry: HealthRegistry
  readonly online: Effect.Effect<string>
}

const runDevices = Effect.fn("runGateway")(function* (
  config: GatewayConfig,
  health: GatewayHealth,
  network: Network | undefined,
  commands: Commands,
  reads: HistorySink | undefined,
  staleMeta: StaleMetaCleaner,
  /** Told whether the BACnet/IP endpoint opened at its first attempt; never told without BACnet devices. */
  bacnetOpened: Deferred.Deferred<void, string>
) {
  const sampleRatio = yield* traceSampleRatio
  // The sample ratio only when traces are exported: without an exporter it describes nothing.
  const sampling = (yield* tracesExported) ? { traceSampleRatio: sampleRatio } : {}
  yield* Effect.log(`OT Gateway starting: ${topicPrefixOf(config)}, ${plural(config.devices.length, "device")}`).pipe(
    Effect.annotateLogs({ ...sampling, health: health.topic })
  )
  let bacnetIp: BacnetNetwork
  if (config.devices.some((device) => device.protocol === "bacnet-ip")) {
    bacnetIp = yield* Deferred.make<BacnetClient>()
    yield* openBacnet(config, health.registry, bacnetIp, network, bacnetOpened).pipe(Effect.forkScoped)
  }
  let bacnetSc: BacnetNetwork
  if (config.devices.some((device) => device.protocol === "bacnet-sc")) {
    bacnetSc = yield* Deferred.make<BacnetClient>()
    yield* openBacnetSc(config, health.registry, bacnetSc, network).pipe(Effect.forkScoped)
  }
  const bacnet: BacnetNetworks = { ip: bacnetIp, sc: bacnetSc }
  // One connection per Modbus endpoint, for as long as the gateway runs; each opens on its first request.
  const modbusLinks = yield* makeModbusLinks(
    config.devices.filter((device) => device.protocol === "modbus-tcp"),
    network === undefined ? {} : { network }
  )
  yield* Effect.all(
    [
      keepRunning(
        "health reporter",
        runHealthReporter({
          topic: health.topic,
          intervalMs: config.healthIntervalMs,
          online: health.online,
          registry: health.registry
        })
      ),
      // A bug in one device's pipeline restarts that device only; suspended, so a restart builds a fresh driver.
      ...config.devices.map((device) =>
        superviseDevice(
          Effect.suspend(() =>
            runOne(config, device, sampleRatio, health.registry, bacnet, network, commands.drivers, modbusLinks, reads)
          ),
          { deviceId: device.id, health: health.registry }
        )
      ),
      keepRunning("stale metadata", staleMeta.run),
      // A command at a time per device, each with its own deadline; devices do not wait for each other.
      ...(commands.routing === undefined ? [] : [keepRunning("command guard", commands.routing.run)])
    ],
    { concurrency: "unbounded", discard: true }
  )
})

/** MQTT, behind a SQLite outbox when `buffer` is configured. */
const northbound = (
  config: GatewayConfig,
  health: GatewayHealth,
  options: GatewayOptions,
  routing: CommandRouting | undefined,
  status: StatusState | undefined,
  staleMeta: StaleMetaCleaner,
  otherGateways: OtherGatewaysCheck,
  events: GatewayEventsShape,
  start: StartWatch
) => {
  const attributes = { site: config.site, building: config.building }
  // What waits in the buffer when the broker comes back, for the event.
  const bufferedRows = Effect.map(Metric.value(Metric.withAttributes(bufferRows, attributes)), (gauge) =>
    Math.max(0, gauge.value)
  )
  // Messages the buffer has delivered and taken in since start, summed over devices (a value is stored on its
  // device's fiber): the drained event says how many since the reconnect.
  const bufferCounts = Effect.map(Metric.snapshot, (snapshot) => {
    const total = counterTotals(snapshot, attributes)
    return { delivered: total(bufferDrained.id), written: total(bufferWritten.id) }
  })
  // The counters outlive this layer (a config applied from the page builds a new one), so a baseline is taken at
  // every connect, before the buffer can deliver anything on it, and again once it drained: the drained event then
  // adds up as the rows waiting at the reconnect plus the ones queued behind them (less any the buffer dropped).
  let sinceReconnect: { readonly buffered: number; readonly delivered: number; readonly written: number } | undefined
  // Retain As Published, so a command published retained is seen as such even live, and refused.
  // No Local, so nothing the gateway publishes itself is ever taken for a command.
  const commandSubscriptions =
    routing === undefined
      ? []
      : [
          {
            filter: commandFilter(topicPrefixOf(config)),
            qos: 1 as const,
            retainAsPublished: true,
            noLocal: true
          }
        ]
  // Since when (monotonic) the broker connection is up, if it acknowledges values: only what became ready on it is timed.
  let acknowledgesSince: number | undefined
  const connected = MqttPublisher(config.mqtt, {
    health: { topic: health.topic, online: health.online },
    // With a buffer, a value that cannot go out now is stored, so waiting for the broker would only stall reads.
    waitForConnection: config.buffer === undefined,
    onConnected: (connection) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis
        status?.recordBrokerConnection(at, connection)
        acknowledgesSince = connection.maximumQoS === 0 ? undefined : yield* monotonicMillis
        if (config.buffer === undefined) events.brokerConnected(undefined)
        else {
          const buffered = yield* bufferedRows
          sinceReconnect = { buffered, ...(yield* bufferCounts) }
          events.brokerConnected(buffered)
        }
        yield* Deferred.succeed(start.brokerConnected, undefined)
      }),
    onDisconnected: (failure) =>
      Effect.map(Clock.currentTimeMillis, (at) => {
        acknowledgesSince = undefined
        status?.recordBrokerFailure(at, failure.error)
        events.brokerDisconnected(failure.error, failure.lost)
        start.brokerError = failure.error
      }),
    onRoundTrip: (milliseconds) => Effect.sync(() => status?.recordRoundTrip(milliseconds)),
    ...(options.network === undefined ? {} : { network: options.network }),
    subscriptions: [...commandSubscriptions, ...staleMeta.subscriptions, otherGateways.subscription],
    // `$meta`, health and command (`.../$set`) topics end differently, so each message has one taker; health has two:
    // another gateway's under this prefix, and this gateway's own under a former one, left to clear.
    onMessage: (message) =>
      message.topic.endsWith("/$meta")
        ? staleMeta.onMessage(message)
        : message.topic.endsWith("/health")
          ? Effect.andThen(staleMeta.onMessage(message), otherGateways.onMessage(message))
          : routing === undefined
            ? Effect.void
            : routing.onMessage(message)
  })
  // At the gateway's own start, a password that is not set yet does not stop it: the status page is where a person
  // sets it, so the gateway runs without a broker connection and says why, as for a broker that is away. A config
  // from the page (`requireBuffer`) still has to connect.
  const broker = start.requireBuffer
    ? connected
    : Layer.unwrap(
        readBrokerPassword(config.mqtt).pipe(
          Effect.as(connected),
          Effect.catchTag("MqttSettingsError", (error) =>
            Effect.gen(function* () {
              const message = `${error.message} Or type it in on the status page: Settings, Broker.`
              const at = yield* Clock.currentTimeMillis
              status?.recordBrokerFailure(at, message)
              events.brokerDisconnected(message, false)
              start.brokerError = message
              yield* Effect.logError("no broker connection: the broker password is not set").pipe(
                Effect.annotateLogs({ error: error.message })
              )
              return Layer.succeed(
                Publisher,
                Publisher.of({
                  publish: (topic) => Effect.fail(new PublishError({ topic, reason: "unavailable", message }))
                })
              )
            })
          )
        )
      )
  // What reached the broker, per topic, for the messages view: straight or from the buffer, the broker's own answer.
  const mqtt =
    status === undefined
      ? broker
      : Layer.effect(
          Publisher,
          Effect.gen(function* () {
            const inner = yield* Publisher
            return Publisher.of({
              publish: (topic, payload, publishOptions) =>
                Effect.tap(inner.publish(topic, payload, publishOptions), () =>
                  Effect.map(monotonicMillis, (now) => {
                    status.recordDelivered(topic)
                    const readyAt = publishOptions?.readyAt
                    if (readyAt === undefined || acknowledgesSince === undefined || readyAt < acknowledgesSince) return
                    status.recordValueDelay(now - readyAt)
                  })
                )
            })
          })
        ).pipe(Layer.provide(broker))
  const buffer =
    config.buffer === undefined
      ? undefined
      : { ...config.buffer, path: outboxPath(config.mqtt.url, config.buffer.path) }
  const publisher =
    buffer === undefined
      ? mqtt
      : BufferedPublisher(buffer, {
          ...options.buffer,
          // A config applied from the page must open its buffer; at start the gateway runs unbuffered instead.
          requireOpen: start.requireBuffer,
          onDrained: Effect.gen(function* () {
            const { delivered, written } = yield* bufferCounts
            const baseline = sinceReconnect
            events.bufferDrained(
              baseline === undefined
                ? undefined
                : {
                    delivered: delivered - baseline.delivered,
                    buffered: baseline.buffered,
                    queued: written - baseline.written
                  }
            )
            // Should it fill and drain again on this connection, the next event counts from here.
            sinceReconnect = { buffered: 0, delivered, written }
          })
        }).pipe(Layer.provide(mqtt))
  const onAccepted = options.onAccepted
  if (onAccepted === undefined && status === undefined) return publisher
  return Layer.effect(
    Publisher,
    Effect.gen(function* () {
      const inner = yield* Publisher
      return Publisher.of({
        publish: (topic, payload, publishOptions) =>
          // The status page sees every value read, delivered or not: it matters most while the broker is down.
          Effect.flatMap(Clock.currentTimeMillis, (at) =>
            Effect.sync(() => status?.recordPublish(topic, payload, { retained: publishOptions?.retain === true, at }))
          ).pipe(
            Effect.andThen(inner.publish(topic, payload, publishOptions)),
            // Failed with nothing keeping it: the buffer stores values it can, and returns success for them. A
            // retained message missed while the broker is away is no loss: the latest goes out again on reconnect.
            Effect.tapError((error) =>
              Effect.sync(() =>
                status?.recordUnsent(
                  topic,
                  publishOptions?.retain === true && error.reason === "unavailable" ? "notSent" : "lost"
                )
              )
            ),
            Effect.tap(() => Effect.sync(() => onAccepted?.(topic, payload, publishOptions)))
          )
      })
    })
  ).pipe(Layer.provide(publisher))
}

/** What a start is told, and tells back: whether its buffer must open, and its first broker connect or last error. */
interface StartWatch {
  readonly requireBuffer: boolean
  readonly brokerConnected: Deferred.Deferred<void>
  brokerError: string | undefined
}

/**
 * How long a config applied from the page has to reach its broker when the broker settings changed; well inside
 * the status server's 30 s request deadline, since the page waits for the answer.
 */
const BROKER_START_TIMEOUT = "10 seconds"

/** How long a config applied from the page has to open its BACnet/IP port when that changed. */
const BACNET_START_TIMEOUT = "5 seconds"

/** Whether a config reads a BACnet device, and so opens the gateway's BACnet/IP port. */
const usesBacnet = (config: GatewayConfig) => config.devices.some((device) => device.protocol === "bacnet-ip")

/** A config that did not start; `message` says why. */
class StartFailed extends Schema.TaggedError<StartFailed>()("StartFailed", { message: Schema.String }) {}

/** What outlives a config: the events, the history, the host monitor and the status page's server. */
interface Shared {
  readonly options: GatewayOptions
  readonly events: GatewayEventsShape
  readonly audit: AuditLog
  readonly startedAt: number
  readonly host: HostMonitor | undefined
  readonly history: History | undefined
  /** The alarm points' states and events, kept across configs applied from the page. */
  readonly alarms: AlarmTracker
  /** The energy counters' plausibility (Counters.ts), kept across configs applied from the page. */
  readonly counters: CounterTracker
  /** Whether the status page is served, so that each config keeps a status state for it. */
  readonly serving: boolean
  /** The certificate the status page is served with, read when the gateway started; none when it cannot be used. */
  readonly pageCertificate: ReadonlyArray<CertificatesRead>
  /** What the log said of each certificate, kept across configs applied from the page. */
  readonly certificatesSaid: CertificatesSaid
  /** The gateway's scope: each config runs in a scope of its own inside it. */
  readonly scope: Scope.Scope
  /** Failed by a config's devices fiber when it fails or dies: the gateway stops, as it did before reloads. */
  readonly fatal: Deferred.Deferred<never, DevicesError>
  /** When the latest config started (Unix ms), for the status page: set by each start. */
  configSince: number
  /** The topic prefix of the config started last, so the next one clears what it left behind (StaleMeta.ts). */
  lastPrefix: string | undefined
}

/** What the devices of a config can fail with (reading telemetry settings from the environment). */
type DevicesError = Effect.Error<ReturnType<typeof runDevices>>

/** A config, running: its devices, health reporter, MQTT and buffer, all closed with `scope`. */
interface Running {
  readonly config: GatewayConfig
  readonly scope: Scope.Closeable
  readonly status: StatusState | undefined
  /** Its command routing, for the status page's test write; none while no point takes commands. */
  readonly routing: CommandRouting | undefined
  /**
   * Ends once the config has done all that one applied from the page must do to count as started: its outbox opened,
   * the broker took the connection, and its BACnet/IP port opened. Never while one of them does not.
   */
  readonly proven: Effect.Effect<void>
}

/**
 * How large the outbox file may get: 512 bytes for each row it may hold, about twice what a value takes, and never less
 * than 16 MiB. A device with long texts would otherwise fill the disk long before `buffer.maxRows` is reached.
 */
const bufferBytes = (maxRows: number) => Math.max(16_777_216, maxRows * 512)

/**
 * Open the outbox at `path` now, and hand it to the buffer when the buffer asks for its first database; later asks
 * (a reopen after the file went bad) open afresh. Closed with `scope` if the buffer never took it.
 */
const openBufferFirst = Effect.fnUntraced(function* (
  path: string,
  bufferOptions: BufferedPublisherOptions & { readonly openDatabase: typeof openDatabase },
  scope: Scope.Scope
) {
  const open = bufferOptions.openDatabase
  let waiting: OutboxDatabase | undefined = yield* open(path)
  yield* Scope.addFinalizer(
    scope,
    Effect.suspend(() => (waiting === undefined ? Effect.void : waiting.close))
  )
  return {
    ...bufferOptions,
    openDatabase: (requested: string) => {
      const database = waiting
      waiting = undefined
      return database === undefined || requested !== path ? open(requested) : Effect.succeed(database)
    }
  } satisfies BufferedPublisherOptions
})

/**
 * Start `config`: health, commands, MQTT and the buffer, then every device. Its resources live in a scope of their
 * own, closed to stop it: the devices first (the BACnet/IP socket closes before the broker connection does), then
 * the buffer, written to disk and closed, then MQTT with a clean goodbye.
 */
const startConfig = Effect.fn("Gateway.startConfig")(function* (
  config: GatewayConfig,
  shared: Shared,
  watch: {
    readonly requireBuffer: boolean
    readonly awaitBroker: boolean
    /** Fail the start when the BACnet/IP port does not open at once (a config with BACnet devices only). */
    readonly awaitBacnet: boolean
  }
) {
  const { events, options, startedAt } = shared
  const registry = makeHealthRegistry(config.devices.map((device) => device.id))
  // The registry lives as long as this config runs, so the listener needs no removal.
  registry.onChange(events.deviceChanged)
  // A device that fails hides its alarm points' state until it answers again.
  registry.onChange(shared.alarms.deviceChanged)
  const latestHost = () => shared.host?.latest()
  const health: GatewayHealth = {
    topic: healthTopic(topicPrefixOf(config), config.id),
    registry,
    online: Effect.map(Clock.currentTimeMillis, (now) => {
      const snapshot = latestHost()
      return onlinePayload(
        registry,
        topicPrefixOf(config),
        startedAt,
        now,
        snapshot === undefined ? undefined : hostHealth(snapshot)
      )
    })
  }
  // Each start a later time than the one before, even within a millisecond: the page keys what it keeps on it.
  const configSince = Math.max(yield* Clock.currentTimeMillis, shared.configSince + 1)
  shared.configSince = configSince
  const clock = yield* Clock.clockWith(Effect.succeed)
  // The page's server read its own once and keeps it: a file replaced since is not in use, whatever this config reads.
  const certificates = [
    ...(yield* readCertificates(config)).filter(({ use }) => use !== STATUS_PAGE_USE),
    ...shared.pageCertificate
  ]
  const status = shared.serving
    ? makeStatusState(
        config,
        registry,
        startedAt,
        { latest: latestHost, version: options.version ?? "unknown" },
        configSince,
        shared.alarms,
        () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n),
        yield* DebugMode,
        (now) => certificatesAt(certificates, now)
      )
    : undefined
  const drivers = makeDriverRegistry()
  const guard = makeCommandGuard({
    site: config.site,
    building: config.building,
    ...(config.topicPrefix === undefined ? {} : { topicPrefix: config.topicPrefix }),
    devices: config.devices,
    drivers,
    onOutcome: (target, outcome, command) => {
      status?.recordCommand(clock.currentTimeMillisUnsafe(), target, outcome)
      shared.audit.record(commandEntry(target, outcome, command))
    }
  })
  const writable = config.devices.some((device) => device.points.some((point) => point.writable))
  const commands: Commands = {
    drivers,
    routing: writable ? yield* makeCommandRouting(config, guard.handle) : undefined
  }
  // What the config before this one left retained under its prefix goes, when this one moved it.
  const formerPrefixes = shared.lastPrefix === undefined ? [] : [shared.lastPrefix]
  shared.lastPrefix = topicPrefixOf(config)
  const staleMeta = yield* makeStaleMetaCleaner({ ...config, formerPrefixes })
  const otherGateways = makeOtherGatewaysCheck(config, startedAt, (overlap) =>
    events.gatewayConflict(overlap.gateway, overlap.devices, overlap.sameId)
  )
  // The broker connection's metrics carry site and building too, and so do the alarms'.
  const attributes = withMetricAttributes({ site: config.site, building: config.building })
  yield* shared.alarms.configure(config).pipe(attributes)
  yield* shared.counters.configure(config).pipe(attributes)
  // Every read goes to the history, the status page, the alarms and the counters, whichever are on.
  const sinks = [
    shared.history?.sink,
    status?.reads,
    shared.alarms.hasPoints() ? shared.alarms.sink : undefined,
    shared.counters.hasPoints() ? shared.counters.sink : undefined
  ].filter((sink) => sink !== undefined)
  const reads: HistorySink | undefined =
    sinks.length === 0
      ? undefined
      : { record: (device, point, value, ts) => sinks.forEach((sink) => sink.record(device, point, value, ts)) }
  const start: StartWatch = {
    requireBuffer: watch.requireBuffer,
    brokerConnected: yield* Deferred.make<void>(),
    brokerError: undefined
  }
  const scope = yield* Scope.fork(shared.scope)
  const maxRows = config.buffer?.maxRows ?? 0
  const bufferFile = config.buffer === undefined ? undefined : outboxPath(config.mqtt.url, config.buffer.path)
  if (config.buffer !== undefined && bufferFile !== config.buffer.path) {
    const fs = yield* FileSystem.FileSystem
    if (yield* fs.exists(config.buffer.path).pipe(Effect.orElseSucceed(() => false))) {
      yield* Effect.logInfo(
        "the broker is a public test broker: any values still waiting for your own broker stay in its outbox until the config names it again"
      ).pipe(Effect.annotateLogs({ path: config.buffer.path }))
    }
  }
  const bufferOpened = yield* Deferred.make<void>()
  const openOwn =
    options.buffer?.openDatabase ?? ((path: string) => openDatabase(path, { maxBytes: bufferBytes(maxRows) }))
  const ownBuffer = {
    ...options.buffer,
    openDatabase: (path: string) => Effect.tap(openOwn(path), () => Deferred.succeed(bufferOpened, undefined))
  }
  // A config from the page opens its outbox before it dials the broker: one whose file cannot open never connects,
  // so it leaves no will message (a retained "offline") behind under a site that never ran.
  const buffer =
    watch.requireBuffer && bufferFile !== undefined
      ? yield* openBufferFirst(bufferFile, ownBuffer, scope).pipe(
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
        )
      : ownBuffer
  const northboundServices = yield* Layer.buildWithScope(
    Layer.fresh(
      northbound(
        config,
        health,
        { ...options, buffer },
        commands.routing,
        status,
        staleMeta,
        otherGateways,
        events,
        start
      )
    ),
    scope
  ).pipe(
    attributes,
    Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
  )
  const bacnetOpened = yield* Deferred.make<void, string>()
  yield* runDevices(config, health, options.network, commands, reads, staleMeta, bacnetOpened).pipe(
    Effect.scoped,
    Effect.provideContext(northboundServices),
    attributes,
    // Stopped for a new config, it is interrupted; anything else ends the gateway, as a defect always did.
    Effect.onExit((exit) =>
      Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
        ? Deferred.failCause(shared.fatal, exit.cause)
        : Effect.void
    ),
    Effect.forkIn(scope)
  )
  if (certificates.length > 0) {
    yield* keepRunning("certificate check", watchCertificates(certificates, shared.certificatesSaid)).pipe(
      attributes,
      Effect.forkIn(scope)
    )
  }
  if (watch.awaitBroker) {
    const connected = yield* Deferred.await(start.brokerConnected).pipe(Effect.timeoutOption(BROKER_START_TIMEOUT))
    if (Option.isNone(connected)) {
      yield* Scope.close(scope, Exit.void)
      return yield* new StartFailed({
        message: `the broker at ${config.mqtt.url} did not accept the connection within ${BROKER_START_TIMEOUT}${
          start.brokerError === undefined ? "" : `: ${start.brokerError}`
        }`
      })
    }
  }
  if (watch.awaitBacnet && usesBacnet(config)) {
    // A port another program holds fails the bind at once; the deadline only covers a socket that never answers.
    const failure = yield* Deferred.await(bacnetOpened).pipe(
      Effect.match({ onSuccess: (): string | undefined => undefined, onFailure: (message) => message }),
      Effect.timeoutOption(BACNET_START_TIMEOUT),
      Effect.map(
        Option.getOrElse(() => `the BACnet/IP port ${config.bacnet.port} did not open within ${BACNET_START_TIMEOUT}`)
      )
    )
    if (failure !== undefined) {
      yield* Scope.close(scope, Exit.void)
      return yield* new StartFailed({ message: failure })
    }
  }
  const proven = Effect.gen(function* () {
    if (config.buffer !== undefined) yield* Deferred.await(bufferOpened)
    yield* Deferred.await(start.brokerConnected)
    if (usesBacnet(config)) yield* Deferred.await(bacnetOpened).pipe(Effect.catch(() => Effect.never))
  })
  return { config, scope, status, routing: commands.routing, proven } satisfies Running
})

/**
 * Start a config from the page, or say in a line why it did not: a typed failure (the buffer's file, the broker) or
 * a defect, since either way the previous config has to run again.
 */
const tryStart = (config: GatewayConfig, shared: Shared, watch: Parameters<typeof startConfig>[2]) =>
  startConfig(config, shared, watch).pipe(
    Effect.mapError((error) => error.message),
    Effect.catchDefect((defect) => Effect.fail(defect instanceof Error ? defect.message : String(defect))),
    Effect.result
  )

/** A config to apply, from the page, and where its outcome goes. */
interface ApplyRequest {
  readonly config: GatewayConfig
  /** A broker password set with it: applied even when the config is the same, and taken back when it does not start. */
  readonly secret: HeldSecret | undefined
  /** Who saved it, for the audit log. */
  readonly source: AuditSource
  readonly done: Deferred.Deferred<ConfigChange, ConfigApplyFailed>
}

/**
 * Run the gateway for `config` until interrupted; its sockets and the outbox close with it. With
 * `options.configFile`, the status page can edit that file, and a saved config is applied without a restart.
 */
export const runGateway = Effect.fn("Gateway")(
  function* (config: GatewayConfig, options: GatewayOptions = {}) {
    const startedAt = yield* Clock.currentTimeMillis
    const events = yield* GatewayEvents
    const runFile = runFilePath(config, yield* Path.Path)
    const previousRun = runFile === undefined ? Option.none() : yield* trackRun(runFile, startedAt)
    const deploy =
      options.deployFile === undefined || options.version === undefined
        ? Option.none()
        : yield* readDeployRecord(
            options.deployFile,
            options.version,
            startedAt,
            Option.getOrUndefined(previousRun)?.started
          )
    events.started(
      options.version ?? "unknown",
      config.devices.length,
      Option.getOrUndefined(previousRun),
      Option.getOrUndefined(deploy)
    )
    const audit =
      options.audit === undefined
        ? noAuditLog("this gateway runs without a config file")
        : options.audit.off
          ? yield* recordAuditOff(options.audit.file).pipe(
              Effect.as(noAuditLog(`it is turned off (${AUDIT_VARIABLE}=off in ot-gateway.env)`))
            )
          : yield* openAuditLog(options.audit.file)
    yield* recordStart(audit, config, {
      version: options.version ?? "unknown",
      previousRun: Option.getOrUndefined(previousRun),
      deploy: Option.getOrUndefined(deploy),
      recovered: options.recovered,
      savedVia: options.configFile === undefined ? "file" : yield* savedVia(options.configFile.path)
    })
    yield* Effect.addFinalizer((exit) =>
      Effect.sync(() =>
        audit.record({
          category: "system",
          type: "gateway-stopped",
          result: Exit.hasInterrupts(exit) ? "ok" : "failed",
          source: { via: "gateway" }
        })
      )
    )
    if (options.recovered !== undefined) {
      events.configApplyFailed(options.recovered)
      yield* Effect.logWarning(options.recovered)
    }
    const logs = yield* GatewayLogs
    logs.addSecrets(yield* knownSecrets(config))
    // Where telemetry goes, and each export that starts failing or works again, in the gateway's own log.
    yield* reportTelemetry
    /** The running config's buffer file, set once the config runs (below); the start config's until then. */
    let bufferPath = (): string | undefined => config.buffer?.path
    const host =
      options.host === undefined
        ? undefined
        : yield* makeHostMonitor(options.host, {
            version: options.version ?? "unknown",
            // The config running now: one applied from the status page may have turned the buffer on or moved it.
            bufferPath: () => bufferPath()
          })
    // Open before the devices start, so their first reads are kept; closed after they stop, writing what waits.
    const history = config.history === undefined ? undefined : yield* openHistory(config.history)
    const shared: Shared = {
      options,
      events,
      audit,
      startedAt,
      host,
      history,
      alarms: makeAlarmTracker(yield* Clock.clockWith(Effect.succeed), events.alarm),
      counters: makeCounterTracker(yield* Clock.clockWith(Effect.succeed), events.value),
      serving: config.status !== undefined,
      pageCertificate:
        config.status?.tls === undefined || Exit.isFailure(yield* Effect.exit(loadStatusTls(config.status.tls)))
          ? []
          : (yield* readCertificates(config)).filter(({ use }) => use === STATUS_PAGE_USE),
      certificatesSaid: new Map(),
      scope: yield* Effect.scope,
      fatal: yield* Deferred.make<never, DevicesError>(),
      configSince: startedAt - 1,
      lastPrefix: undefined
    }
    let running: Running = yield* startConfig(config, shared, {
      requireBuffer: false,
      awaitBroker: false,
      awaitBacnet: false
    })
    const status = running.status === undefined ? undefined : switchableStatus(running.status)
    bufferPath = () => running.config.buffer?.path
    if (host !== undefined) yield* keepRunning("host monitor", host.run).pipe(Effect.forkScoped)

    // tla:config-save begin (test/tla/config-save/ConfigSave.tla: StartApply, Applied, ApplyFailed, PreviousFails)
    // Configs saved from the page, applied here, one at a time, in the gateway's own fiber and scope.
    const requests = yield* Queue.bounded<ApplyRequest>(1)
    const apply = Effect.fn("Gateway.applyConfig")(function* (
      next: GatewayConfig,
      secret: HeldSecret | undefined,
      source: AuditSource
    ) {
      const previous = running
      const described = describeConfigChange(previous.config, next)
      const change = secret === undefined ? described : withPasswordChange(described)
      yield* Effect.annotateCurrentSpan({ changes: change.summary })
      if (change.changes.length === 0) return change
      // A new broker password is a secret from now on, before anything can log it.
      logs.addSecrets(yield* knownSecrets(next))
      yield* Scope.close(previous.scope, Exit.void)
      // A changed broker must answer before the config counts as applied; an unchanged one may be away for now.
      const awaitBroker = secret !== undefined || JSON.stringify(previous.config.mqtt) !== JSON.stringify(next.mqtt)
      // A BACnet/IP port that changed, or opens for the first BACnet device, must open: another program may hold it.
      const awaitBacnet =
        JSON.stringify(previous.config.bacnet) !== JSON.stringify(next.bacnet) || !usesBacnet(previous.config)
      const started = yield* tryStart(next, shared, { requireBuffer: true, awaitBroker, awaitBacnet })
      if (Result.isSuccess(started)) {
        running = started.success
        if (running.status !== undefined) status?.switchTo(running.status)
        events.configApplied(change.summary)
        audit.record({ category: "config", type: "config-changed", result: "ok", source, detail: change.summary })
        yield* audit.keepConfig(configText(next))
        yield* Metric.update(Metric.withAttributes(configApplies, { outcome: "applied" }), 1).pipe(
          withMetricAttributes({ site: next.site, building: next.building })
        )
        yield* Effect.logInfo("config applied from the status page").pipe(
          Effect.annotateLogs({ changes: change.summary })
        )
        return change
      }
      const reason = started.failure
      events.configApplyFailed(reason)
      audit.record({
        category: "config",
        type: "config-changed",
        result: "failed",
        source,
        detail: `did not start, so the previous config was put back: ${change.summary}`
      })
      yield* Metric.update(Metric.withAttributes(configApplies, { outcome: "rolled-back" }), 1).pipe(
        withMetricAttributes({ site: previous.config.site, building: previous.config.building })
      )
      yield* Effect.logError("config from the status page did not start, running the previous one again").pipe(
        Effect.annotateLogs({ error: reason, changes: change.summary })
      )
      // The previous config must dial with the previous password, so it goes back before that config starts.
      if (secret !== undefined) yield* secret.restore
      const restored = yield* tryStart(previous.config, shared, {
        requireBuffer: false,
        awaitBroker: false,
        awaitBacnet: false
      })
      if (Result.isFailure(restored)) {
        // It ran a moment ago; if it cannot start again, the process ends and its supervisor starts it afresh.
        yield* Deferred.die(shared.fatal, new Error(`the previous config did not start again: ${restored.failure}`))
        return yield* new ConfigApplyFailed({ message: `${reason}; the previous config did not start again either` })
      }
      running = restored.success
      if (running.status !== undefined) status?.switchTo(running.status)
      return yield* new ConfigApplyFailed({ message: `${reason}. The previous config runs again.` })
    })
    const applyLoop = Effect.forever(
      Effect.flatMap(Queue.take(requests), (request) =>
        Effect.flatMap(Effect.exit(apply(request.config, request.secret, request.source)), (exit) =>
          Deferred.done(request.done, exit)
        )
      )
    )
    // tla:config-save end
    if (options.configFile !== undefined && options.audit?.off === false) {
      yield* keepRunning(
        "config file watch",
        watchConfigFile(options.configFile, () => running.config, audit)
      ).pipe(Effect.forkScoped)
    }

    if (config.status !== undefined && status !== undefined) {
      const editor =
        options.configFile === undefined
          ? undefined
          : yield* makeConfigEditor({
              file: options.configFile,
              bindAddress: config.status.bindAddress,
              running: () => running.config,
              secrets: yield* PageSecrets,
              apply: (next, secret) =>
                Effect.gen(function* () {
                  const done = yield* Deferred.make<ConfigChange, ConfigApplyFailed>()
                  yield* Effect.sync(() => options.onApply?.(next))
                  yield* Queue.offer(requests, { config: next, done, secret, source: yield* RequestSource })
                  return yield* Deferred.await(done)
                })
            })
      // tla:config-save begin (test/tla/config-save/ConfigSave.tla: StartBak, for a start that could not do it)
      // Not before it is proven: this start asks less of a config than an apply does.
      if (editor !== undefined) {
        yield* running.proven.pipe(Effect.andThen(editor.forgetCutOffSave), Effect.forkScoped)
      }
      // tla:config-save end
      const setup =
        editor === undefined || options.configFile === undefined
          ? undefined
          : yield* makeSetupTools({
              editor,
              configPath: options.configFile.path,
              running: () => running.config,
              routing: () => running.routing,
              ...(options.network === undefined ? {} : { network: options.network })
            })
      // Without a config file (the demo) the page shows simulated values only, and stays open on any address.
      const page: PageAccess =
        options.configFile === undefined
          ? { _tag: "open" }
          : pageAccess(
              config.status.bindAddress,
              yield* Effect.orElseSucceed(pagePassword, () => Option.none<Redacted.Redacted>()),
              yield* Effect.orElseSucceed(editToken, () => Option.none<Redacted.Redacted>())
            )
      if (page._tag === "closed" && !isLoopbackAddress(config.status.bindAddress)) {
        yield* Effect.logWarning("the status page is closed to other machines until it has a password").pipe(
          Effect.annotateLogs({ bindAddress: config.status.bindAddress, fix: page.message })
        )
      }
      const token = yield* Effect.orElseSucceed(editToken, () => Option.none<Redacted.Redacted>())
      if (Option.isSome(token) && Redacted.value(token.value).length < MIN_EDIT_TOKEN_LENGTH) {
        yield* Effect.logWarning(
          `${EDIT_TOKEN_VARIABLE} is shorter than ${MIN_EDIT_TOKEN_LENGTH} characters: the status page does not edit or sign in with it`
        ).pipe(Effect.annotateLogs({ fix: "ot-gateway secret set edit-token --generate, then restart the gateway" }))
      }
      if (page._tag !== "open") {
        const set = yield* Effect.orElseSucceed(pagePasswordAsSet, () => Option.none<Redacted.Redacted>())
        if (Option.isSome(set) && !isUsablePassword(set.value)) {
          yield* Effect.logWarning(
            `${PAGE_PASSWORD_VARIABLE} is shorter than ${MIN_PAGE_PASSWORD_LENGTH} characters and is not used as the status page's password`
          )
        }
      }
      const { webRoot: namedRoot, ...settings } = config.status
      const webRoot = yield* servedWebRoot(namedRoot, options.configFile?.path)
      yield* serveStatus(
        { ...settings, ...(webRoot === undefined ? {} : { webRoot }) },
        status.state,
        historyHandler(() => running.config, history),
        editor,
        setup,
        page,
        audit
      ).pipe(Effect.forkScoped)
    }
    if (options.watch !== undefined) {
      yield* options.watch({ events, status: status?.state }).pipe(Effect.forkScoped)
    }
    yield* debugModeEnds.pipe(Effect.forkScoped)
    // A stop (SIGTERM from Docker, Ctrl-C) interrupts the gateway: say so, so a clean stop is told from a crash.
    yield* Effect.addFinalizer((exit) =>
      Exit.hasInterrupts(exit)
        ? Effect.log("OT Gateway stopping: closing the connections, the outbox and the history")
        : Effect.void
    )
    return yield* Effect.raceFirst(Deferred.await(shared.fatal), applyLoop)
  },
  Effect.scoped,
  // The broker password the page sets is read like the environment's, and the folder's env file wins at start.
  (effect, config: GatewayConfig, options?: GatewayOptions) =>
    withPageSecrets({ configPath: options?.configFile?.path, passwordVariable: config.mqtt.passwordEnv })(effect),
  // Every fiber the gateway starts logs into the ring too, next to stdout (`ot-gateway logs`, `/api/logs`).
  Effect.provide(Layer.mergeAll(gatewayEventsLayer(), gatewayLogsLayer()))
)
