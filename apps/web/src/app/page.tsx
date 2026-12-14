"use client"

/**
 * The status page, an overview: alarms that are on, the broker, devices, buffer and machine (each card opens its
 * details), every device with its health and its first few values (a row each, opening the device in a side panel:
 * where it is, since when it fails, why and what to check, its points and its events), and the gateway's recent
 * events; the messages it publishes, command results among them, are on the Messages tab. A gateway without
 * devices says how to add them. The open device lives in the URL (`?device=`), so it can be linked.
 * Polls `/api/status` every two seconds (and the new events with it), and the values shown like the Points tab
 * does; read-only.
 *
 * Freshness is shown as a state, not as numbers that count up: the header says
 * Live while answers arrive, a device says how often it is read and gets a time
 * only once it is late or failing. The page renders when data arrives and
 * at no other time.
 */
import {
  brokerHostOf,
  type DeviceStatus,
  type GatewayStatus,
  type HostStatus,
  type PointInfo,
  type PointReading
} from "@ot-gateway/api"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { type ReactNode, Suspense, useEffect, useMemo, useRef, useState } from "react"
import { useCatalog } from "@/components/catalog"
import { useGateway, useGatewayEvents } from "@/components/gateway-shell"
import { DetailDialog, Facts, morphFrom } from "@/components/detail-dialog"
import { DeviceSheet, SHEET_POINTS } from "@/components/device-sheet"
import { useRunningConfig } from "@/components/running-config"
import { NoDevicesYet } from "@/components/no-devices"
import { FirstRun } from "@/components/first-run"
import { BrokerHelp } from "@/components/broker-checklist"
import {
  rememberShape,
  StatusSkeleton,
  useRememberedHeights,
  useRememberedShape,
  useRememberHeights
} from "@/components/skeleton"
import { parseStatusShape, STATUS_SHAPE_KEY, type StatusShape } from "@/lib/skeleton"
import { guideStarted, showsGuide } from "@/lib/first-run"
import { ON_CHANGE_HINT, PointValue } from "@/components/point-value"
import { formatNumber } from "@/lib/format"
import { statusOf, useValuesLoad } from "@/components/live"
import {
  alarmCount,
  alarmNote,
  alarmTrips,
  tripsNote,
  glanceKeys,
  glancePoints,
  alarmWhen,
  pointFreshness,
  pointsByDevice,
  readsOnChange,
  type ShownAlarm,
  shownAlarms
} from "@/lib/glance"
import { machineCard, machineFine, machineProblems, NOT_MEASURED, powerLabel } from "@/lib/host"
import { deviceAddress } from "@/lib/device"
import {
  deviceEvents,
  eventDetail,
  eventDetailTitle,
  eventNote,
  eventSentence,
  eventTone,
  hostsOf,
  isIncident,
  type KnownEvents,
  latestEvents,
  type EventFilter,
  eventCounts,
  eventFilters,
  filterEvents,
  type PageEvent,
  nothingYet,
  type PointNames,
  sharedCauseNotes,
  sharedFailure
} from "@/lib/events"
import { devicesById, filterToSearch, pointKey } from "@/lib/points"
import {
  addSample,
  type BufferSample,
  type BufferView,
  bufferRate,
  bufferView,
  deviceCounts,
  dropReasons,
  failingDevices,
  protocolCounts,
  reconnects
} from "@/lib/overview"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { useScrollRows } from "@/lib/virtual"
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import {
  byAttention,
  clockTime,
  every,
  failingSinceText,
  fillPercent,
  failureLabel,
  formatBytes,
  freshness,
  type Freshness,
  protocolName,
  since,
  sinceClock
} from "@/lib/status"
import { canMorph, withTransition } from "@/lib/transition"

const deviceBadge = (state: Freshness) => {
  switch (state._tag) {
    case "live":
      return <Badge variant="success">ok</Badge>
    case "starting":
      return <Badge variant="secondary">starting</Badge>
    case "late":
      return <Badge variant="warning">late</Badge>
    case "failing":
      return <Badge variant="destructive">{failureLabel(state.reason)}</Badge>
  }
}

/**
 * Under the device's name: how often it is read, and since when it hasn't been once that matters: a failing device
 * since its data stopped, at its last good read ("no data since 12:18:20 (3 min)").
 */
const deviceLine = (device: DeviceStatus, state: Freshness, now: number) => {
  const read = `read ${every(device.pollIntervalMs)}`
  switch (state._tag) {
    case "live":
    case "starting":
      return read
    case "failing":
      return `${read} · ${failingSinceText(device, now) ?? "no answer yet"}`
    case "late":
      return state.lastSuccess === undefined
        ? `${read} · no answer yet`
        : `${read} · no answer for ${since(state.lastSuccess, now)}`
  }
}

/** Devices listed before "Show more": every one with a problem is listed anyway, up to `DEVICE_PAGE`. */
const DEVICE_ROWS = 10
/**
 * Devices each "Show more" adds. Not all at once: a row is some 30 elements and its values are asked for every two
 * seconds, so a thousand devices drawn together make every poll a long task. The Points tab lists every point.
 */
const DEVICE_PAGE = 50

/**
 * The devices the Status tab lists, problems first: the first `limit`, and every one with a problem up to
 * `DEVICE_PAGE` (a site whose network is down has every device failing, and the page must stay quick then too).
 */
const listedDevices = (status: GatewayStatus, limit: number) => {
  const ordered = byAttention(status.devices, status.now)
  const problems = ordered.filter((device) => freshness(device, status.now)._tag !== "live").length
  return { ordered, listed: ordered.slice(0, Math.max(limit, Math.min(problems, DEVICE_PAGE))) }
}

/** The values the Status tab shows (lib/glance.ts): a few per listed device, and every alarm point. */
interface Glance {
  readonly byDevice: ReadonlyMap<string, ReadonlyArray<PointInfo>>
  readonly readings: ReadonlyMap<string, PointReading>
  readonly unreachable: boolean
}

/**
 * A device's latest values in one wrapping line: its alarm points first, on or off (`glancePoints`), then its first
 * points, each with its name (the id on hover), and how many more the Points tab has. A stale value is dimmed as on the Points tab.
 */
const DeviceValues = ({
  device,
  glance,
  now
}: {
  readonly device: DeviceStatus
  readonly glance: Glance
  readonly now: number
}) => {
  const points = glance.byDevice.get(device.id) ?? []
  if (points.length === 0) return null
  const { shown, more } = glancePoints(points, glance.readings)
  return (
    <ul className="col-span-full flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-sm">
      {shown.map((point) => {
        const value = glance.readings.get(pointKey(point))
        const read = pointFreshness(point, { value, device }, now, glance.unreachable)
        return (
          <li
            className="flex max-w-full min-w-0 items-baseline gap-1"
            key={point.id}
            title={`${point.id}: ${point.name}`}
          >
            <span className="max-w-48 truncate text-muted-foreground">{point.name}</span>
            <PointValue
              alarm={alarmWhen(point)}
              className="shrink-0 font-mono whitespace-nowrap tabular-nums"
              now={now}
              stale={read._tag === "stale"}
              onChange={readsOnChange(point)}
              unit={point.unit}
              value={value}
            />
            {/* Kept in place while hidden, so it does not push the values after it when the point goes quiet. */}
            {readsOnChange(point) ? (
              <span
                aria-hidden={read._tag === "unchanged" ? undefined : true}
                className={`shrink-0 text-xs text-muted-foreground ${read._tag === "unchanged" ? "" : "invisible"}`}
                title={read._tag === "unchanged" ? ON_CHANGE_HINT : undefined}
              >
                COV
              </span>
            ) : null}
          </li>
        )
      })}
      {more > 0 ? <li className="text-muted-foreground">+{formatNumber(more)} more</li> : null}
    </ul>
  )
}

/**
 * Every device, one row each: its health, how it is read, how many points it has and its first few values, the
 * ones with a problem first. A row opens the device in a side panel (since when it fails, why, what to check, its
 * points and events). A site with many devices lists the first few until asked for all, so this page stays a short
 * overview.
 */
const Devices = ({
  status,
  limit,
  onShowMore,
  onOpen,
  opened,
  glance
}: {
  readonly status: GatewayStatus
  /** How many devices to list at least (`listedDevices`). */
  readonly limit: number
  readonly onShowMore: () => void
  readonly onOpen: (device: string) => void
  /** The device open in the panel, marked in the list. */
  readonly opened: string | undefined
  readonly glance: Glance | undefined
}) => {
  const { ordered, listed } = listedDevices(status, limit)
  if (ordered.length === 0)
    return (
      <Card className="px-5 py-5">
        <NoDevicesYet />
      </Card>
    )
  return (
    <Card className="gap-0 py-0" data-skeleton="devices">
      <div className="flex items-center justify-between gap-2 border-b px-5 py-4">
        <h2 className="leading-none font-semibold">Devices</h2>
        <Link
          className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          href="/points/"
        >
          All points →
        </Link>
      </div>
      <ul className="divide-y">
        {listed.map((device) => {
          const state = freshness(device, status.now)
          return (
            <li key={device.id}>
              <button
                aria-haspopup="dialog"
                aria-pressed={device.id === opened}
                className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-5 py-3 text-left hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none aria-pressed:bg-muted sm:grid-cols-[minmax(0,1fr)_auto_auto_auto]"
                data-device={device.id}
                onClick={() => onOpen(device.id)}
                type="button"
              >
                <div className="min-w-0">
                  <p className="truncate font-mono text-sm font-medium">{device.id}</p>
                  {/* Wraps rather than cutting off "failing since …" on a phone. */}
                  <p className="text-xs break-words text-muted-foreground">
                    {protocolName[device.protocol]} · {deviceLine(device, state, status.now)}
                  </p>
                </div>
                <span className="hidden text-sm text-muted-foreground tabular-nums sm:block">
                  {formatNumber(device.pointCount)} {device.pointCount === 1 ? "point" : "points"}
                </span>
                <span className="justify-self-end">{deviceBadge(state)}</span>
                <span aria-hidden="true" className="hidden text-muted-foreground sm:block">
                  →
                </span>
                {glance === undefined ? null : <DeviceValues device={device} glance={glance} now={status.now} />}
              </button>
            </li>
          )
        })}
      </ul>
      {listed.length < ordered.length ? (
        <div className="border-t p-3 text-center">
          <button
            className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            onClick={onShowMore}
            type="button"
          >
            {ordered.length - listed.length <= DEVICE_PAGE
              ? `Show all ${formatNumber(ordered.length)} devices`
              : `Show ${formatNumber(DEVICE_PAGE)} more of ${formatNumber(ordered.length)} devices`}
          </button>
        </div>
      ) : null}
    </Card>
  )
}

/**
 * How fast the buffer fills or empties, from the polls of the last minute (lib/overview.ts); unknown for its first
 * few seconds, and again after the gateway restarts.
 */
const useBufferRate = (status: GatewayStatus) => {
  const samples = useRef<ReadonlyArray<BufferSample>>([])
  const [rate, setRate] = useState<number | undefined>(undefined)
  const rows = status.buffer?.rows
  useEffect(() => {
    if (rows === undefined) return
    samples.current = addSample(samples.current, { at: status.now, since: status.since, rows })
    setRate(bufferRate(samples.current))
  }, [rows, status.now, status.since])
  return rate
}

type Panel = "broker" | "devices" | "buffer" | "machine"

const panelTitles = { broker: "Broker", devices: "Devices", buffer: "Buffer", machine: "Machine" } as const

/**
 * A card that opens its details. The button is the card's label, stretched over the whole card (valid HTML, unlike
 * a card inside a button), so a click anywhere on it opens the dialog.
 */
const OverviewCard = ({
  label,
  title,
  note,
  extra,
  hint,
  bad,
  onOpen,
  cardRef
}: {
  readonly label: string
  readonly title: string
  readonly note: string
  readonly extra?: ReactNode
  /** The note's tooltip, when it needs explaining; the note itself otherwise (it may be cut off). */
  readonly hint?: string
  readonly bad: boolean
  readonly onOpen: () => void
  readonly cardRef: (element: HTMLDivElement | null) => void
}) => (
  <Card className="group relative transition-colors has-[button:hover]:bg-muted/40" ref={cardRef}>
    <CardHeader>
      <div className="flex items-center justify-between gap-2">
        <CardDescription>
          <button
            aria-haspopup="dialog"
            aria-label={`${label}: ${title}, ${note}. Details`}
            className="outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring"
            onClick={onOpen}
            type="button"
          >
            {label}
          </button>
        </CardDescription>
        <span
          aria-hidden="true"
          className="text-sm text-muted-foreground opacity-0 transition-opacity group-has-[button:hover]:opacity-100 group-has-[button:focus-visible]:opacity-100"
        >
          Details →
        </span>
      </div>
      <CardTitle className={`text-2xl tabular-nums ${bad ? "text-destructive" : ""}`}>{title}</CardTitle>
      <CardDescription className="truncate" title={hint ?? note}>
        {note}
      </CardDescription>
      {extra}
    </CardHeader>
  </Card>
)

const BrokerDetails = ({ status }: { readonly status: GatewayStatus }) => {
  const { broker, buffer } = status
  const connection = broker.connection
  return (
    <>
      <div className="flex flex-col gap-1">
        <p className={`text-xl font-semibold ${broker.connected ? "" : "text-destructive"}`}>
          {broker.connected
            ? broker.connectedAt === undefined
              ? "Connected"
              : `Connected since ${clockTime(broker.connectedAt, status.now)}`
            : broker.disconnectedSince !== undefined
              ? `Disconnected since ${sinceClock(broker.disconnectedSince, status.now)}`
              : broker.connectedAt === undefined
                ? "Not connected yet"
                : `Disconnected, last connected at ${clockTime(broker.connectedAt, status.now)}`}
        </p>
        {broker.connected || broker.lastError === undefined ? null : (
          <p className="font-mono text-sm break-words text-destructive">{broker.lastError}</p>
        )}
        {broker.connected ? null : (
          <p className="text-sm text-muted-foreground">
            {buffer === undefined
              ? "Values are lost until it is back: there is no buffer to keep them."
              : "Values wait in the buffer and go out once it is back."}
          </p>
        )}
      </div>
      {/* What the error means and what to check, with the way to the Broker form and the log. */}
      {broker.connected ? null : <BrokerHelp error={broker.lastError} url={broker.url} />}
      <Facts
        rows={[
          ["Broker", <span className="font-mono">{broker.url}</span>],
          !broker.connected &&
            broker.connectedAt !== undefined && ["Last connected", clockTime(broker.connectedAt, status.now)],
          // Sent on, not "reached the broker": during an outage into the buffer. The Messages tab counts arrivals.
          ["Values sent (to broker or buffer)", formatNumber(broker.published)],
          [
            "Could not publish",
            <span className={broker.publishFailures > 0 ? "text-destructive" : ""}>
              {formatNumber(broker.publishFailures)}
            </span>
          ],
          ["Reconnects", formatNumber(reconnects(broker.connects))],
          ["Failed connection attempts", formatNumber(broker.failedConnects)],
          connection !== undefined && ["MQTT version", connection.protocolVersion],
          connection !== undefined && ["Keep-alive", `${connection.keepAliveSeconds} s`],
          connection !== undefined && ["Retained messages", connection.retainAvailable ? "supported" : "not supported"],
          connection !== undefined && [
            "Largest message",
            connection.maximumPacketSize === undefined ? "no limit" : formatBytes(connection.maximumPacketSize)
          ]
        ]}
      />
      <p className="text-xs text-muted-foreground">Counts since the gateway started.</p>
      <Link className="text-sm underline-offset-4 hover:underline" href="/messages/">
        What it publishes →
      </Link>
    </>
  )
}

/** Devices the Devices card's details list under "Need a look". */
const ATTENTION_ROWS = 20

const DevicesDetails = ({
  status,
  onOpenDevice
}: {
  readonly status: GatewayStatus
  readonly onOpenDevice: (device: string) => void
}) => {
  const counts = deviceCounts(status.devices, status.now)
  const attention = byAttention(status.devices, status.now).filter((device) => {
    const tag = freshness(device, status.now)._tag
    return tag === "failing" || tag === "late"
  })
  // A site whose network is down has every device here: the first few, and how many more.
  const needLook = attention.slice(0, ATTENTION_ROWS)
  const states = [
    ["Answering", counts.live, ""],
    ["Starting", counts.starting, ""],
    ["Late", counts.late, counts.late > 0 ? "text-amber-600 dark:text-amber-400" : ""],
    ["Failing", counts.failing, counts.failing > 0 ? "text-destructive" : ""]
  ] as const
  return (
    <>
      <div className="grid grid-cols-4 gap-3">
        {states.map(([label, count, tone]) => (
          <div className="flex flex-col gap-0.5" key={label}>
            <span className={`text-2xl font-semibold tabular-nums ${tone}`}>{formatNumber(count)}</span>
            <span className="text-xs text-muted-foreground">{label}</span>
          </div>
        ))}
      </div>
      <Facts
        rows={protocolCounts(status.devices).map(
          ({ name, devices, points }) =>
            [
              name,
              `${formatNumber(devices)} ${devices === 1 ? "device" : "devices"} · ${formatNumber(points)} ${points === 1 ? "point" : "points"}`
            ] as const
        )}
      />
      {attention.length === 0 ? (
        <p className="text-sm text-muted-foreground">Every device answers.</p>
      ) : (
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">Need a look</h3>
          <ul className="divide-y rounded-lg border">
            {needLook.map((device) => {
              const state = freshness(device, status.now)
              return (
                <li key={device.id}>
                  <button
                    className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-muted/50"
                    onClick={() => onOpenDevice(device.id)}
                    type="button"
                  >
                    <span className="min-w-0">
                      <span className="block truncate font-mono">{device.id}</span>
                      <span className="block text-xs break-words text-muted-foreground">
                        {deviceLine(device, state, status.now)}
                      </span>
                    </span>
                    {deviceBadge(state)}
                  </button>
                </li>
              )
            })}
          </ul>
          {attention.length > needLook.length ? (
            <p className="text-sm text-muted-foreground">
              +{formatNumber(attention.length - needLook.length)} more: the Devices list has them first, 50 at a time.
            </p>
          ) : null}
        </div>
      )}
      <Link className="text-sm underline-offset-4 hover:underline" href="/points/">
        All points →
      </Link>
    </>
  )
}

const BufferDetails = ({ status, view }: { readonly status: GatewayStatus; readonly view: BufferView }) => {
  const { buffer } = status
  if (buffer === undefined)
    return (
      <>
        <p className="text-sm">
          There is no buffer, so values read while the broker is away are lost. A buffer keeps them on the
          gateway&apos;s disk and sends them once the broker is back.
        </p>
        <p className="text-sm text-muted-foreground">
          To add one, put a <code className="font-mono">buffer</code> block in the settings file and restart the
          gateway.
        </p>
        <Link className="text-sm underline-offset-4 hover:underline" href="/settings/">
          Settings →
        </Link>
      </>
    )
  const reasons = dropReasons(buffer.droppedBy)
  return (
    <>
      <div className="flex flex-col gap-1">
        <p className={`text-xl font-semibold tabular-nums ${view.bad ? "text-destructive" : ""}`}>{view.title}</p>
        <p className="text-sm text-muted-foreground">
          {view.note.charAt(0).toUpperCase() + view.note.slice(1)}
          {buffer.rows === 0 || buffer.rows >= buffer.maxRows
            ? "."
            : ` (${fillPercent(buffer.rows, buffer.maxRows)} full).`}
        </p>
        {buffer.disabled ? (
          <p className="text-sm text-destructive">
            The buffer could not be used, so values go straight to the broker and are lost while it is away.{" "}
            <Link className="underline underline-offset-4" href="/logs/">
              The log says why
            </Link>
            .
          </p>
        ) : null}
      </div>
      <Facts
        rows={[
          ["Holds up to", `${formatNumber(buffer.maxRows)} messages`],
          ["Stored", formatNumber(buffer.written)],
          ["Sent on later", formatNumber(buffer.delivered)],
          [
            "Dropped",
            <span className={buffer.dropped > 0 ? "text-destructive" : ""}>{formatNumber(buffer.dropped)}</span>
          ],
          ["Disk errors", formatNumber(buffer.failures)],
          status.host?.diskFreeBytes !== undefined && ["Disk free", formatBytes(status.host.diskFreeBytes)],
          ["File", <span className="font-mono">{buffer.path}</span>]
        ]}
      />
      {reasons.length === 0 ? null : (
        <ul className="flex flex-col gap-1 text-sm text-destructive">
          {reasons.map(({ reason, count, words }) => (
            <li key={reason}>
              {formatNumber(count)} dropped because {words}
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">Counts since the gateway started.</p>
    </>
  )
}

const ms = (value: number) => `${formatNumber(Math.round(value))} ms`

/** A reading the machine cannot give, said as such (`NOT_MEASURED`), muted. */
const notMeasured = (text: string) => <span className="text-muted-foreground">{text}</span>

/** The machine's last sample: its problems in machineProblems' words first, then every reading calmly. */
const MachineDetails = ({ status }: { readonly status: GatewayStatus }) => {
  const { host } = status
  if (host === undefined)
    return <p className="text-sm text-muted-foreground">The gateway samples the machine every 15 s; no sample yet.</p>
  const upMs = status.now - status.since
  const problems = machineProblems(host, upMs)
  const power = powerLabel(host)
  return (
    <>
      {problems.length === 0 ? (
        <p className="text-sm text-muted-foreground">{machineFine(host, upMs)}</p>
      ) : (
        <ul className="flex flex-col gap-1 text-sm text-amber-700 dark:text-amber-300">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}
      <Facts
        rows={[
          ["Processor", `${Math.round(host.cpuPercent)} % of one core`],
          ["Memory", formatBytes(host.memoryBytes)],
          ["JavaScript heap", formatBytes(host.heapBytes)],
          ["Event-loop lag", `${ms(host.eventLoopLagMs.p99)} (p99), up to ${ms(host.eventLoopLagMs.max)}`],
          [
            "Temperature",
            host.temperatureC === undefined
              ? notMeasured(NOT_MEASURED.temperature)
              : `${Math.round(host.temperatureC)} °C`
          ],
          ["Power supply", power === undefined ? notMeasured(NOT_MEASURED.power) : power],
          [
            "Disk free",
            host.diskFreeBytes === undefined ? notMeasured(NOT_MEASURED.disk) : formatBytes(host.diskFreeBytes)
          ],
          host.openFds !== undefined && ["Open files", formatNumber(host.openFds)],
          ["Clock steps", formatNumber(host.clockSteps)],
          ["Version", <span className="font-mono">{host.version}</span>],
          ["Node.js", <span className="font-mono">{host.node}</span>]
        ]}
      />
      <p className="text-xs text-muted-foreground">
        Sampled every 15 s; lag over the last minute; clock steps since the gateway started.
      </p>
    </>
  )
}

/**
 * The broker, the devices, the buffer and the machine at a glance; each card opens its details in a dialog that
 * grows out of it (a view transition where the browser has them).
 */
const Overview = ({
  status,
  stale,
  onOpenDevice
}: {
  readonly status: GatewayStatus
  readonly stale: boolean
  readonly onOpenDevice: (device: string) => void
}) => {
  const [open, setOpen] = useState<Panel | undefined>(undefined)
  const [morph, setMorph] = useState(false)
  const cards = useRef<Partial<Record<Panel, HTMLDivElement | null>>>({})
  const failing = status.devices.filter((device) => device.status === "failing").length
  const named = failingDevices(status.devices)
  const ok = status.devices.filter((device) => device.status === "ok").length
  const buffer = bufferView(status.buffer, status.broker.connected, useBufferRate(status))
  const machine = machineCard(status.host, status.now - status.since)
  const note = (text: string) => (stale ? "page is not reaching the gateway" : text)

  const openPanel = (panel: Panel) => {
    const transition = morphFrom(cards.current[panel] ?? null)
    setMorph(transition.morph)
    transition.open(() => setOpen(panel))
  }
  const closePanel = () => {
    if (open === undefined) return
    morphFrom(cards.current[open] ?? null).close(() => setOpen(undefined))
  }
  const cardProps = (panel: Panel) => ({
    onOpen: () => openPanel(panel),
    cardRef: (element: HTMLDivElement | null) => {
      cards.current[panel] = element
    }
  })

  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" data-skeleton="overview">
      <OverviewCard
        {...cardProps("broker")}
        bad={!status.broker.connected}
        extra={
          status.broker.connected ? null : (
            <CardDescription className={status.buffer === undefined ? "text-destructive" : ""}>
              {status.buffer === undefined ? "values are lost until it is back" : "values wait in the buffer"}
            </CardDescription>
          )
        }
        label="Broker"
        note={note(
          status.broker.connected
            ? `to ${status.broker.url}`
            : status.broker.disconnectedSince === undefined
              ? status.broker.url
              : `since ${sinceClock(status.broker.disconnectedSince, status.now)}`
        )}
        title={status.broker.connected ? "connected" : "disconnected"}
      />
      <OverviewCard
        {...cardProps("devices")}
        bad={failing > 0}
        extra={
          named.shown.length === 0 || stale ? null : (
            // Above the card's stretched button, so each opens its device rather than the card's details.
            <ul className="relative z-10 flex flex-col gap-0.5 text-sm">
              {named.shown.map((device) => (
                <li className="min-w-0 truncate" key={device.id}>
                  <a
                    aria-label={`${device.id}: ${device.why}, open the device`}
                    className="text-destructive underline-offset-4 hover:underline"
                    href={`?${new URLSearchParams({ device: device.id }).toString()}`}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return
                      event.preventDefault()
                      onOpenDevice(device.id)
                    }}
                  >
                    <span className="font-mono">{device.id}</span>: {device.why}
                  </a>
                </li>
              ))}
              {named.more === 0 ? null : <li className="text-muted-foreground">+{formatNumber(named.more)} more</li>}
            </ul>
          )
        }
        label="Devices"
        note={note(
          status.devices.length === 0
            ? "no devices on this gateway yet"
            : failing > 0
              ? `devices answering, ${failing} failing`
              : ok === status.devices.length
                ? "devices answering"
                : `devices answering, ${status.devices.length - ok} starting`
        )}
        title={status.devices.length === 0 ? "none" : `${ok}/${status.devices.length}`}
      />
      <OverviewCard
        {...cardProps("buffer")}
        bad={buffer.bad && !stale}
        extra={
          buffer.dropped === 0 ? null : (
            <CardDescription className="text-destructive">
              {formatNumber(buffer.dropped)} dropped since start
            </CardDescription>
          )
        }
        label="Buffer"
        note={note(buffer.note)}
        title={buffer.title}
      />
      <OverviewCard
        {...cardProps("machine")}
        bad={machine.bad && !stale}
        {...(machine.hint === undefined || stale ? {} : { hint: machine.hint })}
        label="Machine"
        note={note(machine.note)}
        title={machine.title}
      />
      {open === undefined ? null : (
        <DetailDialog morph={morph} onClose={closePanel} title={panelTitles[open]}>
          {open === "broker" ? (
            <BrokerDetails status={status} />
          ) : open === "devices" ? (
            <DevicesDetails
              onOpenDevice={(device) => {
                setOpen(undefined)
                onOpenDevice(device)
              }}
              status={status}
            />
          ) : open === "buffer" ? (
            <BufferDetails status={status} view={buffer} />
          ) : (
            <MachineDetails status={status} />
          )}
        </DetailDialog>
      )}
    </div>
  )
}

/**
 * The machine, only when it needs someone on site (lib/host.ts): a notice at the top of the page, since a weak
 * power supply or a hot Pi is often why the devices below fail. Nothing while all is fine.
 */
const MachineNotice = ({ host, upMs }: { readonly host: HostStatus; readonly upMs: number }) => {
  const problems = machineProblems(host, upMs)
  if (problems.length === 0) return null
  return (
    <div
      className="flex flex-col gap-1 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-700 dark:text-amber-300"
      role="status"
    >
      {problems.map((problem) => (
        <p key={problem}>{problem}</p>
      ))}
    </div>
  )
}

/** An alarm point in the banner: its name, a link to it on the Points tab, and its device. */
const AlarmPoint = ({ point }: { readonly point: PointInfo }) => (
  <>
    <Link
      className="underline-offset-4 hover:underline"
      href={`/points/${filterToSearch({ query: "", device: point.device }, pointKey(point))}`}
      title={pointKey(point)}
    >
      {point.name}
    </Link>{" "}
    <span className="font-mono text-xs opacity-80">on {point.device}</span>
  </>
)

/**
 * The alarm points that are on (lib/glance.ts), above everything else: how many, and each by name with its device,
 * a link to the point on the Points tab. An alarm whose value is stale (its device does not answer) is listed muted,
 * as its value is, and counted apart: it is only last known to be active. Without one known to be on now, the banner
 * is muted too. Nothing once every alarm is off: Recent events lists when each cleared.
 */
const AlarmNotice = ({
  alarms,
  events,
  now
}: {
  readonly alarms: ReadonlyArray<ShownAlarm>
  readonly events: ReadonlyArray<PageEvent>
  readonly now: number
}) => {
  if (alarms.length === 0) return null
  const lastKnown = alarms.filter((alarm) => alarm.lastKnown !== undefined).length
  const active = alarms.length - lastKnown
  return (
    <div
      data-skeleton="alarms"
      className={`flex flex-col gap-1 rounded-xl border px-4 py-3 text-sm ${
        active > 0 ? "border-destructive/40 bg-destructive/10 text-destructive" : "bg-muted/40 text-muted-foreground"
      }`}
      role={active > 0 ? "alert" : "status"}
    >
      <p className="font-semibold">{alarmCount(active, lastKnown)}</p>
      <ul className="flex flex-col gap-0.5">
        {alarms.map((alarm) => {
          const { point } = alarm
          const why = alarmNote(alarm, active)
          const trips = tripsNote(alarmTrips(events, point.device, point.id, now))
          const note = [why, trips].filter((part) => part !== undefined).join("; ")
          return (
            <li
              className={`min-w-0 truncate ${why === undefined ? "" : "text-muted-foreground"}`}
              data-stale={why === undefined ? undefined : ""}
              key={pointKey(point)}
            >
              <AlarmPoint point={point} />
              {note === "" ? null : <span>: {note}</span>}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/**
 * The catalog and the values the page shows: a few per listed device and every alarm point, asked for like the
 * Points tab's rows. Nothing until the catalog came; the rows show without values meanwhile.
 */
const useGlance = (
  status: GatewayStatus | undefined,
  limit: number,
  unreachable: boolean,
  opened: string | undefined
) => {
  const catalogLoad = useCatalog(status?.configSince)
  const catalog = catalogLoad._tag === "ok" ? catalogLoad.catalog : undefined
  const listedIds =
    status === undefined
      ? ""
      : listedDevices(status, limit)
          .listed.map((device) => device.id)
          .join(",")
  const byDevice = useMemo(() => pointsByDevice(catalog?.points ?? []), [catalog])
  // The open device's first points ride on the same values poll as the rows'.
  const keys = useMemo(() => {
    if (catalog === undefined || listedIds === "") return []
    const sheet = opened === undefined ? [] : (byDevice.get(opened) ?? []).slice(0, SHEET_POINTS).map(pointKey)
    return [...new Set([...glanceKeys(catalog.points, listedIds.split(",")), ...sheet])]
  }, [catalog, listedIds, opened, byDevice])
  const { readings, answered } = useValuesLoad(keys)
  if (catalog === undefined) return undefined
  return {
    answered,
    glance: { byDevice, readings, unreachable },
    points: catalog.points,
    alarms:
      status === undefined ? [] : shownAlarms(catalog.points, readings, devicesById(status), status.now, unreachable)
  }
}

/** Events the Recent events card lists before "Show all". */
const CARD_EVENTS = 10

const toneDot = {
  bad: "bg-destructive",
  warning: "bg-warning",
  good: "bg-success",
  neutral: "bg-muted-foreground/40"
} as const

/**
 * One event, one line: a dot for bad news, a warning or good news, the local time and what happened, with a muted
 * detail after it (when a recovered device was detected failing) and a muted note under it (what a flapping alarm
 * usually means). Above the newest failure of devices that stopped answering within seconds of each other, a line
 * says they likely share a cause (their host, when they all sit on one). An event about a device opens it.
 */
const EventRow = ({
  event,
  now,
  names,
  sharedCause,
  onOpenDevice
}: {
  readonly event: PageEvent
  readonly now: number
  readonly names: PointNames
  readonly sharedCause: string | undefined
  readonly onOpenDevice: (device: string) => void
}) => {
  const detail = eventDetail(event, now)
  const note = eventNote(event)
  const line = (
    <>
      <span aria-hidden="true" className={`mt-1.5 size-2 shrink-0 rounded-full ${toneDot[eventTone(event)]}`} />
      <span className="shrink-0 font-mono text-xs leading-5 text-muted-foreground tabular-nums">
        {clockTime(event.at, now)}
      </span>
      <span className="min-w-0 break-words">
        {eventSentence(event, names, now)}
        {detail === undefined ? null : (
          <span className="text-xs text-muted-foreground" title={eventDetailTitle(event)}>
            {" "}
            · {detail}
          </span>
        )}
        {note === undefined ? null : <span className="block text-xs text-muted-foreground">{note}</span>}
      </span>
    </>
  )
  const row = "flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1 text-left"
  const device =
    event.type === "device-failing" ||
    event.type === "device-recovered" ||
    event.type === "counter-went-back" ||
    event.type === "counter-jumped"
      ? event.device
      : undefined
  return (
    <>
      {sharedCause === undefined ? null : (
        <p className="mt-1 rounded-md bg-destructive/10 px-2 py-1 text-xs break-words">{sharedCause}</p>
      )}
      {device === undefined ? (
        <div className={row}>{line}</div>
      ) : (
        <button
          className={`${row} hover:bg-muted/50`}
          onClick={() => onOpenDevice(device)}
          title={`Open ${device}`}
          type="button"
        >
          {line}
        </button>
      )}
    </>
  )
}

/** The newest events, newest first, for the card: a few, so drawn as they are. */
const EventList = ({
  events,
  now,
  names,
  shared,
  onOpenDevice
}: {
  readonly events: ReadonlyArray<PageEvent>
  readonly now: number
  readonly names: PointNames
  /** The shared-cause lines by the event they go above (`sharedCauseNotes`). */
  readonly shared: ReadonlyMap<number, string>
  readonly onOpenDevice: (device: string) => void
}) => (
  <ul className="flex flex-col text-sm">
    {events.map((event) => (
      <li key={event.id}>
        <EventRow
          event={event}
          names={names}
          now={now}
          onOpenDevice={onOpenDevice}
          sharedCause={shared.get(event.id)}
        />
      </li>
    ))}
  </ul>
)

/** A row's height before it is drawn: one line of text and its padding. */
const EVENT_ROW_HEIGHT = 28

/**
 * Every event the gateway keeps, in the dialog: searchable and narrowed by kind (as the Logs tab is), and drawn only
 * where the dialog shows them (`useScrollRows`), so its full ring scrolls as lightly as ten.
 */
const AllEvents = ({
  status,
  known,
  events,
  names,
  shared,
  morph,
  onClose,
  onOpenDevice
}: {
  readonly status: GatewayStatus
  readonly known: KnownEvents | undefined
  readonly events: ReadonlyArray<PageEvent>
  readonly names: PointNames
  readonly shared: ReadonlyMap<number, string>
  readonly morph: boolean
  readonly onClose: () => void
  readonly onOpenDevice: (device: string) => void
}) => {
  const [filter, setFilter] = useState<EventFilter>("all")
  const [query, setQuery] = useState("")
  const found = useMemo(
    () => filterEvents(events, filter, query, names, status.now),
    [events, filter, query, names, status.now]
  )
  const counts = useMemo(() => eventCounts(events), [events])
  const keys = useMemo(() => found.map((event) => event.id), [found])
  const { list, range, offsets } = useScrollRows<HTMLOListElement>(keys, EVENT_ROW_HEIGHT)
  const narrowed = filter !== "all" || query.trim() !== ""
  const header = (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">
        Since the gateway started at {clockTime(status.since, status.now)}, newest first.
        {known !== undefined && known.dropped > 0
          ? ` It keeps the latest ${formatNumber(known.capacity)}; ${formatNumber(known.dropped)} older ones were let go.`
          : ""}
      </p>
      <div className="flex items-center gap-3">
        <div className="relative min-w-0 flex-1">
          <Input
            aria-label="Search the events"
            className={query === "" ? "" : "pr-20 [&::-webkit-search-cancel-button]:appearance-none"}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              // Esc clears a search first; the next one closes the dialog.
              if (event.key !== "Escape" || query === "") return
              event.preventDefault()
              event.stopPropagation()
              setQuery("")
            }}
            placeholder="Search devices, points, errors…"
            type="search"
            value={query}
          />
          {query === "" ? null : (
            <button
              className="absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center gap-1 rounded px-1.5 py-0.5 text-xs hover:bg-muted"
              onClick={() => setQuery("")}
              type="button"
            >
              <span aria-hidden="true">✕</span>
              Reset
            </button>
          )}
        </div>
        {narrowed ? (
          <p aria-live="polite" className="text-sm whitespace-nowrap text-muted-foreground tabular-nums">
            {formatNumber(found.length)} of {formatNumber(events.length)}
          </p>
        ) : null}
      </div>
      <div aria-label="Show" className="inline-flex flex-wrap self-start rounded-md border p-0.5" role="group">
        {eventFilters.map((candidate) => (
          <button
            aria-pressed={candidate.id === filter}
            className={`rounded px-2.5 py-1 text-xs ${
              candidate.id === filter ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground"
            }`}
            key={candidate.id}
            onClick={() => setFilter(candidate.id)}
            type="button"
          >
            {candidate.label} ({formatNumber(counts[candidate.id])})
          </button>
        ))}
      </div>
    </div>
  )
  return (
    <DetailDialog header={header} morph={morph} onClose={onClose} title="Events" wide>
      {found.length === 0 ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
          <p>{query.trim() === "" ? "No event of this kind." : "No event matches."}</p>
          <button
            className="font-medium text-foreground underline-offset-4 hover:underline"
            onClick={() => {
              setFilter("all")
              setQuery("")
            }}
            type="button"
          >
            Show every event
          </button>
        </div>
      ) : null}
      <ol aria-label="Events, newest first" className="flex flex-col text-sm" ref={list}>
        {range.start === 0 ? null : <li aria-hidden="true" style={{ height: offsets[range.start] }} />}
        {found.slice(range.start, range.end).map((event) => (
          <li data-row={event.id} key={event.id}>
            <EventRow
              event={event}
              names={names}
              now={status.now}
              onOpenDevice={onOpenDevice}
              sharedCause={shared.get(event.id)}
            />
          </li>
        ))}
        {range.end >= found.length ? null : (
          <li aria-hidden="true" style={{ height: (offsets[found.length] ?? 0) - (offsets[range.end] ?? 0) }} />
        )}
      </ol>
    </DetailDialog>
  )
}

/**
 * What happened lately (`/api/events`), newest first: devices that stopped answering and came back, the broker
 * going away and coming back, the buffer emptying. A fault that cleared before anyone looked still shows here.
 * "Show all" opens every event the gateway keeps.
 */
const RecentEvents = ({
  status,
  known,
  names,
  onOpenDevice
}: {
  readonly status: GatewayStatus
  readonly known: KnownEvents | undefined
  readonly names: PointNames
  readonly onOpenDevice: (device: string) => void
}) => {
  const [all, setAll] = useState(false)
  const [morph, setMorph] = useState(false)
  const card = useRef<HTMLDivElement>(null)
  // Events of an older run of the gateway are not shown against this one's start.
  const events = known?.since === status.since ? known.events : []
  const happened = events.some(isIncident)
  const hostOf = useMemo(() => hostsOf(status.devices), [status.devices])
  const brokerHost = brokerHostOf(status.broker.url)
  const shared = useMemo(() => sharedCauseNotes(events, hostOf, brokerHost), [events, hostOf, brokerHost])
  const open = () => {
    const transition = morphFrom(card.current)
    setMorph(transition.morph)
    transition.open(() => setAll(true))
  }
  const openDevice = (device: string) => {
    setAll(false)
    onOpenDevice(device)
  }
  return (
    <Card className="gap-0 py-0" data-skeleton="events" ref={card}>
      <div className="flex items-center justify-between gap-2 border-b px-5 py-4">
        <h2 className="leading-none font-semibold">Recent events</h2>
        {happened ? (
          <button
            aria-haspopup="dialog"
            className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            onClick={open}
            type="button"
          >
            Show all ({formatNumber(events.length)})
          </button>
        ) : null}
      </div>
      <div className="px-3 py-3">
        {happened ? (
          <EventList
            events={latestEvents(events, CARD_EVENTS)}
            names={names}
            now={status.now}
            onOpenDevice={onOpenDevice}
            shared={shared}
          />
        ) : (
          <p className="px-2 py-1 text-sm text-muted-foreground">{nothingYet(status.since, status.now)}</p>
        )}
      </div>
      {all ? (
        <AllEvents
          events={events}
          known={known}
          morph={morph}
          names={names}
          onClose={() => morphFrom(card.current).close(() => setAll(false))}
          onOpenDevice={openDevice}
          shared={shared}
          status={status}
        />
      ) : null}
    </Card>
  )
}

/** The open device in a URL query, if any. */
const deviceFromSearch = (query: string) => new URLSearchParams(query).get("device") ?? undefined

/**
 * The device open in the panel, from the URL (`?device=`), so a failing device can be linked; written back with
 * `replaceState` on open and close. A link to this page while it is open changes the URL under it: it follows.
 */
const useOpenDevice = () => {
  const search = useSearchParams().toString()
  const [opened, setOpened] = useState(() => deviceFromSearch(search))
  useEffect(() => setOpened(deviceFromSearch(search)), [search])
  const update = (device: string | undefined) => {
    setOpened(device)
    const query = device === undefined ? "" : `?${new URLSearchParams({ device }).toString()}`
    window.history.replaceState(null, "", `${window.location.pathname}${query}`)
  }
  return [opened, update] as const
}

/** How long the page waits for the rest once the status came, before it lays out without it (a request that fails). */
const LAYOUT_WAIT_MS = 5000

/**
 * Whether the page may lay out: once everything it shows has `settled`, or `LAYOUT_WAIT_MS` after it `started` (the
 * status came) when something does not come. Once true it stays true, so a later poll never takes the page away.
 */
const useFirstLayout = (started: boolean, settled: boolean) => {
  const [laidOut, setLaidOut] = useState(false)
  // Set while rendering (React's pattern for state that follows a prop), so the page lays out in this very render.
  if (settled && !laidOut) setLaidOut(true)
  useEffect(() => {
    if (!started || laidOut) return
    const timer = setTimeout(() => setLaidOut(true), LAYOUT_WAIT_MS)
    return () => clearTimeout(timer)
  }, [started, laidOut])
  return laidOut || settled
}

const StatusView = () => {
  const load = useGateway()
  const known = useGatewayEvents()
  const status = statusOf(load)
  const [deviceLimit, setDeviceLimit] = useState(DEVICE_ROWS)
  const [opened, setOpened] = useOpenDevice()
  const [morph, setMorph] = useState(false)
  const unreachable = load._tag === "unreachable"
  const glance = useGlance(status, deviceLimit, unreachable, opened)
  const config = useRunningConfig(status?.configSince)
  const catalogLoad = useCatalog(status?.configSince)
  const byDevice = useMemo(
    () => pointsByDevice(catalogLoad._tag === "ok" ? catalogLoad.catalog.points : []),
    [catalogLoad]
  )
  const pointNames: PointNames = (deviceId, pointId) =>
    byDevice.get(deviceId)?.find((point) => point.id === pointId)?.name
  // The setup guide: it leads without devices, and stays after the first save until it is closed (lib/first-run.ts).
  const [guide, setGuide] = useState(false)
  const deviceCount = status?.devices.length
  useEffect(() => {
    if (deviceCount === 0 || guideStarted()) setGuide(true)
  }, [deviceCount])

  // The page lays out once, with what it shows: the status, the catalog, the first values and the events. Laid out
  // as each came, the alarm banner and the devices' values would push the cards down one after the other.
  const laidOut = useFirstLayout(
    status !== undefined,
    status !== undefined &&
      // A gateway that stops answering meanwhile: the page shows what it has, and says so, rather than wait.
      (load._tag === "unreachable" ||
        (catalogLoad._tag !== "loading" && (glance?.answered ?? true) && known !== undefined))
  )

  // What the page has, once laid out, for the skeleton of its next load (lib/skeleton.ts).
  const shape = useRememberedShape(STATUS_SHAPE_KEY, parseStatusShape)
  const laidOutShape = ((): StatusShape | undefined => {
    if (status === undefined || !laidOut) return undefined
    const thisRun = known?.since === status.since ? known.events : []
    return {
      // The rows a load lists: the first few, not those added with "Show more".
      devices: status.devices.length === 0 ? 0 : listedDevices(status, DEVICE_ROWS).listed.length,
      events: thisRun.some(isIncident) ? latestEvents(thisRun, CARD_EVENTS).length : 0,
      alarms: glance?.alarms.length ?? 0
    }
  })()
  const shapeText = laidOutShape === undefined ? undefined : JSON.stringify(laidOutShape)
  useEffect(() => {
    if (shapeText !== undefined) rememberShape(STATUS_SHAPE_KEY, shapeText)
  }, [shapeText])
  const heights = useRememberedHeights(STATUS_SHAPE_KEY)
  // Not with every device shown: the next load lists the first few again.
  useRememberHeights(STATUS_SHAPE_KEY, laidOutShape !== undefined && deviceLimit === DEVICE_ROWS)

  const openDevice = (device: string) => {
    setMorph(canMorph())
    withTransition(() => setOpened(device))
  }
  /** Close the panel: it slides out, and focus goes to the row of the device it showed. */
  const closeDevice = () => {
    const shown = opened
    withTransition(() => setOpened(undefined), {
      updated: () => {
        if (shown === undefined) return
        document.querySelector<HTMLElement>(`[data-device="${CSS.escape(shown)}"]`)?.focus({ preventScroll: true })
      }
    })
  }

  if (load._tag === "unreachable" && status === undefined)
    return <p className="text-muted-foreground">The gateway does not answer.</p>
  // Until then, the page's skeleton in the shape it had last time, so the page takes its place without a jump.
  if (status === undefined || !laidOut)
    return shape === undefined ? null : <StatusSkeleton heights={heights} shape={shape} />

  const { listed } = listedDevices(status, deviceLimit)
  const device = opened === undefined ? undefined : status.devices.find((candidate) => candidate.id === opened)
  const index = device === undefined ? -1 : listed.indexOf(device)
  /** The next or previous listed device, in the open panel, without a transition: stepping should feel instant. */
  const step = (delta: 1 | -1) => {
    const next = listed[index + delta]
    if (next !== undefined) setOpened(next.id)
  }
  const configDevice = config?.devices.find((candidate) => candidate.id === opened)
  const thisRun = known?.since === status.since ? known.events : []

  return (
    <>
      {status.host === undefined ? null : <MachineNotice host={status.host} upMs={status.now - status.since} />}
      <AlarmNotice alarms={glance?.alarms ?? []} events={thisRun} now={status.now} />
      {showsGuide(status.devices.length, guide) ? <FirstRun onClose={() => setGuide(false)} status={status} /> : null}
      {status.devices.length === 0 ? null : (
        <>
          <Overview onOpenDevice={openDevice} stale={load._tag !== "ok"} status={status} />
          <Devices
            glance={glance?.glance}
            limit={deviceLimit}
            onOpen={openDevice}
            // From what is listed, which can be more than the limit (devices with a problem).
            onShowMore={() => setDeviceLimit(listedDevices(status, deviceLimit).listed.length + DEVICE_PAGE)}
            opened={opened}
            status={status}
          />
        </>
      )}
      <RecentEvents known={known} names={pointNames} onOpenDevice={openDevice} status={status} />
      {device === undefined ? null : (
        <DeviceSheet
          address={configDevice === undefined ? undefined : deviceAddress(configDevice)}
          device={device}
          events={known?.since === status.since ? deviceEvents(known.events, device.id) : []}
          shared={
            known?.since === status.since
              ? sharedFailure(known.events, device.id, hostsOf(status.devices), brokerHostOf(status.broker.url))
              : { context: {} }
          }
          morph={morph}
          now={status.now}
          onClose={closeDevice}
          onStep={step}
          points={catalogLoad._tag === "ok" ? (byDevice.get(device.id) ?? []) : undefined}
          position={index < 0 ? undefined : { index: index + 1, total: listed.length }}
          readings={glance?.glance.readings ?? new Map()}
          unreachable={unreachable}
        />
      )}
    </>
  )
}

/** `useSearchParams` needs a Suspense boundary in a static export: the prerendered page shows its fallback. */
const StatusPage = () => (
  // Nothing in the prerendered page: the skeleton needs this browser's last shape of the page, known only here.
  <Suspense fallback={null}>
    <StatusView />
  </Suspense>
)

export default StatusPage
