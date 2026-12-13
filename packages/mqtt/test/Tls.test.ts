/**
 * `mqtts://` with `mqtt.tls` over real TLS, against the in-process test broker behind a TLS listener: a private
 * CA, the name the certificate is checked against, and client certificates (mutual TLS). The certificates are
 * test data (test/certs, made by generate.sh).
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer"
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork, type MqttSettings, Publisher } from "@ot-gateway/core"
import { Effect, FileSystem, Layer } from "effect"
import { generateKeyPairSync } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import {
  brokerSocket,
  makeBrokerControl,
  makeMqttClient,
  MqttPublisher,
  readBrokerTls,
  serveMqtt
} from "../src/index.ts"

const file = (name: string) => fileURLToPath(new URL(`./certs/${name}`, import.meta.url))
const pem = (name: string) => readFileSync(file(name), "utf8")

const brokerCertificate = { key: pem("broker.key"), cert: pem("broker.pem") }
/** As a broker that takes only clients with a certificate of the test CA. */
const clientsOfTheCa = { ...brokerCertificate, ca: pem("ca.pem"), requestCert: true, rejectUnauthorized: true }

/** The test broker behind a TLS listener on a free port, for the current scope. */
const startTlsBroker = (options: Parameters<typeof NodeSocketServer.makeTls>[0] = brokerCertificate) =>
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.makeTls({ host: "127.0.0.1", port: 0, ...options })
    const control = makeBrokerControl()
    yield* serveMqtt(server, control).pipe(Effect.forkScoped)
    return { port: server.address._tag === "UnixPathAddress" ? 0 : server.address.port, control }
  })

const settingsFor = (url: string, tls?: MqttSettings["tls"]): MqttSettings => ({
  version: "auto",
  url,
  clientId: "tls-gw",
  ...(tls === undefined ? {} : { tls })
})

/** The first dial's failure in words, or "connected". */
const dial = (url: string, tls?: MqttSettings["tls"]) =>
  Effect.gen(function* () {
    const socket = yield* brokerSocket(settingsFor(url, tls), { openTimeout: "2 seconds" })
    const client = yield* makeMqttClient(socket, {
      clientId: "tls-gw",
      connectTimeout: "2 seconds",
      reconnectDelay: { initial: "1 second", max: "1 second" }
    })
    return yield* client.firstDial.pipe(
      Effect.as("connected"),
      Effect.catchTags({
        MqttConnectionError: (error) => Effect.succeed(error.message),
        MqttRejected: (error) => Effect.succeed(error.message)
      })
    )
  }).pipe(Effect.scoped)

const trusted = { caFile: file("ca.pem") }
const clientCertificate = { ...trusted, certFile: file("client.pem"), keyFile: file("client.key") }

describe("mqtts:// with a private CA", () => {
  it.live("connects when mqtt.tls.caFile names the CA, by address and by name", () =>
    Effect.gen(function* () {
      const { port, control } = yield* startTlsBroker()
      expect(yield* dial(`mqtts://127.0.0.1:${port}`, trusted)).toBe("connected")
      expect(yield* dial(`mqtts://localhost:${port}`, trusted)).toBe("connected")
      expect(control.connects).toHaveLength(2)
    })
  )

  it.live("publishes through the Publisher layer", () =>
    Effect.gen(function* () {
      const { port, control } = yield* startTlsBroker(clientsOfTheCa)
      yield* Effect.gen(function* () {
        const publisher = yield* Publisher
        yield* publisher.publish("s/b/d/p/$meta", "{}", { retain: true })
      }).pipe(Effect.provide(MqttPublisher(settingsFor(`mqtts://127.0.0.1:${port}`, clientCertificate))))
      expect(control.messages).toMatchObject([{ clientId: "tls-gw", topic: "s/b/d/p/$meta" }])
    })
  )

  it.live("says so when no trusted CA signed the broker's certificate", () =>
    Effect.gen(function* () {
      const { port, control } = yield* startTlsBroker()
      const untrusted = "could not connect: the server's certificate is not signed by a CA that is trusted here"
      // The system's CAs, and another private CA.
      expect(yield* dial(`mqtts://127.0.0.1:${port}`)).toBe(untrusted)
      expect(yield* dial(`mqtts://127.0.0.1:${port}`, { caFile: file("other-ca.pem") })).toBe(untrusted)
      expect(control.connects).toHaveLength(0)
    })
  )

  it.live("checks the certificate against mqtt.tls.serverName when the URL has the address", () =>
    Effect.gen(function* () {
      const { port } = yield* startTlsBroker()
      expect(yield* dial(`mqtts://127.0.0.1:${port}`, { ...trusted, serverName: "broker.test" })).toBe("connected")
      expect(yield* dial(`mqtts://127.0.0.1:${port}`, { ...trusted, serverName: "other.test" })).toBe(
        "could not connect: the server's certificate is for another name (DNS:localhost, DNS:broker.test, IP Address:127.0.0.1)"
      )
    })
  )

  it.live("says so when the broker's certificate has expired", () =>
    Effect.gen(function* () {
      const { port } = yield* startTlsBroker({ key: pem("expired-broker.key"), cert: pem("expired-broker.pem") })
      expect(yield* dial(`mqtts://127.0.0.1:${port}`, trusted)).toBe(
        "could not connect: the server's certificate has expired"
      )
    })
  )
})

describe("mqtts:// with a client certificate", () => {
  it.live("connects with mqtt.tls.certFile and keyFile, or with both in one file", () =>
    Effect.gen(function* () {
      const { port, control } = yield* startTlsBroker(clientsOfTheCa)
      expect(yield* dial(`mqtts://127.0.0.1:${port}`, clientCertificate)).toBe("connected")
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "ot-gateway-tls-" })
      yield* fs.writeFileString(`${folder}/client-with-key.pem`, pem("client.pem") + pem("client.key"))
      expect(yield* dial(`mqtts://127.0.0.1:${port}`, { ...trusted, certFile: `${folder}/client-with-key.pem` })).toBe(
        "connected"
      )
      expect(control.connects).toHaveLength(2)
    }).pipe(Effect.provide(NodeFileSystem.layer))
  )

  it.live("passes on the broker's alert when it gets no certificate", () =>
    Effect.gen(function* () {
      const { port, control } = yield* startTlsBroker(clientsOfTheCa)
      // TLS 1.3: the alert comes after the client's handshake is done, so on the first read (RFC 8446 §4.4.2.4).
      expect(yield* dial(`mqtts://127.0.0.1:${port}`, trusted)).toBe(
        "read failed: the server refused the TLS connection: certificate required"
      )
      expect(control.connects).toHaveLength(0)
    })
  )

  it.live("does not get in with a certificate of a CA the broker does not know", () =>
    Effect.gen(function* () {
      const { port, control } = yield* startTlsBroker(clientsOfTheCa)
      const outcome = yield* dial(`mqtts://127.0.0.1:${port}`, {
        ...trusted,
        certFile: file("stranger.pem"),
        keyFile: file("stranger.key")
      })
      // Node's TLS server closes without an alert; OpenSSL-based brokers send "unknown ca".
      expect(outcome).toMatch(/connection closed by the peer|the server refused the TLS connection/)
      expect(control.connects).toHaveLength(0)
    })
  )
})

/** Why the files of `tls` cannot be used. */
const problem = (tls: NonNullable<MqttSettings["tls"]>) =>
  Effect.flip(readBrokerTls({ tls })).pipe(Effect.provide(NodeFileSystem.layer))

describe("the files of mqtt.tls", () => {
  it.effect("are named, with their config key, when they cannot be used", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "ot-gateway-tls-" })
      const missing = yield* problem({ caFile: `${folder}/ca.pem` })
      expect(missing).toMatchObject({ _tag: "MqttSettingsError", setting: "tls" })
      expect(missing.message).toContain(`mqtt.tls.caFile: ${folder}/ca.pem does not exist`)

      expect((yield* problem({ caFile: file("generate.sh") })).message).toBe(
        `mqtt.tls.caFile: ${file("generate.sh")} holds no certificate in PEM (-----BEGIN CERTIFICATE-----)`
      )
      expect((yield* problem({ certFile: file("client.key"), keyFile: file("client.key") })).message).toContain(
        "mqtt.tls.certFile"
      )
      expect((yield* problem({ certFile: file("client.pem"), keyFile: file("client.pem") })).message).toBe(
        `mqtt.tls.keyFile: ${file("client.pem")} holds no private key in PEM (-----BEGIN PRIVATE KEY-----)`
      )
      expect((yield* problem({ certFile: file("client.pem") })).message).toBe(
        `mqtt.tls.certFile: ${file("client.pem")} holds no private key: name the key's file in mqtt.tls.keyFile`
      )
      expect((yield* problem({ certFile: file("client.pem"), keyFile: file("stranger.key") })).message).toBe(
        `mqtt.tls.keyFile: ${file("stranger.key")} does not hold the key of the certificate in ${file("client.pem")}`
      )

      yield* fs.writeFileString(`${folder}/mixed.pem`, pem("client.pem") + pem("stranger.key"))
      expect((yield* problem({ certFile: `${folder}/mixed.pem` })).message).toBe(
        `mqtt.tls.certFile: the key in ${folder}/mixed.pem is not the key of the certificate there`
      )

      // A key behind a passphrase: nobody is there to type it.
      const encrypted = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
        type: "pkcs8",
        format: "pem",
        cipher: "aes-256-cbc",
        passphrase: "test"
      })
      yield* fs.writeFileString(`${folder}/encrypted.key`, String(encrypted))
      expect((yield* problem({ certFile: file("client.pem"), keyFile: `${folder}/encrypted.key` })).message).toContain(
        `mqtt.tls.keyFile: ${folder}/encrypted.key holds a key encrypted with a passphrase`
      )

      // A certificate that is PEM in name only.
      yield* fs.writeFileString(
        `${folder}/broken.pem`,
        "-----BEGIN CERTIFICATE-----\nnot base64\n-----END CERTIFICATE-----\n"
      )
      expect((yield* problem({ caFile: `${folder}/broken.pem` })).message).toBe(
        `mqtt.tls.caFile: ${folder}/broken.pem holds a certificate that cannot be read: is the file whole?`
      )
    }).pipe(Effect.provide(NodeFileSystem.layer))
  )

  it.effect("stop the publisher from starting, as an unset password does", () =>
    Effect.gen(function* () {
      const layer = MqttPublisher(settingsFor("mqtts://127.0.0.1:8883", { caFile: "/nowhere/ca.pem" }))
      const error = yield* Effect.flip(Layer.build(layer))
      expect(error).toMatchObject({ _tag: "MqttSettingsError", setting: "tls" })
    })
  )

  it.effect("are not read for a connection through a simulated network", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      yield* memory.listen("10.0.0.2", 8883)
      // No such file: reading it would fail before the dial.
      const socket = yield* brokerSocket(settingsFor("mqtts://10.0.0.2", { caFile: "/nowhere/ca.pem" }), {
        network: memory.host("10.0.0.1"),
        openTimeout: "1 second"
      })
      expect(socket).toBeDefined()
    })
  )
})
