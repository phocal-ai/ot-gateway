/**
 * Which OTLP headers go to which endpoint. They hold a credential, and `ot-gateway.env` is a file the gateway's own
 * container may write: an endpoint it names gets the headers of the same file, never those of the shell that runs the
 * CLI or of another file. An endpoint the shell names gets whatever headers are set.
 */
import { envSource } from "./EnvFile.ts"

const signals = ["TRACES", "METRICS", "LOGS"] as const

const setIn = (env: Readonly<Record<string, string | undefined>>, ...names: ReadonlyArray<string>) =>
  names.find((name) => (env[name] ?? "") !== "")

/** The headers variables of `env` that stay here: one signal at least would send them to an endpoint of another source. */
export const withheldHeaders = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  sources: (name: string) => string | undefined = (name) => envSource(name, env)
): ReadonlySet<string> => {
  const withheld = new Set<string>()
  for (const signal of signals) {
    const endpoint = setIn(env, `OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`, "OTEL_EXPORTER_OTLP_ENDPOINT")
    const named = endpoint === undefined ? undefined : sources(endpoint)
    if (named === undefined) continue
    // Without the signal's own headers the shared ones are sent, so each is looked at until one may go.
    for (const headers of [`OTEL_EXPORTER_OTLP_${signal}_HEADERS`, "OTEL_EXPORTER_OTLP_HEADERS"]) {
      if ((env[headers] ?? "") === "") continue
      if (sources(headers) === named) break
      withheld.add(headers)
    }
  }
  return withheld
}

/** Why headers are not sent, for the log and `telemetry test`. */
export const withheldText = (headers: ReadonlySet<string>) =>
  `${[...headers].join(", ")} not sent: the endpoint is from ot-gateway.env and the headers are not. Put both in the same place (ot-gateway telemetry grafana writes both into ot-gateway.env)`
