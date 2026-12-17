# Design rules

How this product looks, moves and reads, written for an agent that was not in the room. Read it before building or changing UI. It was seeded from the phocal-ai standard, and the repository owns it: add, change and delete rules here.

Rules here come from a person's correction or choice, not from an agent's defaults. The exception is the first set, seeded on 2026-12-14 at the owner's request from conventions the status page (`apps/web`), the home page and the docs (`apps/site`) already share; each carries a comment that says so. They describe what the code does today and wait for a person to confirm or correct them; a later correction wins over them. The review they came from is [docs/design/review-2026-12-14.md](docs/design/review-2026-12-14.md). The design plugin's `/design:learn-taste` proposes rules from a session's corrections and writes the ones the person approves. Rules for code review go in `REVIEW.md` instead.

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

- **New UI is built on UI SDK; existing UI keeps its primitives.** The status page uses native elements (`<dialog>`, `<button>`, `<a>`) and shadcn/ui components copied into `apps/web/src/components/ui`, with no primitive library. The site uses Fumadocs UI. A component that neither has is built on UI SDK (the design plugin's `ui-sdk` skill), not hand-rolled and not on Radix.
  Why: the phocal-ai standard's default for new UI; Radix code moves to Base UI only when the owners decide.
  <!-- 2026-12-14: seeded from Lukas's request "If new components are needed, build them on UI SDK." -->
- **Raised surfaces on the status page are `Card` (`rounded-xl border bg-card shadow-sm`); the site's are Fumadocs' `bg-fd-card` with a border.** Don't mix the two kits in one app.
  <!-- 2026-12-14: seeded from the code (components/ui/card.tsx, site components/home). -->

## Color

- **Neutrals carry the page; color only means something.** Green is healthy (`--success`, `--status-good`), red is failing or alarm (`--destructive`, `--status-critical`), amber is a warning (`--warning`), and one blue is a chart series (`--series-1`). Never use a color for decoration or for "changed".
  Why: on a building dashboard a color is read as a state; a green flash on every new value read as "healthy" (E1, PR 471).
  <!-- 2026-12-14: seeded from both apps' globals.css and the E1 fix. -->
- **Text holds 4.5:1 and focus marks hold 3:1 against their background, in light and dark.** Check a new token in both modes and write its ratio in a comment beside it, as `apps/web/src/app/globals.css` and `apps/site/src/app/globals.css` do.
  <!-- 2026-12-14: seeded from the token comments in both globals.css files. -->
- **Dark mode is tuned per mode, not inverted:** badge text, backdrops and chart colors each have a dark value.
  <!-- 2026-12-14: seeded from the code. -->

- **The product's state colors are the status page's tokens (`--success`, `--destructive`, `--warning`, `--series-1` in `apps/web/src/app/globals.css`), and a picture of the status page anywhere (the landing page's `status-mock.tsx`, now in `phocal-ai/ot-gateway-platform`) uses the ones it shows (good and critical today) through `.product-picture`; small red text keeps a red at 4.5:1 or more.** The site's own diagrams keep the validated dataviz palette in `.viz`.
  Why: a picture of the product should look like the product; the diagrams are not the product.
  <!-- 2026-12-14: Lukas, on the review's open questions: "do all as recommended". -->
- **Secondary text is `--muted-foreground` at about 5.7:1 on the light background in both apps: oklch(0.51 0 0) on the status page, 40 % grey on the site.** Never lighter.
  Why: 4.7:1 sat too close to the line for a site laptop in daylight, and the two apps differed.
  <!-- 2026-12-14: Lukas, on the review's open questions: "do all as recommended". -->
- **The status page follows the system's light or dark setting and has no switch; the site keeps Fumadocs' switch.**
  Why: the status page is an appliance page with nothing to store a choice in; the site is read for long stretches.
  <!-- 2026-12-14: Lukas, on the review's open questions: "do all as recommended". -->

## Typography

- **The system sans for text; monospace for ids, topics, registers, commands and values.** Device and point ids, MQTT topics and CLI commands are always `font-mono`.
  Why: they are typed into a terminal or a broker exactly as shown.
  <!-- 2026-12-14: seeded from the status page and the home page's status picture. -->
- **Live numbers use `tabular-nums`, and a value's unit is quieter than the value (`text-muted-foreground`), never smaller than the text around it.**
  Why: values change every few seconds and must not shift their neighbours.
  <!-- 2026-12-14: seeded from point-value.tsx and status-mock.tsx. -->
- **Headings and labels are in sentence case.**
  <!-- 2026-12-14: seeded from both apps. -->

## Spacing & layout

- **Spacing is Tailwind's 4 px scale; no arbitrary pixel values for gaps, margins or padding.**
  <!-- 2026-12-14: seeded from both apps. -->
- **Nothing moves unless the person moved it.** Reserve the space for anything that arrives later (a skeleton the size of the last load, a line kept for text that comes with the status), keep `scrollbar-gutter: stable`, and never reorder a list as states change.
  Why: someone on a slow site connection taps the wrong row when it jumps (L1 in the 2026-12-14 review).
  <!-- 2026-12-14: seeded from skeleton.tsx, globals.css and the device list. -->
- **No horizontal page scroll at 320 px.** A wide table or code block scrolls inside its own box, and never under a control floating over it. On phones, a docs table of four to eight columns, or a three-column one of 20 rows or more, becomes one block per row (`apps/site/src/content/tables.ts`).
  <!-- 2026-12-14: seeded from the site's tables.ts layout and the status page's phone layouts. -->

## Motion

- **Every animation answers "why does this move?"** Use motion for a state change, for where a panel comes from, or to explain a flow (the home page diagrams). It is never decoration on something seen many times a day.
  <!-- 2026-12-14: seeded from both apps. -->
- **Every animation is gated by reduced motion.** Use `motion-safe:` in Tailwind or a `prefers-reduced-motion` media query. Under reduced motion, opacity may stay and movement goes.
  <!-- 2026-12-14: seeded from globals.css in both apps, transition.ts and live.tsx. -->
- **UI motion is short and eases out.** Dialogs scale from 0.97 with opacity in about 180 ms on `cubic-bezier(0.2, 0, 0, 1)`, exits are faster, and a changed value gets a neutral highlight of about 600 ms. Never `transition: all`. Movement animates only `transform` and `opacity`; a color highlight (the value flash) may animate `background-color`. New motion never uses `ease-in`; the point sheet's exit still does (E3, open).
  <!-- 2026-12-14: seeded from apps/web/src/app/globals.css. -->
- **Hover effects only on devices that hover** (Tailwind 4's `hover:` does this). Anything that only shows on hover must also show on focus.
  <!-- 2026-12-14: seeded from both apps. -->

- **A value that changed gets the same highlight everywhere it is shown, including pictures of the status page: neutral (`foreground` at 12 %), 600 ms, ease-out, motion-safe.**
  <!-- 2026-12-14: Lukas, on the review's open questions: "do all as recommended". -->

## Interaction

- **Use the native element for the job:** `<button>` for actions, `<a>` for navigation, `<dialog>` for dialogs and sheets. Never use a `div` with a click handler.
  <!-- 2026-12-14: seeded from the status page. -->
- **Every control reached by keyboard shows a visible focus mark** (on the status page, `outline: 2px solid var(--ring)` with a 2 px offset, or the card's ring), and Esc returns focus to whatever opened the dialog.
  <!-- 2026-12-14: seeded from apps/web/src/app/globals.css and the FD1/FD2 fixes. -->

- **No arrow typed into link text ("→").** On the status page, a link that goes to another page is its words alone, and a row or card that opens a panel ends in the `Chevron` (`apps/web/src/components/chevron.tsx`). On the site, a standalone call-to-action link may end in lucide's `ArrowRight` icon, `aria-hidden`. `apps/web/test/arrows.test.ts` checks the status page.
  Why: an arrow glyph in text is read aloud and adds template chrome; one mark per meaning keeps "opens a panel" and "goes elsewhere" apart.
  <!-- 2026-12-14: Lukas, on the review's open questions: "do all as recommended". -->

## Copy

- **Plain and specific:** say what happened, since when, and what to do next, naming the CLI command where there is one ("No data since 14:46:40 (43 s)", `ot-gateway status`).
  <!-- 2026-12-14: seeded from the status page and the docs. -->
- **Public copy names no controller or router brands and no customer** (R8.1).
  <!-- 2026-12-14: from CLAUDE.md and RULES.md. -->

- **" · " joins short facts on one meta line** ("Modbus TCP · read every 10 s", "Source available · FSL"), on both surfaces. Never use it to join sentences or more than four facts.
  <!-- 2026-12-14: Lukas, on the review's open questions: "do all as recommended". -->
