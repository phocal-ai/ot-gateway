/**
 * BACnet Virtual Link Control (BVLC) for BACnet/IP (ASHRAE 135, Annex J).
 * Every BACnet/IP datagram on UDP 47808 starts with this 4-byte header.
 */
import { Schema } from "effect"

export const BVLC_TYPE_BACNET_IP = 0x81
export const DEFAULT_PORT = 47808

export const BvlcFunction = {
  Result: 0x00,
  WriteBroadcastDistributionTable: 0x01,
  ReadBroadcastDistributionTable: 0x02,
  ReadBroadcastDistributionTableAck: 0x03,
  ForwardedNpdu: 0x04,
  RegisterForeignDevice: 0x05,
  ReadForeignDeviceTable: 0x06,
  ReadForeignDeviceTableAck: 0x07,
  DeleteForeignDeviceTableEntry: 0x08,
  DistributeBroadcastToNetwork: 0x09,
  OriginalUnicastNpdu: 0x0a,
  OriginalBroadcastNpdu: 0x0b,
  SecureBvll: 0x0c
} as const

export class BvlcError extends Schema.TaggedError<BvlcError>()("BvlcError", {
  message: Schema.String
}) {}

/** Wrap an NPDU in a BVLC header. */
export const encodeBvlc = (fn: number, npdu: Uint8Array): Uint8Array => {
  const out = new Uint8Array(4 + npdu.length)
  const view = new DataView(out.buffer)
  view.setUint8(0, BVLC_TYPE_BACNET_IP)
  view.setUint8(1, fn)
  view.setUint16(2, out.length)
  out.set(npdu, 4)
  return out
}

/** Split a datagram into its BVLC function and payload. */
export const decodeBvlc = (datagram: Uint8Array): { readonly fn: number; readonly payload: Uint8Array } | BvlcError => {
  if (datagram.length < 4) return new BvlcError({ message: "datagram too short" })
  const view = new DataView(datagram.buffer, datagram.byteOffset, datagram.byteLength)
  if (view.getUint8(0) !== BVLC_TYPE_BACNET_IP) return new BvlcError({ message: "not a BACnet/IP datagram" })
  const length = view.getUint16(2)
  if (length !== datagram.length) return new BvlcError({ message: `length ${length} does not match datagram` })
  return { fn: view.getUint8(1), payload: datagram.subarray(4) }
}

/** BVLC-Result codes (Annex J.2.1): what a BBMD answers to the functions it is asked. */
export const BvlcResultCode = {
  Success: 0x0000,
  WriteBroadcastDistributionTableNak: 0x0010,
  ReadBroadcastDistributionTableNak: 0x0020,
  RegisterForeignDeviceNak: 0x0030,
  ReadForeignDeviceTableNak: 0x0040,
  DeleteForeignDeviceTableEntryNak: 0x0050,
  DistributeBroadcastToNetworkNak: 0x0060
} as const

/** The longest a foreign device may ask to be kept (a 16-bit count of seconds, Annex J.2.6). */
export const MAX_FOREIGN_DEVICE_TTL_SECONDS = 0xffff

/** After its time-to-live a BBMD keeps a foreign device this much longer (Annex J.5.2.3). */
export const FOREIGN_DEVICE_GRACE_SECONDS = 30

/** Register-Foreign-Device (Annex J.2.6): keep the sender in the foreign device table for `ttlSeconds`. */
export const encodeRegisterForeignDevice = (ttlSeconds: number): Uint8Array => {
  const ttl = Math.max(0, Math.min(MAX_FOREIGN_DEVICE_TTL_SECONDS, Math.trunc(ttlSeconds)))
  return encodeBvlc(BvlcFunction.RegisterForeignDevice, Uint8Array.of(ttl >> 8, ttl & 0xff))
}

/** The time-to-live of a Register-Foreign-Device's payload, in seconds. */
export const decodeRegisterForeignDevice = (payload: Uint8Array): number | BvlcError =>
  payload.length === 2
    ? ((payload[0] ?? 0) << 8) | (payload[1] ?? 0)
    : new BvlcError({ message: "Register-Foreign-Device without a 2-byte time-to-live" })

/** BVLC-Result (Annex J.2.1) with `code`. */
export const encodeBvlcResult = (code: number): Uint8Array =>
  encodeBvlc(BvlcFunction.Result, Uint8Array.of((code >> 8) & 0xff, code & 0xff))

/** The result code of a BVLC-Result's payload. */
export const decodeBvlcResult = (payload: Uint8Array): number | BvlcError =>
  payload.length === 2
    ? ((payload[0] ?? 0) << 8) | (payload[1] ?? 0)
    : new BvlcError({ message: "BVLC-Result without a 2-byte code" })

/**
 * Forwarded-NPDU (Annex J.2.5): `npdu` as a BBMD passes it on, with the B/IP address of the device that sent it
 * (four address bytes and the port).
 */
export const encodeForwardedNpdu = (origin: { readonly ip: Uint8Array; readonly port: number }, npdu: Uint8Array) => {
  const payload = new Uint8Array(6 + npdu.length)
  payload.set(origin.ip.subarray(0, 4), 0)
  payload[4] = (origin.port >> 8) & 0xff
  payload[5] = origin.port & 0xff
  payload.set(npdu, 6)
  return encodeBvlc(BvlcFunction.ForwardedNpdu, payload)
}
