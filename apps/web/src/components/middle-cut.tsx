import { middleParts } from "@/lib/format"

/**
 * `text` cut in the middle when its cell is too narrow: the start gives way (with an ellipsis), the last `keep`
 * characters stay, as that is where ids that share a start differ ("vav-box-floor-12"). The whole text stays in the
 * DOM, so a drag selects and copies all of it. It never gets narrower than the end it keeps.
 */
export const MiddleCut = ({
  text,
  keep = 6,
  className = ""
}: {
  readonly text: string
  readonly keep?: number
  readonly className?: string
}) => {
  const { head, tail } = middleParts(text, keep)
  return (
    // At least as wide as the end it keeps and the ellipsis before it (in ch: ids are set in a monospace font).
    <span
      className={`inline-flex max-w-full overflow-hidden ${className}`}
      style={{ minWidth: `${Math.min(text.length, keep + 1.5)}ch` }}
    >
      <span className={tail === "" ? "min-w-0 truncate" : "min-w-[1.5ch] truncate"}>{head}</span>
      <span className="shrink-0">{tail}</span>
    </span>
  )
}
