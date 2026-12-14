# Design rules

How this product looks, moves and reads, written for an agent that was not in the room. Read it before building or changing UI. It was seeded from the phocal-ai standard, and the repository owns it: add, change and delete rules here.

Every rule here came from a person's correction or choice, not from an agent's defaults. The design plugin's `/design:learn-taste` proposes rules from a session's corrections and writes the ones the person approves. Rules for code review go in `REVIEW.md` instead.

Write each rule so a fresh agent building a different component would get it right:

- Name the class of component it covers (raised surfaces, menus, primary buttons), not one screen.
- Use this codebase's values and token names, and "always" or "never" unless the person framed it as a preference.
- Give the why, in the person's words when they gave one. A why that was guessed and not confirmed does not go in.
- Keep the date and the person's words in a comment below it, so a later rule that conflicts shows which is newer.
- When a violation can be found by matching code (a raw hex where a token belongs, a banned property), add a lint rule or a test as well: a check runs every time, a sentence can be skipped.

An entry looks like this:

```md
- **Raised surfaces (cards, popovers, menus) use `shadow-raised`, never a solid border.**
  Why: a solid border makes a raised surface look flat; the shadow separates it from the background in both themes.
  <!-- 2026-11-12: "no, semi-transparent shadow, not a border" -->
```

## Surfaces

## Color

## Typography

## Spacing & layout

## Motion

## Interaction

## Copy
