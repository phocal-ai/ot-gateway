/**
 * A limit on how often one point's pushed values (BACnet change of value) are handled. Polled values are paced by
 * `pollIntervalMs`; what a device pushes is paced by the device alone, and every value may become a row in the
 * outbox and the history that all devices share.
 *
 * A burst passes as it comes (a contact that bounces, a step through several states). Past it, a point's values
 * are handled at most once per `PUSH_INTERVAL_MS`: the newest is kept and handled when its time comes, so the last
 * value of a storm always arrives.
 */
import type { Reading } from "./Driver.ts"

/** Pushed values of one point that pass without waiting, after a quiet spell of as many seconds. */
export const PUSH_BURST = 10

/** Past the burst, one value of a point per this long: the usual shortest poll interval. */
export const PUSH_INTERVAL_MS = 1_000

interface Bucket {
  tokens: number
  refilledAt: number
  held: Reading | undefined
}

export interface PushLimit {
  /** The reading when it may be handled now; otherwise it is held, in place of an older one of its point. */
  readonly admit: (reading: Reading, nowMs: number) => Reading | undefined
  /**
   * One held reading whose time has come, of the point held longest. One at a time, taken right before it is
   * handled: a reading waiting for its turn outside its bucket could be overtaken by a newer one of its point.
   */
  readonly takeDue: (nowMs: number) => Reading | undefined
  /** Whether any reading is held. */
  readonly holding: () => boolean
  /** Readings replaced by a newer one while they were held, since the last call. */
  readonly takeMerged: () => number
}

/** `nowMs` is monotonic milliseconds. The state is one small record per point that pushed a value. */
export const makePushLimit = (): PushLimit => {
  const buckets = new Map<string, Bucket>()
  const held = new Set<Bucket>()
  let merged = 0

  const refill = (bucket: Bucket, nowMs: number) => {
    const earned = Math.floor((nowMs - bucket.refilledAt) / PUSH_INTERVAL_MS)
    if (earned <= 0) return
    const tokens = bucket.tokens + earned
    bucket.tokens = Math.min(PUSH_BURST, tokens)
    // A full bucket earns nothing: its next token counts from now.
    bucket.refilledAt = tokens >= PUSH_BURST ? nowMs : bucket.refilledAt + earned * PUSH_INTERVAL_MS
  }

  return {
    admit: (reading, nowMs) => {
      let bucket = buckets.get(reading.pointId)
      if (bucket === undefined) {
        bucket = { tokens: PUSH_BURST, refilledAt: nowMs, held: undefined }
        buckets.set(reading.pointId, bucket)
      }
      refill(bucket, nowMs)
      if (bucket.held === undefined && bucket.tokens > 0) {
        if (bucket.tokens === PUSH_BURST) bucket.refilledAt = nowMs
        bucket.tokens--
        return reading
      }
      if (bucket.held !== undefined) merged++
      bucket.held = reading
      held.add(bucket)
      return undefined
    },
    takeDue: (nowMs) => {
      for (const bucket of held) {
        refill(bucket, nowMs)
        const reading = bucket.held
        if (bucket.tokens === 0 || reading === undefined) continue
        bucket.tokens--
        bucket.held = undefined
        held.delete(bucket)
        return reading
      }
      return undefined
    },
    holding: () => held.size > 0,
    takeMerged: () => {
      const count = merged
      merged = 0
      return count
    }
  }
}
