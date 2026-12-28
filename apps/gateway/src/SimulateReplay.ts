/**
 * `ot-gateway simulate bacnet --replay <recording>`: the building's devices again, from a debug recording
 * (`DebugRecording.ts`, or its shared copy from `debug export`), so a bug seen on site can be run again at a desk, by
 * a person or an agent, as often as it takes.
 *
 * It answers on one UDP port as every device of the recording at once:
 *
 *   a confirmed request   with the answer the device gave to the same request (the same NPDU, service and values;
 *                         only the invoke ID may differ), the recorded answers in turn when there were several (so
 *                         values move as they did), with the request's invoke ID in it; a Reject or an Error comes
 *                         back as it came, and a request the recording has no answer to gets none, as a device that
 *                         did not answer
 *   Who-Is                with the I-Ams of the recording whose device it asks for, a few hundred a second at most
 *
 * Answers that came in segments are left out (the gateway asks for unsegmented ones). A device is matched by what was
 * asked, not by its address, so point the config's devices at this port (the commands are printed at the start).
 */
import { decodeIAm, decodeWhoIs, whoIsMatches } from "@ot-gateway/bacnet"
import { describeDatagramSocketError, monotonicMillis, type Network, Slug } from "@ot-gateway/core"
import * as NodeDatagramSocket from "@effect/platform-node/NodeDatagramSocket"
import { Console, Effect, FileSystem, Result, Schema } from "effect"
import type * as DatagramSocket from "effect/socket/DatagramSocket"
import { join } from "node:path"
import { parseLines } from "./DebugAnalyze.ts"
import { apduLayout, frameLayout, fromHex, toHex } from "./DebugFrames.ts"
import { shellArgument } from "./Output.ts"
import { ownFilesOnly } from "./SafeFile.ts"

export class ReplayError extends Schema.TaggedError<ReplayError>()("ReplayError", { message: Schema.String }) {}

/** Unconfirmed services (clause 21): I-Am and Who-Is. */
const I_AM = 0
const WHO_IS = 8

export interface ReplayIndex {
  /** Recorded answers by request (`requestKey`), in the order they came. */
  readonly answers: ReadonlyMap<string, ReadonlyArray<Uint8Array>>
  /** Every I-Am, once each. */
  readonly iAms: ReadonlyArray<Uint8Array>
  /** Answers left out because they came in segments. */
  readonly segmented: number
  /**
   * Requests that more than one device was asked in the same bytes (the same object of two devices on one network):
   * the replay cannot tell them apart and hands out their answers in turn.
   */
  readonly shared: number
}

/**
 * A request as the replay matches it: its NPDU and APDU, with the invoke ID set to 0 and the BVLC header left out
 * (a request through a BBMD or not is the same request). `undefined` for anything that is not a confirmed request.
 */
export const requestKey = (payload: Uint8Array): string | undefined => {
  const layout = frameLayout(payload)
  if (layout?.npdu === undefined || layout.apdu === undefined) return undefined
  const apdu = apduLayout(payload, layout.apdu)
  if (apdu?.kind !== "ConfirmedRequest" || apdu.invokeId === undefined || apdu.segmented) return undefined
  const copy = Uint8Array.from(payload.subarray(layout.npdu))
  copy[apdu.invokeId - layout.npdu] = 0
  return toHex(copy)
}

/** A recorded datagram re-sent from here: as an Original-Unicast-NPDU (a forwarded one loses its origin). */
export const asUnicast = (payload: Uint8Array): Uint8Array | undefined => {
  const layout = frameLayout(payload)
  if (layout?.npdu === undefined) return undefined
  const npdu = payload.subarray(layout.npdu)
  const out = new Uint8Array(4 + npdu.length)
  out.set([0x81, 0x0a, out.length >> 8, out.length & 0xff])
  out.set(npdu, 4)
  return out
}

/** The recorded answers of frames.ndjson, by the request they answered. */
export const replayIndex = (frames: ReadonlyArray<Readonly<Record<string, unknown>>>): ReplayIndex => {
  const answers = new Map<string, Array<Uint8Array>>()
  const iAms = new Map<string, Uint8Array>()
  const asked = new Map<string, string>()
  const askedOf = new Map<string, Set<string>>()
  let segmented = 0
  for (const frame of frames) {
    const bytes = typeof frame["hex"] === "string" ? fromHex(frame["hex"]) : undefined
    const layout = bytes === undefined ? undefined : frameLayout(bytes)
    if (bytes === undefined || layout?.apdu === undefined) continue
    const apdu = apduLayout(bytes, layout.apdu)
    if (apdu === undefined) continue
    // A device behind a router shares the router's address: its network and MAC tell it apart, as the client does.
    const remote = frame["direction"] === "out" ? layout.destination : layout.source
    const peer = `${typeof frame["peer"] === "string" ? frame["peer"] : ""} ${remote ?? ""}`
    const invokeId = apdu.invokeId === undefined ? undefined : bytes[apdu.invokeId]
    if (frame["direction"] === "out") {
      const key = requestKey(bytes)
      if (key !== undefined) {
        asked.set(`${peer} ${invokeId}`, key)
        const peers = askedOf.get(key) ?? new Set()
        askedOf.set(key, peers.add(peer))
      }
      continue
    }
    if (apdu.kind === "UnconfirmedRequest" && apdu.service !== undefined && bytes[apdu.service] === I_AM) {
      const unicast = asUnicast(bytes)
      if (unicast !== undefined) iAms.set(toHex(unicast), unicast)
      continue
    }
    if (apdu.kind === "ConfirmedRequest" || apdu.kind === "UnconfirmedRequest" || apdu.kind === "SegmentAck") continue
    const key = asked.get(`${peer} ${invokeId}`)
    if (key === undefined) continue
    if (apdu.segmented) {
      segmented++
      asked.delete(`${peer} ${invokeId}`)
      continue
    }
    asked.delete(`${peer} ${invokeId}`)
    const answer = asUnicast(bytes)
    if (answer === undefined) continue
    const list = answers.get(key)
    if (list === undefined) answers.set(key, [answer])
    else list.push(answer)
  }
  const shared = [...askedOf.values()].filter((peers) => peers.size > 1).length
  return { answers, iAms: [...iAms.values()], segmented, shared }
}

/** The device an I-Am names. */
const instanceOf = (iAm: Uint8Array): number | undefined => {
  const layout = frameLayout(iAm)
  const apdu = layout?.apdu === undefined ? undefined : apduLayout(iAm, layout.apdu)
  if (apdu?.service === undefined) return undefined
  const decoded = decodeIAm(iAm.subarray(apdu.service + 1))
  return Result.isSuccess(decoded) ? decoded.success.device.instance : undefined
}

/** Datagrams sent in answer to one request beyond the first (the I-Ams to a Who-Is), per second. */
const MAX_EXTRA_ANSWERS_PER_SECOND = 500

/** What the replay sends back to `request`, and moves on to the next recorded answer: `[]` when it has none. */
export const makeReplayer = (index: ReplayIndex) => {
  const next = new Map<string, number>()
  const devices = index.iAms.flatMap((iAm) => {
    const instance = instanceOf(iAm)
    return instance === undefined ? [] : [{ iAm, instance }]
  })
  let unanswered = 0
  const answer = (request: Uint8Array): ReadonlyArray<Uint8Array> => {
    const layout = frameLayout(request)
    if (layout?.apdu === undefined) return []
    const apdu = apduLayout(request, layout.apdu)
    if (apdu === undefined) return []
    if (apdu.kind === "UnconfirmedRequest" && apdu.service !== undefined && request[apdu.service] === WHO_IS) {
      const whoIs = decodeWhoIs(request.subarray(apdu.service + 1))
      return Result.isFailure(whoIs)
        ? []
        : devices.flatMap(({ iAm, instance }) => (whoIsMatches(whoIs.success, instance) ? [iAm] : []))
    }
    const key = requestKey(request)
    if (key === undefined || apdu.invokeId === undefined) return []
    const answers = index.answers.get(key)
    if (answers === undefined || answers.length === 0) {
      unanswered++
      return []
    }
    const turn = next.get(key) ?? 0
    next.set(key, (turn + 1) % answers.length)
    const recorded = answers[turn]
    if (recorded === undefined) return []
    const reply = Uint8Array.from(recorded)
    const replyLayout = frameLayout(reply)
    const replyApdu = replyLayout?.apdu === undefined ? undefined : apduLayout(reply, replyLayout.apdu)
    if (replyApdu?.invokeId !== undefined) reply[replyApdu.invokeId] = request[apdu.invokeId] ?? 0
    return [reply]
  }
  return { answer, unanswered: () => unanswered }
}

/** The recording's index, read from its frames.ndjson. */
export const loadReplay = Effect.fn("loadReplay")(function* (folder: string) {
  const fs = ownFilesOnly(yield* FileSystem.FileSystem)
  const text = yield* fs.readFileString(join(folder, "frames.ndjson")).pipe(
    Effect.catchTag("PlatformError", () =>
      Effect.fail(
        new ReplayError({
          message: `${folder} has no frames.ndjson to replay: name a folder that run --debug made (or its shared copy)`
        })
      )
    )
  )
  return replayIndex(parseLines(text))
})

const isId = Schema.is(Slug)

/** The BACnet devices of the recording's config, for the commands that point them at the replay. */
const bacnetDevices = (manifest: Readonly<Record<string, unknown>>) => {
  const config = manifest["config"]
  const devices = typeof config === "object" && config !== null && "devices" in config ? config.devices : undefined
  if (!Array.isArray(devices)) return []
  return devices.flatMap((device: unknown) =>
    typeof device === "object" &&
    device !== null &&
    "protocol" in device &&
    device.protocol === "bacnet-ip" &&
    "id" in device &&
    typeof device.id === "string" &&
    // An id as a config takes it (a slug): anything else in the file is not put in a command to run.
    isId(device.id)
      ? [device.id]
      : []
  )
}

export interface ReplayOptions {
  readonly folder: string
  readonly port: number
  readonly listen: string
}

/** Answer as the recording's devices until interrupted. `network` stands in for Node's UDP in tests. */
export const replayBacnet = Effect.fn("replayBacnet")(function* (
  options: ReplayOptions,
  network?: Pick<Network, "udp">
) {
  const fs = ownFilesOnly(yield* FileSystem.FileSystem)
  const index = yield* loadReplay(options.folder)
  const manifestText = yield* fs
    .readFileString(join(options.folder, "manifest.json"))
    .pipe(Effect.catchTag("PlatformError", () => Effect.succeed("")))
  const manifest = parseLines(manifestText.replaceAll("\n", " "))[0] ?? {}
  const replayer = makeReplayer(index)
  const socket = yield* (
    network === undefined
      ? NodeDatagramSocket.make({ bind: { address: options.listen, port: options.port } })
      : network.udp({ address: options.listen, port: options.port })
  ).pipe(
    Effect.mapError(
      (error) =>
        new ReplayError({
          message: `could not listen on UDP ${options.listen}:${options.port}: ${describeDatagramSocketError(error)}`
        })
    )
  )
  const reader = yield* socket.reader.pipe(
    Effect.mapError(
      (error) =>
        new ReplayError({
          message: `could not listen on UDP ${options.listen}:${options.port}: ${describeDatagramSocketError(error)}`
        })
    )
  )
  const writer = yield* socket.writer
  const answered = [...index.answers.values()].reduce((sum, list) => sum + list.length, 0)
  const target = `${options.listen === "0.0.0.0" ? "127.0.0.1" : options.listen}:${options.port}`
  yield* Console.log(
    [
      `Replaying ${options.folder} on UDP ${options.listen}:${options.port}: ${index.answers.size} requests with ${answered} recorded answers, ${index.iAms.length} I-Am${index.segmented > 0 ? `, ${index.segmented} segmented answers left out` : ""}.`,
      ...(index.shared > 0
        ? [
            `${index.shared} requests went in the same bytes to more than one device (the same object on two devices): their answers come in turn, whichever device is asked.`
          ]
        : []),
      "Point the config's BACnet devices here, then run the gateway (another port for its own BACnet socket):",
      ...bacnetDevices(manifest).map(
        (id) => `  ot-gateway config set ${shellArgument(`devices.${id}.address`)} ${shellArgument(target)}`
      ),
      ...(typeof manifest["shared"] === "object"
        ? ["  (a shared copy: these are its placeholder ids; export-map.json in the recording names the site's own)"]
        : []),
      "Stop with Ctrl-C."
    ].join("\n")
  )
  return yield* serveReplay(reader, writer, replayer)
})

/**
 * Answer each datagram that `reader` brings with the recorded answers, until the socket fails. `replayBacnet` serves a
 * recording this way; a test serves a fixture it read itself, on an in-memory network.
 */
export const serveReplay = Effect.fn("serveReplay")(function* (
  reader: DatagramSocket.Reader,
  writer: DatagramSocket.Writer,
  replayer: ReturnType<typeof makeReplayer>
) {
  let lastUnanswered = 0
  let second = yield* monotonicMillis
  let extra = 0
  let cut = false
  return yield* Effect.forever(
    Effect.gen(function* () {
      const datagrams = yield* reader.pull
      for (const datagram of datagrams) {
        const now = yield* monotonicMillis
        if (now - second >= 1000) {
          second = now
          extra = 0
        }
        for (const [index, reply] of replayer.answer(datagram.payload).entries()) {
          if (index > 0 && ++extra > MAX_EXTRA_ANSWERS_PER_SECOND) {
            if (!cut) {
              yield* Console.log(
                `a Who-Is asked for more devices than the ${MAX_EXTRA_ANSWERS_PER_SECOND} I-Ams a second sent here: the rest are left out (ask for a smaller range of instances)`
              )
            }
            cut = true
            break
          }
          yield* writer.write({ payload: reply, address: datagram }).pipe(Effect.ignore)
        }
      }
      if (replayer.unanswered() > lastUnanswered && lastUnanswered === 0) {
        yield* Console.log(
          "a request the recording has no answer to: left unanswered, as a device that did not answer (more are not printed)"
        )
      }
      lastUnanswered = replayer.unanswered()
    })
  ).pipe(
    Effect.mapError(
      (error) =>
        new ReplayError({ message: `the replay stopped answering on UDP: ${describeDatagramSocketError(error)}` })
    )
  )
})
