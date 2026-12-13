"use client"
/**
 * Finding Modbus TCP devices from the page: the gateway asks each address of a range (this machine's network when
 * none is given) for one register and for what the device says it is, and lists the units that answer. A unit whose
 * model the gateway's library knows comes with its points; any other with one placeholder point to replace. "Add"
 * opens it in the normal device form, where it is tested and saved. The scan only reads and saves nothing.
 */
import type { FoundModbusUnit, ScannedModbus } from "@ot-gateway/api"
import { MAX_SCAN_ADDRESSES, MAX_SCAN_UNIT_IDS } from "@ot-gateway/api"
import { Effect } from "effect"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { type DeviceDraft, scannedDevice } from "@/lib/device-editor"
import { formatNumber } from "@/lib/format"
import { unitFacts } from "@/lib/modbus-scan"
import { type Outcome, scanModbus } from "@/lib/setup-api"

type Step =
  | { readonly _tag: "ask" }
  | { readonly _tag: "scanning" }
  | { readonly _tag: "found"; readonly outcome: Outcome<ScannedModbus> }

/** One unit that answered: what it is, and the form it opens. */
const UnitRow = ({
  unit,
  onPicked
}: {
  readonly unit: FoundModbusUnit
  readonly onPicked: (draft: DeviceDraft) => void
}) => {
  const draft = unit.configured === undefined ? scannedDevice(unit.device, unit.known) : undefined
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2">
      <div className="min-w-0">
        <p className="truncate text-sm font-medium">{unit.name}</p>
        <p className="text-xs break-words text-muted-foreground">{unitFacts(unit)}</p>
        {unit.configured !== undefined ? null : unit.known ? (
          <p className="text-xs text-muted-foreground">
            A model the gateway knows: {formatNumber(unit.points ?? 0)} point{unit.points === 1 ? "" : "s"}, ready to
            test and save.
          </p>
        ) : draft === undefined ? (
          <p className="text-xs text-muted-foreground">
            It answered, but refused to read a register. Add it with Add Modbus device and the registers from its
            manual.
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">
            It answered, but the gateway has no register list for this model. The form opens with one placeholder point
            (register 0{unit.value === undefined ? "" : `, which reads ${formatNumber(unit.value)}`}): replace it with
            the registers from the device&apos;s manual.
          </p>
        )}
      </div>
      {draft === undefined ? null : (
        <Button size="sm" variant="outline" onClick={() => onPicked(draft)}>
          Add
        </Button>
      )}
    </li>
  )
}

export const ModbusScanPanel = ({
  onPicked,
  onCancel,
  onBusy
}: {
  /** The device to add, as the scan drafted it: opened in the device form. */
  readonly onPicked: (draft: DeviceDraft) => void
  readonly onCancel: () => void
  /** A scan is running: the dialog stays open until it ends, since the gateway runs it to its end either way. */
  readonly onBusy?: ((busy: boolean) => void) | undefined
}) => {
  const [range, setRange] = useState("")
  const [unitIds, setUnitIds] = useState("")
  const [step, setStep] = useState<Step>({ _tag: "ask" })
  const busy = step._tag === "scanning"
  useEffect(() => onBusy?.(busy), [busy, onBusy])
  const scan = () => {
    setStep({ _tag: "scanning" })
    void Effect.runPromise(scanModbus(range, unitIds)).then((outcome) => setStep({ _tag: "found", outcome }))
  }
  const found = step._tag === "found" ? step.outcome : undefined
  return (
    <div className="grid gap-4">
      <p className="text-sm text-muted-foreground">
        The gateway asks each address for one register and for what the device says it is, a few at a time. It only
        reads, and nothing is saved until you save a device.
      </p>
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          scan()
        }}
      >
        <div className="grid gap-1.5">
          <label className="text-sm font-medium" htmlFor="scan-range">
            Addresses <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <Input
            id="scan-range"
            value={range}
            placeholder="192.168.1.0/24, 192.168.1.10-40 or 192.168.1.20:1502"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setRange(event.target.value)}
            disabled={busy}
            aria-describedby="scan-range-help"
          />
          <p id="scan-range-help" className="text-xs text-muted-foreground">
            Left empty, the gateway asks its own network. Up to {formatNumber(MAX_SCAN_ADDRESSES)} addresses at a time;
            a port other than 502 goes with the address. A device this gateway reads already is not asked.
          </p>
        </div>
        <div className="grid gap-1.5">
          <label className="text-sm font-medium" htmlFor="scan-unit-ids">
            Unit ids <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <Input
            id="scan-unit-ids"
            value={unitIds}
            placeholder="1-16"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setUnitIds(event.target.value)}
            disabled={busy}
            aria-describedby="scan-unit-ids-help"
          />
          <p id="scan-unit-ids-help" className="text-xs text-muted-foreground">
            Only for devices behind a Modbus gateway, which answer on their own unit ids: give the gateway&apos;s
            address above and up to {formatNumber(MAX_SCAN_UNIT_IDS)} unit ids, as 1,2,5 or 1-16.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={busy}>
            {busy ? "Scanning… (up to 25 seconds)" : "Find devices"}
          </Button>
          <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        </div>
      </form>
      {found === undefined ? null : found._tag !== "ok" ? (
        <p className="text-sm break-words text-destructive" role="alert">
          {found._tag === "busy" ? `Try again in a moment: ${found.message}` : found.message}
        </p>
      ) : (
        <div className="grid gap-2" role="status">
          <p className="text-sm break-words">
            {found.value.nothing ??
              `${formatNumber(found.value.units.length)} device${found.value.units.length === 1 ? "" : "s"} answered on ${found.value.asked} (${formatNumber(found.value.addresses)} address${found.value.addresses === 1 ? "" : "es"} asked):`}
          </p>
          <ul className="grid gap-1.5">
            {found.value.units.map((unit) => (
              <UnitRow key={`${unit.host}:${unit.port}/${unit.unitId}`} unit={unit} onPicked={onPicked} />
            ))}
          </ul>
          {found.value.notes.map((note) => (
            <p key={note} className="text-xs break-words text-muted-foreground">
              {note}
            </p>
          ))}
        </div>
      )}
    </div>
  )
}
