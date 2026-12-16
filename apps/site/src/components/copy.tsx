"use client"
/** Copying: the docs pages' prompts and heading links copy with `useCopy`. */
import { useEffect, useState } from "react"

/**
 * Copies `text` and reports `copied` for two seconds, only while `text` is still the one copied: switching to
 * another text shows it as not copied yet.
 */
export const useCopy = (text: string) => {
  const [copiedText, setCopiedText] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (copiedText === undefined) return
    const timer = setTimeout(() => setCopiedText(undefined), 2000)
    return () => clearTimeout(timer)
  }, [copiedText])

  const copy = () => {
    navigator.clipboard.writeText(text).then(
      () => setCopiedText(text),
      () => setCopiedText(undefined)
    )
  }
  return { copied: copiedText === text, copy }
}
