import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest"
import { schedulePoll } from "../src/lib/poll.ts"

/** A document whose visibility a test sets, with the one event the poll listens to. */
class FakeDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible"
  show(next: DocumentVisibilityState) {
    this.visibilityState = next
    this.dispatchEvent(new Event("visibilitychange"))
  }
}

describe("schedulePoll", () => {
  let page: FakeDocument
  beforeEach(() => {
    vi.useFakeTimers()
    page = new FakeDocument()
    vi.stubGlobal("document", page)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("asks after the interval while the page is shown", () => {
    const run = vi.fn<() => void>()
    schedulePoll(run, 2000)
    vi.advanceTimersByTime(1999)
    expect(run).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it("asks nothing while the page is hidden, and at once when it is shown again", () => {
    const run = vi.fn<() => void>()
    page.show("hidden")
    schedulePoll(run, 2000)
    vi.advanceTimersByTime(60_000)
    expect(run).not.toHaveBeenCalled()
    page.show("visible")
    expect(run).toHaveBeenCalledTimes(1)
    page.show("hidden")
    page.show("visible")
    expect(run).toHaveBeenCalledTimes(1)
  })

  it("cancelled, asks nothing, also when the page comes back", () => {
    const run = vi.fn<() => void>()
    page.show("hidden")
    const stop = schedulePoll(run, 2000)
    vi.advanceTimersByTime(2000)
    stop()
    page.show("visible")
    const stopped = schedulePoll(run, 2000)
    stopped()
    vi.advanceTimersByTime(5000)
    expect(run).not.toHaveBeenCalled()
  })
})
