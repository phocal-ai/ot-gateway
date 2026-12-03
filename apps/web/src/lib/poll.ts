/**
 * The next poll of an open page: after `ms`, and past it until the page is shown again, so a tab left in the
 * background, or a phone with the screen off, asks the gateway nothing. A Pi answers every open tab's status every
 * two seconds otherwise, seen or not. Shown again, the page asks at once. Returns what cancels it.
 */
export const schedulePoll = (run: () => void, ms: number): (() => void) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const onVisible = () => {
    if (document.visibilityState === "hidden") return
    document.removeEventListener("visibilitychange", onVisible)
    run()
  }
  timer = setTimeout(() => {
    timer = undefined
    if (document.visibilityState === "hidden") document.addEventListener("visibilitychange", onVisible)
    else run()
  }, ms)
  return () => {
    if (timer !== undefined) clearTimeout(timer)
    document.removeEventListener("visibilitychange", onVisible)
  }
}
