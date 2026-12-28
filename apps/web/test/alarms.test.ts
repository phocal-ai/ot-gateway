/**
 * The header's Alarms badge and its dialog: which alarms count, in which order, and what each row says.
 */
import { describe, expect, it } from "@effect/vitest"
import type { AlarmStatus, DeviceStatus } from "@ot-gateway/api"
import { activeAlarmCount, alarmRows, alarmsHeadline } from "../src/lib/alarms.ts"

const clock = (hours: number, minutes: number) => new Date(2026, 10, 11, hours, minutes, 0).getTime()
const now = clock(16, 10)

const device = (fields: Partial<DeviceStatus>): DeviceStatus => ({
  id: "energy-meter-1",
  protocol: "modbus-tcp",
  status: "ok",
  pollIntervalMs: 5000,
  lastSuccess: now,
  pointCount: 3,
  points: [],
  ...fields
})

const alarm = (fields: Partial<AlarmStatus>): AlarmStatus => ({
  device: "energy-meter-1",
  point: "breaker",
  alarmWhen: "on",
  raised: 1,
  flapping: false,
  ...fields
})

const tripped = alarm({ active: true, since: clock(16, 4) })
const smoke = alarm({ device: "ahu-1", point: "smoke", active: true, since: clock(15, 50), raised: 3 })
const cleared = alarm({ device: "ahu-2", point: "filter", active: false, since: clock(16, 2), raised: 2 })
const flapping = alarm({ device: "ahu-3", point: "frost", active: false, raised: 6, flapping: true })
const answering = [device({}), device({ id: "ahu-2" }), device({ id: "ahu-3" })]
const ahuDown = device({ id: "ahu-1", status: "failing", failingSince: clock(15, 58) })

describe("alarmRows", () => {
  it("lists the active alarms first, then the last known ones, then the recent ones, each saying why", () => {
    const rows = alarmRows([cleared, smoke, flapping, tripped], [...answering, ahuDown], now, false)
    expect(rows.map((row) => [row.alarm.point, row.state, row.note])).toEqual([
      ["breaker", "active", "active for 6 min"],
      ["smoke", "lastKnown", "last known active, device not answering since 15:58, raised 3 times in 15 min"],
      ["filter", "recent", "off since 16:02, raised 2 times in 15 min"],
      ["frost", "recent", "off now, flapping, raised 6 times in 15 min"]
    ])
    expect(activeAlarmCount(rows)).toBe(2)
    expect(alarmsHeadline(rows)).toBe("2 alarms active")
  })

  it("calls an alarm on a late device last known, as one on a failing device", () => {
    // Read every 5 s, last answered 2 min ago, not failing yet: its values are not current.
    const late = device({ lastSuccess: clock(16, 8) })
    const rows = alarmRows([tripped], [late], now, false)
    expect(rows.map((row) => [row.state, row.note])).toEqual([
      ["lastKnown", "last known active, device late, last read 16:08"]
    ])
    expect(activeAlarmCount(rows)).toBe(1)
  })

  it("calls every active alarm last known while the page does not reach the gateway", () => {
    const rows = alarmRows([tripped], answering, now, true)
    expect(rows.map((row) => [row.state, row.note])).toEqual([
      ["lastKnown", "last known active, gateway not answering"]
    ])
    expect(activeAlarmCount(rows)).toBe(1)
  })

  it("counts none for only recent ones, and says so", () => {
    const rows = alarmRows([cleared], answering, now, false)
    expect(activeAlarmCount(rows)).toBe(0)
    expect(alarmsHeadline(rows)).toBe("No alarm active, 1 raised in the last 15 min")
    expect(alarmsHeadline([])).toBe("No alarm active")
    expect(alarmsHeadline(alarmRows([tripped], answering, now, false))).toBe("1 alarm active")
  })
})
