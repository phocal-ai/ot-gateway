import { describe, expect, it } from "vitest"
import { jsonErrorAt, jsonErrorMessage, peerText } from "../src/Text.ts"

describe("peerText", () => {
  it("shows a peer's text without control characters and cut to a length", () => {
    expect(peerText("\u001b[2Jgo\u009baway\u202e")).toBe("?[2Jgo?away?")
    expect(peerText("a".repeat(200))).toHaveLength(121)
    expect(peerText("plain text")).toBe("plain text")
    expect(peerText("one\u2028two\u2029three")).toBe("one?two?three")
    expect(peerText("😀".repeat(3), 2)).toBe("😀😀…")
  })
})

const parses = (text: string) => {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

describe("where a text stops being JSON", () => {
  it("agrees with JSON.parse on every cut and every changed character of a config", () => {
    const text = `{ "a": [1, -2.5e+3, true, null, "x\\n\\u00e4"],\n "b": {}, "c": [], "d": {"e": false} }`
    expect(jsonErrorAt(text)).toBeUndefined()
    for (let at = 0; at < text.length; at++) {
      const instead = Array.from('x",:[]{} 0-\\\n', (each) => `${text.slice(0, at)}${each}${text.slice(at + 1)}`)
      for (const changed of [text.slice(0, at), ...instead]) {
        expect([changed, jsonErrorAt(changed) === undefined]).toEqual([changed, parses(changed)])
      }
    }
  })

  it("names the line and column and never the text", () => {
    expect(jsonErrorMessage('{\n  "password": hunter2\n}')).toBe(
      "invalid JSON: something is wrong at, or right before, line 2 column 15"
    )
    expect(jsonErrorMessage('{ "a": 1')).toBe("invalid JSON: it ends too early (line 1 column 9)")
    expect(jsonErrorMessage('{"path": "C:\\Users"}')).toContain("line 1 column 13")
    expect(jsonErrorMessage('{"a": "open\n}')).toContain("line 1 column 12")
    expect(jsonErrorMessage("root:x:0:0:root")).toBe(
      "invalid JSON: something is wrong at, or right before, line 1 column 1"
    )
  })

  it("reads a deeply nested text without running out of stack", () => {
    expect(jsonErrorAt("[".repeat(200_000))).toBe(200_000)
  })
})
