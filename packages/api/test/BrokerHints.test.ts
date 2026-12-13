/**
 * What to check for a broker that does not connect: the checklist follows what the attempt said, in the gateway's
 * own words (the socket's, the client's, the broker's CONNACK and DISCONNECT reasons).
 */
import { describe, expect, it } from "@effect/vitest"
import { brokerAddressParts, brokerHintRules, brokerWhatToCheck } from "../src/BrokerHints.ts"

const plain = { url: "mqtt://192.168.1.10:1883" }
const mentions = (checks: ReadonlyArray<string>, word: RegExp) => checks.some((check) => word.test(check))

describe("brokerWhatToCheck", () => {
  it("sends a missing password to the Broker settings", () => {
    const hint = brokerWhatToCheck(
      "MQTT_PASSWORD is not set: the config's mqtt.passwordEnv names it. Put the broker password in ot-gateway.env (MQTT_PASSWORD=...), or in /etc/ot-gateway/gateway.env under systemd.",
      { ...plain, username: "gateway", password: { variable: "MQTT_PASSWORD", set: false } }
    )
    expect(hint.kind).toBe("password")
    expect(hint.checks[0]).toMatch(/Type the password into the Broker settings/)
  })

  it("names the user and says whether a password is sent when the broker turns the login away", () => {
    const refused = "broker refused the connection: bad user name or password"
    const withLogin = brokerWhatToCheck(refused, {
      ...plain,
      username: "Gateway-1",
      password: { variable: "MQTT_PASSWORD", set: true }
    })
    expect(withLogin.kind).toBe("login")
    expect(withLogin.checks[0]).toMatch(/Is Gateway-1 the user the broker knows/)
    expect(withLogin.checks[1]).toMatch(/Type it in again/)
    const anonymous = brokerWhatToCheck("broker refused the connection: not authorized", plain)
    expect(anonymous.checks[0]).toMatch(/name no user/)
    expect(anonymous.checks[1]).toMatch(/No password is sent/)
    expect(brokerWhatToCheck("broker disconnected: not authorized (0x87)", plain).kind).toBe("login")
  })

  it("asks whether the broker runs when the port refuses, and whether localhost is the right machine", () => {
    const remote = brokerWhatToCheck("could not connect: connection refused by 192.168.1.10:1883", plain)
    expect(remote.kind).toBe("address")
    expect(remote.checks[0]).toBe("Is the broker running, and listening on 192.168.1.10, port 1883?")
    expect(mentions(remote.checks, /gateway.s own machine/)).toBe(false)
    const local = brokerWhatToCheck("could not connect: connection refused by 127.0.0.1:1883", {
      url: "mqtt://localhost"
    })
    expect(mentions(local.checks, /localhost is the gateway's own machine/)).toBe(true)
  })

  it("points at TLS on one side only when the scheme and the port disagree", () => {
    const tlsOnPlainPort = brokerWhatToCheck("no CONNACK in time", { url: "mqtts://broker.example:1883" })
    expect(mentions(tlsOnPlainPort.checks, /mqtts:\/\/ \(TLS\) on port 1883/)).toBe(true)
    const plainOnTlsPort = brokerWhatToCheck("connection closed", { url: "mqtt://broker.example:8883" })
    expect(plainOnTlsPort.kind).toBe("session")
    const timedOut = brokerWhatToCheck("timed out opening the connection", { url: "mqtt://broker.example:8883" })
    expect(mentions(timedOut.checks, /mqtt:\/\/ \(no TLS\) on port 8883/)).toBe(true)
    expect(mentions(brokerWhatToCheck("no CONNACK in time", plain).checks, /on port/)).toBe(false)
  })

  it("reads a certificate problem as TLS, a name not found as the address", () => {
    expect(brokerWhatToCheck("could not connect: self-signed certificate in certificate chain", plain).kind).toBe("tls")
    expect(brokerWhatToCheck("could not connect: Hostname/IP does not match certificate's altnames", plain).kind).toBe(
      "tls"
    )
    const unknownHost = brokerWhatToCheck("could not connect: host name brokr.example not found", {
      url: "mqtt://brokr.example"
    })
    expect(unknownHost.kind).toBe("address")
    expect(unknownHost.checks[0]).toBe("Is the host name spelled right (brokr.example)?")
  })

  it("does not read the broker's own name as the problem", () => {
    const refused = brokerWhatToCheck("could not connect: connection refused by tls.example.com:1883", {
      url: "mqtt://tls.example.com:1883"
    })
    expect(refused.kind).toBe("address")
    expect(refused.checks[0]).toBe("Is the broker running, and listening on tls.example.com, port 1883?")
  })

  it("names the second client behind a session that is taken over", () => {
    const hint = brokerWhatToCheck(
      "broker disconnected: session taken over: another client connected with the same client id (set a client id no other client uses) (0x8e)",
      plain
    )
    expect(hint.kind).toBe("session")
    expect(hint.meaning).toMatch(/same client id/)
    const quick = brokerWhatToCheck(
      "connection closed soon after connecting, 3 times in a row: another client may be using the same client id (set a client id no other client uses)",
      plain
    )
    expect(quick.meaning).toMatch(/same client id/)
  })

  it("says what to do about the MQTT version", () => {
    const hint = brokerWhatToCheck(
      "broker refused the connection: it does not speak MQTT 5 (set mqtt.version to 3.1.1 or auto)",
      plain
    )
    expect(hint.checks[0]).toMatch(/MQTT version in the Broker settings/)
  })

  it("falls back to the general list for words it does not know, and for none", () => {
    const unknown = brokerWhatToCheck("something new", plain)
    expect(unknown.kind).toBe("unknown")
    expect(unknown.checks[0]).toBe("Is the broker running and reachable at 192.168.1.10, port 1883?")
    expect(brokerWhatToCheck(undefined, { url: "not a url" }).checks[0]).toMatch(/the broker's address/)
  })

  it("gives every rule a meaning and at least two checks", () => {
    for (const rule of brokerHintRules) {
      expect(rule.meaning.endsWith(".")).toBe(true)
      expect(rule.checks(plain, brokerAddressParts(plain.url)).length).toBeGreaterThanOrEqual(2)
    }
  })

  it("reads the default ports", () => {
    expect(brokerAddressParts("mqtt://h")).toEqual({ tls: false, host: "h", port: 1883 })
    expect(brokerAddressParts("mqtts://h")).toEqual({ tls: true, host: "h", port: 8883 })
    expect(brokerAddressParts("http://h")).toBeUndefined()
  })
})
