"use client"
/**
 * The gateway's status page (apps/web) in a browser window, as HTML: its header with the Alarms badge and Live, the
 * tabs, the Broker, Devices, Buffer and Machine cards, the Devices list and Recent events, on the site's own theme.
 * One device stopped answering, so the picture shows what the page is for; the other values move every few seconds
 * and light up when they change, as on the real page. Keep it in step with apps/web/src/app/page.tsx.
 */
import { ChevronRight } from "lucide-react"
import type * as React from "react"
import { useEffect, useState } from "react"

type Point = {
  readonly id: string
  readonly name: string
  readonly value: number
  readonly decimals: number
  readonly unit: string
}

type Device = {
  readonly id: string
  readonly protocol: string
  readonly line: string
  /** The badge of a failing device: why, in a word or two. */
  readonly failing?: string
  readonly points: ReadonlyArray<Point>
}

const devices: ReadonlyArray<Device> = [
  {
    id: "pv-inverter",
    protocol: "Modbus TCP",
    line: "read every 5 s",
    points: [
      { id: "ac-power", name: "AC power", value: 5.8, decimals: 2, unit: "kW" },
      { id: "energy-today", name: "Energy today", value: 23.4, decimals: 2, unit: "kWh" }
    ]
  },
  {
    id: "energy-meter",
    protocol: "Modbus TCP",
    line: "read every 5 s",
    points: [
      { id: "active-power", name: "Active power", value: 32.7, decimals: 2, unit: "kW" },
      { id: "energy", name: "Energy counter", value: 22343, decimals: 0, unit: "kWh" }
    ]
  },
  {
    id: "heat-pump",
    protocol: "BACnet/IP",
    line: "read every 30 s · no data since 10:37:12 (4 min)",
    failing: "no reply",
    points: [
      { id: "flow-temp", name: "Flow temperature", value: 35.2, decimals: 2, unit: "°C" },
      { id: "return-temp", name: "Return temperature", value: 30.1, decimals: 2, unit: "°C" }
    ]
  }
]

/** Newest first, in the words the Recent events card uses (apps/web/src/lib/events.ts). */
const events: ReadonlyArray<readonly [time: string, tone: "bad" | "good" | "quiet", text: string]> = [
  ["10:41:07", "bad", "heat-pump stopped answering: no reply, last read 10:37:12"],
  ["09:02:44", "good", "energy-meter answering again: no data 09:01:58–09:02:40 (42 s)"],
  ["08:15:03", "good", "Connected to the broker"]
]

const tabs = ["Status", "Points", "Messages", "Logs", "Settings"] as const

/** How far each live value may wander from its start, so the numbers stay believable. */
const wander: Readonly<Record<string, number>> = {
  "ac-power": 0.4,
  "energy-today": 0,
  "active-power": 2.5,
  energy: 0
}

const TICK_MS = 3000

/** Every tick, one live point gets a new value; `tick` keys the flash so it replays. */
const useLiveValues = () => {
  const [tick, setTick] = useState(0)
  const [values, setValues] = useState<Readonly<Record<string, number>>>({})
  const [changed, setChanged] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
    const live = devices.filter((device) => device.failing === undefined)
    // The count lives here, not in a state updater, so React may run updaters twice (StrictMode) without a counter
    // stepping twice.
    let next = 0
    const timer = setInterval(() => {
      next += 1
      setTick(next)
      const device = live[next % live.length]
      if (device === undefined) return
      const point = device.points[Math.floor(next / live.length) % device.points.length]
      if (point === undefined) return
      const key = `${device.id}/${point.id}`
      const range = wander[point.id] ?? 0
      const value =
        point.id === "energy" || point.id === "energy-today" ? undefined : point.value + (Math.random() * 2 - 1) * range
      const step = point.id === "energy" ? 1 : 0.01
      setValues((current) => ({ ...current, [key]: value ?? (current[key] ?? point.value) + step }))
      setChanged(key)
    }, TICK_MS)
    return () => clearInterval(timer)
  }, [])

  return { tick, values, changed }
}

const Card = ({ children, className = "" }: { readonly children: React.ReactNode; readonly className?: string }) => (
  <div className={`bg-fd-card rounded-lg border ${className}`}>{children}</div>
)

const Badge = ({ failing }: { readonly failing: string | undefined }) =>
  failing === undefined ? (
    <span className="rounded-md bg-[var(--status-good)] px-1.5 py-0.5 text-[0.65rem] leading-none font-medium text-black">
      ok
    </span>
  ) : (
    <span className="rounded-md bg-[var(--status-critical)] px-1.5 py-0.5 text-[0.65rem] leading-none font-medium text-[var(--status-critical-on)]">
      {failing}
    </span>
  )

const Overview = ({
  label,
  value,
  note,
  bad = false
}: {
  readonly label: string
  readonly value: string
  readonly note: string
  readonly bad?: boolean
}) => (
  <Card className="min-w-0 p-3">
    <p className="text-fd-muted-foreground text-[0.7rem]">{label}</p>
    <p className="mt-0.5 truncate text-base font-semibold tabular-nums">{value}</p>
    <p
      className={`mt-0.5 truncate text-[0.7rem] ${bad ? "text-[var(--status-critical-text)]" : "text-fd-muted-foreground"}`}
    >
      {note}
    </p>
  </Card>
)

const dot = {
  bad: "bg-[var(--status-critical)]",
  good: "bg-[var(--status-good)]",
  quiet: "bg-fd-border"
} as const

export const StatusMock = () => {
  const { tick, values, changed } = useLiveValues()

  return (
    <div className="viz product-picture bg-fd-background overflow-hidden rounded-xl border shadow-2xl shadow-black/20">
      <div className="bg-fd-card flex items-center gap-3 border-b px-3 py-2">
        <span aria-hidden="true" className="flex gap-1.5">
          <span className="bg-fd-border size-2.5 rounded-full" />
          <span className="bg-fd-border size-2.5 rounded-full" />
          <span className="bg-fd-border size-2.5 rounded-full" />
        </span>
        <span className="bg-fd-background text-fd-muted-foreground mx-auto rounded-md border px-3 py-0.5 font-mono text-[0.7rem]">
          127.0.0.1:8080
        </span>
        <span aria-hidden="true" className="w-[2.75rem]" />
      </div>

      <div
        aria-label="The gateway's status page: the broker connected, two of three devices answering, the heat pump timing out"
        className="p-4 text-xs md:p-5"
        role="img"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold">OT Gateway</p>
            <p className="text-fd-muted-foreground truncate text-[0.7rem]">
              site-1 / building-a · gateway main · version v0.31.0 · up 12 days
            </p>
          </div>
          <span className="flex shrink-0 items-center gap-1.5">
            <span className="rounded-md border px-2 py-0.5 text-[0.7rem] font-medium tabular-nums">Alarms 0</span>
            <span className="flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[0.7rem] font-medium">
              <span className="size-1.5 rounded-full bg-[var(--status-good)] motion-safe:animate-pulse" /> Live
            </span>
          </span>
        </div>

        <div className="mt-3 mb-4 flex gap-4 overflow-hidden border-b text-[0.75rem]">
          {tabs.map((tab, index) => (
            <span
              className={`-mb-px shrink-0 pb-1.5 ${index === 0 ? "border-fd-foreground border-b-2 font-medium" : "text-fd-muted-foreground"}`}
              key={tab}
            >
              {tab}
            </span>
          ))}
        </div>

        <div className="grid grid-cols-2 gap-2 md:grid-cols-4 md:gap-3">
          <Overview label="Broker" note="to mqtts://broker.example.com" value="connected" />
          <Overview bad label="Devices" note="devices answering, 1 failing" value="2/3" />
          <Overview label="Buffer" note="values go straight to the broker" value="Nothing waiting" />
          <Overview label="Machine" note="CPU 4 % · 212 MB memory · 48 °C" value="ok" />
        </div>

        <Card className="mt-2 md:mt-3">
          <div className="flex items-center justify-between border-b px-3 py-2">
            <span className="text-[0.8rem] font-semibold">Devices</span>
            <span className="text-fd-muted-foreground text-[0.7rem]">All points</span>
          </div>
          {devices.map((device) => (
            <div
              className={`grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 border-b px-3 py-2 last:border-b-0 ${
                device.failing === undefined ? "" : "bg-[var(--status-critical)]/5"
              }`}
              key={device.id}
            >
              <div className="min-w-0">
                <p className="font-mono text-[0.8rem]">{device.id}</p>
                <p
                  className={`truncate text-[0.65rem] ${device.failing === undefined ? "text-fd-muted-foreground" : "text-[var(--status-critical-text)]"}`}
                >
                  {device.protocol} · {device.line}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-fd-muted-foreground hidden text-[0.7rem] sm:inline">
                  {device.points.length} points
                </span>
                <Badge failing={device.failing} />
                <ChevronRight aria-hidden="true" className="text-fd-muted-foreground size-3.5" />
              </div>
              <ul className="col-span-full flex min-w-0 flex-wrap gap-x-4 gap-y-0.5 text-[0.7rem]">
                {device.points.map((point) => {
                  const key = `${device.id}/${point.id}`
                  const value = values[key] ?? point.value
                  return (
                    <li className="flex min-w-0 items-baseline gap-1" key={key}>
                      <span className="text-fd-muted-foreground truncate">{point.name}</span>
                      <span
                        className={`-mx-0.5 rounded px-0.5 font-mono whitespace-nowrap tabular-nums ${
                          device.failing === undefined ? "" : "text-fd-muted-foreground opacity-60"
                        } ${changed === key ? "value-tick" : ""}`}
                        key={changed === key ? `${key}-${tick}` : key}
                      >
                        {value.toLocaleString("en-US", {
                          maximumFractionDigits: point.decimals,
                          minimumFractionDigits: point.decimals
                        })}{" "}
                        <span className="text-fd-muted-foreground">{point.unit}</span>
                      </span>
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
        </Card>

        <Card className="mt-2 md:mt-3">
          <div className="flex items-center justify-between border-b px-3 py-2">
            <span className="text-[0.8rem] font-semibold">Recent events</span>
            <span className="text-fd-muted-foreground text-[0.7rem]">Show all (12)</span>
          </div>
          <ul className="space-y-1 px-3 py-2">
            {events.map(([time, tone, text]) => (
              <li className="flex min-w-0 items-center gap-2 text-[0.7rem]" key={time}>
                <span className={`size-1.5 shrink-0 rounded-full ${dot[tone]}`} />
                <span className="text-fd-muted-foreground shrink-0 font-mono tabular-nums">{time}</span>
                <span className="truncate">{text}</span>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </div>
  )
}
