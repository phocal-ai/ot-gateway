"use client"
/**
 * A card's details in a dialog over the page. Opened by a view transition, it grows out of the card that opened
 * it and shrinks back into it (the caller names the card `detail` for the frame; see `morphFrom`), and without
 * view transitions it fades in by itself. Esc, the ✕ and a click beside it close it (a form's dialog sets
 * `closeOnBackdrop` to false, so a stray click does not drop what was typed). A `header` stays at the top with the
 * title while a long body scrolls under it. Its top stays put while its body loads or grows (a list that comes, a
 * form's error), so it grows downwards rather than being centred again and jumping up.
 */
import { type ReactNode, useLayoutEffect, useRef } from "react"
import { canMorph, withTransition } from "@/lib/transition"

/** The view-transition name the card and the dialog share, one at a time. */
const NAME = "detail"

export const DetailDialog = ({
  title,
  morph,
  wide = false,
  onClose,
  closeOnBackdrop = true,
  header,
  children
}: {
  readonly title: string
  /** Wider than a card's details, for lines of code such as payloads. */
  readonly wide?: boolean
  /** Opened by a view transition, which animates it; otherwise it animates by itself. */
  readonly morph: boolean
  readonly onClose: () => void
  /** A click beside the dialog closes it; true by default. */
  readonly closeOnBackdrop?: boolean
  /** Below the title, fixed with it while the body scrolls: a list's note and search. */
  readonly header?: ReactNode
  readonly children: ReactNode
}) => {
  const dialog = useRef<HTMLDialogElement>(null)
  // A layout effect, so the dialog is open in the frame the view transition takes as its new state.
  useLayoutEffect(() => {
    const element = dialog.current
    if (element === null) return
    if (!element.open) element.showModal()
    element.focus()
    return () => element.close()
  }, [])
  return (
    <dialog
      aria-label={title}
      className={`detail-dialog ${morph ? "morphing" : ""} mx-auto mt-[7.5dvh] mb-auto max-h-[85dvh] ${wide ? "w-[min(48rem,calc(100vw-2rem))]" : "w-[min(34rem,calc(100vw-2rem))]"} overflow-y-auto rounded-xl border bg-card p-0 text-card-foreground shadow-2xl outline-none`}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClose={() => {
        // Closed by the browser while still shown here (a second Esc is not cancelable in Chromium): tell the
        // caller, and open again if it keeps the dialog (a form while it saves), so the page never goes inert. The
        // close of an unmount (the ref is gone by then) is no news.
        if (dialog.current === null) return
        onClose()
        requestAnimationFrame(() => {
          const element = dialog.current
          if (element !== null && element.isConnected && !element.open) element.showModal()
        })
      }}
      onClick={(event) => {
        if (closeOnBackdrop && event.target === event.currentTarget) onClose()
      }}
      ref={dialog}
      style={{ viewTransitionName: NAME }}
      tabIndex={-1}
    >
      <div
        className={`flex flex-col gap-5 px-6 pt-6 ${header === undefined ? "" : "sticky top-0 z-10 border-b bg-card pb-4"}`}
      >
        <div className="flex items-start justify-between gap-4">
          <h2 className="min-w-0 text-lg font-semibold break-words">{title}</h2>
          <button
            aria-label="Close (Esc)"
            className="rounded-md px-2 py-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={onClose}
            title="Close (Esc)"
            type="button"
          >
            ✕
          </button>
        </div>
        {header}
      </div>
      {children === null || children === undefined || children === false ? (
        <div className="pb-6" />
      ) : (
        <div className={`flex flex-col gap-5 px-6 pb-6 ${header === undefined ? "pt-5" : "pt-4"}`}>{children}</div>
      )}
    </dialog>
  )
}

/**
 * Open and close a dialog from `card` with a view transition: the card carries the shared name in the old frame
 * when opening and in the new frame when closing, the dialog in the others. Focus goes back to the card's button.
 */
export const morphFrom = (card: HTMLElement | null) => ({
  morph: canMorph(),
  open: (update: () => void) =>
    withTransition(update, {
      before: () => card?.style.setProperty("view-transition-name", NAME),
      updated: () => card?.style.removeProperty("view-transition-name")
    }),
  close: (update: () => void) =>
    withTransition(update, {
      updated: () => {
        card?.style.setProperty("view-transition-name", NAME)
        ;(card?.querySelector<HTMLElement>("button") ?? card)?.focus({ preventScroll: true })
      },
      after: () => card?.style.removeProperty("view-transition-name")
    })
})

/**
 * Label and value rows: side by side from 640 px, the label above its value on a phone, where a label as wide as its
 * text leaves a value so little room that "12,345,678" or "06:32:50" broke in the middle.
 */
export const factsGrid = "grid grid-cols-1 gap-x-6 sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-y-2"
export const factLabel = "text-muted-foreground"
export const factValue = "min-w-0 pb-2 break-words sm:pb-0 sm:text-right"

export const Facts = ({ rows }: { readonly rows: ReadonlyArray<readonly [string, ReactNode] | false> }) => (
  <dl className={`${factsGrid} text-sm`}>
    {rows.map((row) =>
      row === false ? null : (
        <div className="contents" key={row[0]}>
          <dt className={factLabel}>{row[0]}</dt>
          <dd className={`${factValue} tabular-nums`}>{row[1]}</dd>
        </div>
      )
    )}
  </dl>
)
