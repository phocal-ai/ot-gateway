import { describe, expect, it } from "@effect/vitest"
import { Result } from "effect"
import {
  answerWithNak,
  BROADCAST_VMAC,
  headerMarkerOf,
  BvlcScErrorCode,
  BvlcScFunction,
  bvlcScFunctionName,
  type BvlcScMessage,
  decodeBvlcSc,
  encodeBvlcSc,
  formatVmac,
  nakFor,
  optionNotUnderstood,
  tryEncode
} from "../src/index.ts"

const hex = (text: string) => Uint8Array.from(Buffer.from(text.replace(/\s+/g, ""), "hex"))
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")

const vmacA = hex("024f1c009a07")
const vmacB = hex("021122334455")
const uuid = hex("6ba7b8109dad11d180b400c04fd430c8")

const decoded = (bytes: Uint8Array) => {
  const result = decodeBvlcSc(bytes)
  if (Result.isFailure(result)) throw new Error(result.failure.message)
  return result.success
}

const failure = (bytes: Uint8Array) => {
  const result = decodeBvlcSc(bytes)
  if (Result.isSuccess(result)) throw new Error("decoded")
  return result.failure
}

const roundTrip = (message: BvlcScMessage) => decoded(encodeBvlcSc(message))

describe("BVLC-SC (Annex AB.2)", () => {
  it("encodes a Connect-Request byte for byte: header, VMAC, device UUID, the two maximum lengths", () => {
    const bytes = encodeBvlcSc({
      messageId: 0x1234,
      body: { _tag: "ConnectRequest", vmac: vmacA, uuid, maxBvlcLength: 1600, maxNpduLength: 1497 }
    })
    expect(toHex(bytes)).toBe(`06001234${toHex(vmacA)}${toHex(uuid)}064005d9`)
    expect(decoded(bytes)).toEqual({
      messageId: 0x1234,
      body: { _tag: "ConnectRequest", vmac: vmacA, uuid, maxBvlcLength: 1600, maxNpduLength: 1497 }
    })
  })

  it("encodes an Encapsulated-NPDU to a destination, and one forwarded by the hub with its origin", () => {
    const npdu = hex("0104")
    expect(toHex(encodeBvlcSc({ messageId: 7, destination: vmacB, body: { _tag: "EncapsulatedNpdu", npdu } }))).toBe(
      `01040007${toHex(vmacB)}0104`
    )
    expect(roundTrip({ messageId: 7, origin: vmacA, body: { _tag: "EncapsulatedNpdu", npdu } })).toEqual({
      messageId: 7,
      origin: vmacA,
      body: { _tag: "EncapsulatedNpdu", npdu }
    })
  })

  it("round-trips every function", () => {
    const bodies: ReadonlyArray<BvlcScMessage["body"]> = [
      { _tag: "Result", forFunction: BvlcScFunction.ConnectRequest },
      {
        _tag: "Result",
        forFunction: BvlcScFunction.ConnectRequest,
        nak: {
          errorHeaderMarker: 0,
          errorClass: 7,
          errorCode: BvlcScErrorCode["node-duplicate-vmac"],
          details: "VMAC in use"
        }
      },
      { _tag: "AddressResolution" },
      { _tag: "AddressResolutionAck", uris: ["wss://10.0.0.5:4443", "wss://node.example/bsc"] },
      {
        _tag: "Advertisement",
        hubConnection: 1,
        acceptsDirectConnections: false,
        maxBvlcLength: 1600,
        maxNpduLength: 1497
      },
      { _tag: "AdvertisementSolicitation" },
      { _tag: "ConnectAccept", vmac: vmacB, uuid, maxBvlcLength: 9000, maxNpduLength: 1497 },
      { _tag: "DisconnectRequest" },
      { _tag: "DisconnectAck" },
      { _tag: "HeartbeatRequest" },
      { _tag: "HeartbeatAck" },
      { _tag: "ProprietaryMessage", vendorId: 555, proprietaryFunction: 3, data: hex("abcd") }
    ]
    for (const body of bodies) {
      const addressed =
        body._tag.startsWith("Connect") || body._tag.startsWith("Disconnect") || body._tag.startsWith("Heartbeat")
      const message: BvlcScMessage = addressed ? { messageId: 9, body } : { messageId: 9, destination: vmacB, body }
      expect(roundTrip(message)).toEqual(message)
    }
  })

  it("carries header options, a proprietary one with its data, and tells which must be understood", () => {
    const message: BvlcScMessage = {
      messageId: 1,
      destination: BROADCAST_VMAC,
      destinationOptions: [{ type: 31, mustUnderstand: true, data: hex("022b0501") }],
      dataOptions: [{ type: 1, mustUnderstand: false }],
      body: { _tag: "EncapsulatedNpdu", npdu: hex("0100") }
    }
    const bytes = encodeBvlcSc(message)
    // A destination, destination options and data options (AB.2.2 control bits 2, 1 and 0).
    expect(toHex(bytes.subarray(0, 4))).toBe("01070001")
    expect(roundTrip(message)).toEqual(message)
    expect(optionNotUnderstood(message, new Set([1]))).toEqual(message.destinationOptions?.[0])
    expect(optionNotUnderstood(message, new Set([1, 31]))).toBeUndefined()
  })

  it("answers a message it cannot read with the error class and code AB.3.1.5 gives", () => {
    const cases: ReadonlyArray<[string, string, keyof typeof BvlcScErrorCode]> = [
      ["unknown function", "0d000001", "bvlc-function-unknown"],
      ["a cut-off destination VMAC", "01040001aabb", "message-incomplete"],
      ["a Heartbeat with a payload", "0a00000100", "unexpected-data"],
      ["a Connect-Request without one", "06000001", "payload-expected"],
      ["a short Connect-Request", `06000001${toHex(vmacA)}`, "message-incomplete"],
      [
        "a Connect-Request with a VMAC in its header",
        `06080001${toHex(vmacA)}${toHex(vmacA)}${toHex(uuid)}00000000`,
        "header-encoding-error"
      ],
      ["an Encapsulated-NPDU without an NPDU", "01000001", "payload-expected"],
      ["a Secure Path option among the destination options", "00020001010100", "header-encoding-error"],
      ["options that end with More set", "0101000181", "message-incomplete"],
      ["a proprietary option without data", "010100011f0100", "header-encoding-error"],
      ["data options on a Result", "000100010100", "inconsistent-parameters"],
      ["a Result code of 2", "000000010602", "parameter-out-of-range"],
      ["an ACK with bytes after it", "000000010600ff", "unexpected-data"],
      ["an Advertisement status of 3", "040000010300064005d9", "parameter-out-of-range"]
    ]
    for (const [what, bytes, code] of cases) {
      expect({ what, code: failure(hex(bytes)).errorCode }).toEqual({ what, code: BvlcScErrorCode[code] })
    }
  })

  it("drops a message of fewer than four bytes without an answer, and never answers a broadcast", () => {
    expect(failure(hex("0a00")).errorCode).toBeUndefined()
    const broadcast = failure(hex(`0d040001${toHex(BROADCAST_VMAC)}`))
    expect(broadcast).toMatchObject({ unicast: false, errorCode: BvlcScErrorCode["bvlc-function-unknown"] })
    expect(failure(hex(`0d040001${toHex(vmacB)}`))).toMatchObject({ unicast: true, function: 0x0d, messageId: 1 })
  })

  it("makes the NAK that answers a message, with its function and message id", () => {
    const nak = nakFor(
      { function: BvlcScFunction.ConnectRequest, messageId: 0x0102 },
      BvlcScErrorCode["node-duplicate-vmac"],
      "in use"
    )
    expect(toHex(encodeBvlcSc(nak))).toBe(
      `00000102 0601 00 0007 0097 ${toHex(new TextEncoder().encode("in use"))}`.replace(/ /g, "")
    )
  })

  it("sends a NAK only for a unicast message with an error code, never for a BVLC-Result", () => {
    expect(answerWithNak(failure(hex(`0d040001${toHex(vmacB)}`)))).toBe(true)
    expect(answerWithNak(failure(hex(`0d040001${toHex(BROADCAST_VMAC)}`)))).toBe(false)
    expect(answerWithNak(failure(hex("0a00")))).toBe(false)
    // A malformed Result is dropped: answering it could start two nodes NAKing each other's NAKs.
    expect(answerWithNak(failure(hex("000000010602")))).toBe(false)
  })

  it("sends a NAK back to the origin a hub named, with the marker of the option not understood", () => {
    const option = { type: 31, mustUnderstand: true, data: hex("022b05") }
    const nak = nakFor(
      { function: BvlcScFunction.EncapsulatedNpdu, messageId: 3, origin: vmacA },
      BvlcScErrorCode["header-not-understood"],
      "",
      {
        errorHeaderMarker: headerMarkerOf(option)
      }
    )
    expect(nak).toMatchObject({ destination: vmacA, body: { nak: { errorHeaderMarker: 0x7f, errorCode: 146 } } })
    expect(failure(hex(`0d080001${toHex(vmacA)}`)).origin).toEqual(vmacA)
  })

  it("refuses to encode what the format cannot carry", () => {
    expect(
      tryEncode(() => encodeBvlcSc({ messageId: 1, origin: hex("01"), body: { _tag: "HeartbeatRequest" } }))
    ).toMatchObject({
      _tag: "Failure"
    })
    const refused: ReadonlyArray<BvlcScMessage> = [
      { messageId: 1, destination: vmacB, body: { _tag: "HeartbeatRequest" } },
      { messageId: 1, dataOptions: [{ type: 1, mustUnderstand: false }], body: { _tag: "AddressResolution" } },
      {
        messageId: 1,
        destinationOptions: [{ type: 1, mustUnderstand: false }],
        body: { _tag: "EncapsulatedNpdu", npdu: hex("0100") }
      },
      { messageId: 1, destinationOptions: [{ type: 31, mustUnderstand: true }], body: { _tag: "AddressResolution" } },
      { messageId: 1, body: { _tag: "Result", forFunction: 0x20 } }
    ]
    for (const message of refused) expect(tryEncode(() => encodeBvlcSc(message))).toMatchObject({ _tag: "Failure" })
    // A NAK may answer a function this node does not know (AB.3.1.5); only an ACK must name a known one.
    expect(
      tryEncode(() =>
        encodeBvlcSc(nakFor({ function: 0x20, messageId: 1 }, BvlcScErrorCode["bvlc-function-unknown"], ""))
      )
    ).toMatchObject({ _tag: "Success" })
    expect(tryEncode(() => encodeBvlcSc({ messageId: 70_000, body: { _tag: "HeartbeatRequest" } }))).toMatchObject({
      _tag: "Failure"
    })
  })

  it("names functions and VMACs for a person", () => {
    expect(bvlcScFunctionName(BvlcScFunction.ConnectRequest)).toBe("Connect-Request")
    expect(bvlcScFunctionName(BvlcScFunction.EncapsulatedNpdu)).toBe("Encapsulated-NPDU")
    expect(bvlcScFunctionName(0x2a)).toBe("0x2a")
    expect(formatVmac(vmacA)).toBe("02:4f:1c:00:9a:07")
  })
})
