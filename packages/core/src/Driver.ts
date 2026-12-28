/**
 * The contract every protocol driver implements.
 *
 * A driver owns its connection (socket, UDP binding) inside a Scope, so it is
 * always released, even when a fiber is interrupted.
 */
import type { Effect, Stream } from "effect"
import type { DriverError, WriteExpired } from "./Errors.ts"
import type { AnyPoint } from "./Point.ts"

/**
 * What a point reads as: a number, true or false, or text (a BACnet character string: a mode's name, a message, a
 * serial number). Text is published as it is: it has no scaling, no deadband but "it changed" and no average.
 */
export type PointValue = number | boolean | string

/** A value to write: in the device's units (the core has undone the point's scaling), or `null` to release it. */
export type WriteValue = number | boolean | null

/**
 * What a device says is off about a value it still delivers, from the BACnet status flags (clause 12, Status_Flags):
 *
 * - `fault`: the object or its sensor reports a fault (its reliability is not "no fault detected"), so the value
 *   is not to be trusted;
 * - `overridden`: someone holds the value at the device (a hand switch, a local override), so it does not follow
 *   the process or the commands sent to it;
 * - `out-of-service`: the object is decoupled from its input or output (commissioning, a test), so the value is
 *   whatever was written to it last.
 *
 * The fourth flag, in alarm, is not here: it says the value crossed a limit, not that it is wrong.
 */
export const qualityFlags = ["fault", "overridden", "out-of-service"] as const
export type QualityFlag = (typeof qualityFlags)[number]

/** One raw value read from a device, before scaling. */
export interface Reading {
  readonly pointId: string
  readonly value: PointValue
  /** Milliseconds since the epoch. */
  readonly timestamp: number
  /**
   * For a value the device pushed: when it reached the gateway, on the monotonic clock (`Clock.monotonicTimeNanos`).
   * It may wait before the pipeline handles it, so the pipeline orders it against polled values by this, not by
   * when it is handled. Without it, when it is handled.
   */
  readonly receivedAt?: bigint
  /**
   * What the device says is off about the value, in the order of `qualityFlags`; absent or empty when it says
   * nothing is, or has no way to say (Modbus, a BACnet object without status flags).
   */
  readonly quality?: ReadonlyArray<QualityFlag>
  /** What a number stands for, in the device's words: the name of a multi-state point's state ("Auto"). */
  readonly text?: string
  /**
   * The device answered, but with something the driver will not pass on as a value (a 64-bit integer a number does
   * not hold exactly): why, for a person. `value` is then `NaN`, nothing is published, and what the point's window
   * holds ends, so later windows do not report the last good value as if it held. The driver counts and logs it.
   */
  readonly unusable?: string
}

export interface Driver {
  readonly deviceId: string
  readonly points: ReadonlyArray<AnyPoint>
  /** Read every configured point once. */
  readonly readAll: Effect.Effect<ReadonlyArray<Reading>, DriverError>
  /**
   * Read the points named, once: on a tick where some points are not due (a meter sent once a minute, read only on
   * the minute). A point that shares a request with one named may come along. Without it the pipeline reads all.
   */
  readonly readPoints?: (pointIds: ReadonlySet<string>) => Effect.Effect<ReadonlyArray<Reading>, DriverError>
  /**
   * The driver already resends requests that time out, so the pipeline does
   * not retry a `timeout` failure within the cycle; it would only multiply
   * the wait for a device that is offline.
   */
  readonly retriesTimeouts?: boolean
  /**
   * Values the device pushes between polls (BACnet change-of-value). The
   * pipeline handles them like polled readings, one at a time with the
   * polling cycle, for as long as the device runs. The driver deals with its
   * own failures here: a subscription that cannot be made means its points
   * stay polled.
   */
  readonly changes?: Stream.Stream<Reading>
  /**
   * Write a value to a writable point, once: never retried, since a device
   * that took it and lost the answer would apply it twice. The command guard
   * (`Command.ts`) has checked the point, the type and the range before.
   * `null` releases the gateway's command (BACnet relinquish); a driver
   * without that notion refuses it.
   *
   * `notAfter` (monotonic milliseconds) is when the command stops being good: a driver whose requests queue for a
   * shared connection checks it once its turn has come, and fails with `WriteExpired` instead of sending late.
   */
  readonly write: (
    pointId: string,
    value: WriteValue,
    notAfter?: number
  ) => Effect.Effect<void, DriverError | WriteExpired>
}
