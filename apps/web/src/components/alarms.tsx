"use client"
/**
 * The Alarms badge beside Live in the header, on every tab: how many alarms are on, red while any is, and a dialog
 * that says which, since when, which ones are only last known (their device does not answer) and which went off in
 * the last 15 minutes. The badge keeps its place and size whatever happens, so nothing on the page moves when an
 * alarm comes and goes (lib/alarms.ts).
 */
import type { GatewayStatus } from "@ot-gateway/api"
import Link from "next/link"
import { useMemo, useRef, useState } from "react"
import { useCatalog } from "@/components/catalog"
import { DetailDialog, morphFrom } from "@/components/detail-dialog"
import { badgeVariants } from "@/components/ui/badge"
import { type Load, statusOf } from "@/components/live"
import { activeAlarmCount, type AlarmRow, alarmRows, alarmsHeadline } from "@/lib/alarms"
import { formatNumber } from "@/lib/format"
import { filterToSearch, noFilter, pointKey } from "@/lib/points"

const rowTone = { active: "text-destructive", lastKnown: "text-muted-foreground", recent: "text-muted-foreground" }

const AlarmsDialog = ({
  status,
  rows,
  morph,
  onClose
}: {
  readonly status: GatewayStatus
  readonly rows: ReadonlyArray<AlarmRow>
  readonly morph: boolean
  readonly onClose: () => void
}) => {
  // The points' names: the catalog is asked for once per config and kept, so this is at once after the Status tab.
  const catalogLoad = useCatalog(status.configSince)
  const names = useMemo(
    () =>
      new Map(
        catalogLoad._tag === "ok" ? catalogLoad.catalog.points.map((point) => [pointKey(point), point.name]) : []
      ),
    [catalogLoad]
  )
  return (
    <DetailDialog morph={morph} onClose={onClose} title="Alarms">
      <p className={`text-xl font-semibold ${activeAlarmCount(rows) > 0 ? "text-destructive" : ""}`}>
        {alarmsHeadline(rows)}
      </p>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No alarm point is on, or was raised in the last 15 minutes. Recent events lists every alarm since the gateway
          started, and when it cleared.
        </p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {rows.map((row) => {
            const key = pointKey({ device: row.alarm.device, id: row.alarm.point })
            const name = names.get(key) || row.alarm.point
            return (
              <li className="flex items-start gap-3 px-3 py-2 text-sm" data-state={row.state} key={key}>
                <span
                  aria-hidden="true"
                  className={`mt-1.5 size-2 shrink-0 rounded-full ${row.state === "active" ? "bg-destructive" : row.state === "lastKnown" ? "bg-warning" : "bg-muted-foreground/40"}`}
                />
                <span className="min-w-0">
                  <Link
                    className={`underline-offset-4 hover:underline ${rowTone[row.state]}`}
                    href={`/points/${filterToSearch({ ...noFilter, device: row.alarm.device }, key)}`}
                    onClick={onClose}
                    title={key}
                  >
                    {name}
                  </Link>{" "}
                  <span className="font-mono text-xs text-muted-foreground">on {row.alarm.device}</span>
                  <span className="block text-xs break-words text-muted-foreground">{row.note}</span>
                </span>
              </li>
            )
          })}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">
        Every alarm point, on or off, is on the Points tab; when each was raised and cleared, in Recent events.
      </p>
    </DetailDialog>
  )
}

/** The badge: "Alarms 0" plain, "Alarms 2" red; nothing until the first status, as the Live badge. */
export const AlarmsBadge = ({ load }: { readonly load: Load }) => {
  const [open, setOpen] = useState(false)
  const [morph, setMorph] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const status = statusOf(load)
  const rows = useMemo(
    () =>
      status === undefined
        ? []
        : alarmRows(status.alarms ?? [], status.devices, status.now, load._tag === "unreachable"),
    [status, load._tag]
  )
  if (status === undefined) return null
  const active = activeAlarmCount(rows)
  return (
    <>
      <button
        aria-haspopup="dialog"
        aria-label={`Alarms: ${alarmsHeadline(rows)}. Details`}
        className={`${badgeVariants({ variant: active > 0 ? "destructive" : "outline" })} touch-target overflow-visible cursor-pointer tabular-nums ${active > 0 ? "hover:bg-destructive/90" : "hover:bg-muted"}`}
        onClick={() => {
          const transition = morphFrom(button.current)
          setMorph(transition.morph)
          transition.open(() => setOpen(true))
        }}
        ref={button}
        type="button"
      >
        Alarms {formatNumber(active)}
      </button>
      {/* What the banner's role="alert" used to say: read out when alarms come on, change or go. */}
      <span aria-live="polite" className="sr-only">
        {active > 0 ? alarmsHeadline(rows) : ""}
      </span>
      {open ? (
        <AlarmsDialog
          morph={morph}
          onClose={() => morphFrom(button.current).close(() => setOpen(false))}
          rows={rows}
          status={status}
        />
      ) : null}
    </>
  )
}
