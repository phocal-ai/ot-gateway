/**
 * The local status page: `GET /api/status` (the `OtGatewayApi` contract from
 * `@ot-gateway/api`) and the built web app (`apps/web/out`), served by the
 * gateway itself on `status.bindAddress:status.port`. Commands reach devices
 * only through the command guard, from MQTT or the page's test write
 * (PageWrite.ts); the page can change the config file (ConfigEditor.ts), and
 * every request that is not a GET passes the edit guard.
 */
import { messagesOf, type PageRequest, type TopicRow } from "./MessagesPage.ts"
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import {
  type AlarmStatus,
  type BrokerConnection,
  type CommandStatus,
  ConfigUnreadable,
  type ConfigView,
  EDIT_HEADER,
  EDIT_HEADER_VALUE,
  type DebugStatus,
  type DeviceStatus,
  EditingDisabled,
  type EditStatus,
  type GatewayStatus,
  HistoryQueryInvalid,
  HistoryUnavailable,
  type AuditSource,
  LOGIN_PATH,
  LoginRequest,
  LOGOUT_PATH,
  MAX_IMPORT_BYTES,
  MAX_VALUES_PER_REQUEST,
  MESSAGE_WINDOW_MINUTES,
  type Messages,
  type MessageStatus,
  type TopicMessages,
  OtGatewayApi,
  type PointCatalog,
  type PointReadings,
  SESSION_PATH,
  type SessionAnswer,
  type SessionRefusal,
  ValuesQueryInvalid,
  type CertificateStatus
} from "@ot-gateway/api"
import type { History } from "@ot-gateway/history"
import { isIP } from "node:net"
import * as os from "node:os"
import type { ConfigEditor } from "./ConfigEditor.ts"
import type { SetupTools } from "./SetupTools.ts"
import { configView } from "./ConfigView.ts"
import { webAssets } from "./WebAssets.ts"
import { plainHostOf } from "./GatewayTarget.ts"
import { isLoopbackAddress, isReadOnlyMethod, isSameOrigin, TOKEN_REFUSAL, writeRefusal } from "./EditGuard.ts"
import {
  bearerOf,
  isLocalRequest,
  issueSession,
  isLoopbackPeer,
  isValidSession,
  type Attempt,
  type LoginThrottle,
  type EditThrottle,
  makeEditThrottle,
  makeLoginThrottle,
  type PageAccess,
  readRefusal,
  type ReadRequest,
  SESSION_COOKIE,
  SESSION_MS,
  sessionState
} from "./PageLogin.ts"
import { type AuditLog, noAuditLog, RequestSource } from "./Audit.ts"
import { GatewayEvents } from "./Events.ts"
import { GatewayLogs, makeGatewayLogs } from "./LogRing.ts"
import type { HostSnapshot } from "./Host.ts"
import { makeDurationWindow } from "./DurationWindow.ts"
import { makeMessageHistory } from "./MessageHistory.ts"
import { makeMessageMinutes } from "./MessageWindow.ts"
import { pointCatalog } from "./PointCatalog.ts"
import { pointsListFormat } from "./PointsSchema.ts"
import {
  readCertificateFile,
  bufferDisabled,
  bufferDrained,
  bufferDropped,
  bufferDropReasons,
  bufferFailures,
  bufferRows,
  bufferWritten,
  type CommandOutcome,
  type DebugModeShape,
  deviceReadIntervalMs,
  type GatewayConfig,
  type HealthRegistry,
  healthTopic,
  type HistorySink,
  monotonicMillis,
  mqttConnected,
  mqttConnects,
  outboxPath,
  pageLogins,
  peerText,
  publishFailures,
  type StatusSettings,
  type StatusTls,
  topicPrefixOf,
  valuesPublished
} from "@ot-gateway/core"
import { ByteSize, Clock, Duration, Effect, FileSystem, Layer, Metric, Option, Schema } from "effect"
import { HttpIncomingMessage, HttpMiddleware, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { createServer, ServerResponse } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { createSecureContext } from "node:tls"
import { fileURLToPath } from "node:url"

/** Commands kept for the page, newest first. */
const RECENT_COMMANDS = 50

/**
 * Topics whose latest message is kept for the page, and how much of each payload: bounded memory on a Pi. 20,000 is a
 * site of 10,000 points (a value and a `$meta` each), some 3 MB of value and `$meta` messages; the page asks for the
 * rows it shows (`MessagesPage.ts`), so the count costs no poll. The gateway's own health topic is kept past it.
 */
const MAX_TOPICS = 20_000
/** The most topics counted as not kept, by name so each counts once: a few megabytes, and only on such a site. */
const MAX_DROPPED_TOPICS = 50_000
const MAX_PAYLOAD = 2_000

/** A kept topic as the API lists it, its payload cut to `MAX_PAYLOAD`. */
const messageStatus = (row: TopicRow): MessageStatus => ({
  topic: row.topic,
  payload: row.payload.slice(0, MAX_PAYLOAD),
  truncated: row.payload.length > MAX_PAYLOAD,
  retained: row.retained,
  at: row.at,
  count: row.count,
  delivered: row.delivered,
  notSent: row.notSent,
  lost: row.lost
})
/**
 * The longest topic kept. The gateway's own topics are four slug levels of at
 * most 64 characters plus a suffix such as `/$set/result`, well under this; a
 * longer one is not the gateway's and is not kept.
 */
const MAX_TOPIC_LENGTH = 512

/** Connections the server holds at once: a page polls with one; more is someone else's problem, not the gateway's memory. */
const MAX_CONNECTIONS = 32

/** The largest request body a write may send: an uploaded points list (MAX_IMPORT_BYTES) as JSON, escaped. */
const MAX_BODY = ByteSize.bytes(MAX_IMPORT_BYTES * 2 + 64 * 1024)

/** A value message as the pipeline publishes it; read back from what the gateway itself sent. */
const ValueMessage = Schema.fromJsonString(
  Schema.Struct({ value: Schema.Union([Schema.Number, Schema.Boolean, Schema.String]), ts: Schema.Number })
)
const decodeValue = Schema.decodeUnknownOption(ValueMessage)

/** The built web app, when the config does not name one: apps/web/out next to this app. */
export const defaultWebRoot = fileURLToPath(new URL("../../web/out", import.meta.url))

/** Where the gateway reads a device, for `DeviceStatus.host`: a Modbus host, a BACnet fixed address's host. */
const hostOf = (device: GatewayConfig["devices"][number]): { readonly host?: string } => {
  if (device.protocol === "modbus-tcp") return { host: device.host }
  if (device.protocol === "bacnet-ip" && device.address !== undefined) {
    const [host = ""] = device.address.split(":")
    return host === "" ? {} : { host }
  }
  return {}
}

/**
 * Whether the web app's build in `webRoot` is older than its sources in `<webRoot>/../src`: in a checkout, where
 * `otg run` serves whatever `apps/web/out` holds and only `pnpm gateway` rebuilds it. A package or image has no
 * sources next to the build, and any file error counts as "not stale", so this never stops the page.
 */
export const webBuildStale = (fs: FileSystem.FileSystem, webRoot: string) =>
  Effect.gen(function* () {
    const sources = `${webRoot}/../src`
    if (!(yield* fs.exists(sources))) return false
    const built = Option.getOrUndefined((yield* fs.stat(`${webRoot}/index.html`)).mtime)
    if (built === undefined) return false
    for (const file of yield* fs.readDirectory(sources, { recursive: true })) {
      const changed = Option.getOrUndefined((yield* fs.stat(`${sources}/${file}`)).mtime)
      if (changed !== undefined && changed.getTime() > built.getTime()) return true
    }
    return false
  }).pipe(Effect.orElseSucceed(() => false))

export interface StatusState {
  /**
   * Note a message the gateway is publishing: the latest per topic under the
   * topic prefix, for the messages view, and values
   * (`{prefix}/device/point`) for the devices. Called before the publish,
   * so the page shows what the devices read even while the broker is down.
   */
  readonly recordPublish: (
    topic: string,
    payload: string,
    message: { readonly retained: boolean; readonly at: number }
  ) => void
  /**
   * Note that a message on `topic` reached the broker (acknowledged, or written to the connection at QoS 0), from
   * the buffer or straight: the messages view's `delivered`. A map lookup and an increment, nothing per read more.
   */
  readonly recordDelivered: (topic: string) => void
  /**
   * Note that a message on `topic` was not sent and nothing kept it: `"notSent"` for a retained one while the broker
   * was away (the latest goes out again on reconnect), `"lost"` for any other. The messages view's `notSent`, `lost`.
   */
  readonly recordUnsent: (topic: string, outcome: "notSent" | "lost") => void
  /**
   * Every read, as the pipeline hands it to the history: the page shows a point's last read, which is never
   * older than what was published and is there before the first message of an aggregate or a change.
   */
  readonly reads: HistorySink
  /** Note a connect to the broker: when, and what the broker allowed. */
  readonly recordBrokerConnection: (at: number, connection: BrokerConnection) => void
  /** Note how long the broker took to answer a ping, in ms. */
  readonly recordRoundTrip: (milliseconds: number) => void
  /** Note how long a value took from ready to acknowledged by the broker, in ms: one that waited for no outage. */
  readonly recordValueDelay: (milliseconds: number) => void
  /** Note a lost connection or a failed dial: since when the broker is away (the first of an outage), and why. */
  readonly recordBrokerFailure: (at: number, error: string) => void
  readonly recordCommand: (
    at: number,
    command: { readonly device: string; readonly point: string },
    outcome: CommandOutcome
  ) => void
  /** The whole status; `"none"` leaves out every point (each device keeps its `pointCount`). */
  readonly snapshot: (points?: "all" | "none", alarms?: "all" | "recent" | "none") => Effect.Effect<GatewayStatus>
  /** The last reads of the points named by comma-separated `device/point` keys, configured ones only. */
  readonly values: (keys: string) => Effect.Effect<PointReadings, ValuesQueryInvalid>
  /** The latest message per topic since start: every topic, or the page `page` asks for (MessagesPage.ts). */
  readonly messages: (page?: PageRequest) => Effect.Effect<Messages>
  /** The messages per topic from Unix ms `since` (in whole minutes, the last hour at most), not since start. */
  readonly messagesWindow: (since: number, page?: PageRequest) => Effect.Effect<Messages>
  /** The last messages kept for one topic, newest first, from Unix ms `since` when given (MessageHistory.ts). */
  readonly topicMessages: (topic: string, since?: number) => Effect.Effect<TopicMessages>
  /** Every configured point with its topic, source and publish mode: built once, the config does not change. */
  readonly points: Effect.Effect<PointCatalog>
  /** The running config without its points, for the Settings tab: built once. */
  readonly config: Effect.Effect<ConfigView>
}

/**
 * The status's `alarms`: every alarm point (`all`), or only those that are active, flapping or were raised in the
 * last 15 minutes (`recent`, the status page's badge); none for `none`, or without alarm points (or recent ones).
 */
const alarmsField = (
  asked: "all" | "recent" | "none",
  points: ReadonlyArray<AlarmStatus> | undefined
): { readonly alarms?: ReadonlyArray<AlarmStatus> } => {
  if (asked === "none" || points === undefined) return {}
  const listed =
    asked === "all" ? points : points.filter((alarm) => alarm.active === true || alarm.flapping || alarm.raised > 0)
  return listed.length === 0 ? {} : { alarms: listed }
}

/**
 * The status's `debug`: when debug mode ends as wall time, taken from its monotonic end at each snapshot, so an NTP
 * step after the start moves it with the clock. Absent outside debug mode.
 */
export const certificatesField = (certificates: ReadonlyArray<CertificateStatus>) =>
  certificates.length === 0 ? {} : { certificates }

const debugField = (
  mode: DebugModeShape | undefined,
  now: number,
  monotonicNow: number
): { readonly debug?: DebugStatus } =>
  mode?.until === undefined
    ? {}
    : {
        debug: {
          until: Math.round(now + mode.until - monotonicNow),
          active: monotonicNow < mode.until,
          readOnly: mode.readOnly
        }
      }

/** Where the page's host section comes from: the host monitor's last sample, when there is a monitor. */
export interface StatusHost {
  readonly latest: () => HostSnapshot | undefined
  readonly version: string
}

export const makeStatusState = (
  config: GatewayConfig,
  health: HealthRegistry,
  since: number,
  host?: StatusHost,
  /** When this config started: `since`, or the moment a config saved on the page was applied. */
  configSince = since,
  /** The alarm points' states (Alarms.ts); without, the status has no `alarms`. */
  alarms?: { readonly snapshot: () => ReadonlyArray<AlarmStatus> },
  /** The monotonic clock in ms, for the messages per minute: the gateway's `Clock`, a test's `TestClock`. */
  monotonicMs: () => number = () => performance.now(),
  /** Debug mode as the gateway runs it (`DebugMode`); its `until` is on `monotonicMs`'s clock. */
  debugMode?: DebugModeShape,
  /** The certificates in use, as they stand at a time (Certificates.ts). */
  certificatesNow: (now: number) => ReadonlyArray<CertificateStatus> = () => []
): StatusState => {
  const prefix = `${topicPrefixOf(config)}/`
  /** The gateway's own health topic: kept past `MAX_TOPICS`, so a full site still shows that the gateway is up. */
  const ownHealth = healthTopic(topicPrefixOf(config), config.id)
  // The last payload per point, decoded only when someone asks for a snapshot: publishing stays cheap.
  const payloads = new Map<string, string>()
  // The last read per device/point: one entry per configured point, so bounded by the config.
  const reads = new Map<string, { readonly value: number | boolean | string; readonly ts: number }>()
  const latest = new Map<
    string,
    {
      readonly topic: string
      payload: string
      retained: boolean
      at: number
      count: number
      delivered: number
      notSent: number
      lost: number
    }
  >()
  const droppedTopics = new Set<string>()
  /** The kept topics in order, sorted again only when one comes or goes: a poll of 20,000 topics sorts nothing. */
  let sorted: ReadonlyArray<string> | undefined
  const sortedTopics = () => (sorted ??= [...latest.keys()].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
  /** Per kept topic, the messages of each of the last 60 minutes (MessageWindow.ts). */
  const perMinute = makeMessageMinutes(MESSAGE_WINDOW_MINUTES)
  /** Per kept topic, its last messages (MessageHistory.ts). */
  const history = makeMessageHistory()
  const commands: Array<CommandStatus> = []
  let broker: { readonly at: number; readonly connection: BrokerConnection } | undefined
  let brokerDown: { readonly since: number; readonly error: string } | undefined
  const roundTrips = makeDurationWindow()
  const valueDelays = makeDurationWindow()
  const catalog = pointCatalog(config)
  const settings = configView(config)
  const configured = new Set(catalog.points.map((point) => `${point.device}/${point.id}`))
  /** A point's last read: the read itself, or the value it last published (a pushed or aggregated one). */
  const lastRead = (key: string) => {
    const payload = payloads.get(key)
    return reads.get(key) ?? Option.getOrUndefined(payload === undefined ? Option.none() : decodeValue(payload))
  }
  const attributes = { site: config.site, building: config.building }
  return {
    recordPublish: (topic, payload, message) => {
      if (!topic.startsWith(prefix) || topic.length > MAX_TOPIC_LENGTH) return
      // The answer to a command on a point that does not exist: who sends it chooses the topic, so it is not listed.
      if (topic.endsWith("/$set/result") && !configured.has(topic.slice(prefix.length, -"/$set/result".length))) return
      // An empty retained message clears the topic at the broker (StaleMeta.ts): the page forgets it too.
      if (message.retained && payload === "") {
        if (latest.delete(topic)) sorted = undefined
        perMinute.remove(topic)
        history.remove(topic)
        return
      }
      const previous = latest.get(topic)
      if (previous !== undefined) {
        previous.payload = payload
        previous.retained = message.retained
        previous.at = message.at
        previous.count++
        perMinute.published(topic, monotonicMs())
        history.record(topic, payload, message.at, monotonicMs())
      } else if (latest.size < MAX_TOPICS || topic === ownHealth) {
        // Kept now (a cleared topic made room): no longer counted among those not kept.
        droppedTopics.delete(topic)
        sorted = undefined
        latest.set(topic, {
          topic,
          payload,
          retained: message.retained,
          at: message.at,
          count: 1,
          delivered: 0,
          notSent: 0,
          lost: 0
        })
        perMinute.published(topic, monotonicMs())
        history.record(topic, payload, message.at, monotonicMs())
      } else if (droppedTopics.size < MAX_DROPPED_TOPICS) droppedTopics.add(topic)
      const rest = topic.slice(prefix.length)
      const slash = rest.indexOf("/")
      if (slash <= 0 || rest.indexOf("/", slash + 1) !== -1) return
      payloads.set(rest, payload)
    },
    recordDelivered: (topic) => {
      const entry = latest.get(topic)
      if (entry === undefined) return
      entry.delivered++
      perMinute.delivered(topic, monotonicMs())
    },
    recordUnsent: (topic, outcome) => {
      const entry = latest.get(topic)
      if (entry === undefined) return
      entry[outcome]++
      perMinute[outcome](topic, monotonicMs())
    },
    reads: {
      record: (device, point, value, ts) => {
        reads.set(`${device}/${point}`, { value, ts })
      }
    },
    recordRoundTrip: (milliseconds) => roundTrips.record(milliseconds, monotonicMs()),
    recordValueDelay: (milliseconds) => valueDelays.record(milliseconds, monotonicMs()),
    recordBrokerFailure: (at, error) => {
      // Before the first connect the gateway has been without a broker since it started.
      brokerDown = { since: brokerDown?.since ?? (broker === undefined ? since : at), error }
    },
    recordBrokerConnection: (at, connection) => {
      broker = { at, connection }
      brokerDown = undefined
    },
    recordCommand: (at, command, outcome) => {
      commands.unshift({
        at,
        device: command.device,
        point: command.point,
        status: outcome.status,
        ...(outcome.status === "written" ? {} : { reason: outcome.reason })
      })
      if (commands.length > RECENT_COMMANDS) commands.length = RECENT_COMMANDS
    },
    snapshot: (points = "all", withAlarms = "all") =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const connected = (yield* Metric.value(Metric.withAttributes(mqttConnected, attributes))).value === 1
        const rows = (yield* Metric.value(Metric.withAttributes(bufferRows, attributes))).value
        const disabled = (yield* Metric.value(Metric.withAttributes(bufferDisabled, attributes))).value === 1
        // Counters summed over their other attributes (device, outcome, reason, ...): one pass over the registry.
        const total = counterTotals(yield* Metric.snapshot, attributes)
        const droppedBy = Object.fromEntries(
          bufferDropReasons.map((reason) => [reason, total(bufferDropped.id, { reason })])
        )
        const dropped = Object.values(droppedBy).reduce((sum, count) => sum + count, 0)
        const alarmPoints = points === "all" || withAlarms !== "none" ? alarms?.snapshot() : undefined
        // Only for the points asked for: a lookup per point, by device then point, without a key string each.
        const alarmOf = new Map<string, Map<string, AlarmStatus>>()
        if (points === "all") {
          for (const alarm of alarmPoints ?? []) {
            alarmOf.set(alarm.device, (alarmOf.get(alarm.device) ?? new Map()).set(alarm.point, alarm))
          }
        }
        const devices = config.devices.map((device): DeviceStatus => {
          const state = health.devices.get(device.id) ?? { status: "starting" as const }
          return {
            id: device.id,
            protocol: device.protocol,
            status: state.status,
            pollIntervalMs: deviceReadIntervalMs(device),
            ...(state.reason === undefined ? {} : { reason: state.reason }),
            ...(state.failingSince === undefined ? {} : { failingSince: state.failingSince }),
            ...(state.lastError === undefined ? {} : { lastError: state.lastError }),
            ...(state.failures === undefined ? {} : { failures: state.failures }),
            ...(state.lastSuccess === undefined ? {} : { lastSuccess: state.lastSuccess }),
            ...hostOf(device),
            pointCount: device.points.length,
            points:
              points === "none"
                ? []
                : device.points.map((point) => {
                    const last = lastRead(`${device.id}/${point.id}`)
                    const alarm = alarmOf.get(device.id)?.get(point.id)
                    return {
                      id: point.id,
                      name: point.name,
                      writable: point.writable,
                      ...(point.unit === undefined ? {} : { unit: point.unit }),
                      ...(last === undefined ? {} : { value: last.value, ts: last.ts }),
                      // The tracker's polarity: `alarmWhen`, or the semantics' (pointAlarmWhen in Alarms.ts).
                      ...(alarm === undefined ? {} : { alarmWhen: alarm.alarmWhen }),
                      ...(alarm?.active === undefined ? {} : { alarmActive: alarm.active })
                    }
                  })
          }
        })
        const sample = host?.latest()
        const roundTrip = roundTrips.recent(monotonicMs())
        const valueDelay = valueDelays.recent(monotonicMs())
        return {
          site: config.site,
          building: config.building,
          prefix: topicPrefixOf(config),
          id: config.id,
          since,
          now,
          configSince,
          broker: {
            url: config.mqtt.url,
            connected,
            ...(broker === undefined ? {} : { connectedAt: broker.at, connection: broker.connection }),
            ...(connected || brokerDown === undefined
              ? {}
              : { disconnectedSince: brokerDown.since, lastError: brokerDown.error }),
            connects: total(mqttConnects.id, { outcome: "ok" }),
            failedConnects:
              total(mqttConnects.id, { outcome: "failed" }) + total(mqttConnects.id, { outcome: "rejected" }),
            ...(roundTrip === undefined ? {} : { roundTrip }),
            ...(valueDelay === undefined ? {} : { valueDelay }),
            published: total(valuesPublished.id),
            publishFailures: total(publishFailures.id)
          },
          ...(config.buffer === undefined
            ? {}
            : {
                buffer: {
                  path: outboxPath(config.mqtt.url, config.buffer.path),
                  rows: Math.max(0, rows),
                  maxRows: config.buffer.maxRows,
                  dropped,
                  written: total(bufferWritten.id),
                  delivered: total(bufferDrained.id),
                  droppedBy,
                  failures: total(bufferFailures.id),
                  disabled
                }
              }),
          ...(host === undefined || sample === undefined
            ? {}
            : { host: { version: host.version, node: process.versions.node, ...sample } }),
          devices,
          ...alarmsField(withAlarms, alarmPoints),
          ...debugField(debugMode, now, monotonicMs()),
          ...certificatesField(certificatesNow(now)),
          commands: [...commands]
        }
      }),
    values: (keys) =>
      Effect.gen(function* () {
        const asked = keys.split(",").filter((key) => key !== "")
        if (asked.length > MAX_VALUES_PER_REQUEST) {
          return yield* new ValuesQueryInvalid({
            message: `${asked.length} points asked for, at most ${MAX_VALUES_PER_REQUEST} per request`
          })
        }
        const readings = asked.flatMap((key) => {
          if (!configured.has(key)) return []
          const slash = key.indexOf("/")
          const last = lastRead(key)
          return [
            {
              device: key.slice(0, slash),
              point: key.slice(slash + 1),
              ...(last === undefined ? {} : { value: last.value, ts: last.ts })
            }
          ]
        })
        return { readings }
      }),
    messages: (page = {}) =>
      Effect.sync(() => ({
        ...messagesOf(sortedTopics(), (topic) => latest.get(topic), messageStatus, page),
        droppedTopics: droppedTopics.size
      })),
    messagesWindow: (windowStart, page = {}) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const nowMono = monotonicMs()
        // The minute `windowStart` falls in counts whole, so the window is never shorter than asked.
        const minutes = Math.floor(Math.max(0, now - windowStart) / 60_000) + 1
        const window = perMinute.window(minutes, nowMono)
        const rowOf = (topic: string): TopicRow | undefined => {
          const counted = window.counts.get(topic)
          const message = latest.get(topic)
          return message === undefined || counted === undefined
            ? undefined
            : {
                topic,
                payload: message.payload,
                retained: message.retained,
                at: message.at,
                count: counted.published,
                delivered: counted.delivered,
                notSent: counted.notSent,
                lost: counted.lost
              }
        }
        return {
          ...messagesOf(sortedTopics(), rowOf, messageStatus, page),
          droppedTopics: droppedTopics.size,
          window: { from: now - (nowMono - window.fromMs), to: now }
        }
      }),
    topicMessages: (topic, from) =>
      Effect.map(Clock.currentTimeMillis, (now) => ({
        topic,
        // `from` is on the gateway's wall clock (a window's start, from its answer): measured back from now on the
        // monotonic one, so a clock step since does not move it.
        ...history.list(topic, from === undefined ? undefined : monotonicMs() - (now - from))
      })),
    points: Effect.succeed(catalog),
    config: Effect.succeed(settings)
  }
}

/**
 * The status the server answers with, switched to a new config's state when one is applied from the page: the
 * server keeps running, and every request reads the state of the config running now. Only the server reads
 * through it; each config writes to its own state.
 */
export const switchableStatus = (initial: StatusState) => {
  let current = initial
  const state: StatusState = {
    recordPublish: (topic, payload, message) => current.recordPublish(topic, payload, message),
    recordDelivered: (topic) => current.recordDelivered(topic),
    recordUnsent: (topic, outcome) => current.recordUnsent(topic, outcome),
    reads: { record: (device, point, value, ts) => current.reads.record(device, point, value, ts) },
    recordRoundTrip: (milliseconds) => current.recordRoundTrip(milliseconds),
    recordValueDelay: (milliseconds) => current.recordValueDelay(milliseconds),
    recordBrokerConnection: (at, connection) => current.recordBrokerConnection(at, connection),
    recordBrokerFailure: (at, error) => current.recordBrokerFailure(at, error),
    recordCommand: (at, command, outcome) => current.recordCommand(at, command, outcome),
    snapshot: (points, withAlarms) => Effect.suspend(() => current.snapshot(points, withAlarms)),
    values: (keys) => Effect.suspend(() => current.values(keys)),
    messages: (page) => Effect.suspend(() => current.messages(page)),
    messagesWindow: (since, page) => Effect.suspend(() => current.messagesWindow(since, page)),
    topicMessages: (topic, since) => Effect.suspend(() => current.topicMessages(topic, since)),
    points: Effect.suspend(() => current.points),
    config: Effect.suspend(() => current.config)
  }
  return {
    state,
    switchTo: (next: StatusState) => {
      current = next
    }
  }
}

/**
 * A sum over a registry snapshot: every counter series with this id whose attributes include `scope` (this
 * gateway's site and building) and `match`, whatever else they carry (a device, an outcome).
 */
export const counterTotals =
  (snapshots: ReadonlyArray<Metric.Metric.Snapshot>, scope: Readonly<Record<string, string>>) =>
  (id: string, match: Readonly<Record<string, string>> = {}) => {
    const wanted = Object.entries({ ...scope, ...match })
    let sum = 0
    for (const snapshot of snapshots) {
      if (snapshot.id !== id || snapshot.type !== "Counter") continue
      const attributes = snapshot.attributes ?? {}
      if (wanted.every(([key, value]) => attributes[key] === value)) sum += Number(snapshot.state.count)
    }
    return sum
  }

/** The range a history request asks for when it names none: the last hour. */
const DEFAULT_HISTORY_MS = 3_600_000

export interface HistoryRequest {
  readonly device: string
  readonly point: string
  readonly from?: number | undefined
  readonly to?: number | undefined
  readonly buckets?: number | undefined
  readonly changes?: "true" | "false" | undefined
}

/** `/api/history`: a configured point's history, the last hour unless the request names a range. */
export const historyHandler =
  (running: GatewayConfig | (() => GatewayConfig), history: History | undefined) =>
  (request: HistoryRequest): Effect.Effect<HistorySeriesOf, HistoryUnavailable | HistoryQueryInvalid> =>
    Effect.gen(function* () {
      if (history === undefined) {
        return yield* new HistoryUnavailable({ message: "the config has no history block, so no reads are kept" })
      }
      // The config running now: a config applied from the page may have added or removed the point.
      const config = typeof running === "function" ? running() : running
      const device = config.devices.find((candidate) => candidate.id === request.device)
      if (device === undefined || !device.points.some((point) => point.id === request.point)) {
        return yield* new HistoryQueryInvalid({ message: `no point ${request.device}/${request.point} in the config` })
      }
      const now = yield* Clock.currentTimeMillis
      const to = request.to ?? now
      const from = request.from ?? to - DEFAULT_HISTORY_MS
      if (!(from < to)) return yield* new HistoryQueryInvalid({ message: "from must be before to" })
      return yield* history.series({
        device: request.device,
        point: request.point,
        from,
        to,
        ...(request.buckets === undefined ? {} : { buckets: request.buckets }),
        ...(request.changes === "true" ? { changes: true } : {})
      })
    })
type HistorySeriesOf = Effect.Success<ReturnType<History["series"]>>

/**
 * Serve the API and, when it is built, the web app, until the scope closes.
 * A port that is taken is logged and the gateway runs on without its page:
 * the page must never cost the readings.
 */
export const serveStatus = (
  settings: StatusSettings,
  state: StatusState,
  history: (request: HistoryRequest) => Effect.Effect<HistorySeriesOf, HistoryUnavailable | HistoryQueryInvalid> = () =>
    Effect.fail(new HistoryUnavailable({ message: "this server keeps no history" })),
  editor?: ConfigEditor,
  setup?: SetupTools,
  /** Who may read the page from another machine (PageLogin.ts): open unless the caller says otherwise. */
  page: PageAccess = { _tag: "open" },
  audit: AuditLog = noAuditLog("this server keeps none")
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const events = yield* GatewayEvents
    // A server without the gateway's ring (a test) answers with an empty one.
    const logs = Option.getOrElse(yield* Effect.serviceOption(GatewayLogs), () => makeGatewayLogs())
    const webRoot = settings.webRoot ?? defaultWebRoot
    const hasWeb = yield* fs.exists(`${webRoot}/index.html`).pipe(Effect.orElseSucceed(() => false))
    const api = HttpApiBuilder.layer(OtGatewayApi).pipe(
      Layer.provide(
        HttpApiBuilder.group(OtGatewayApi, "status", (handlers) =>
          handlers
            .handle("status", ({ query }) => state.snapshot(query.points, query.alarms))
            .handle("values", ({ query }) => state.values(query.points))
            .handle("events", ({ query }) => events.log(query))
            .handle("messages", ({ query }) => state.messages(query))
            .handle("messagesWindow", ({ query }) => state.messagesWindow(query.since, query))
            .handle("topicMessages", ({ query }) => state.topicMessages(query.topic, query.since))
            .handle("points", () => state.points)
            .handle("config", () => state.config)
            .handle("history", ({ query }) => history(query))
        )
      ),
      Layer.provide(
        HttpApiBuilder.group(OtGatewayApi, "logs", (handlers) =>
          handlers.handle("logs", ({ query }) => logs.page(query))
        )
      ),
      Layer.provide(
        HttpApiBuilder.group(OtGatewayApi, "audit", (handlers) =>
          handlers.handle("audit", ({ query }) => audit.page(query))
        )
      ),
      Layer.provide(
        HttpApiBuilder.group(OtGatewayApi, "editor", (handlers) =>
          editor === undefined
            ? handlers
                .handle("editStatus", () => Effect.succeed(noEditorStatus))
                .handle("file", () => Effect.fail(new ConfigUnreadable({ message: noEditor.reason })))
                .handle("previous", () => Effect.succeed({ available: false, reason: noEditor.reason, changes: [] }))
                .handle("check", () => Effect.fail(new EditingDisabled({ message: noEditor.reason })))
                .handle("save", () => Effect.fail(new EditingDisabled({ message: noEditor.reason })))
            : handlers
                .handle("editStatus", () => editor.status)
                .handle("file", () => editor.file)
                .handle("previous", () => editor.previous)
                .handle("check", ({ payload }) => editor.check(payload.text, payload.withPassword))
                .handle("save", ({ payload }) => editor.save(payload.text, payload.etag, payload.password))
        )
      ),
      Layer.provide(
        HttpApiBuilder.group(OtGatewayApi, "setup", (handlers) =>
          setup === undefined
            ? handlers
                .handle("pointsListFormat", () => Effect.succeed(pointsListFormat()))
                .handle("testBroker", () => Effect.fail(new EditingDisabled({ message: noEditor.reason })))
                .handle("testRead", () => Effect.fail(new EditingDisabled({ message: noEditor.reason })))
                .handle("importCheck", () => Effect.fail(new EditingDisabled({ message: noEditor.reason })))
                .handle("importApply", () => Effect.fail(new EditingDisabled({ message: noEditor.reason })))
                .handle("discoverDevices", () => Effect.fail(new EditingDisabled({ message: noEditor.reason })))
                .handle("discoverObjects", () => Effect.fail(new EditingDisabled({ message: noEditor.reason })))
                .handle("discoverModbus", () => Effect.fail(new EditingDisabled({ message: noEditor.reason })))
                .handle("testWrite", () => Effect.fail(new EditingDisabled({ message: noEditor.reason })))
            : handlers
                .handle("pointsListFormat", () => Effect.succeed(pointsListFormat()))
                .handle("testBroker", ({ payload }) => setup.testBroker(payload.text, payload.password))
                .handle("testRead", ({ payload }) => setup.testRead(payload.text, payload.device, payload.points))
                .handle("importCheck", ({ payload }) => setup.importCheck(payload.text, payload.name, payload.renames))
                .handle("importApply", ({ payload }) =>
                  setup.importApply(payload.text, payload.name, payload.etag, payload.renames)
                )
                .handle("discoverDevices", ({ payload }) => setup.discoverDevices(payload.address, payload.seconds))
                .handle("discoverObjects", ({ payload }) => setup.discoverObjects(payload.instance, payload.address))
                .handle("discoverModbus", ({ payload }) => setup.discoverModbus(payload.range, payload.unitIds))
                .handle("testWrite", ({ payload }) => setup.testWrite(payload.device, payload.point, payload.value))
        )
      )
    )
    const web = hasWeb
      ? webAssets(webRoot)
      : HttpRouter.add(
          "GET",
          "/",
          HttpServerResponse.text(
            "OT Gateway: the status page is not built (pnpm --filter @ot-gateway/web build). The API is at /api/status."
          )
        )
    // An open page asks every two seconds: neither a log line nor a trace per request (the edge log budget).
    // One throttle for a password typed into the page and one sent as a bearer, on every listener: all are guesses.
    const throttle = makeLoginThrottle()
    // And one for the edit token sent with writes, on every listener too: each wrong one is a guess.
    const editThrottle = makeEditThrottle()
    const tls = settings.tls === undefined ? undefined : yield* readStatusTls(settings.tls)
    // With TLS, the network gets HTTPS and plain HTTP stays on this machine (the CLI, an SSH tunnel).
    // A certificate that cannot be read keeps it there too: the network never gets the page without the TLS it was given.
    const plainHost = plainHostOf(settings)
    const listeners: ReadonlyArray<Listener> = [
      { host: plainHost, port: settings.port },
      ...(tls === undefined ? [] : [{ host: settings.bindAddress, port: tls.port, tls }])
    ]
    // Only where there is a password to give away: not the demo's open page, not a page closed to the network.
    if (settings.tls === undefined && !isLoopbackAddress(settings.bindAddress) && page._tag === "login") {
      yield* Effect.logWarning(
        "the status page listens on the network over plain HTTP: its password, the session cookie and the edit token cross it unencrypted"
      ).pipe(
        Effect.annotateLogs({
          bindAddress: settings.bindAddress,
          fix: "set status.tls (certFile, keyFile) to serve it over HTTPS (docs/configuration.md, status.tls)"
        })
      )
    }
    const serveOn = (listener: Listener) => {
      const login: PageLogin = { page, throttle, bindAddress: listener.host, secure: listener.tls !== undefined, audit }
      const guards = Layer.mergeAll(
        hostCheck(
          { ...settings, bindAddress: listener.host, port: listener.port },
          listener.tls === undefined ? "http" : "https"
        ),
        pageGate(login),
        writeGuard(editor, editThrottle, page, listener.host, audit)
      )
      const options = {
        headersTimeout: 10_000,
        requestTimeout: 30_000,
        keepAliveTimeout: 5_000,
        ServerResponse: HardenedResponse
      }
      return HttpRouter.serve(Layer.mergeAll(api, web, sessionRoutes(login), guards), {
        disableLogger: true,
        disableListenLog: true
      }).pipe(
        Layer.provide(
          NodeHttpServer.layer(
            () => {
              // Slow or idle clients cannot pile up: few connections, and short header and request deadlines.
              const node =
                listener.tls === undefined
                  ? createServer(options)
                  : createHttpsServer({
                      ...options,
                      cert: listener.tls.cert,
                      key: listener.tls.key,
                      minVersion: "TLSv1.2",
                      // A client that connects and never starts TLS holds a slot no longer than a slow header would.
                      handshakeTimeout: 10_000
                    })
              node.maxConnections = MAX_CONNECTIONS
              // The deadlines above end with the request: an answer nobody reads would hold its connection.
              node.setTimeout(SOCKET_IDLE_MS)
              limitPerAddress(node, MAX_CONNECTIONS_PER_ADDRESS)
              return node
            },
            { port: listener.port, host: listener.host }
          )
        ),
        Layer.provide(Layer.succeed(HttpMiddleware.TracerDisabledWhen)(() => true))
      )
    }
    for (const listener of listeners) {
      yield* Effect.logInfo("status page").pipe(
        Effect.annotateLogs({
          url: `${listener.tls === undefined ? "http" : "https"}://${listener.host}:${listener.port}/`,
          web: hasWeb ? webRoot : "not built"
        })
      )
    }
    if (hasWeb && (yield* webBuildStale(fs, webRoot))) {
      // Only in a checkout, and nothing wrong with the gateway: info, so an agent reading warnings is not sent after it.
      yield* Effect.logInfo(
        "the status page's build is older than its sources (a checkout only; the gateway and its API are unaffected): pnpm demo and pnpm gateway rebuild it, or pnpm --filter @ot-gateway/web build"
      ).pipe(Effect.annotateLogs({ web: webRoot }))
    }
    // Each listener is a server of its own, built apart, so their routers and guards are not shared, and one that
    // cannot listen (its port taken) leaves the other serving: the CLI still reaches loopback when HTTPS cannot start.
    return yield* Effect.forEach(
      listeners,
      (listener) =>
        Layer.launch(serveOn(listener)).pipe(
          Effect.catchTag("ServeError", (error) =>
            Effect.logError("status page not served on this port; the gateway runs on without it").pipe(
              Effect.annotateLogs({ host: listener.host, port: listener.port, error: String(error.cause) })
            )
          )
        ),
      { concurrency: "unbounded", discard: true }
    )
  })

/**
 * Headers on every answer of the page, set where Node makes the response, so a refusal, a 404 or the router's own
 * error carries them too. Another website may not show the page in a frame (`frame-ancestors`, and
 * `X-Frame-Options` for older browsers): a framed page is same-origin to the gateway, so a click tricked out of
 * someone on it would pass the edit guard. The browser takes no type from the content, sends no referrer, and keeps
 * the page's window and resources to itself. The page's scripts are not limited here: the static export inlines
 * its own.
 */
export const SECURITY_HEADERS = {
  "content-security-policy": "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin"
} as const

/** A response that starts with `SECURITY_HEADERS`; the handler's own headers are added to them. */
class HardenedResponse extends ServerResponse {
  constructor(...args: ConstructorParameters<typeof ServerResponse>) {
    super(...args)
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) this.setHeader(name, value)
  }
}

/**
 * A connection on which nothing moves either way ends after this. Longer than the slowest answer: a discovery or an
 * import from the page takes a minute or two.
 */
const SOCKET_IDLE_MS = 5 * 60_000

/** The connections one other machine may hold: a browser opens six to a host, a proxy in front a few more. */
const MAX_CONNECTIONS_PER_ADDRESS = MAX_CONNECTIONS - 8

/** A connection, as far as `limitPerAddress` needs it. */
interface Connection {
  readonly remoteAddress?: string | undefined
  readonly destroy: () => unknown
  readonly once: (event: "close", closed: () => void) => unknown
}

/** Leaves room on `server` for this machine (the CLI, a proxy on it) and others, whatever one address holds. */
export const limitPerAddress = (
  server: { readonly on: (event: "connection", opened: (socket: Connection) => void) => unknown },
  most: number
) => {
  const open = new Map<string, number>()
  server.on("connection", (socket) => {
    const address = socket.remoteAddress
    if (address === undefined || isLoopbackPeer(address)) return
    const count = open.get(address) ?? 0
    if (count >= most) return void socket.destroy()
    open.set(address, count + 1)
    socket.once("close", () => {
      const left = (open.get(address) ?? 1) - 1
      if (left > 0) open.set(address, left)
      else open.delete(address)
    })
  })
}

/** Without a config file (the demo, a test) there is nothing to edit: why, and how to get a gateway that can. */
const noEditor = {
  reason: "This gateway runs without a config file (the demo), so there is nothing to edit here.",
  fix: "Run a gateway from its folder (ot-gateway init, then ot-gateway run or docker compose up -d) to edit its config in this page."
}
const noEditorStatus: EditStatus = { enabled: false, auth: "none", path: "", ...noEditor }

/**
 * Every request that is not a GET or HEAD goes through the edit guard (EditGuard.ts): same origin, the
 * `X-OT-Gateway` header, a loopback bind or the token. Refused with 403 and the reason, as `EditingDisabled`, so
 * the page's typed client reads it like any other answer. CORS preflights (OPTIONS) are refused too: never granted.
 * A wrong edit token from another machine counts in `throttle` against its session and its address, whatever path it is sent to: while
 * that waits, such a write is refused unread (403, with Retry-After). A write without a token is not a guess, and this machine (or an SSH
 * tunnel) is never made to wait, so a stranger on the LAN cannot lock the owner out of the config.
 */
const writeGuard = (
  editor: ConfigEditor | undefined,
  throttle: EditThrottle,
  page: PageAccess,
  bindAddress: string,
  audit: AuditLog
) =>
  HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        // Signing in and out change nothing on the gateway: their own handlers check where they come from.
        if (isReadOnlyMethod(request.method) || isSessionPath(pathOf(request.url))) return yield* httpEffect
        const local = isLocalRequest(Option.getOrUndefined(request.remoteAddress), request.headers, bindAddress)
        const judgesToken =
          editor !== undefined &&
          editor.access.allowed &&
          Option.isSome(editor.token) &&
          bearerOf(request.headers["authorization"]) !== undefined &&
          !local
        const nowMs = yield* monotonicMillis
        // A session is one the gateway gave; any other cookie counts for the address that sent it.
        const session = request.cookies[SESSION_COOKIE]
        const signedIn =
          session !== undefined &&
          page._tag === "login" &&
          isValidSession(session, page.secrets, page.sessionKey, yield* Clock.currentTimeMillis)
        const sender = {
          address: Option.getOrElse(request.remoteAddress, () => ""),
          ...(signedIn ? { session } : {})
        }
        const source = sourceOf(request, bindAddress)
        const refused = (detail: string) =>
          audit.record({
            category: "access",
            type: "change-refused",
            result: "refused",
            source,
            detail,
            every: { key: source.address ?? "" }
          })
        const waitMs = judgesToken ? throttle.waitMs(sender, nowMs) : 0
        if (waitMs > 0) {
          refused("too many wrong edit tokens")
          const seconds = Math.ceil(waitMs / 1000)
          return HttpServerResponse.jsonUnsafe(
            { _tag: "EditingDisabled", message: `Too many wrong edit tokens. Try again in ${seconds} s.` },
            // 403 as every refusal here, which the page's typed client reads; Retry-After says how long.
            { status: 403 }
          ).pipe(HttpServerResponse.setHeader("retry-after", String(seconds)))
        }
        const refusal =
          editor === undefined
            ? `${noEditor.reason} ${noEditor.fix}`
            : writeRefusal(
                {
                  host: request.headers["host"],
                  origin: request.headers["origin"],
                  [EDIT_HEADER]: request.headers[EDIT_HEADER],
                  authorization: request.headers["authorization"]
                },
                editor.access,
                editor.token,
                local
              )
        // Only the token's own verdict counts: a request from another site or without the header never got that far.
        if (judgesToken && (refusal === undefined || refusal === TOKEN_REFUSAL)) {
          const lockMs = throttle.judged(sender, refusal === undefined, nowMs)
          if (lockMs > 0)
            yield* Effect.logWarning("wrong edit tokens in a row: writes with a token wait before the next try").pipe(
              Effect.annotateLogs({ waitSeconds: lockMs / 1000, address: source.address ?? "unknown" })
            )
        }
        // Bodies are bounded: a points list of MAX_IMPORT_BYTES, as JSON, with room for its escaping.
        if (refusal === undefined)
          return yield* httpEffect.pipe(
            Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY),
            Effect.provideService(RequestSource, source)
          )
        refused(refusal)
        return HttpServerResponse.jsonUnsafe({ _tag: "EditingDisabled", message: refusal }, { status: 403 })
      }),
    { global: true }
  )

/** Where a request came from, as the audit log keeps it. A proxy's word for the address is kept apart: it is a claim. */
const sourceOf = (request: HttpServerRequest.HttpServerRequest, bindAddress: string): AuditSource => {
  const address = Option.getOrUndefined(request.remoteAddress)?.replace(/^::ffff:/i, "")
  const forwarded = request.headers["x-forwarded-for"]
  return {
    via: isLocalRequest(address, request.headers, bindAddress) ? "this-machine" : "network",
    ...(address === undefined ? {} : { address }),
    ...(forwarded === undefined ? {} : { forwardedFor: peerText(forwarded, 100) })
  }
}

/** A request's path, without its query. */
const pathOf = (url: string) => {
  const query = url.indexOf("?")
  return query < 0 ? url : url.slice(0, query)
}

/** The paths a machine that has not signed in may ask: whether it must, signing in and signing out. */
const isSessionPath = (path: string) => path === SESSION_PATH || path === LOGIN_PATH || path === LOGOUT_PATH

/** The page's access, the throttle its sign-ins share, the address it listens on, and whether it is HTTPS. */
interface PageLogin {
  readonly page: PageAccess
  readonly throttle: LoginThrottle
  readonly audit: AuditLog
  readonly bindAddress: string
  /** HTTPS: the session cookie is sent back only over HTTPS (`Secure`). */
  readonly secure: boolean
}

/** Where the page listens: plain HTTP, or HTTPS with the certificate and key read at start. */
interface Listener {
  readonly host: string
  readonly port: number
  readonly tls?: { readonly cert: string; readonly key: string; readonly port: number }
}

/** The certificate and key of `status.tls`, when both can be read and used together. */
export const loadStatusTls = Effect.fnUntraced(function* (tls: StatusTls) {
  const cert = yield* readCertificateFile(tls.certFile)
  const key = yield* readCertificateFile(tls.keyFile)
  // Checked here, not when the server is made: a key that is not PEM, has a passphrase or does not match the
  // certificate would otherwise throw inside the server's construction and take the loopback page down with it.
  yield* Effect.try({
    try: () => createSecureContext({ cert, key }),
    catch: (cause) => new StatusTlsUnusable({ message: cause instanceof Error ? cause.message : String(cause) })
  })
  return { cert, key, port: tls.port }
})

/**
 * The certificate and key of `status.tls`, read once at start. One that cannot be read leaves the page on plain
 * HTTP on this machine only, with an error that says why: never on the network without the TLS it was given.
 */
const readStatusTls = (tls: StatusTls) =>
  loadStatusTls(tls).pipe(
    Effect.catch((error) =>
      Effect.as(
        Effect.logError(
          "status page: its TLS certificate or key cannot be read or used, so it is served on this machine only"
        ).pipe(Effect.annotateLogs({ certFile: tls.certFile, keyFile: tls.keyFile, error: error.message })),
        undefined
      )
    )
  )

/** A certificate or key that was read but that TLS cannot use: not PEM, with a passphrase, or not a pair. */
class StatusTlsUnusable extends Schema.TaggedError<StatusTlsUnusable>()("StatusTlsUnusable", {
  message: Schema.String
}) {}

/** What the page gate and the session routes judge a request by. */
const readRequestOf = (request: HttpServerRequest.HttpServerRequest, bindAddress: string): ReadRequest => ({
  local: isLocalRequest(Option.getOrUndefined(request.remoteAddress), request.headers, bindAddress),
  session: request.cookies[SESSION_COOKIE]
})

/**
 * Whether a request's path is one the router serves from the API. The router matches without regard to case,
 * collapses repeated slashes and decodes percent-escapes, so `/API/status`, `//api/status` and `/%61pi/status` all
 * reach `/api/status`: the gate reads the path the same way. A path that does not decode counts as the API's, and so
 * does a request target that is not a path: whoever has not signed in gets only what is plainly a file of the page.
 */
export const isApiPath = (path: string) => {
  if (!path.startsWith("/")) return true
  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  } catch {
    return true
  }
  const normal = decoded.toLowerCase().replace(/[/\\]+/g, "/")
  // The router also ends a path at `;` and `#`.
  return /^\/api(?:[/;#]|$)/.test(normal)
}

const throttledAnswer = (waitMs: number) => {
  const seconds = Math.ceil(waitMs / 1000)
  return sessionAnswer(
    { _tag: "LoginThrottled", message: `Too many wrong passwords. Try again in ${seconds} s.`, seconds },
    429
  ).pipe(HttpServerResponse.setHeader("retry-after", String(seconds)))
}

/**
 * One try at the password, counted, with one warning when the waiting starts or grows (at most one a second, then
 * one a minute): the rest is in the metric.
 */
const attemptLogin = Effect.fnUntraced(function* (
  login: PageLogin & { readonly page: { readonly _tag: "login" } },
  given: string,
  request: HttpServerRequest.HttpServerRequest
) {
  const source = sourceOf(request, login.bindAddress)
  const attempt = login.throttle.attempt(given, login.page.secrets, yield* monotonicMillis)
  yield* countLogin(attempt._tag === "right" ? "signed-in" : attempt._tag)
  if (attempt._tag === "right") {
    login.audit.record({
      category: "access",
      type: "sign-in",
      result: "ok",
      source,
      every: { key: source.address ?? "" }
    })
    yield* Effect.logInfo("signed in to the status page").pipe(
      Effect.annotateLogs({ address: source.address ?? "unknown" })
    )
  } else yield* wrongPassword(login, attempt, source)
  return attempt
})

/** A password that was not right, typed in or sent by a script: kept, and one warning as the sign-in starts to wait. */
const wrongPassword = Effect.fnUntraced(function* (
  login: PageLogin,
  attempt: Exclude<Attempt, { readonly _tag: "right" }>,
  source: AuditSource
) {
  login.audit.record({
    category: "access",
    type: "sign-in",
    result: "refused",
    source,
    detail: attempt._tag === "wrong" ? "wrong password" : "too many wrong passwords",
    every: { key: source.address ?? "" }
  })
  if (attempt._tag === "wrong" && attempt.lockMs > 0) {
    yield* Effect.logWarning("wrong status page passwords in a row: the sign-in waits before the next try").pipe(
      Effect.annotateLogs({ waitSeconds: attempt.lockMs / 1000, address: source.address ?? "unknown" })
    )
  }
})

/**
 * The API answers a request that is not this machine's own (another machine's, or one a reverse proxy on the gateway
 * forwarded to a loopback page) only once it has signed in (PageLogin.ts): 401
 * `LoginRequired`, or 403 `PageClosed` when the gateway has no password to sign in with. The web app's own files
 * hold no data of the gateway and are served as they are, so the page can show its sign-in.
 */
const pageGate = (login: PageLogin) =>
  HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const { page } = login
        if (page._tag === "open") return yield* httpEffect
        const request = yield* HttpServerRequest.HttpServerRequest
        const path = pathOf(request.url)
        // The session paths are let through only as they are written: any other spelling of them is the API's.
        // A write asks for no file of the page, so it needs the sign-in on every path: its token is judged after it.
        const asksForFile = isReadOnlyMethod(request.method) && !isApiPath(path)
        if (asksForFile || isSessionPath(path)) return yield* httpEffect
        const refusal = readRefusal(page, readRequestOf(request, login.bindAddress), yield* Clock.currentTimeMillis)
        if (refusal === undefined) return yield* httpEffect
        const bearer = bearerOf(request.headers["authorization"])
        if (page._tag === "login" && bearer !== undefined) {
          // A script's password, with every request: counted only when it is wrong or made to wait.
          const attempt = login.throttle.attempt(bearer, page.secrets, yield* monotonicMillis)
          const source = sourceOf(request, login.bindAddress)
          if (attempt._tag === "right") {
            // With every request: one entry a day for each address that reads this way.
            login.audit.record({
              category: "access",
              type: "password-sent",
              result: "ok",
              source,
              every: { key: source.address ?? "", ms: DAY_MS }
            })
            return yield* httpEffect
          }
          yield* countLogin(attempt._tag)
          yield* wrongPassword(login, attempt, source)
          if (attempt._tag === "throttled") return throttledAnswer(attempt.waitMs)
        }
        return sessionAnswer(refusal, refusal._tag === "PageClosed" ? 403 : 401)
      }),
    { global: true }
  )

const DAY_MS = 86_400_000

/** A sign-in's body is a password: a few hundred bytes at most. */
const MAX_LOGIN_BODY = ByteSize.bytes(4096)

const sessionAnswer = (body: SessionAnswer | SessionRefusal, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } })

const countLogin = (outcome: "signed-in" | "wrong" | "throttled") =>
  Metric.update(Metric.withAttributes(pageLogins, { outcome }), 1)

/** Whether a sign-in or sign-out comes from the page itself: same origin and the page's header, as a change does. */
const fromPage = (request: HttpServerRequest.HttpServerRequest) =>
  isSameOrigin(request.headers["origin"], request.headers["host"]) && request.headers[EDIT_HEADER] === EDIT_HEADER_VALUE

const notFromPage = sessionAnswer(
  {
    _tag: "LoginRefused",
    message: `Refused: a sign-in must come from the status page itself (its Origin, and the header ${EDIT_HEADER}: ${EDIT_HEADER_VALUE}).`
  },
  403
)

/**
 * `GET /api/session` (must this browser sign in?), `POST /api/login` and `POST /api/logout`. A sign-in must come
 * from the page itself, as a change must (same origin, the `X-OT-Gateway` header), and wrong passwords slow the
 * next try down for everyone (`LoginThrottle`).
 */
const sessionRoutes = (login: PageLogin) => {
  const { page } = login
  const session = HttpRouter.add("GET", SESSION_PATH, (request) =>
    Effect.gen(function* () {
      const asked = readRequestOf(request, login.bindAddress)
      const state = sessionState(page, asked, yield* Clock.currentTimeMillis)
      return sessionAnswer({ state, ...(page._tag === "closed" ? { message: page.message } : {}) })
    })
  )
  const signIn = HttpRouter.add("POST", LOGIN_PATH, (request) =>
    Effect.gen(function* () {
      if (!fromPage(request)) return notFromPage
      if (page._tag === "open") return sessionAnswer({ state: "open" })
      if (page._tag === "closed") return sessionAnswer({ _tag: "PageClosed", message: page.message }, 403)
      // The body first: the try is then judged and counted in one step, however slowly its body came.
      const body = yield* request.json.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_LOGIN_BODY),
        Effect.flatMap(Schema.decodeUnknownEffect(LoginRequest)),
        Effect.option
      )
      if (Option.isNone(body)) {
        return sessionAnswer({ _tag: "LoginRefused", message: 'A sign-in is {"password": "…"} as JSON.' }, 400)
      }
      const attempt = yield* attemptLogin({ ...login, page }, body.value.password, request)
      if (attempt._tag === "throttled") return throttledAnswer(attempt.waitMs)
      if (attempt._tag === "wrong") return sessionAnswer({ _tag: "LoginFailed", message: "Wrong password." }, 401)
      return sessionAnswer({ state: "signed-in" }).pipe(
        HttpServerResponse.setCookieUnsafe(
          SESSION_COOKIE,
          issueSession(page.sessionKey, attempt.secret, yield* Clock.currentTimeMillis),
          { httpOnly: true, sameSite: "strict", secure: login.secure, path: "/", maxAge: Duration.millis(SESSION_MS) }
        )
      )
    })
  )
  const logout = HttpRouter.add("POST", LOGOUT_PATH, (request) =>
    Effect.map(Clock.currentTimeMillis, (nowMs) => {
      // The cookie stops working on the gateway too, not only in this browser: a copy of it is refused from now on.
      const cookie = request.cookies[SESSION_COOKIE]
      if (fromPage(request) && page._tag === "login" && cookie !== undefined) {
        // A cookie signed out before is only valid by its signature: sent again, it signs nobody out.
        if (
          page.signedOut?.has(cookie, nowMs) !== true &&
          isValidSession(cookie, page.secrets, page.sessionKey, nowMs)
        ) {
          page.signedOut?.add(cookie, nowMs)
          const source = sourceOf(request, login.bindAddress)
          login.audit.record({
            category: "access",
            type: "sign-out",
            result: "ok",
            source,
            every: { key: source.address ?? "" }
          })
        }
      }
      return fromPage(request)
        ? sessionAnswer({ state: page._tag === "open" ? "open" : "login" }).pipe(
            HttpServerResponse.expireCookieUnsafe(SESSION_COOKIE, { httpOnly: true, sameSite: "strict", path: "/" })
          )
        : notFromPage
    })
  )
  return Layer.mergeAll(session, signIn, logout)
}

/** An IPv4 address in 127.0.0.0/8, written as four decimal octets. */
const isLoopbackIpv4 = (name: string) => {
  const octets = name.split(".")
  return (
    octets.length === 4 &&
    octets[0] === "127" &&
    octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
  )
}

/** A port in a Host header: digits only, 1-65535. */
const isValidPort = (port: string) => /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535

/** A Host header split into its name (lower case, IPv6 in brackets) and port, or undefined when it is malformed. */
const parseHost = (host: string): { readonly name: string } | undefined => {
  const bracketEnd = host.startsWith("[") ? host.indexOf("]") : -1
  if (host.startsWith("[") && bracketEnd < 0) return undefined
  const colon = host.indexOf(":")
  const nameEnd = bracketEnd >= 0 ? bracketEnd + 1 : colon >= 0 ? colon : host.length
  const name = host.slice(0, nameEnd).toLowerCase()
  const rest = host.slice(nameEnd)
  if (name === "" || (rest !== "" && !(rest.startsWith(":") && isValidPort(rest.slice(1))))) return undefined
  return { name }
}

/**
 * Whether a Host header names this machine by a loopback name (`localhost`,
 * `127.x.x.x`, `[::1]` or the bind address), with any valid port or none.
 * DNS rebinding depends on the name, not the port, and an SSH tunnel often
 * forwards from another local port.
 */
export const isLoopbackHost = (host: string, bindAddress: string): boolean => {
  const parsed = parseHost(host)
  if (parsed === undefined) return false
  const bindName = (bindAddress.includes(":") ? `[${bindAddress}]` : bindAddress).toLowerCase()
  const { name } = parsed
  return name === "localhost" || name === "[::1]" || isLoopbackIpv4(name) || name === bindName
}

/** The names this machine answers to on its own: its host name, and that name under `.local` (mDNS). */
export const machineHostNames = (hostname: string = os.hostname()): ReadonlyArray<string> => {
  const name = hostname.toLowerCase().replace(/\.$/, "")
  if (name === "") return []
  const short = name.split(".")[0] ?? name
  return [...new Set([name, short, `${short}.local`])]
}

/**
 * Whether the page answers a request for this Host header. On loopback: loopback names only. Bound to the network:
 * an IP address (which no one can point at another machine), `localhost`, this machine's own names, or a name the
 * config lists in `status.hostNames`. Any other DNS name is refused, because a web page in a browser on the network
 * could otherwise point a name of its own at this gateway and read its API (DNS rebinding).
 */
export const isServedHost = (
  host: string,
  settings: Pick<StatusSettings, "bindAddress" | "hostNames">,
  machineNames: ReadonlyArray<string>
): boolean => {
  if (isLoopbackAddress(settings.bindAddress)) return isLoopbackHost(host, settings.bindAddress)
  const parsed = parseHost(host)
  if (parsed === undefined) return false
  const name = parsed.name.replace(/\.$/, "")
  if (name === "localhost" || isIP(name) === 4) return true
  if (name.startsWith("[") && name.endsWith("]") && isIP(name.slice(1, -1)) === 6) return true
  const named = (settings.hostNames ?? []).map((listed) => listed.toLowerCase().replace(/\.$/, ""))
  return machineNames.includes(name) || named.includes(name)
}

/** Refuses a request whose Host header the page does not answer to (`isServedHost`), before any handler. */
const hostCheck = (
  settings: StatusSettings,
  scheme: "http" | "https" = "http",
  machineNames: ReadonlyArray<string> = machineHostNames()
) => {
  // A fixed message: the Host header is not echoed back.
  const misdirected = isLoopbackAddress(settings.bindAddress)
    ? `Misdirected request: open the status page as ${scheme}://127.0.0.1:${settings.port} or ` +
      `${scheme}://localhost:${settings.port} (an SSH tunnel to it works on any local port)`
    : `Misdirected request: open the status page by this machine's IP address (${scheme}://<ip>:${settings.port}) or ` +
      `its host name. To open it by another name, add that name to status.hostNames in the config.`
  return HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        if (!isServedHost(request.headers.host ?? "", settings, machineNames)) {
          return HttpServerResponse.text(misdirected, { status: 421 })
        }
        // Another website cannot read an answer of the API, so it has no reason to make a browser ask for one. A link
        // to it, which the person follows, is no such request.
        const { "sec-fetch-site": from, "sec-fetch-mode": mode } = request.headers
        if (from === "cross-site" && mode !== "navigate" && isApiPath(pathOf(request.url))) {
          return HttpServerResponse.text("Refused: another website asked for this.", { status: 403 })
        }
        return yield* httpEffect
      }),
    { global: true }
  )
}
