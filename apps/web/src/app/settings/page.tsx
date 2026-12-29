"use client"

/**
 * The Settings tab: the gateway's running config (`/api/config`), every default filled in. When the gateway lets
 * this page edit (`/api/config/edit`), the Gateway, Broker, Buffer and History cards have an Edit button
 * (components/settings-editor.tsx; a buffer or history that is off has Turn on), a save's note and the Gateway card
 * have Undo (components/undo-dialog.tsx: back to the config from before the last change), and the Devices card adds a Modbus TCP or BACnet/IP device, edits or removes one
 * (components/device-editor.tsx), finds BACnet devices and picks their objects (components/discover-panel.tsx), finds Modbus devices on a range
 * (components/modbus-scan-panel.tsx), or
 * adds the devices of an uploaded points list or EDE file (components/import-panel.tsx). Every save writes the config
 * file and the gateway applies it without a restart; the saved note stays until it is dismissed or the next edit
 * starts, so nothing moves under the pointer, and while the setup guide runs, it links back to it.
 * The Gateway card names the config file a save writes (the one before kept as `.bak`). When the gateway does not
 * let the page edit, the page says why and what to change. A card's Edit opens its form in a dialog
 * over the page, so the cards never move. The status page's own block and the BACnet/IP block have no card for now;
 * the BACnet/IP form opens from Find BACnet devices, where a port or broadcast address may be what to change.
 *
 * Last, the certificate files the config names with their dates (components/certificates-card.tsx), when it names any.
 *
 * The Devices card's forms (add, edit, find, upload) open in a dialog too, so the list never moves under the pointer.
 *
 * Links open a form: `?add=modbus-tcp` or `?add=bacnet-ip` (a new device), `?edit=<device id>`, `?find=1`,
 * `?upload=1`, `?broker=1` opens the Broker form and `?bacnet=1` the BACnet/IP form. A device form opened this way, or
 * from Find BACnet devices, has its first field focused.
 */
import type { ConfigEntry, ConfigView, EditStatus } from "@ot-gateway/api"
import Link from "next/link"
import { useEffect, useRef, useState } from "react"
import { CertificatesCard } from "@/components/certificates-card"
import { DetailDialog, factsGrid, factValue } from "@/components/detail-dialog"
import { DeviceEditor } from "@/components/device-editor"
import { DiscoverPanel } from "@/components/discover-panel"
import { ModbusScanPanel } from "@/components/modbus-scan-panel"
import { ImportPanel } from "@/components/import-panel"
import { EditDialog } from "@/components/settings-editor"
import { UndoDialog } from "@/components/undo-dialog"
import {
  rememberShape,
  SettingsSkeleton,
  useRememberedHeights,
  useRememberedShape,
  useRememberHeights
} from "@/components/skeleton"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { isEditableProtocol } from "@/lib/device-editor"
import { type DevicePanel, panelFromLink, panelTitle } from "@/lib/device-panel"
import { type EditCard, isEditCard } from "@/lib/editor"
import { guideStarted } from "@/lib/first-run"
import { fetchEditStatus, fetchPrevious } from "@/lib/editor-api"
import { formatNumber } from "@/lib/format"
import {
  deviceAddress,
  deviceColumns,
  duration,
  fileName,
  formatSetting,
  isPathSetting,
  sectionTitle,
  settingLabel,
  splitTuning
} from "@/lib/settings"
import { parseSettingsShape, SETTINGS_SHAPE_KEY, type SettingsShape } from "@/lib/skeleton"
import { fetchConfig, protocolName, settle } from "@/lib/status"

/** A file by its name, the whole path behind a toggle, so a narrow card does not wrap a folder name over lines. */
const PathValue = ({ path, title = path }: { readonly path: string; readonly title?: string }) => (
  <details>
    <summary className="cursor-pointer font-mono" title={title}>
      {fileName(path)}
    </summary>
    <code className="font-mono text-xs break-all">{path}</code>
  </details>
)

/** One setting of a card: its label and value, a file by its name with the whole path behind a toggle. */
const SettingRow = ({ entry }: { readonly entry: ConfigEntry }) => (
  <div className="contents">
    <dt className="text-muted-foreground" title={entry.key}>
      {settingLabel(entry.key)}
    </dt>
    <dd className={factValue}>
      {isPathSetting(entry.key) && typeof entry.value === "string" ? (
        <PathValue path={entry.value} />
      ) : (
        formatSetting(entry.key, entry.value)
      )}
    </dd>
  </div>
)

/** Settings on one line: "Label: value · Label: value". */
const describe = (entries: ReadonlyArray<ConfigEntry>) =>
  entries.map((entry) => `${settingLabel(entry.key)}: ${formatSetting(entry.key, entry.value)}`).join(" · ")

/** Protocol tuning (pacing, request sizes, retries): collapsed, since the defaults suit nearly every device. */
const Advanced = ({ entries }: { readonly entries: ReadonlyArray<ConfigEntry> }) =>
  entries.length === 0 ? null : (
    <details className="mt-3 text-sm">
      <summary className="cursor-pointer text-muted-foreground">Advanced</summary>
      <dl className={`mt-2 ${factsGrid}`}>
        {entries.map((entry) => (
          <SettingRow key={entry.key} entry={entry} />
        ))}
      </dl>
    </details>
  )

/** Try again after this long when the config did not come. */
const RETRY_MS = 5000

/** How long a panel opened by a link may take to show its first field (the form reads the config file first). */
const REVEAL_WAIT_MS = 3000

type ConfigLoad =
  | { readonly _tag: "loading" }
  | { readonly _tag: "ok"; readonly config: ConfigView }
  | { readonly _tag: "failed"; readonly message: string }

/**
 * The config and the edit status this tab had last, kept across tab switches (the layout stays mounted, the pages do
 * not): coming back shows them at once, as they were, while they are asked for again.
 */
let lastConfig: ConfigView | undefined
let lastEdit: EditStatus | undefined

/** The config, asked for until it comes once, and again after each `reload` (a save). */
const useConfig = (reload: number) => {
  const [load, setLoad] = useState<ConfigLoad>(() =>
    lastConfig === undefined ? { _tag: "loading" } : { _tag: "ok", config: lastConfig }
  )
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const ask = () =>
      settle(fetchConfig).then((result) => {
        if (cancelled) return
        if (result._tag === "Success") {
          lastConfig = result.success
          return setLoad({ _tag: "ok", config: result.success })
        }
        // A config already shown stays while the gateway does not answer; the header's badge says it is unreachable.
        setLoad((previous) => (previous._tag === "ok" ? previous : { _tag: "failed", message: result.failure.message }))
        timer = setTimeout(() => void ask(), RETRY_MS)
      })
    void ask()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [reload])
  return load
}

/**
 * Whether this page may edit, asked for once and after each save: `edit` is undefined until it comes (or if it never
 * does); `asked` says the first answer, or its failure, is in, so the page does not lay out without its Edit buttons
 * and then again with them.
 */
const useEditStatus = (reload: number) => {
  const [edit, setEdit] = useState<EditStatus | undefined>(() => lastEdit)
  const [asked, setAsked] = useState(() => lastEdit !== undefined)
  useEffect(() => {
    let cancelled = false
    void settle(fetchEditStatus).then((result) => {
      if (cancelled) return
      if (result._tag === "Success") {
        lastEdit = result.success
        setEdit(result.success)
      } else {
        // An answer from before is no promise the page may still edit: no Edit buttons until one comes.
        lastEdit = undefined
        setEdit(undefined)
      }
      setAsked(true)
    })
    return () => {
      cancelled = true
    }
  }, [reload])
  return { edit, asked }
}

/**
 * Whether there is a config to go back to (a `.bak` that differs from the file), asked for after each save: a
 * save's note offers Undo only then. The first save over the config `ot-gateway init` wrote keeps no backup.
 */
const useUndoAvailable = (reload: number, canEdit: boolean) => {
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    if (!canEdit) return setAvailable(false)
    let cancelled = false
    void settle(fetchPrevious).then((result) => {
      if (!cancelled) setAvailable(result._tag === "Success" && result.success.available)
    })
    return () => {
      cancelled = true
    }
  }, [reload, canEdit])
  return available
}

/** Blocks a config can leave out, and what that means. */
const offWhenMissing: ReadonlyArray<readonly [string, string]> = [
  ["buffer", "Off: values read while the broker is away are lost."],
  ["history", "Off: the point panel shows no history."]
]

/** The cards with an Edit button. */
const editable = (key: string): EditCard | undefined => (isEditCard(key) ? key : undefined)

/** The element a card is shown in. */
const cardElementId = (key: string) => `settings-${key}`

/** The element the Devices dialog shows its form in, to focus its first field. */
const DEVICE_FORM_ID = "settings-device-form"

/** The Devices card's heading: the focus goes there after a save, when the button that opened the form may be gone. */
const DEVICES_HEADING_ID = "settings-devices-heading"

/** The first field a person types into, in `element`. */
const firstField = (element: HTMLElement) =>
  element.querySelector<HTMLElement>(
    "input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled])"
  )

/**
 * Focus the first field in the element with `id` once it shows (a form reads the config file before it has fields),
 * without scrolling the page behind the dialog. Done once per call to `reveal`.
 */
const useReveal = () => {
  const [target, setTarget] = useState<{ readonly id: string; readonly at: number } | undefined>(undefined)
  useEffect(() => {
    if (target === undefined) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const started = Date.now()
    const attempt = () => {
      const element = document.getElementById(target.id)
      const field = element === null ? null : firstField(element)
      if (field !== null) return field.focus({ preventScroll: true })
      if (Date.now() - started < REVEAL_WAIT_MS) timer = setTimeout(attempt, 50)
    }
    timer = setTimeout(attempt, 0)
    return () => {
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [target])
  return (id: string) => setTarget({ id, at: Date.now() })
}

/** A save's result on its card: shown until it is dismissed or the next edit starts. */
interface Saved {
  readonly card: string
  readonly message: string
}

const SavedNote = ({
  saved,
  card,
  onDismiss,
  onUndo
}: {
  readonly saved: Saved | undefined
  readonly card: string
  readonly onDismiss: () => void
  /** Opens Undo, when the page may edit: what the save replaced is the backup now. */
  readonly onUndo: (() => void) | undefined
}) =>
  saved?.card === card ? (
    <div
      role="status"
      className="mb-3 flex items-start gap-2 rounded-md border border-success/40 py-2 pr-1 pl-3 text-sm"
    >
      <p className="min-w-0 flex-1 break-words">
        {saved.message}
        {/* Someone setting the gateway up came from the Status tab's guide: lead them back to its next step. */}
        {guideStarted() ? (
          <>
            {" "}
            <Link className="underline underline-offset-4" href="/">
              Back to the setup guide
            </Link>
          </>
        ) : null}
      </p>
      {onUndo === undefined ? null : (
        <Button size="sm" variant="ghost" className="-my-1 h-7 shrink-0 px-2 text-xs" onClick={onUndo}>
          Undo
        </Button>
      )}
      <Button size="sm" variant="ghost" className="-my-1 h-7 shrink-0 px-2 text-xs" onClick={onDismiss}>
        Dismiss
      </Button>
    </div>
  ) : null

/**
 * Blocks the Settings tab shows no card for, for now: `status` is changed in the config file, and the BACnet/IP form
 * opens from Find BACnet devices (and `?bacnet=1`).
 */
const hidden: ReadonlySet<string> = new Set(["status", "bacnet"])

/** The Gateway card's Undo button: the focus goes back to it when a save's note, which also opens Undo, is gone. */
const UNDO_BUTTON_ID = "settings-undo"

/** The id of a card's Edit button. */
const editButtonId = (card: EditCard) => `settings-edit-${card}`

/** The page's shape as it lays out with `config` and `edit`, for its next skeleton. */
const settingsShape = (config: ConfigView, edit: EditStatus | undefined): SettingsShape => {
  const present = new Set(config.sections.map((section) => section.key))
  const filePath = edit !== undefined && edit.path.trim() !== ""
  return {
    cards: [
      ...config.sections
        .filter((section) => !hidden.has(section.key))
        .map((section) => {
          const { main, advanced } = splitTuning(section.entries)
          const extra =
            (section.key === "gateway" && filePath) || (section.key === "mqtt" && edit?.password !== undefined) ? 1 : 0
          return { rows: main.length + extra, advanced: advanced.length > 0 }
        }),
      ...offWhenMissing.filter(([key]) => !present.has(key)).map(() => ({ rows: 1, advanced: false }))
    ],
    canEdit: edit?.enabled === true,
    notice: edit !== undefined && !edit.enabled,
    devices: config.devices.length
  }
}

const SettingsPage = () => {
  const [reload, setReload] = useState(0)
  const load = useConfig(reload)
  const { edit, asked } = useEditStatus(reload)
  const undoAvailable = useUndoAvailable(reload, edit?.enabled === true)
  const [editing, setEditing] = useState<EditCard | undefined>(undefined)
  const [panel, setPanel] = useState<DevicePanel | undefined>(undefined)
  const [saved, setSaved] = useState<Saved | undefined>(undefined)
  /** The Undo dialog is open. */
  const [undoing, setUndoing] = useState(false)
  const reveal = useReveal()
  /** What had the focus when a dialog opened (its Edit button, or Find BACnet devices' button): it gets it back. */
  const opener = useRef<HTMLElement | null>(null)
  /** The same for the Devices dialog (a device's Edit, Add Modbus device, …). */
  const panelOpener = useRef<HTMLElement | null>(null)
  /** A Devices form saves: its dialog does not close until the save is done. */
  const [panelBusy, setPanelBusy] = useState(false)
  /** A Devices form holds what a close would lose: Esc or ✕ asks first. */
  const [panelDirty, setPanelDirty] = useState(false)

  // A link's panel, once the page knows it may edit and shows the Devices card.
  const linked = useRef(false)
  useEffect(() => {
    if (linked.current || edit?.enabled !== true || load._tag !== "ok") return
    linked.current = true
    const params = new URLSearchParams(window.location.search)
    const card = params.get("broker") !== null ? "mqtt" : params.get("bacnet") !== null ? "bacnet" : undefined
    if (card !== undefined) {
      setEditing(card)
      window.history.replaceState(null, "", window.location.pathname)
      return
    }
    const fromLink = panelFromLink(window.location.search)
    if (fromLink === undefined) return
    setPanel(fromLink)
    window.history.replaceState(null, "", window.location.pathname)
    reveal(DEVICE_FORM_ID)
    // `reveal` is a new function each render; the link is read once.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [edit, load._tag])

  // What the page has, once laid out, for the skeleton of its next load (lib/skeleton.ts).
  const shape = useRememberedShape(SETTINGS_SHAPE_KEY, parseSettingsShape)
  const laidOutShape = load._tag === "ok" && asked ? settingsShape(load.config, edit) : undefined
  // Not while a form or a saved note is open: the next load shows neither.
  const settled = panel === undefined && saved === undefined
  const shapeText = laidOutShape === undefined || !settled ? undefined : JSON.stringify(laidOutShape)
  useEffect(() => {
    if (shapeText !== undefined) rememberShape(SETTINGS_SHAPE_KEY, shapeText)
  }, [shapeText])
  const heights = useRememberedHeights(SETTINGS_SHAPE_KEY)
  useRememberHeights(SETTINGS_SHAPE_KEY, shapeText !== undefined)

  if (load._tag === "failed")
    return <p className="text-muted-foreground">The gateway does not answer: {load.message}</p>
  // Laid out once both are in: the config, and whether the page may edit (its Edit buttons, the Devices card's
  // buttons and Edit column). Until then, the skeleton in the shape the page had last time.
  if (load._tag !== "ok" || !asked)
    return shape === undefined ? null : <SettingsSkeleton heights={heights} shape={shape} />
  const { sections, devices } = load.config
  const present = new Set(sections.map((section) => section.key))
  /** The cards before the ones for blocks the config leaves out, numbered on from these for the skeleton. */
  const shownCards = sections.filter((section) => !hidden.has(section.key)).length
  const canEdit = edit?.enabled === true
  /**
   * The Devices dialog closed: the focus goes back to what opened it, the page behind stays as it was. After a save,
   * a device's Edit may be gone (removed, renamed) by the time the list is read again, so the focus goes to the
   * Devices heading instead; opened from a link, the heading is scrolled to, so its saved note shows.
   */
  const closePanel = (afterSave = false) => {
    setPanel(undefined)
    setPanelBusy(false)
    setPanelDirty(false)
    const opened = panelOpener.current?.isConnected === true ? panelOpener.current : null
    panelOpener.current = null
    const back =
      afterSave && (opened === null || opened.closest("tr") !== null)
        ? document.getElementById(DEVICES_HEADING_ID)
        : opened
    requestAnimationFrame(() => {
      back?.focus({ preventScroll: true })
      if (afterSave && opened === null) back?.scrollIntoView({ block: "start" })
    })
  }
  const panelDone = (message: string | undefined) => {
    closePanel(message !== undefined)
    if (message === undefined) return
    setSaved({ card: "devices", message })
    setReload((count) => count + 1)
  }
  const openPanel = (next: DevicePanel) => {
    panelOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setSaved(undefined)
    setPanel(next)
    reveal(DEVICE_FORM_ID)
  }
  const openCard = (card: EditCard) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setSaved(undefined)
    setEditing(card)
  }
  /** A card's dialog closed: its saved note goes on the card (the BACnet/IP form's, which has none, on Devices). */
  const closeCard = (card: EditCard) => (message: string | undefined) => {
    setEditing(undefined)
    // The page behind the dialog stays as it was; the focus goes back to what opened it (a link: the card's Edit).
    const back = opener.current?.isConnected === true ? opener.current : document.getElementById(editButtonId(card))
    opener.current = null
    requestAnimationFrame(() => back?.focus({ preventScroll: true }))
    if (message === undefined) return
    // Find BACnet devices' answer was for the settings before: closed, so the next search uses the new ones.
    if (card === "bacnet" && panel !== undefined) closePanel()
    setSaved({ card: hidden.has(card) ? "devices" : card, message })
    setReload((count) => count + 1)
  }
  const dismissSaved = () => setSaved(undefined)
  const openUndo = () => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setUndoing(true)
  }
  /** Undo closed: what it changed is said on the Gateway card, where its button is. */
  const closeUndo = (message: string | undefined) => {
    setUndoing(false)
    // After an undo its note moves to the Gateway card, and the note whose Undo opened this is gone: the focus goes
    // to the Gateway card's button, which stays.
    const opened = message === undefined && opener.current?.isConnected === true ? opener.current : null
    opener.current = null
    requestAnimationFrame(() => (opened ?? document.getElementById(UNDO_BUTTON_ID))?.focus({ preventScroll: true }))
    if (message === undefined) return
    setSaved({ card: "gateway", message })
    setReload((count) => count + 1)
  }
  const undo = canEdit && undoAvailable ? openUndo : undefined
  return (
    <>
      {/* Why the page may not edit, and what to change: without it, the missing Edit buttons would be a puzzle. */}
      {edit === undefined ? (
        <p className="max-w-3xl text-sm text-muted-foreground" data-skeleton="notice">
          The gateway did not say whether this page may edit, so it shows the settings only. Reload to ask again.
        </p>
      ) : !edit.enabled ? (
        <div className="max-w-3xl rounded-md border px-3 py-2 text-sm" data-skeleton="notice">
          <p>Editing on this page is off: {edit.reason}</p>
          {edit.fix === undefined ? null : <p className="mt-1 text-muted-foreground">{edit.fix}</p>}
        </div>
      ) : null}
      <div className="grid gap-4 md:grid-cols-2" data-skeleton="cards">
        {sections
          .filter((section) => !hidden.has(section.key))
          .map((section, index) => {
            const card = editable(section.key)
            return (
              <Card
                className="scroll-mt-4"
                data-skeleton={`card-${index}`}
                id={cardElementId(section.key)}
                key={section.key}
              >
                <CardHeader className="flex items-center justify-between gap-2">
                  <CardTitle>{sectionTitle(section.key)}</CardTitle>
                  {card !== undefined && canEdit ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="-my-2"
                      id={editButtonId(card)}
                      onClick={() => openCard(card)}
                    >
                      Edit
                    </Button>
                  ) : null}
                </CardHeader>
                <CardContent>
                  <SavedNote saved={saved} card={section.key} onDismiss={dismissSaved} onUndo={undo} />
                  <dl className={`${factsGrid} text-sm`}>
                    {splitTuning(section.entries).main.map((entry) => (
                      <SettingRow key={entry.key} entry={entry} />
                    ))}
                    {section.key === "gateway" && edit !== undefined && edit.path.trim() !== "" ? (
                      // The file a save writes; the previous version is kept beside it as .bak.
                      <div className="contents">
                        <dt className="text-muted-foreground">Config file</dt>
                        <dd className={factValue}>
                          <PathValue
                            path={edit.path}
                            title={
                              edit.enabled
                                ? `${edit.path}: a save writes it and keeps the one before as ${fileName(edit.path)}.bak`
                                : edit.path
                            }
                          />
                        </dd>
                      </div>
                    ) : null}
                    {section.key === "mqtt" && edit?.password !== undefined ? (
                      <div className="contents">
                        <dt className="text-muted-foreground">Password</dt>
                        <dd className={factValue}>
                          {edit.password.set ? "set" : "not set"} ({edit.password.variable})
                        </dd>
                      </div>
                    ) : null}
                  </dl>
                  <Advanced entries={splitTuning(section.entries).advanced} />
                  {section.key === "gateway" && canEdit ? (
                    // Back to the config from before the last change, whoever made it: the .bak the row above names.
                    <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <Button size="sm" variant="outline" id={UNDO_BUTTON_ID} onClick={openUndo}>
                        Undo the last change…
                      </Button>
                      <span>Shows what going back changes first.</span>
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            )
          })}
        {offWhenMissing
          .filter(([key]) => !present.has(key))
          .map(([key, text], index) => (
            <Card data-skeleton={`card-${shownCards + index}`} key={key}>
              <CardHeader className="flex items-center justify-between gap-2">
                <CardTitle>{sectionTitle(key)}</CardTitle>
                {canEdit && isEditCard(key) ? (
                  <Button
                    size="sm"
                    variant="outline"
                    className="-my-2"
                    id={editButtonId(key)}
                    onClick={() => openCard(key)}
                  >
                    Turn on
                  </Button>
                ) : null}
              </CardHeader>
              <CardContent>
                <SavedNote saved={saved} card={key} onDismiss={dismissSaved} onUndo={undo} />
                <p className="text-sm text-muted-foreground">{text}</p>
              </CardContent>
            </Card>
          ))}
      </div>
      <Card className="scroll-mt-4 gap-0 py-0" data-skeleton="devices" id={cardElementId("devices")}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-4">
          <h2 className="scroll-mt-4 leading-none font-semibold outline-none" id={DEVICES_HEADING_ID} tabIndex={-1}>
            Devices
          </h2>
          {canEdit ? (
            // One order here, in the first-run guide and in the no-devices guide: find first (the usual way), then add by hand, then a list.
            <div className="flex flex-wrap gap-2 sm:-my-2">
              <Button size="sm" onClick={() => openPanel({ _tag: "discover" })}>
                Find BACnet devices
              </Button>
              <Button size="sm" onClick={() => openPanel({ _tag: "scan" })}>
                Find Modbus devices
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => openPanel({ _tag: "device", id: undefined, protocol: "bacnet-ip" })}
              >
                Add BACnet device
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => openPanel({ _tag: "device", id: undefined, protocol: "modbus-tcp" })}
              >
                Add Modbus device
              </Button>
              <Button size="sm" variant="outline" onClick={() => openPanel({ _tag: "upload" })}>
                Upload a points list
              </Button>
            </div>
          ) : null}
        </div>
        {saved?.card === "devices" ? (
          <div className="px-5 pt-4">
            <SavedNote saved={saved} card="devices" onDismiss={dismissSaved} onUndo={undo} />
          </div>
        ) : null}
        {devices.length === 0 ? (
          <p className="p-5 text-sm text-muted-foreground">
            {canEdit
              ? "No devices yet: add one, find BACnet devices, or upload a points list."
              : "No devices on this gateway yet."}
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-5">Device</TableHead>
                <TableHead className="hidden sm:table-cell">Address</TableHead>
                <TableHead className="hidden text-right sm:table-cell">Read every</TableHead>
                <TableHead className="text-right">Points</TableHead>
                <TableHead className="hidden lg:table-cell">Other settings</TableHead>
                {canEdit ? (
                  <TableHead className="pr-2 text-right sm:pr-5">
                    <span className="sr-only">Edit</span>
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {devices.map((device) => {
                const interval = device.entries.find((entry) => entry.key === "pollIntervalMs")?.value
                const { main, advanced } = splitTuning(device.entries.filter((entry) => !deviceColumns.has(entry.key)))
                const others = describe(main)
                const tuning = describe(advanced)
                return (
                  <TableRow key={device.id}>
                    <TableCell className="max-w-56 pl-5">
                      <p className="truncate font-mono">{device.id}</p>
                      <p className="truncate text-xs text-muted-foreground">
                        {protocolName[device.protocol] ?? device.protocol}
                        <span className="sm:hidden"> · {deviceAddress(device.protocol, device.entries)}</span>
                      </p>
                    </TableCell>
                    <TableCell className="hidden font-mono text-xs sm:table-cell">
                      {deviceAddress(device.protocol, device.entries)}
                    </TableCell>
                    <TableCell className="hidden text-right tabular-nums sm:table-cell">
                      {typeof interval === "number" ? duration(interval) : "–"}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(device.pointCount)}</TableCell>
                    <TableCell className="hidden max-w-md text-xs text-muted-foreground lg:table-cell">
                      {others === "" ? null : (
                        <p className="truncate" title={others}>
                          {others}
                        </p>
                      )}
                      {tuning === "" ? null : (
                        <details>
                          <summary className="cursor-pointer">Advanced</summary>
                          <p className="whitespace-normal">{tuning}</p>
                        </details>
                      )}
                    </TableCell>
                    {canEdit ? (
                      <TableCell className="pr-2 text-right sm:pr-5">
                        {isEditableProtocol(device.protocol) ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Edit ${device.id}`}
                            onClick={() => openPanel({ _tag: "device", id: device.id, protocol: "modbus-tcp" })}
                          >
                            Edit
                          </Button>
                        ) : null}
                      </TableCell>
                    ) : null}
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        )}
      </Card>
      <CertificatesCard />
      {panel !== undefined && edit !== undefined ? (
        <DetailDialog
          closeOnBackdrop={false}
          morph={false}
          onClose={() => {
            if (panelBusy) return
            if (panelDirty && !window.confirm("Close this form? What you changed in it is not saved.")) return
            closePanel()
          }}
          title={panelTitle(panel)}
          wide
        >
          <div id={DEVICE_FORM_ID}>
            {panel._tag === "upload" ? (
              <ImportPanel edit={edit} onBusy={setPanelBusy} onDirty={setPanelDirty} onDone={panelDone} />
            ) : panel._tag === "discover" ? (
              <DiscoverPanel
                onPicked={(initial) => {
                  setPanel({ _tag: "device", id: undefined, protocol: "bacnet-ip", initial })
                  reveal(DEVICE_FORM_ID)
                }}
                onCancel={() => closePanel()}
                onBacnetSettings={() => openCard("bacnet")}
              />
            ) : panel._tag === "scan" ? (
              <ModbusScanPanel
                onPicked={(initial) => {
                  setPanel({ _tag: "device", id: undefined, protocol: "modbus-tcp", initial })
                  reveal(DEVICE_FORM_ID)
                }}
                onCancel={() => closePanel()}
                onBusy={setPanelBusy}
              />
            ) : (
              <DeviceEditor
                key={
                  panel.id ??
                  `new-${panel.protocol}-${panel.initial?.deviceInstance ?? ""}-${panel.initial?.host ?? ""}-${panel.initial?.unitId ?? ""}`
                }
                edit={edit}
                deviceId={panel.id}
                protocol={panel.protocol}
                initial={panel.initial}
                onBusy={setPanelBusy}
                onDirty={setPanelDirty}
                onDone={panelDone}
              />
            )}
          </div>
        </DetailDialog>
      ) : null}
      {editing !== undefined && edit !== undefined ? (
        <EditDialog card={editing} edit={edit} key={editing} onDone={closeCard(editing)} />
      ) : null}
      {undoing && edit !== undefined ? <UndoDialog edit={edit} onDone={closeUndo} /> : null}
    </>
  )
}

export default SettingsPage
