/**
 * Gateway metrics (VISION.md, principle 5: observable by default).
 *
 * Plain Effect metrics with no exporter dependency: the gateway app decides
 * where they go (OTLP today). Every series carries the attributes in
 * `Metric.CurrentMetricAttributes`: `site` and `building` from the gateway,
 * `device` from `runDevice`. Names follow the Prometheus conventions that
 * Grafana's OTLP endpoint maps to: counters gain `_total`, units are suffixes.
 */
import { Effect, Metric } from "effect"
import { monotonicMillis } from "./Monotonic.ts"

/**
 * The counters `runDevice` updates for every value, as new instances of the same series. Effect caches a metric's
 * series key per instance for the attributes it last saw, so one instance shared by every device recomputes the key
 * (a `JSON.stringify`) on almost every update; each device takes its own instances instead.
 */
export function makeValueCounters() {
  return {
    published: Metric.counter("ot_gateway_values_published", {
      description: "Point values published",
      incremental: true
    }),
    suppressed: Metric.counter("ot_gateway_values_suppressed", {
      description: "Point values held back in change mode",
      incremental: true
    }),
    pushed: Metric.counter("ot_gateway_pushed_readings", {
      description: "Values pushed by devices between polls",
      incremental: true
    })
  }
}

/**
 * Effect exports a metric without a `unit` attribute as unit "1", which
 * Grafana turns into a `_ratio` name suffix on gauges. Set it explicitly on
 * every metric measured in seconds.
 */
const seconds = { unit: "seconds" } as const

/**
 * Polling cycles finished, by `outcome`: `ok`, `read_failed`, `publish_failed`
 * or `timed_out` (the cycle hung past the device's `cycleTimeoutMs` and was abandoned).
 */
export const pollCycles = Metric.counter("ot_gateway_poll_cycles", {
  description: "Polling cycles finished, by outcome",
  incremental: true
})

/** Wall time of one cycle, including driver retries and publishing. */
export const pollDuration = Metric.histogram("ot_gateway_poll_duration_seconds", {
  description: "Duration of one polling cycle, including retries",
  attributes: seconds,
  // Five buckets (8 series per device with sum and count): enough to tell a fast device from one that
  // retries or nears its cycle deadline, at half the cost of a finer histogram.
  boundaries: [0.05, 0.25, 1, 5, 30]
})

/** Driver read failures after retries were exhausted, by `reason` (the `DriverError` reason). */
export const readFailures = Metric.counter("ot_gateway_read_failures", {
  description: "Device reads that failed after retries, by reason",
  incremental: true
})

/** Messages that could not be published northbound. */
export const publishFailures = Metric.counter("ot_gateway_publish_failures", {
  description: "Messages that failed to publish",
  incremental: true
})

/** Point messages published: a read, the latest of an interval, a window's aggregate or a change. */
export const valuesPublished = makeValueCounters().published

/** Point values read but not published because, in change mode, they did not change past the deadband. */
export const valuesSuppressed = makeValueCounters().suppressed

/** Unix time of the last cycle that read the device successfully. */
export const deviceLastSuccess = Metric.gauge("ot_gateway_device_last_success_timestamp_seconds", {
  description: "Unix time of the last successful polling cycle of a device",
  attributes: seconds
})

/**
 * Points a cycle did not get a value for while the device was reachable, by
 * `reason`: `refused` (the device answered without one, e.g. an unknown
 * object or a value that is not a number), `not_read` (it stopped answering
 * or was busy partway through the cycle), `not_finite` (NaN or Infinity,
 * also after scaling; never published), `not_exact` (a 64-bit integer beyond
 * ±2^53, which a number cannot hold exactly; never published) or
 * `not_aggregated` (text on a point in publish mode `aggregate`, which has no
 * average). A device that does not answer at all
 * is a read failure, not a point failure. Without a `point`
 * attribute, to keep the series count flat; the log says which point.
 */
export const pointReadFailures = Metric.counter("ot_gateway_point_read_failures", {
  description: "Points a reachable device did not deliver in a cycle, by reason",
  incremental: true
})

/**
 * Times a device's pipeline died on a defect (a bug, not a device or broker
 * failure) and was restarted. Any increase is a bug to report; the log has
 * the cause.
 */
export const deviceRestarts = Metric.counter("ot_gateway_device_restarts", {
  description: "Device pipelines restarted after a defect",
  incremental: true
})

/** Values a device pushed between polls (BACnet change-of-value), before the deadband. */
export const pushedReadings = makeValueCounters().pushed

/**
 * Points a device currently pushes (a live change-of-value subscription), so
 * the polling cycle skips them. A UCUM annotation unit, so no `_ratio` suffix.
 */
export const pushedPoints = Metric.gauge("ot_gateway_pushed_points", {
  description: "Points kept up to date by device pushes instead of polling",
  attributes: { unit: "{point}" }
})

/**
 * Requests a driver sent to its device, by `outcome`: `ok`, `timeout`,
 * `exception` (the device refused), `invalid_response` or `connection`.
 * Drivers count requests instead of opening a span per request, which would
 * multiply trace volume; the cycle span carries the request count.
 */
export const driverRequests = Metric.counter("ot_gateway_driver_requests", {
  description: "Requests sent to field devices, by outcome",
  incremental: true
})

/**
 * Seconds spent waiting for field devices, summed over every request (any
 * outcome, connecting included). One series per device:
 * `rate(ot_gateway_driver_request_seconds_total) / rate(ot_gateway_driver_requests_total)`
 * is the mean time a request takes, which tells a slow device from a cycle
 * that is slow because it sends many requests.
 */
export const driverRequestSeconds = Metric.counter("ot_gateway_driver_request_seconds", {
  description: "Time spent on requests to field devices",
  attributes: seconds,
  incremental: true
})

/** Add the time `effect` took to `ot_gateway_driver_request_seconds`, whatever its outcome. */
export const timeRequest = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(monotonicMillis, (start) =>
    Effect.ensuring(
      effect,
      Effect.flatMap(monotonicMillis, (end) => Metric.update(driverRequestSeconds, Math.max(0, end - start) / 1000))
    )
  )

/**
 * Reads a device refused, by `exception` (for Modbus the exception name, e.g.
 * `illegal_data_address`). Counted once per refused block and read, after
 * retries; the driver logs a refusal only when it starts and when it ends.
 */
export const driverRefusals = Metric.counter("ot_gateway_driver_refusals", {
  description: "Reads a field device refused, by exception",
  incremental: true
})

/**
 * Connection attempts to a device, by `outcome`: `ok` or `failed`. A rising `ok` count means the link keeps
 * dropping. Devices behind one Modbus gateway share a connection; it is counted under the device whose request
 * opened it. `$bacnet` is the BACnet/IP socket every BACnet device shares, and `$bacnet-bbmd` the foreign device
 * registration with a BBMD: `ok` when one is accepted after none was, `failed` for each attempt that is not.
 */
export const driverConnects = Metric.counter("ot_gateway_driver_connects", {
  description: "Connection attempts to field devices, by outcome",
  incremental: true
})

/**
 * Connection attempts to the MQTT broker, by `outcome`: `ok`, `failed` (network
 * or timeout) or `rejected` (the broker refused, e.g. bad credentials).
 */
export const mqttConnects = Metric.counter("ot_gateway_mqtt_connects", {
  description: "Connection attempts to the MQTT broker, by outcome",
  incremental: true
})

/**
 * SUBSCRIBE packets sent to the MQTT broker, one per connect, by `outcome`:
 * `granted` (every filter granted), `refused` (at least one filter refused, or
 * the SUBACK did not decode) or `missing` (no SUBACK within the deadline; the
 * connection is kept, but commands do not arrive on it). No filter attribute,
 * so it stays at three series.
 */
export const mqttSubscribes = Metric.counter("ot_gateway_mqtt_subscribes", {
  description: "SUBSCRIBE packets sent to the MQTT broker, by outcome",
  incremental: true
})

/**
 * Values a device pushed that a newer one replaced before they were handled, because the point pushed faster than
 * the limit (`PushLimit.ts`). No series until a device does that.
 */
export const valuesMerged = Metric.counter("ot_gateway_values_merged", {
  description: "Pushed values replaced by a newer one because the point pushed too fast",
  incremental: true
})

/**
 * Messages another client published that the gateway received and dropped unread, by `reason`: `too-large` (above
 * its limit, which MQTT 3.1.1 cannot tell the broker) or `unreadable` (a field that does not decode). The
 * connection stays up.
 */
export const mqttDiscarded = Metric.counter("ot_gateway_mqtt_messages_discarded", {
  description: "Messages from the MQTT broker dropped unread, by reason",
  incremental: true
})

/**
 * 1 while the gateway holds a broker connection, else 0. The unit is a UCUM
 * annotation, which Grafana's OTLP translation drops, so the name gets no
 * `_ratio` suffix.
 */
export const mqttConnected = Metric.gauge("ot_gateway_mqtt_connected", {
  description: "Whether the gateway is connected to the MQTT broker",
  attributes: { unit: "{connection}" }
})

/**
 * How long the broker took to answer the last keep-alive ping: the network both ways and the broker's own delay. It
 * keeps its last value while the gateway is not connected (`ot_gateway_mqtt_connected` says so).
 */
export const mqttRoundTrip = Metric.gauge("ot_gateway_mqtt_round_trip_seconds", {
  description: "Time the MQTT broker took to answer the last keep-alive ping",
  attributes: seconds
})

/**
 * Attempts to connect to a BACnet/SC hub, by `hub` (`primary`, `failover`) and `outcome`: `ok`, `connect` (TCP or
 * TLS), `websocket` (the upgrade, or the connection ending before the hub answered), `timeout` (no Connect-Accept),
 * `refused` or `duplicate-vmac` (a NAK).
 */
export const bacnetScConnects = Metric.counter("ot_gateway_bacnet_sc_connects", {
  description: "Attempts to connect to a BACnet/SC hub, by hub and outcome",
  incremental: true
})

/** 1 while a BACnet/SC hub (`hub`: `primary` or `failover`) holds the gateway, else 0. */
export const bacnetScConnected = Metric.gauge("ot_gateway_bacnet_sc_connected", {
  description: "Whether a BACnet/SC hub holds the gateway, by hub",
  attributes: { unit: "{connection}" }
})

/** NPDUs from the BACnet/SC hub dropped because 256 already waited to be read. */
export const bacnetScReceivedDropped = Metric.counter("ot_gateway_bacnet_sc_received_dropped", {
  description: "NPDUs from the BACnet/SC hub dropped because too many waited to be read",
  incremental: true
})

/** Messages waiting in the store-and-forward outbox. A UCUM annotation unit, so no `_ratio` suffix. */
export const bufferRows = Metric.gauge("ot_gateway_buffer_rows", {
  description: "Messages waiting in the store-and-forward outbox",
  attributes: { unit: "{row}" }
})

/** Messages written to the outbox because the broker was unavailable (or older ones were still waiting). */
export const bufferWritten = Metric.counter("ot_gateway_buffer_written", {
  description: "Messages stored in the outbox",
  incremental: true
})

/** Messages from the outbox that reached the broker. */
export const bufferDrained = Metric.counter("ot_gateway_buffer_drained", {
  description: "Messages from the outbox delivered to the broker",
  incremental: true
})

/**
 * Messages the outbox gave up on, by `reason`: `overflow` (the oldest rows,
 * past `buffer.maxRows`), `rejected` (the broker refused the message),
 * `unreadable` (a row that no longer decodes), `undeliverable` (a row that
 * was in flight each time the connection broke, three times in a row: a
 * poison message) or `lost` (rows in a file that was replaced or corrupted
 * while the gateway ran).
 */
export const bufferDropReasons = ["overflow", "rejected", "unreadable", "undeliverable", "lost"] as const
export type BufferDropReason = (typeof bufferDropReasons)[number]

export const bufferDropped = Metric.counter("ot_gateway_buffer_dropped", {
  description: "Messages dropped from the outbox, by reason",
  incremental: true
})

/**
 * Outbox operations that failed, by `operation`: `insert`, `delete`, `read`,
 * `open` or `flush` (to the disk; one that takes over 30 s counts too). A full or locked disk shows up here first.
 */
export const bufferFailures = Metric.counter("ot_gateway_buffer_failures", {
  description: "Outbox operations that failed, by operation",
  incremental: true
})

/** Messages sent straight to the broker because the outbox could not store them (disk full, say). */
export const bufferBypassed = Metric.counter("ot_gateway_buffer_bypassed", {
  description: "Messages published past the outbox because it could not store them",
  incremental: true
})

/**
 * 1 while the gateway runs without its outbox because the file could not be
 * opened, else 0. Values published during an outage are lost meanwhile.
 */
export const bufferDisabled = Metric.gauge("ot_gateway_buffer_disabled", {
  description: "Whether the gateway runs without its store-and-forward outbox",
  attributes: { unit: "{state}" }
})

/** Reads written to the on-device history. */
export const historyWritten = Metric.counter("ot_gateway_history_written", {
  description: "Reads written to the on-device history",
  incremental: true
})

/** Reads the history gave up on: more piled up while it could not write than it holds in memory. */
export const historyDropped = Metric.counter("ot_gateway_history_dropped", {
  description: "Reads dropped from the on-device history",
  incremental: true
})

/** History operations that failed, by `operation`: `write`, `prune` or `read`. A full disk shows up here first. */
export const historyFailures = Metric.counter("ot_gateway_history_failures", {
  description: "On-device history operations that failed, by operation",
  incremental: true
})

/** 1 while the gateway runs without its history because the file could not be opened, else 0. */
export const historyDisabled = Metric.gauge("ot_gateway_history_disabled", {
  description: "Whether the gateway runs without its on-device history",
  attributes: { unit: "{state}" }
})

/** Audit log operations that failed, by `operation`: `write`, `read` or `flush`. A full disk shows up here first. */
export const auditFailures = Metric.counter("ot_gateway_audit_failures", {
  description: "Audit log operations that failed, by operation",
  incremental: true
})

/** Audit log entries that could not be kept: more waited while its file could not be written than fit in memory. */
export const auditDropped = Metric.counter("ot_gateway_audit_dropped", {
  description: "Audit log entries that could not be kept",
  incremental: true
})

/** 1 while the gateway keeps no audit log because its file could not be opened, else 0 (0 too when it is turned off). */
export const auditDisabled = Metric.gauge("ot_gateway_audit_disabled", {
  description: "Whether the gateway runs without its audit log although it is on",
  attributes: { unit: "{state}" }
})

/**
 * When a certificate file of the config runs out, as a Unix time, by `use` (at most five: the broker's CA and client
 * certificate, the BACnet/SC CA and certificate, the status page's).
 */
export const certificateExpires = Metric.gauge("ot_gateway_certificate_expires_timestamp_seconds", {
  description: "When a TLS certificate the gateway uses runs out",
  attributes: { unit: "seconds" }
})

/**
 * Commands received on `.../$set`, by `outcome`: `written`, `rejected` (the
 * command guard refused it: not writable, out of range, wrong type, a
 * retained message) or `failed` (the device could not be written), and by
 * `reason` for the last two. Every command is also logged.
 */
export const commands = Metric.counter("ot_gateway_commands", {
  description: "Commands received over MQTT, by outcome and reason",
  incremental: true
})

/**
 * Configs saved from the status page and applied without a restart, by `outcome`: `applied`, or `rolled-back` when
 * the new config did not start and the previous one runs again. Each apply is also a span
 * (`Gateway.applyConfig`), an event and a log line.
 */
export const configApplies = Metric.counter("ot_gateway_config_applies", {
  description: "Configs applied without a restart, by outcome",
  incremental: true
})

/**
 * Sign-ins to a status page bound to the network, by `outcome`: `signed-in`, `wrong` (a wrong password) or
 * `throttled` (refused unread while the sign-in waits after wrong ones). A warning is logged when the waiting starts.
 */
export const pageLogins = Metric.counter("ot_gateway_page_logins", {
  description: "Sign-ins to the status page, by outcome",
  incremental: true
})

/**
 * Alarm points' changes, by `transition`: `raised` or `cleared`. Every change counts, also the ones the events leave
 * unlisted while a point flaps; which point is in the events (`ot-gateway events`), not in a label, so a site with
 * hundreds of alarm points still has two series per gateway.
 */
export const alarmChanges = Metric.counter("ot_gateway_alarm_changes", {
  description: "Alarm points' changes, by transition",
  incremental: true
})

/** Alarm points whose alarm is active now. */
export const alarmsActive = Metric.gauge("ot_gateway_alarms_active", {
  description: "Alarm points whose alarm is active",
  attributes: { unit: "{alarm}" }
})

/**
 * Energy counter reads that are not plausible, by `kind`: `went-back` (lower than the read before) or `jumped` (a
 * rise far faster than the counter's fastest of the last hour). Every one counts, also the ones the events leave
 * unlisted within an episode; which point is in the events, not in a label: two series per gateway at most.
 */
export const counterImplausible = Metric.counter("ot_gateway_counter_implausible", {
  description: "Energy counter reads that went back or jumped, by kind",
  incremental: true
})

/*
 * The gateway process and the machine it runs on: one series each per gateway
 * (no `device`), sampled every 15 seconds by the gateway's host monitor. What
 * the machine cannot tell (no thermal zone, no Raspberry Pi firmware, not
 * Linux) is not exported, rather than exported as 0.
 */

const bytes = { unit: "bytes" } as const

/** Memory of the gateway process, by `kind`: `rss` (resident) or `heap` (V8 heap in use). */
export const processMemory = Metric.gauge("ot_gateway_process_memory_bytes", {
  description: "Memory of the gateway process, by kind",
  attributes: bytes
})

/** CPU time the gateway process used, user and system together. */
export const processCpu = Metric.counter("ot_gateway_process_cpu_seconds", {
  description: "CPU time used by the gateway process",
  attributes: seconds,
  incremental: true
})

/** Open file descriptors (sockets included); a steady rise is a leak. Linux only. */
export const processOpenFds = Metric.gauge("ot_gateway_process_open_fds", {
  description: "File descriptors the gateway process holds open",
  attributes: { unit: "{fd}" }
})

/**
 * Bytes the gateway process caused to be written to storage (`write_bytes` in
 * `/proc/self/io`): what wears out an SD card. Linux only.
 */
export const processDiskWritten = Metric.counter("ot_gateway_process_disk_written_bytes", {
  description: "Bytes the gateway process wrote to storage",
  attributes: bytes,
  incremental: true
})

/**
 * Unix time the gateway started, with `version` (the gateway's) and `node`
 * attributes: a restart shows as a new value, an upgrade as a new series.
 */
export const processStart = Metric.gauge("ot_gateway_process_start_time_seconds", {
  description: "Unix time the gateway process started, by version",
  attributes: seconds
})

/**
 * How late the event loop ran timers, by `quantile`: `p99` and `max`, the
 * worst over the last minute. Everything in the gateway shares one loop, so
 * a lag of seconds delays every device, keepalive and deadline.
 */
export const eventLoopLag = Metric.gauge("ot_gateway_event_loop_lag_seconds", {
  description: "Event loop delay over the last minute, by quantile",
  attributes: seconds
})

/**
 * Steps of the wall clock against the monotonic one, by `direction`
 * (`forward` or `backward`): NTP setting the time of a machine without a
 * real-time clock. Each step is also logged with its size.
 */
export const clockSteps = Metric.counter("ot_gateway_clock_steps", {
  description: "Steps of the wall clock, by direction",
  incremental: true
})

/** Temperature of the SoC (the first thermal zone). */
export const hostTemperature = Metric.gauge("ot_gateway_host_temperature_celsius", {
  description: "Temperature of the host's SoC",
  attributes: { unit: "celsius" }
})

/**
 * 1 while the Raspberry Pi reported a `condition` in the last four samples (about a minute), else 0: `under_voltage`,
 * `frequency_capped`, `throttled` or `soft_temperature_limit`. Only on a
 * Raspberry Pi kernel, and only `under_voltage` on kernels without the
 * firmware's mask (dropped in 6.12): the other conditions have no
 * series there, rather than a 0 that would read as fine.
 */
export const hostThrottled = Metric.gauge("ot_gateway_host_throttled", {
  description: "Whether the Raspberry Pi firmware reports a power or thermal condition",
  attributes: { unit: "{state}" }
})

/** Free space on the filesystem that holds the outbox, for the gateway's user. Only with a buffer. */
export const bufferDiskFree = Metric.gauge("ot_gateway_buffer_disk_free_bytes", {
  description: "Free space on the outbox's filesystem",
  attributes: bytes
})

/**
 * OTLP export requests that failed, by `signal` (`traces`, `metrics`, `logs`): refused by the collector, timed out or
 * not sent. Counted while it fails and exported once it works again, so Grafana shows the gap and its cause after the
 * fact. At most 3 series, none while exports work.
 */
export const telemetryExportFailures = Metric.counter("ot_gateway_telemetry_export_failures", {
  description: "OTLP export requests that failed, by signal",
  incremental: true
})

/** Add attributes to every metric updated inside `effect`, keeping the ones already set. */
export const withMetricAttributes =
  (attributes: Metric.Metric.AttributeSet) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.updateService(effect, Metric.CurrentMetricAttributes, (current) => ({ ...current, ...attributes }))
