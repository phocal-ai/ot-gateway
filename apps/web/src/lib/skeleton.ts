/**
 * The shape of a page the last time it laid out: how many device rows, events and alarm lines the Status tab had, how
 * many settings each Settings card had. A page's skeleton draws that many, so the page that replaces it takes the same
 * room and nothing under it moves. Kept in the browser (`localStorage`), one small JSON per page; anything unreadable
 * gives the default shape.
 */
import { Option, Schema } from "effect"

/** A count a skeleton draws: a whole number from 0 to `max`, `fallback` when it is not one. */
const count = (value: unknown, max: number, fallback: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? Math.min(value, max) : fallback

/** A shape as stored: every field may be missing or of any type, each is checked by `count` on its own. */
const field = Schema.optionalKey(Schema.Unknown)

const StoredStatus = Schema.fromJsonString(Schema.Struct({ devices: field, events: field, alarms: field }))

const StoredSettings = Schema.fromJsonString(
  Schema.Struct({
    cards: Schema.optionalKey(Schema.Array(Schema.Struct({ rows: field, advanced: field }))),
    canEdit: field,
    notice: field,
    devices: field
  })
)

/**
 * The Status tab: device rows (0: none, so no overview either), event lines (0: none yet, one line saying so), alarm
 * lines (0: no banner).
 */
export interface StatusShape {
  readonly devices: number
  readonly events: number
  readonly alarms: number
}

export const STATUS_SHAPE_KEY = "ot-gateway:status-shape"

/** Three devices and three events: the demo's, and a guess as good as any for a gateway never seen before. */
export const defaultStatusShape: StatusShape = { devices: 3, events: 3, alarms: 0 }

/** As many rows as the Status tab lists before "Show all" (`DEVICE_ROWS`, every problem besides), events per card. */
const MAX_ROWS = 20

export const parseStatusShape = (text: string | null): StatusShape => {
  if (text === null) return defaultStatusShape
  const stored = Schema.decodeUnknownOption(StoredStatus)(text)
  if (Option.isNone(stored)) return defaultStatusShape
  const value = stored.value
  return {
    devices: count(value.devices, MAX_ROWS, defaultStatusShape.devices),
    events: count(value.events, MAX_ROWS, defaultStatusShape.events),
    alarms: count(value.alarms, MAX_ROWS, defaultStatusShape.alarms)
  }
}

/** One Settings card: its settings, and whether an Advanced toggle sits under them. */
export interface CardShape {
  readonly rows: number
  readonly advanced: boolean
}

/** The Settings tab: its cards in order, whether it may edit (Edit buttons, the Devices card's), its device rows. */
export interface SettingsShape {
  readonly cards: ReadonlyArray<CardShape>
  readonly canEdit: boolean
  /** The "Editing on this page is off" box above the cards. */
  readonly notice: boolean
  readonly devices: number
}

export const SETTINGS_SHAPE_KEY = "ot-gateway:settings-shape"

/** A gateway run from its folder: Gateway, Broker, Buffer and History as `init` writes them, three devices. */
export const defaultSettingsShape: SettingsShape = {
  cards: [
    { rows: 5, advanced: false },
    { rows: 4, advanced: true },
    { rows: 2, advanced: false },
    { rows: 2, advanced: false }
  ],
  canEdit: true,
  notice: false,
  devices: 3
}

const MAX_CARDS = 12

export const parseSettingsShape = (text: string | null): SettingsShape => {
  if (text === null) return defaultSettingsShape
  const stored = Schema.decodeUnknownOption(StoredSettings)(text)
  if (Option.isNone(stored)) return defaultSettingsShape
  const value = stored.value
  return {
    cards:
      value.cards === undefined
        ? defaultSettingsShape.cards
        : value.cards
            .slice(0, MAX_CARDS)
            .map((card) => ({ rows: count(card.rows, MAX_ROWS, 1), advanced: card.advanced === true })),
    canEdit: typeof value.canEdit === "boolean" ? value.canEdit : defaultSettingsShape.canEdit,
    notice: value.notice === true,
    devices: count(value.devices, MAX_ROWS, defaultSettingsShape.devices)
  }
}

/**
 * The heights the page's blocks had (`data-skeleton` on each), at a window width: on a phone, names and values wrap
 * over more lines than counts can tell, so a skeleton at the same width takes these heights as they were.
 */
export interface BlockHeights {
  readonly width: number
  readonly heights: Readonly<Record<string, number>>
}

const StoredHeights = Schema.fromJsonString(
  Schema.Struct({ width: Schema.Number, heights: Schema.Record(Schema.String, Schema.Number) })
)

/** Heights up to a few screens tall; anything else is not one this page wrote. */
const MAX_HEIGHT = 20_000

export const parseHeights = (text: string | null): BlockHeights | undefined => {
  if (text === null) return undefined
  const stored = Schema.decodeUnknownOption(StoredHeights)(text)
  if (Option.isNone(stored)) return undefined
  const heights = Object.fromEntries(
    Object.entries(stored.value.heights).filter(
      ([, height]) => Number.isFinite(height) && height > 0 && height < MAX_HEIGHT
    )
  )
  return { width: stored.value.width, heights }
}

/** The height a block had, when the window is as wide as it was then. */
export const heightAt = (stored: BlockHeights | undefined, width: number, block: string) =>
  stored === undefined || stored.width !== width ? undefined : stored.heights[block]
