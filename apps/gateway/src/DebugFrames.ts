/**
 * Where things are in a recorded BACnet/IP datagram, for `debug export` (blanking text and moving addresses in a
 * shared copy) and `simulate bacnet --replay` (matching a request to its recorded answer). Byte offsets only: what the
 * frames mean is the codec's (`@ot-gateway/bacnet`), which these never replace.
 *
 *   BVLC   Annex J.2: type 0x81, function, length; a Forwarded-NPDU carries its origin's address (6 bytes) first
 *   NPDU   clause 6.2: version, control, then DNET/DLEN/DADR and SNET/SLEN/SADR when the control bits say so, the hop
 *          count with a destination; a network layer message (control bit 7) has no APDU
 *   APDU   clause 20.1: the fixed header of each PDU type, then the service's tagged values (clause 20.2)
 */

/** A datagram as hex. */
export const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

/** Hex back to bytes; `undefined` for text that is not an even run of hex digits. */
export const fromHex = (text: string): Uint8Array | undefined => {
  if (text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) return undefined
  const bytes = new Uint8Array(text.length / 2)
  for (let index = 0; index < bytes.length; index++)
    bytes[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16)
  return bytes
}

/** BVLC functions (Annex J.2) whose payload is a list of 10-byte entries that start with an IPv4 address. */
const ADDRESS_TABLES = new Set([0x01, 0x03, 0x07])
const FORWARDED_NPDU = 0x04
const DELETE_FDT_ENTRY = 0x08
/** BVLC functions of 2 bytes: a result code (0x00), a registration's time to live (0x05), a read of a table (none). */
const SHORT_FUNCTIONS = new Set([0x00, 0x02, 0x05, 0x06])
/** BVLC functions that carry an NPDU. */
const NPDU_FUNCTIONS = new Set([0x04, 0x09, 0x0a, 0x0b])

export interface FrameLayout {
  readonly bvlcFunction: number
  /** Offsets of the IPv4 addresses (4 bytes each) the datagram carries in its BVLC or NPDU. */
  readonly addresses: ReadonlyArray<number>
  /** Where the NPDU starts, when there is one. */
  readonly npdu: number | undefined
  /** Where the APDU starts, when there is one. */
  readonly apdu: number | undefined
  /**
   * Where what this layout does not know starts: a BVLC function with no list of addresses and no NPDU, or a
   * proprietary network layer message (clause 6.2.4: X'80' and up), whose content is a vendor's own.
   */
  readonly unknown: number | undefined
  /** The NPDU's destination (DNET and DADR) as hex, for a device behind a router: `undefined` on the local network. */
  readonly destination: string | undefined
  /** The NPDU's source (SNET and SADR) as hex, for an answer from a device behind a router. */
  readonly source: string | undefined
}

/** The layout of a BACnet/IP datagram, or `undefined` when it is not one (too short, not type 0x81). */
export const frameLayout = (payload: Uint8Array): FrameLayout | undefined => {
  if (payload.length < 4 || payload[0] !== 0x81) return undefined
  const fn = payload[1] ?? 0
  const addresses: Array<number> = []
  if (ADDRESS_TABLES.has(fn)) for (let at = 4; at + 4 <= payload.length; at += 10) addresses.push(at)
  if (fn === DELETE_FDT_ENTRY && payload.length >= 8) addresses.push(4)
  const none = { npdu: undefined, apdu: undefined, unknown: undefined, destination: undefined, source: undefined }
  if (!NPDU_FUNCTIONS.has(fn)) {
    // A result, a registration and a deletion say 2, 2 and 6 bytes; the lists are entries from the first to the last.
    const known = ADDRESS_TABLES.has(fn)
      ? payload.length
      : fn === DELETE_FDT_ENTRY
        ? 10
        : SHORT_FUNCTIONS.has(fn)
          ? 6
          : 4
    return { bvlcFunction: fn, addresses, ...none, unknown: payload.length > known ? known : undefined }
  }
  if (fn === FORWARDED_NPDU) addresses.push(4)
  const npdu = fn === FORWARDED_NPDU ? 10 : 4
  if (payload.length < npdu + 2) return { bvlcFunction: fn, addresses, ...none }
  const control = payload[npdu + 1] ?? 0
  let at = npdu + 2
  // A 6-byte MAC on a remote network is a BACnet/IP address and port (Annex J.1.2): its first four bytes move too.
  const remote = () => {
    const start = at
    at += 2
    const length = payload[at] ?? 0
    at += 1
    if (length === 6 && at + 4 <= payload.length) addresses.push(at)
    at += length
    return toHex(payload.subarray(start, Math.min(at, payload.length)))
  }
  const destination = (control & 0x20) !== 0 ? remote() : undefined
  const source = (control & 0x08) !== 0 ? remote() : undefined
  if ((control & 0x20) !== 0) at += 1
  const message = (control & 0x80) !== 0
  const apdu = message || at >= payload.length ? undefined : at
  const unknown = message && (payload[at] ?? 0) >= 0x80 && at + 1 < payload.length ? at + 1 : undefined
  return {
    bvlcFunction: fn,
    addresses: addresses.filter((offset) => offset + 4 <= payload.length),
    npdu,
    apdu,
    unknown,
    destination,
    source
  }
}

export type ApduKind =
  | "ConfirmedRequest"
  | "UnconfirmedRequest"
  | "SimpleAck"
  | "ComplexAck"
  | "SegmentAck"
  | "Error"
  | "Reject"
  | "Abort"

const KINDS: ReadonlyArray<ApduKind> = [
  "ConfirmedRequest",
  "UnconfirmedRequest",
  "SimpleAck",
  "ComplexAck",
  "SegmentAck",
  "Error",
  "Reject",
  "Abort"
]

export interface ApduLayout {
  readonly kind: ApduKind
  /** Offset of the invoke ID in the datagram, when the PDU has one. */
  readonly invokeId: number | undefined
  /** Offset of the service choice, when the PDU has one. */
  readonly service: number | undefined
  /** Where the tagged values start, when the PDU has them. */
  readonly tags: number | undefined
  /** A segment of a segmented message (clause 20.1.2.4): its values may start or end mid-tag. */
  readonly segmented: boolean
}

/** The fixed header of the APDU at `at` (clause 20.1). */
export const apduLayout = (payload: Uint8Array, at: number): ApduLayout | undefined => {
  const first = payload[at]
  if (first === undefined) return undefined
  const kind = KINDS[first >> 4]
  if (kind === undefined) return undefined
  const segmented = (first & 0x08) !== 0
  const extra = segmented ? 2 : 0
  switch (kind) {
    case "ConfirmedRequest":
      return { kind, invokeId: at + 2, service: at + 3 + extra, tags: at + 4 + extra, segmented }
    case "UnconfirmedRequest":
      return { kind, invokeId: undefined, service: at + 1, tags: at + 2, segmented: false }
    case "ComplexAck":
      return { kind, invokeId: at + 1, service: at + 2 + extra, tags: at + 3 + extra, segmented }
    case "Error":
      return { kind, invokeId: at + 1, service: at + 2, tags: at + 3, segmented: false }
    case "SimpleAck":
      return { kind, invokeId: at + 1, service: at + 2, tags: undefined, segmented: false }
    case "SegmentAck":
    case "Reject":
    case "Abort":
      return { kind, invokeId: at + 1, service: undefined, tags: undefined, segmented: false }
  }
}

/** Application tag 7 (clause 20.2.9): a character string, its first content byte the character set. */
const CHARACTER_STRING = 7
/** What a blanked character goes to: `*`, one byte, so lengths and the codec's reading stay as they were. */
export const BLANK = 0x2a

/**
 * Whether a context-tagged value reads as a character string (clause 20.2.9): a character set this codec knows
 * first, then printable text. Services carry text under context tags of their own (Who-Has' object name, a
 * ReinitializeDevice password, an event's message text), so these are blanked too.
 */
const looksLikeText = (payload: Uint8Array, from: number, length: number) => {
  if (length < 3 || from + length > payload.length) return false
  const charset = payload[from] ?? 0xff
  if (charset !== 0 && charset !== 4 && charset !== 5) return false
  let printable = 0
  for (let index = from + 1; index < from + length; index++) {
    const byte = payload[index] ?? 0
    if (byte >= 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) printable++
    else if (charset === 0) return false
  }
  return printable >= (length - 1) / 2
}

/**
 * `payload` with the text of every character string from `from` on replaced by `*` (clause 20.2.9: names,
 * descriptions, locations, a vendor's name): application tag 7, and context-tagged values that read as text. Lengths
 * stay, so the codec reads the copy as it read the original. Where the tags cannot be followed (a malformed answer)
 * everything after is blanked, as text might hide there; so is everything in a segment (`segmented`), whose values may
 * start mid-string. Returns how many strings it blanked.
 */
export const blankCharacterStrings = (payload: Uint8Array, from: number, segmented = false) => {
  if (segmented) {
    payload.fill(BLANK, from)
    return { strings: 1, cut: true }
  }
  let strings = 0
  let at = from
  const blank = (start: number, end: number) => payload.fill(BLANK, start, Math.min(end, payload.length))
  while (at < payload.length) {
    const start = at
    const tag = payload[at] ?? 0
    at += 1
    const number = tag >> 4
    const context = (tag & 0x08) !== 0
    const lvt = tag & 0x07
    if (number === 0x0f) at += 1
    // An opening or closing tag (clause 20.2.1.3.2), and an application boolean, whose value is the tag itself.
    if ((context && (lvt === 6 || lvt === 7)) || (!context && number === 1)) continue
    let length = lvt
    if (lvt === 5) {
      length = payload[at] ?? 0
      at += 1
      if (length === 254) {
        length = ((payload[at] ?? 0) << 8) | (payload[at + 1] ?? 0)
        at += 2
      } else if (length === 255) {
        length = ((payload[at] ?? 0) << 24) | ((payload[at + 1] ?? 0) << 16)
        length |= ((payload[at + 2] ?? 0) << 8) | (payload[at + 3] ?? 0)
        at += 4
      }
    }
    if (at + length > payload.length || length < 0) {
      blank(start, payload.length)
      return { strings: strings + 1, cut: true }
    }
    if ((!context && number === CHARACTER_STRING && length > 1) || (context && looksLikeText(payload, at, length))) {
      blank(at + 1, at + length)
      strings++
    }
    at += length
  }
  return { strings, cut: false }
}
