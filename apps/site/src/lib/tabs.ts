/**
 * The keys of the WAI-ARIA tabs pattern: the arrows move to the next or previous tab and wrap around, Home and End
 * go to the first and last. Any other key is `undefined`, so the tab list leaves it alone.
 */
export const tabAfterKey = (key: string, selected: number, count: number): number | undefined => {
  const last = count - 1
  switch (key) {
    case "ArrowRight":
      return selected === last ? 0 : selected + 1
    case "ArrowLeft":
      return selected === 0 ? last : selected - 1
    case "Home":
      return 0
    case "End":
      return last
    default:
      return undefined
  }
}
