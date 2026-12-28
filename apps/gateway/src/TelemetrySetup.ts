/**
 * `ot-gateway telemetry grafana|test`: a gateway's telemetry connected to Grafana Cloud without editing
 * `ot-gateway.env` by hand, and checked before anyone waits for a dashboard to fill.
 *
 * `grafana` writes the five standard variables (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` with the
 * Basic credential made from the instance id and the token, and `OTEL_<SIGNAL>_EXPORTER=otlp` for traces, metrics and
 * logs) into the env file next to the config, as `secret set` writes a secret: the token is asked without echo in a
 * terminal or read from stdin, never an argument and never printed. `test` sends one log line, as the gateway's logs
 * go, to where the variables point, and says whether it was taken and, if not, what to change.
 */
import { Cause, Config, ConfigProvider, Effect, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { withheldHeaders, withheldText } from "./OtlpHeaders.ts"
import { envFileOf, envFileWith, envValue, readEnvFile, SecretFailed, withEnvFileLock, writeEnvFile } from "./Secret.ts"
import { defaultConfigPath } from "./Import.ts"
import { loadConfig } from "./LoadConfig.ts"
import { shellArgument } from "./Output.ts"
import { signalDestinations } from "./DebugRun.ts"

/** Why telemetry was not set up or not taken; `code` is explained by `ot-gateway explain`. */
export class TelemetryFailed extends Schema.TaggedError<TelemetryFailed>()("TelemetryFailed", {
  message: Schema.String,
  code: Schema.String,
  hint: Schema.optionalKey(Schema.String),
  next: Schema.optionalKey(Schema.String)
}) {}

export const TEST_TIMEOUT_MS = 10_000

/** The variables `telemetry grafana` writes, in the order it writes them. Names only: these are what it reports. */
export const GRAFANA_VARIABLES = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_TRACES_EXPORTER",
  "OTEL_METRICS_EXPORTER",
  "OTEL_LOGS_EXPORTER"
] as const

const configFlag = (path: string) => (path === defaultConfigPath ? "" : ` ${shellArgument(path)}`)

/** `telemetry grafana` again, to be filled in, with `--config` when the config is not this folder's. */
export const grafanaCommand = (cli: string, path: string) =>
  `${cli} telemetry grafana --endpoint URL --instance ID${path === defaultConfigPath ? "" : ` --config ${shellArgument(path)}`}`

/**
 * Whether a host is this machine or a private network's, where a collector may take plain http: `localhost`, a
 * `.local` or dotless name, a loopback, private (RFC 1918) or link-local IPv4 address, or IPv6 loopback or ULA.
 */
export const isLocalHost = (hostname: string) => {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase()
  if (host === "localhost" || host.endsWith(".local") || host === "::1" || /^f[cd][0-9a-f]{2}:/.test(host)) return true
  const ipv4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host)
  if (ipv4 === null) return !host.includes(".") && !host.includes(":")
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
  return (
    a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)
  )
}

/**
 * The variables for Grafana Cloud's OTLP endpoint, or why the inputs cannot make them: the endpoint an https URL
 * (http only for a collector on this machine or the LAN, which the person names), the instance id digits.
 */
export const grafanaVariables = (
  endpoint: string,
  instanceId: string,
  token: string
): ReadonlyArray<readonly [string, string]> | TelemetryFailed => {
  let url: URL
  try {
    url = new URL(endpoint.trim())
  } catch {
    return new TelemetryFailed({
      message: `${JSON.stringify(endpoint)} is not a URL`,
      code: "telemetry-endpoint-invalid",
      hint: "Grafana Cloud shows it under your stack, OpenTelemetry, Configure: https://otlp-gateway-prod-<region>.grafana.net/otlp"
    })
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalHost(url.hostname))) {
    return new TelemetryFailed({
      message:
        url.protocol === "http:"
          ? `the endpoint must be https:// for ${url.hostname}: over http:// the credential would cross the network in clear text`
          : `the endpoint must be an https:// URL, not ${url.protocol}`,
      code: "telemetry-endpoint-invalid",
      hint: "Grafana Cloud shows it under your stack, OpenTelemetry, Configure"
    })
  }
  if (url.username !== "" || url.password !== "") {
    return new TelemetryFailed({
      message: "the endpoint holds a user name or password: the credential goes in the token, not the URL",
      code: "telemetry-endpoint-invalid",
      hint: "give the endpoint without user@, and the instance id and token separately"
    })
  }
  if (!/^\d+$/.test(instanceId.trim())) {
    return new TelemetryFailed({
      message: `the instance id is digits (Grafana Cloud's OpenTelemetry page shows it), not ${JSON.stringify(instanceId)}`,
      code: "telemetry-instance-invalid",
      hint: "Grafana Cloud, your stack, OpenTelemetry, Configure: Instance ID"
    })
  }
  if (token.trim() === "") {
    return new TelemetryFailed({
      message: "no token: nothing was written",
      code: "secret-empty",
      hint: "a token of an access policy with logs:write, metrics:write and traces:write, one per gateway"
    })
  }
  const credential = Buffer.from(`${instanceId.trim()}:${token.trim()}`).toString("base64")
  return [
    ["OTEL_EXPORTER_OTLP_ENDPOINT", url.toString().replace(/\/$/, "")],
    ["OTEL_EXPORTER_OTLP_HEADERS", `Authorization=Basic%20${credential}`],
    ["OTEL_TRACES_EXPORTER", "otlp"],
    ["OTEL_METRICS_EXPORTER", "otlp"],
    ["OTEL_LOGS_EXPORTER", "otlp"]
  ]
}

export interface TelemetrySetReport {
  readonly ok: true
  readonly file: string
  /** The variables written, by name. Never a value. */
  readonly variables: ReadonlyArray<string>
  /** The host telemetry goes to. */
  readonly host: string
  readonly next: ReadonlyArray<{ readonly command: string; readonly description: string }>
}

/** Writes Grafana Cloud's variables into the env file next to the config at `configPath`, every other line kept. */
export const setupGrafana = Effect.fn("setupGrafana")(function* (
  configPath: string,
  input: { readonly endpoint: string; readonly instanceId: string; readonly token: string },
  options: { readonly command?: string | undefined } = {}
) {
  const cli = options.command ?? "ot-gateway"
  // The config first: a folder without one has nowhere the gateway would read the file from.
  yield* loadConfig(configPath)
  const variables = grafanaVariables(input.endpoint, input.instanceId, input.token)
  if (variables instanceof TelemetryFailed) return yield* variables
  const file = yield* envFileOf(configPath)
  yield* withEnvFileLock(
    file,
    Effect.gen(function* () {
      let text = (yield* readEnvFile(file)) ?? ""
      for (const [name, value] of variables) {
        const written = envValue(value)
        if (written instanceof SecretFailed) return yield* written
        text = envFileWith(text, name, written)
      }
      yield* writeEnvFile(file, text)
    })
  )
  const at = configFlag(configPath)
  return {
    ok: true,
    file,
    variables: variables.map(([name]) => name),
    host: new URL(variables[0]?.[1] ?? input.endpoint).host,
    next: [
      { command: `${cli} telemetry test${at}`, description: "Send one log line there, and see it taken" },
      {
        command: `${cli} restart${at}`,
        description: "The running gateway reads ot-gateway.env again; under systemd, restart its service"
      }
    ]
  } satisfies TelemetrySetReport
})

export const formatTelemetrySet = (report: TelemetrySetReport) =>
  [
    `✓ telemetry to ${report.host} in ${report.file} (${report.variables.join(", ")}; the token never printed)`,
    ...report.next.map((step) => `  next: ${step.command}   # ${step.description}`)
  ].join("\n")

/** An OTLP headers variable, `k=v,k2=v2` with each value URL-decoded, as Effect's exporters read it. */
const headersOf = (path: string) => Config.Record(Schema.String, Schema.StringFromUriComponent, path)

/** The variables that have a value, as an env provider takes them. */
const definedOnly = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])))

/**
 * Where the gateway's logs go and with which headers, read exactly as Effect's OTLP logger reads the variables
 * (`effect/observability`'s otlpEnv): `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` as it is, or `OTEL_EXPORTER_OTLP_ENDPOINT`
 * with `v1/logs` added to its path; `OTEL_EXPORTER_OTLP_LOGS_HEADERS`, else `OTEL_EXPORTER_OTLP_HEADERS`, as
 * `k=v,k2=v2` with each value URL-decoded. Undefined when logs go nowhere; a `ConfigError` when a variable does not
 * decode, which the gateway would not take either.
 */
export const logsTarget = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    if (!signalDestinations(env).some(({ signal }) => signal === "logs")) return undefined
    const read = Effect.all({
      url: Config.URL("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT").pipe(
        Config.map((url) => ({ url, variable: "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT" })),
        Config.orElse(() =>
          Config.URL("OTEL_EXPORTER_OTLP_ENDPOINT").pipe(
            Config.map((url) => {
              const slash = url.pathname.endsWith("/") ? "" : "/"
              url.pathname += `${slash}v1/logs`
              return { url, variable: "OTEL_EXPORTER_OTLP_ENDPOINT" }
            })
          )
        )
      ),
      headers: headersOf("OTEL_EXPORTER_OTLP_LOGS_HEADERS").pipe(
        Config.orElse(() => headersOf("OTEL_EXPORTER_OTLP_HEADERS")),
        Config.withDefault<Record<string, string>>({})
      )
    })
    const { url, headers } = yield* read.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: definedOnly(env) })))
    )
    return { url: url.url.toString(), variable: url.variable, headers }
  })

/** One OTLP log record, as JSON: what `telemetry test` sends. Grafana shows it under `service_name="ot-gateway"`. */
export const testLogRecord = (nowMs: number, site: string, building: string) => ({
  resourceLogs: [
    {
      resource: {
        attributes: [
          { key: "service.name", value: { stringValue: "ot-gateway" } },
          { key: "ot_gateway.site", value: { stringValue: site } },
          { key: "ot_gateway.building", value: { stringValue: building } }
        ]
      },
      scopeLogs: [
        {
          scope: { name: "ot-gateway telemetry test" },
          logRecords: [
            {
              timeUnixNano: `${BigInt(nowMs) * 1_000_000n}`,
              severityNumber: 9,
              severityText: "INFO",
              body: { stringValue: "ot-gateway telemetry test: this gateway's telemetry reaches here" }
            }
          ]
        }
      ]
    }
  ]
})

export interface TelemetryTestReport {
  readonly ok: true
  readonly host: string
  readonly status: number
  /** Where to look for the line in Grafana. */
  readonly query: string
  readonly next: ReadonlyArray<{ readonly command: string; readonly description: string }>
}

/** A URL's host, or undefined when it is no URL. */
const hostIn = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return undefined
  }
}

/** What a collector's answer means for the person: a code, a hint and what to run next. */
export const refusalOf = (status: number, host: string, cli: string, configPath: string): TelemetryFailed => {
  const at = configFlag(configPath)
  if (status === 401 || status === 403) {
    return new TelemetryFailed({
      message: `${host} refused the credential (HTTP ${status})`,
      code: "telemetry-refused",
      hint: "the instance id and the token do not match, or the token was revoked or lacks logs:write; make a new token for this gateway",
      next: grafanaCommand(cli, configPath)
    })
  }
  if (status === 404) {
    return new TelemetryFailed({
      message: `${host} has no OTLP endpoint at that address (HTTP 404)`,
      code: "telemetry-not-found",
      hint: "the endpoint ends in /otlp for Grafana Cloud (the gateway adds /v1/logs and the others itself)",
      next: grafanaCommand(cli, configPath)
    })
  }
  if (status === 408 || status === 429 || status >= 500) {
    return new TelemetryFailed({
      message: `${host} did not take the line (HTTP ${status})`,
      code: "telemetry-unreachable",
      hint: "the collector had a problem of its own, or is busy; try again in a minute",
      next: `${cli} telemetry test${at}`
    })
  }
  return new TelemetryFailed({
    message: `${host} did not take the line as OTLP (HTTP ${status})`,
    code: "telemetry-rejected",
    hint: "the endpoint is not an OTLP/HTTP receiver, or a proxy in between changed the request; for Grafana Cloud it is the OTLP endpoint of your stack's OpenTelemetry page",
    next: grafanaCommand(cli, configPath)
  })
}

/**
 * Sends one log line to where the env file next to the config at `configPath` (and this environment) sends the
 * gateway's logs, and says whether it was taken. Nothing else is sent; the token is never printed.
 */
export const testTelemetry = Effect.fn("testTelemetry")(function* (
  configPath: string,
  env: Readonly<Record<string, string | undefined>>,
  nowMs: number,
  options: {
    readonly command?: string | undefined
    /** Which env file set a variable; the CLI's own when left out. */
    readonly sources?: ((name: string) => string | undefined) | undefined
  } = {}
) {
  const cli = options.command ?? "ot-gateway"
  const at = configFlag(configPath)
  // Loading the config loads its folder's ot-gateway.env too, as `run` does.
  const config = yield* loadConfig(configPath)
  const target = yield* logsTarget(env).pipe(
    Effect.catchTag("ConfigError", (error) =>
      Effect.fail(
        new TelemetryFailed({
          message: `the OTLP variables do not read as the gateway reads them: ${error.message}`,
          code: "telemetry-endpoint-invalid",
          hint: "the endpoint is a URL, and the headers k=v pairs with each value URL-encoded (%20 for a space)",
          next: grafanaCommand(cli, configPath)
        })
      )
    )
  )
  if (target === undefined) {
    const others = signalDestinations(env).map(({ signal }) => signal)
    return yield* new TelemetryFailed({
      message:
        others.length === 0
          ? "telemetry is off: no OTEL_EXPORTER_OTLP_ENDPOINT with OTEL_LOGS_EXPORTER=otlp, so nothing leaves this machine"
          : `logs are not exported (only ${others.join(" and ")}), so there is nowhere to send a test line: set OTEL_LOGS_EXPORTER=otlp to test`,
      code: "telemetry-off",
      hint: "set the variables in ot-gateway.env next to the config, for Grafana Cloud with the command below",
      next: grafanaCommand(cli, configPath)
    })
  }
  const host = hostIn(target.url) ?? "the endpoint"
  if (Object.keys(target.headers).length > 0) {
    const withheld = withheldHeaders(env, options.sources)
    const url = new URL(target.url)
    const clear = url.protocol !== "https:" && !isLocalHost(url.hostname)
    if (withheld.size > 0 || clear) {
      return yield* new TelemetryFailed({
        message:
          withheld.size > 0
            ? withheldText(withheld)
            : `the endpoint must be https:// for ${url.hostname}: over http:// the credential would cross the network in clear text`,
        code: "telemetry-endpoint-invalid",
        hint: "set the endpoint and its token together, for Grafana Cloud with the command below",
        next: grafanaCommand(cli, configPath)
      })
    }
  }
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.timeout(TEST_TIMEOUT_MS))
  const request = HttpClientRequest.post(target.url).pipe(
    HttpClientRequest.setHeaders(target.headers),
    HttpClientRequest.bodyJsonUnsafe(testLogRecord(nowMs, config.site, config.building))
  )
  const response = yield* client.execute(request).pipe(
    Effect.catchTag("HttpClientError", (error) =>
      Effect.fail(
        new TelemetryFailed({
          message:
            error.reason._tag === "TransportError" && Cause.isTimeoutError(error.reason.cause)
              ? `${host} did not answer within ${TEST_TIMEOUT_MS / 1000} s`
              : `could not reach ${host}: the network, DNS or a firewall`,
          code: "telemetry-unreachable",
          hint: "this machine must reach the endpoint over HTTPS (port 443); a site firewall may only let the broker out",
          next: `${cli} telemetry test${at}`
        })
      )
    )
  )
  if (response.status < 200 || response.status >= 300) return yield* refusalOf(response.status, host, cli, configPath)
  return {
    ok: true,
    host,
    status: response.status,
    query: `{service_name="ot-gateway"} |= "telemetry test"`,
    next: [
      {
        command: `${cli} restart${at}`,
        description: "A running gateway reads ot-gateway.env when it starts; its log then says where telemetry goes"
      }
    ]
  } satisfies TelemetryTestReport
}, Effect.provide(FetchHttpClient.layer))

export const formatTelemetryTest = (report: TelemetryTestReport) =>
  [
    `✓ ${report.host} took a test log line (HTTP ${report.status})`,
    `  in Grafana, Explore, Loki: ${report.query}`,
    ...report.next.map((step) => `  next: ${step.command}   # ${step.description}`)
  ].join("\n")
