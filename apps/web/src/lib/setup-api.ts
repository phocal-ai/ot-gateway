/**
 * The setup requests (`/api/test/broker`, `/api/test/read`, `/api/import/check`, `/api/import/apply`, the discoveries), through the
 * typed client for `OtGatewayApi`. They are writes as far as the gateway's guard goes (they connect to devices), so
 * every one carries the same headers as a save. Each comes back as an outcome the page shows as it is. The points
 * list's format (`/api/points/format`) is a plain GET.
 */
import type {
  BrokerTest,
  ConfigIssue,
  DiscoveredDevices,
  DiscoveredObjects,
  ImportApplied,
  ImportCheck,
  ImportRename,
  PointsListFormat,
  ReadTest,
  ScannedModbus,
  WriteTest
} from "@ot-gateway/api"
import { OtGatewayApi } from "@ot-gateway/api"
import { Effect } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { readToken, writeHeaders } from "./editor-api"

const setup = () =>
  HttpApiClient.make(OtGatewayApi, {
    baseUrl: typeof window === "undefined" ? "http://127.0.0.1" : window.location.origin,
    transformClient: HttpClient.mapRequest(HttpClientRequest.setHeaders(writeHeaders(readToken())))
  }).pipe(Effect.map((client) => client.setup))

/** What became of a request, for the page. */
export type Outcome<A> =
  | { readonly _tag: "ok"; readonly value: A }
  /** Another test runs, or this one ran a moment ago. */
  | { readonly _tag: "busy"; readonly message: string }
  /** The candidate does not work for this (issues by path), or the upload adds nothing. */
  | { readonly _tag: "invalid"; readonly message: string; readonly issues: ReadonlyArray<ConfigIssue> }
  | { readonly _tag: "conflict"; readonly message: string }
  /** Editing is off, a token is wrong, no answer, or the gateway could not write or apply. */
  | { readonly _tag: "failed"; readonly message: string }

const failed = <A>(message: string): Outcome<A> => ({ _tag: "failed", message })

/** The request with a deadline, every failure left as an outcome. */
const settled = <A>(
  request: Effect.Effect<Outcome<A>, { readonly message: string }, HttpClient.HttpClient>,
  seconds: number
) =>
  request.pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.timeoutOrElse({
      duration: `${seconds} seconds`,
      orElse: () => Effect.succeed(failed<A>(`no answer within ${seconds} s`))
    }),
    Effect.catch((error) => Effect.succeed(failed<A>(error.message))),
    Effect.catchDefect((defect) =>
      Effect.succeed(failed<A>(defect instanceof Error ? defect.message : "unexpected error"))
    )
  )

/** The gateway gives a device test 12 s and a broker test 22 s: the page waits a little longer. */
export const testRead = (text: string, device: number, points?: ReadonlyArray<number>) =>
  settled<ReadTest>(
    setup().pipe(
      Effect.flatMap((client) =>
        client.testRead({ payload: { text, device, ...(points === undefined ? {} : { points }) } })
      ),
      Effect.map((value): Outcome<ReadTest> => ({ _tag: "ok", value })),
      Effect.catchTags({
        TestBusy: (error) => Effect.succeed<Outcome<ReadTest>>({ _tag: "busy", message: error.message }),
        TestInvalid: (error) =>
          Effect.succeed<Outcome<ReadTest>>({ _tag: "invalid", message: error.message, issues: error.issues }),
        EditingDisabled: (error) => Effect.succeed(failed<ReadTest>(error.message))
      })
    ),
    15
  )

/** `password`: typed into the form and not saved; the test logs in with it. */
export const testBroker = (text: string, password?: string) =>
  settled<BrokerTest>(
    setup().pipe(
      Effect.flatMap((client) =>
        client.testBroker({ payload: password === undefined ? { text } : { text, password } })
      ),
      Effect.map((value): Outcome<BrokerTest> => ({ _tag: "ok", value })),
      Effect.catchTags({
        TestBusy: (error) => Effect.succeed<Outcome<BrokerTest>>({ _tag: "busy", message: error.message }),
        TestInvalid: (error) =>
          Effect.succeed<Outcome<BrokerTest>>({ _tag: "invalid", message: error.message, issues: error.issues }),
        EditingDisabled: (error) => Effect.succeed(failed<BrokerTest>(error.message))
      })
    ),
    25
  )

/** The points list's template and columns, for the upload panel. */
export const fetchPointsListFormat = settled<PointsListFormat>(
  setup().pipe(
    Effect.flatMap((client) => client.pointsListFormat()),
    Effect.map((value): Outcome<PointsListFormat> => ({ _tag: "ok", value }))
  ),
  5
)

const withRenames = (renames: ReadonlyArray<ImportRename>) => (renames.length === 0 ? {} : { renames })

export const checkImport = (text: string, name: string, renames: ReadonlyArray<ImportRename> = []) =>
  settled<ImportCheck>(
    setup().pipe(
      Effect.flatMap((client) => client.importCheck({ payload: { text, name, ...withRenames(renames) } })),
      Effect.map((value): Outcome<ImportCheck> => ({ _tag: "ok", value })),
      Effect.catchTags({
        EditingDisabled: (error) => Effect.succeed(failed<ImportCheck>(error.message)),
        ConfigUnreadable: (error) => Effect.succeed(failed<ImportCheck>(error.message))
      })
    ),
    15
  )

/** Adding waits for the gateway to apply the new config, as a save does. */
export const applyImport = (text: string, name: string, etag: string, renames: ReadonlyArray<ImportRename> = []) =>
  settled<ImportApplied>(
    setup().pipe(
      Effect.flatMap((client) => client.importApply({ payload: { text, name, etag, ...withRenames(renames) } })),
      Effect.map((value): Outcome<ImportApplied> => ({ _tag: "ok", value })),
      Effect.catchTags({
        ImportInvalid: (error) =>
          Effect.succeed<Outcome<ImportApplied>>({ _tag: "invalid", message: error.message, issues: [] }),
        ConfigInvalid: (error) =>
          Effect.succeed<Outcome<ImportApplied>>({
            _tag: "invalid",
            message: "the config would have problems",
            issues: error.issues
          }),
        ConfigConflict: (error) => Effect.succeed<Outcome<ImportApplied>>({ _tag: "conflict", message: error.message }),
        EditingDisabled: (error) => Effect.succeed(failed<ImportApplied>(error.message)),
        ConfigUnreadable: (error) => Effect.succeed(failed<ImportApplied>(error.message)),
        ConfigWriteFailed: (error) => Effect.succeed(failed<ImportApplied>(error.message)),
        ConfigApplyFailed: (error) => Effect.succeed(failed<ImportApplied>(error.message))
      })
    ),
    30
  )

/** Who-Is, broadcast or to one address: the gateway listens `seconds` (3 by default) and reads names for up to 8 s. */
export const discoverDevices = (address: string | undefined, seconds?: number) =>
  settled<DiscoveredDevices>(
    setup().pipe(
      Effect.flatMap((client) =>
        client.discoverDevices({
          payload: {
            ...(address === undefined || address.trim() === "" ? {} : { address: address.trim() }),
            ...(seconds === undefined ? {} : { seconds })
          }
        })
      ),
      Effect.map((value): Outcome<DiscoveredDevices> => ({ _tag: "ok", value })),
      Effect.catchTags({
        TestBusy: (error) => Effect.succeed<Outcome<DiscoveredDevices>>({ _tag: "busy", message: error.message }),
        TestInvalid: (error) =>
          Effect.succeed<Outcome<DiscoveredDevices>>({ _tag: "invalid", message: error.message, issues: error.issues }),
        DiscoveryFailed: (error) => Effect.succeed(failed<DiscoveredDevices>(error.message)),
        EditingDisabled: (error) => Effect.succeed(failed<DiscoveredDevices>(error.message))
      })
    ),
    25
  )

/** One device's objects, names, units and values: the gateway gives it 25 s. */
export const discoverObjects = (instance: number, address: string) =>
  settled<DiscoveredObjects>(
    setup().pipe(
      Effect.flatMap((client) => client.discoverObjects({ payload: { instance, address } })),
      Effect.map((value): Outcome<DiscoveredObjects> => ({ _tag: "ok", value })),
      Effect.catchTags({
        TestBusy: (error) => Effect.succeed<Outcome<DiscoveredObjects>>({ _tag: "busy", message: error.message }),
        TestInvalid: (error) =>
          Effect.succeed<Outcome<DiscoveredObjects>>({ _tag: "invalid", message: error.message, issues: error.issues }),
        DiscoveryFailed: (error) => Effect.succeed(failed<DiscoveredObjects>(error.message)),
        EditingDisabled: (error) => Effect.succeed(failed<DiscoveredObjects>(error.message))
      })
    ),
    30
  )

/** The Modbus scan of a range (this machine's network when empty): the gateway gives it 25 s. */
export const scanModbus = (range: string, unitIds: string) =>
  settled<ScannedModbus>(
    setup().pipe(
      Effect.flatMap((client) =>
        client.discoverModbus({
          payload: {
            ...(range.trim() === "" ? {} : { range: range.trim() }),
            ...(unitIds.trim() === "" ? {} : { unitIds: unitIds.trim() })
          }
        })
      ),
      Effect.map((value): Outcome<ScannedModbus> => ({ _tag: "ok", value })),
      Effect.catchTags({
        TestBusy: (error) => Effect.succeed<Outcome<ScannedModbus>>({ _tag: "busy", message: error.message }),
        TestInvalid: (error) =>
          Effect.succeed<Outcome<ScannedModbus>>({ _tag: "invalid", message: error.message, issues: error.issues }),
        DiscoveryFailed: (error) => Effect.succeed(failed<ScannedModbus>(error.message)),
        EditingDisabled: (error) => Effect.succeed(failed<ScannedModbus>(error.message))
      })
    ),
    30
  )

/** One value to a point that takes commands, through the gateway's command guard: it waits up to 22 s for the device. */
export const testWrite = (device: string, point: string, value: number | boolean) =>
  settled<WriteTest>(
    setup().pipe(
      Effect.flatMap((client) => client.testWrite({ payload: { device, point, value } })),
      Effect.map((result): Outcome<WriteTest> => ({ _tag: "ok", value: result })),
      Effect.catchTags({
        TestBusy: (error) => Effect.succeed<Outcome<WriteTest>>({ _tag: "busy", message: error.message }),
        EditingDisabled: (error) => Effect.succeed(failed<WriteTest>(error.message))
      })
    ),
    30
  )
