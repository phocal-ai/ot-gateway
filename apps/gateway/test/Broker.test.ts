/**
 * `ot-gateway broker` and `ot-gateway publish` over real TCP (and TLS), against the in-process test broker.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer"
import { describe, expect, it } from "@effect/vitest"
import { type MqttSettings, parseConfig } from "@ot-gateway/core"
import {
  type BrokerControl,
  makeBrokerControl,
  MqttConnectionError,
  MqttRejected,
  Property,
  serveMqtt
} from "@ot-gateway/mqtt"
import { ConfigProvider, Effect, FileSystem } from "effect"
import { fileURLToPath } from "node:url"
import {
  brokerClient,
  brokerWarnings,
  checkBroker,
  connectionFailure,
  formatBrokerReport,
  formatPublished,
  publishOnce,
  publishReadings,
  refusalFailure,
  roundTripFailure
} from "../src/Broker.ts"
import { loadConfig } from "../src/LoadConfig.ts"

/** A file of the MQTT package's test certificates (packages/mqtt/test/certs; listed in turbo.json's inputs). */
const certificate = (name: string) =>
  fileURLToPath(new URL(`../../../packages/mqtt/test/certs/${name}`, import.meta.url))

/** A broker on a free port for the current scope, and a config pointing at it. */
const brokerAndConfig = (control: BrokerControl, version: "auto" | "5" | "3.1.1" = "auto") =>
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 })
    yield* serveMqtt(server, control).pipe(Effect.forkScoped)
    const port = server.address._tag === "UnixPathAddress" ? 0 : server.address.port
    const config = yield* parseConfig(
      JSON.stringify({
        site: "s",
        building: "b",
        mqtt: { url: `mqtt://127.0.0.1:${port}`, version },
        devices: [
          {
            id: "meter",
            protocol: "simulator",
            points: [{ id: "power", name: "Power", waveform: "sine", min: 0, max: 10, periodSeconds: 60 }]
          }
        ]
      })
    )
    return config
  })

/** What `broker` makes of a failed connection to an mqtts:// broker, with this `mqtt.tls`. */
const tlsFailure = (message: string, tls?: MqttSettings["tls"]) =>
  connectionFailure(new MqttConnectionError({ message }), {
    url: "mqtts://10.0.0.5:8883",
    ...(tls === undefined ? {} : { tls })
  })

describe("ot-gateway broker", () => {
  it.live("reports MQTT 5, the broker's limits and a round trip", () =>
    Effect.gen(function* () {
      const control = makeBrokerControl()
      control.connackProperties.set(Property.ReceiveMaximum, 20)
      const report = yield* checkBroker(yield* brokerAndConfig(control))
      expect(report).toMatchObject({ ok: true, protocolVersion: "5", receiveMaximum: 20, retainAvailable: true })
      expect(report.roundTripMs).toBeGreaterThanOrEqual(0)
      expect(report.roundTripTopic).toMatch(/^v1\/s\/b\/\$gateway\/[^/]+\/check\/[0-9a-f]{6}$/)
      expect(report.warnings).toEqual([])
      expect(formatBrokerReport(report)).toContain("connected with MQTT 5")
      expect(control.connects[0]?.clientId).toMatch(/^ot-gateway-check-[0-9a-f]{6}$/)
    })
  )

  it.live("finds a broker that speaks MQTT 3.1.1 only, and says what that leaves out", () =>
    Effect.gen(function* () {
      const control = makeBrokerControl()
      control.speaksMqtt5 = false
      const report = yield* checkBroker(yield* brokerAndConfig(control))
      expect(report.protocolVersion).toBe("3.1.1")
      expect(report.roundTripMs).toBeGreaterThanOrEqual(0)
      expect(report.warnings).toEqual([expect.stringContaining("MQTT 3.1.1")])
    })
  )

  it.live("says why it could not connect", () =>
    Effect.gen(function* () {
      const control = makeBrokerControl()
      control.speaksMqtt5 = false
      const error = yield* Effect.flip(checkBroker(yield* brokerAndConfig(control, "5")))
      expect(error.message).toMatch(/could not connect to mqtt:\/\/127\.0\.0\.1:\d+: .*does not speak MQTT 5/)
    })
  )

  it.live("gives each failure to connect a code and what to check", () =>
    Effect.gen(function* () {
      const control = makeBrokerControl()
      control.connackReason = 0x86
      const config = yield* brokerAndConfig(control)
      const refused = yield* Effect.flip(checkBroker(config))
      expect(refused).toMatchObject({
        code: "broker-login-refused",
        hint: expect.stringMatching(/mqtt\.username \(not set\).*no mqtt\.passwordEnv/)
      })
      control.connackReason = 0x89
      expect(yield* Effect.flip(checkBroker(config))).toMatchObject({
        code: "broker-refused",
        hint: "the broker said why: server busy"
      })
    })
  )

  it("tells a broker that is not there from one that does not answer", () => {
    const settings = { url: "mqtt://broker.lan:1883" }
    const failure = (message: string) => connectionFailure(new MqttConnectionError({ message }), settings)
    // As the socket says it (describeSocketError), and as the client and firstDialOf do.
    expect(failure("could not connect: connection refused by 10.0.0.5:1883")).toMatchObject({
      code: "broker-unreachable"
    })
    expect(failure("could not connect: host name broker.lan not found")).toEqual({
      code: "broker-unreachable",
      hint: "check the host name in mqtt.url (mqtt://broker.lan:1883)"
    })
    expect(failure("could not connect: no answer from 10.0.0.5:1883")).toMatchObject({ code: "broker-timeout" })
    expect(failure("timed out opening the connection")).toMatchObject({ code: "broker-timeout" })
    expect(failure("no answer within 15 seconds")).toMatchObject({ code: "broker-timeout" })
    expect(failure("no CONNACK in time")).toMatchObject({ code: "broker-timeout" })
    const login = refusalFailure(
      new MqttRejected({ reasonCode: 0x87, message: "broker refused the connection: not authorized" }),
      {
        ...settings,
        username: "gateway",
        passwordEnv: "MQTT_PASSWORD"
      }
    )
    expect(login).toEqual({
      code: "broker-login-refused",
      hint: "check mqtt.username (gateway) and the password: the password is read from MQTT_PASSWORD"
    })
  })

  it("tells a certificate that did not pass from the broker's side and from the gateway's", () => {
    const failure = tlsFailure
    const untrusted = "could not connect: the server's certificate is not signed by a CA that is trusted here"
    expect(failure(untrusted)).toEqual({
      code: "broker-certificate",
      hint: expect.stringContaining("name it in mqtt.tls.caFile")
    })
    expect(failure(untrusted, { caFile: "/site/ca.pem" })).toEqual({
      code: "broker-certificate",
      hint: expect.stringContaining("/site/ca.pem is not the CA that signed the broker's certificate")
    })
    expect(failure("could not connect: the server's certificate is for another name (DNS:broker.lan)")).toEqual({
      code: "broker-certificate",
      hint: expect.stringContaining("mqtt.tls.serverName")
    })
    expect(failure("could not connect: the server's certificate has expired")).toEqual({
      code: "broker-certificate",
      hint: expect.stringContaining("this machine's clock")
    })
    const required = "read failed: the server refused the TLS connection: certificate required"
    expect(failure(required)).toEqual({
      code: "client-certificate",
      hint: expect.stringContaining("mqtt.tls.certFile and mqtt.tls.keyFile")
    })
    expect(
      failure("read failed: the server refused the TLS connection: unknown ca", { certFile: "/site/client.pem" })
    ).toEqual({
      code: "client-certificate",
      hint: expect.stringContaining("the broker does not accept /site/client.pem")
    })
    // TLS 1.2: a broker that requires a certificate answers none with a bare handshake failure.
    const handshake = "could not connect: the server refused the TLS connection: handshake failure"
    expect(failure(handshake)).toEqual({
      code: "client-certificate",
      hint: expect.stringMatching(/mqtt\.tls\.certFile and mqtt\.tls\.keyFile.*no TLS version or cipher/)
    })
    expect(failure(handshake, { certFile: "/site/client.pem" })).toEqual({
      code: "broker-unreachable",
      hint: expect.stringContaining("no TLS version or cipher")
    })
    // An alert that is not about certificates stays what it was.
    expect(failure("read failed: the server refused the TLS connection: internal error")).toMatchObject({
      code: "broker-unreachable"
    })
    // No reason from either side: the port has no TLS, or the certificate was turned away without an alert.
    for (const message of [
      "connection closed by the peer",
      "read failed: read ECONNRESET",
      "could not connect: the server ended the connection during the TLS handshake"
    ]) {
      expect(failure(message)).toEqual({
        code: "broker-unreachable",
        hint: expect.stringMatching(/port may be one without TLS.*asks for client certificates/)
      })
    }
    expect(failure("could not connect: the server does not speak TLS on this port")).toEqual({
      code: "broker-unreachable",
      hint: expect.stringContaining("use mqtt:// for a broker without TLS")
    })
  })

  it.live("connects to a broker with a private CA that asks for a client certificate, from the config's folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "ot-gateway-tls-" })
      yield* Effect.forEach(["ca.pem", "client.pem", "client.key"], (name) =>
        fs.copyFile(certificate(name), `${folder}/${name}`)
      )
      const server = yield* NodeSocketServer.makeTls({
        host: "127.0.0.1",
        port: 0,
        key: yield* fs.readFileString(certificate("broker.key")),
        cert: yield* fs.readFileString(certificate("broker.pem")),
        ca: yield* fs.readFileString(certificate("ca.pem")),
        requestCert: true,
        rejectUnauthorized: true
      })
      yield* serveMqtt(server, makeBrokerControl()).pipe(Effect.forkScoped)
      const port = server.address._tag === "UnixPathAddress" ? 0 : server.address.port
      const write = (tls: object) =>
        fs.writeFileString(
          `${folder}/ot-gateway.json`,
          JSON.stringify({ site: "s", building: "b", mqtt: { url: `mqtts://127.0.0.1:${port}`, tls }, devices: [] })
        )

      // Relative paths, as a person writes them: found from the config's folder, not the working directory.
      yield* write({ caFile: "ca.pem", certFile: "client.pem", keyFile: "client.key" })
      const report = yield* checkBroker(yield* loadConfig(`${folder}/ot-gateway.json`))
      expect(report).toMatchObject({ ok: true, protocolVersion: "5" })

      yield* write({ caFile: "ca.pem" })
      expect(yield* Effect.flip(checkBroker(yield* loadConfig(`${folder}/ot-gateway.json`)))).toMatchObject({
        _tag: "BrokerCommandError",
        code: "client-certificate"
      })

      yield* write({})
      expect(yield* Effect.flip(checkBroker(yield* loadConfig(`${folder}/ot-gateway.json`)))).toMatchObject({
        _tag: "BrokerCommandError",
        code: "broker-certificate"
      })

      yield* write({ caFile: "missing.pem" })
      expect(yield* Effect.flip(checkBroker(yield* loadConfig(`${folder}/ot-gateway.json`)))).toMatchObject({
        _tag: "BrokerCommandError",
        code: "tls-file-unusable",
        message: expect.stringContaining(`mqtt.tls.caFile: ${folder}/missing.pem does not exist`)
      })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.live(
    "fails, with ok false, when its message does not come back",
    () =>
      Effect.gen(function* () {
        const control = makeBrokerControl()
        control.routeMessages = false
        const report = yield* checkBroker(yield* brokerAndConfig(control))
        expect(report.ok).toBe(false)
        expect(report.roundTripMs).toBeUndefined()
        expect(report.warnings).toEqual([expect.stringContaining("did not come back")])
        expect(formatBrokerReport(report)).toContain("round trip: NO ANSWER")
        expect(roundTripFailure(report)).toMatchObject({
          code: "no-round-trip",
          hint: expect.stringContaining("v1/s/b/#")
        })
      }),
    15_000
  )

  it.live("names the unset password variable and where to put it", () =>
    Effect.gen(function* () {
      const settings = { version: "auto", url: "mqtt://127.0.0.1:1", passwordEnv: "MQTT_PASSWORD" } as const
      const error = yield* Effect.flip(brokerClient(settings, "check"))
      expect(error).toMatchObject({
        _tag: "BrokerCommandError",
        code: "password-unset",
        message: expect.stringContaining("MQTT_PASSWORD is not set"),
        hint: expect.stringContaining("ot-gateway.env next to the config (MQTT_PASSWORD=...)")
      })
      expect(error.message).toContain("ot-gateway.env (MQTT_PASSWORD=...)")
    }).pipe(Effect.scoped, Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))))
  )

  it("warns about what a broker withholds", () => {
    const info = {
      protocolVersion: "5",
      receiveMaximum: 10,
      maximumQoS: 0,
      retainAvailable: false,
      keepAliveSeconds: 30
    } as const
    expect(brokerWarnings(info, undefined, "v1/s/b/$gateway/g/check/x")).toEqual([
      expect.stringContaining("no retained messages"),
      expect.stringContaining("QoS 0 only"),
      expect.stringContaining("did not come back")
    ])
  })
})

describe("ot-gateway read --publish", () => {
  it.live("sends each value once as the gateway's value message, not retained", () =>
    Effect.gen(function* () {
      const control = makeBrokerControl()
      const config = yield* brokerAndConfig(control)
      const sent = yield* publishReadings(
        config,
        [
          { topic: "v1/s/b/room/temperature", value: 21.5, unit: "°C" },
          { topic: "v1/s/b/room/heating", value: false }
        ],
        1_700_000_000_000
      )
      expect(sent).toEqual({ broker: config.mqtt.url, sent: 2, failed: [] })
      // Sent side by side: the order on the wire is not the point.
      expect(control.messages.toSorted((a, b) => a.topic.localeCompare(b.topic))).toMatchObject([
        { topic: "v1/s/b/room/heating", payload: '{"value":false,"ts":1700000000000}', qos: 1 },
        { topic: "v1/s/b/room/temperature", payload: '{"value":21.5,"unit":"°C","ts":1700000000000}', qos: 1 }
      ])
      expect(control.retained.size).toBe(0)
    })
  )
})

describe("ot-gateway publish", () => {
  it.live("sends a message, retained when asked, and clears a topic with an empty retained one", () =>
    Effect.gen(function* () {
      const control = makeBrokerControl()
      const config = yield* brokerAndConfig(control)
      const sent = yield* publishOnce(config, "v1/s/b/test", "hello", { retain: true, qos: 1 })
      expect(formatPublished(sent)).toBe("published 5 bytes to v1/s/b/test (QoS 1, retained)")
      expect(control.retained.get("v1/s/b/test")).toBe("hello")
      const cleared = yield* publishOnce(config, "v1/s/b/test", "", { retain: true, qos: 1 })
      expect(formatPublished(cleared)).toBe("cleared the retained message on v1/s/b/test")
      expect(control.retained.has("v1/s/b/test")).toBe(false)
    })
  )

  it.live("speaks MQTT 3.1.1 to a broker that only speaks that", () =>
    Effect.gen(function* () {
      const control = makeBrokerControl()
      control.speaksMqtt5 = false
      yield* publishOnce(yield* brokerAndConfig(control, "3.1.1"), "v1/s/b/test", "x", { retain: false, qos: 0 })
      expect(control.connects[0]?.protocolVersion).toBe(4)
      // QoS 0 has no PUBACK to wait for: give the broker a moment to read it.
      for (let tries = 0; control.messages.length === 0 && tries < 100; tries++) yield* Effect.sleep("10 millis")
      expect(control.messages).toMatchObject([{ topic: "v1/s/b/test", payload: "x", qos: 0 }])
    })
  )

  it.live("reports the QoS the broker allowed, not the one asked for", () =>
    Effect.gen(function* () {
      const control = makeBrokerControl()
      control.connackProperties.set(Property.MaximumQoS, 0)
      const sent = yield* publishOnce(yield* brokerAndConfig(control), "v1/s/b/test", "x", { retain: false, qos: 1 })
      expect(sent).toMatchObject({ qos: 0, requestedQos: 1 })
      expect(formatPublished(sent)).toBe("published 1 byte to v1/s/b/test (QoS 0: the broker allows QoS 0 only)")
    })
  )

  it.live("refuses a topic with a wildcard", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        publishOnce(yield* brokerAndConfig(makeBrokerControl()), "v1/s/b/#", "x", { retain: false, qos: 1 })
      )
      expect(error.message).toContain("wildcard")
    })
  )
})
