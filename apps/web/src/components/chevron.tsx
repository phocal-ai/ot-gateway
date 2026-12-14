/**
 * The mark for "this opens a panel" (a device row, a card's details): a chevron, drawn here because the status page
 * carries no icon library. Links that go to another page carry no arrow at all (DESIGN.md, Interaction).
 */
export const Chevron = ({ className = "" }: { readonly className?: string }) => (
  <svg
    aria-hidden="true"
    className={`size-4 shrink-0 ${className}`}
    fill="none"
    stroke="currentColor"
    strokeLinecap="round"
    strokeLinejoin="round"
    strokeWidth={2}
    viewBox="0 0 24 24"
  >
    <path d="m9 18 6-6-6-6" />
  </svg>
)
