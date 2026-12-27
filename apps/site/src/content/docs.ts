/**
 * Turns the repository's Markdown (`docs/*.md`, CHANGELOG.md and the setup guide) into the
 * site's docs pages, so the repo stays the one source: the site never holds a
 * copy that can drift from what `ConfigDocs.test.ts` checks.
 *
 * Pure functions only; `scripts/content.ts` reads and writes the files.
 */

/** A docs page and the repository file it is generated from. */
export interface PageSource {
  /** Repository path of the Markdown file, e.g. `docs/operations.md`. */
  readonly source: string
  /** URL segment under `/docs`; empty for the docs index. */
  readonly slug: string
  /** Overrides the title taken from the file's H1. */
  readonly title?: string
  readonly description: string
  /** For a page that is part of a longer file, such as the README: only these H2 sections become the page, in this order. */
  readonly sections?: ReadonlyArray<string>
  /** Starts a sidebar group with this label: the docs go from a first look to reference. */
  readonly group?: string
}

export const repository = "https://github.com/phocal-ai/ot-gateway"

/** The docs pages, in sidebar order. */
export const pages: ReadonlyArray<PageSource> = [
  {
    source: "docs/getting-started.md",
    slug: "",
    title: "Quickstart",
    description:
      "From nothing to a gateway that reads your own devices: the demo in a minute, then your site with an agent, the CLI or the browser.",
    group: "Getting started"
  },
  {
    source: "docs/how-it-works.md",
    slug: "how-it-works",
    description:
      "What the gateway does, with one example building: from an energy meter, a PV inverter and a heat pump to your software."
  },
  {
    source: "docs/first-building.md",
    slug: "first-building",
    description:
      "What the gateway needs from you and how to give it: from your devices to values arriving on your broker, in five steps."
  },
  {
    source: "docs/recommended-setup.md",
    slug: "recommended-setup",
    description:
      "The setup we recommend for a site that runs unattended: one gateway per building, its network, broker, writes, monitoring and upgrades, all in the open core."
  },
  {
    source: "docs/agents.md",
    slug: "agents",
    title: "Set it up with any agent",
    description:
      "Claude Code, Cursor, VS Code, Codex or any other agent: one MCP server and one setup guide, a few lines of install for each.",
    group: "Guides"
  },
  {
    source: ".claude/skills/setup/SKILL.md",
    slug: "setup-guide",
    title: "Setup guide",
    description:
      "The steps an AI agent follows from nothing to your devices' values on your broker: the same guide the MCP server and the CLI serve."
  },
  {
    source: "docs/raspberry-pi-install.md",
    slug: "raspberry-pi-install",
    title: "Install on a Raspberry Pi",
    description: "From a blank SD card to a gateway publishing to MQTT."
  },
  {
    source: "docs/try-bacnet.md",
    slug: "try-bacnet",
    description:
      "A simulated BACnet device on one machine, the gateway on another: discover it, read it and write a setpoint."
  },
  {
    source: "docs/try-modbus.md",
    slug: "try-modbus",
    description:
      "The same demo room as a Modbus TCP device: find it, import its points list, read it and write a setpoint."
  },
  {
    source: "docs/headless.md",
    slug: "headless",
    description:
      "For scripts, CI and AI agents: eight commands, the JSON each one prints, and what to do when one fails."
  },
  {
    source: "docs/fleet.md",
    slug: "fleet",
    title: "See your whole fleet",
    description:
      "Every gateway, its devices and its points from any machine that reaches the broker, or from an AI agent: no database, no server."
  },
  {
    source: "docs/operations.md",
    slug: "operations",
    description:
      "Install a gateway on Linux with Docker Compose, the CLI or systemd, upgrade it, and take it off again; where its outbox and history live.",
    group: "Running it"
  },
  {
    source: "docs/change-config.md",
    slug: "change-config",
    description:
      "Change a running gateway's config by hand or key by key with ot-gateway config, check it first, and keep its secrets out of it."
  },
  {
    source: "docs/status-page.md",
    slug: "status-page",
    description:
      "The page every gateway serves: what works and what fails, every point's value and history, and settings that apply without a restart."
  },
  {
    source: "docs/check-a-gateway.md",
    slug: "check-a-gateway",
    description:
      "Six questions about a running gateway and the command that answers each, which gateway a command asks, and output for people and agents."
  },
  {
    source: "docs/status-and-events.md",
    slug: "status-and-events",
    description:
      "Is the gateway healthy now, and what broke lately: ot-gateway status and events, their exit codes, alarms and energy counters."
  },
  {
    source: "docs/history-and-messages.md",
    slug: "history-and-messages",
    description:
      "What a point did over time, and whether its values reached the broker: ot-gateway history, messages and watch, and what their numbers mean."
  },
  {
    source: "docs/logs-and-reports.md",
    slug: "logs-and-reports",
    description:
      "Read the gateway's log with or without Docker, write a redacted bundle for an issue report, and file a bug in ot-gateway itself."
  },
  {
    source: "docs/audit-log.md",
    slug: "audit-log",
    description:
      "Who signed in, what changed the config and which commands were written: on by default, exported with one command, and what ISO 27001, NIS2, IEC 62443 and the Cyber Resilience Act ask for."
  },
  {
    source: "docs/health-and-machine.md",
    slug: "health-and-machine",
    description:
      "The health every gateway keeps on the broker, every gateway on a broker from any machine, and how the gateway watches its own machine."
  },
  {
    source: "docs/telemetry.md",
    slug: "telemetry",
    title: "Telemetry and debug mode",
    description:
      "Metrics, logs and traces to any OpenTelemetry endpoint or Grafana Cloud, and debug mode, which records a field test for later."
  },
  {
    source: "docs/security.md",
    slug: "security",
    description:
      "What the gateway opens on the network, how writes to devices and config changes are guarded, where secrets live and what stays with you."
  },
  {
    source: "docs/troubleshooting.md",
    slug: "troubleshooting",
    description: "From a symptom on the status page or in the log to its cause and fix."
  },
  {
    source: "docs/faq.md",
    slug: "faq",
    description:
      "Short answers on devices, data, hardware, AI agents, upgrades and what happens when the connection drops."
  },
  {
    source: "docs/configuration.md",
    slug: "configuration",
    description: "Every key of the gateway's JSON config, with its default.",
    group: "Reference"
  },
  {
    source: "docs/mqtt-contract.md",
    slug: "mqtt-contract",
    description:
      "Every topic the gateway publishes or listens on, each message's fields with a JSON Schema, and the rules for changing them."
  },
  {
    source: "docs/equipment-assets.md",
    slug: "equipment-assets",
    description:
      "How software on the broker turns each point's equipment into assets: identity, regrouping, 2.0 gateways and what not to infer."
  },
  {
    source: "docs/http-api.md",
    slug: "http-api",
    title: "HTTP API",
    description:
      "The gateway's local HTTP API: status, points, values, messages, events, logs and history, each answer's fields."
  },
  {
    source: "docs/supported-devices.md",
    slug: "supported-devices",
    description:
      "What the gateway reads, writes and sends to today, protocol by protocol, the machines it runs on and what it does not do yet."
  },
  {
    source: "CHANGELOG.md",
    slug: "changelog",
    description: "What each release changed, newest first."
  },
  {
    source: "docs/VISION.md",
    slug: "vision",
    title: "Vision",
    description: "Why OT Gateway exists, who it is for, its design principles and the path to v1.0.",
    group: "Background"
  },
  {
    source: "docs/guarantees.md",
    slug: "guarantees",
    description:
      "What survives a crash, a power cut, a broker outage or a full disk, what can arrive twice, and what is lost."
  },
  {
    source: "docs/verification.md",
    slug: "verification",
    description:
      "How the gateway is checked: TLA+ models of the design tied to its code, a simulation under faults, chaos tests and soaks."
  },
  {
    source: "docs/raspberry-pi-testing.md",
    slug: "raspberry-pi-testing",
    description:
      "How to test a gateway on a Pi before it goes into a building, and what has to be true to call it ready."
  }
]

/** A generated page: its path under the content directory and its file text. */
export interface GeneratedPage {
  readonly file: string
  readonly text: string
}

/** Where links that leave the site point: a branch, tag or commit of the repository. */
export interface LinkContext {
  readonly ref: string
}

const posixJoin = (from: string, relative: string): string => {
  const parts = from.split("/").slice(0, -1)
  for (const part of relative.split("/")) {
    if (part === "..") parts.pop()
    else if (part !== "." && part !== "") parts.push(part)
  }
  return parts.join("/")
}

const pageUrl = (page: PageSource): string => (page.slug === "" ? "/docs" : `/docs/${page.slug}`)

/** GitHub's heading anchor for a heading text, as `github-slugger` makes it. */
export const headingAnchor = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-")

/**
 * Where a link in `from` should point on the site.
 *
 * - An anchor on the same page stays, unless the page is a part of the README
 *   and the heading is not in it; then it goes to the README on GitHub.
 * - A link to a file that is a docs page becomes that page's URL.
 * - Any other repository path goes to GitHub at `context.ref`.
 * - Absolute URLs and `mailto:` are left alone.
 */
export const rewriteLink = (
  target: string,
  from: PageSource,
  context: LinkContext,
  anchorsOnPage: ReadonlySet<string>
): string => {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) return target
  if (target.startsWith("#")) {
    if (from.sections === undefined || anchorsOnPage.has(target.slice(1))) return target
    return `${repository}/blob/${context.ref}/${from.source}${target}`
  }
  const hashAt = target.indexOf("#")
  const path = hashAt === -1 ? target : target.slice(0, hashAt)
  const hash = hashAt === -1 ? "" : target.slice(hashAt)
  const resolved = posixJoin(from.source, path)
  const page = pages.find((candidate) => candidate.source === resolved && candidate.sections === undefined)
  if (page !== undefined) return `${pageUrl(page)}${hash}`
  return `${repository}/blob/${context.ref}/${resolved}${hash}`
}

const fence = /^(```|~~~)/

/** Splits Markdown into lines, marking those inside fenced code blocks. */
const linesOf = (markdown: string): ReadonlyArray<{ readonly text: string; readonly code: boolean }> => {
  let open: string | undefined
  return markdown.split("\n").map((text) => {
    const marker = fence.exec(text.trimStart())?.[1]
    if (marker !== undefined) {
      if (open === undefined) open = marker
      else if (marker === open) open = undefined
      return { text, code: true }
    }
    return { text, code: open !== undefined }
  })
}

/** The H2 sections of a Markdown document, by heading text, each with its heading line. */
export const sectionsOf = (markdown: string): ReadonlyMap<string, string> => {
  const sections = new Map<string, Array<string>>()
  let current: Array<string> | undefined
  for (const line of linesOf(markdown)) {
    const heading = line.code ? undefined : /^## (.+)$/.exec(line.text)?.[1]
    if (heading !== undefined) {
      current = [line.text]
      sections.set(heading.trim(), current)
    } else if (line.text.startsWith("# ") && !line.code) current = undefined
    else current?.push(line.text)
  }
  return new Map([...sections].map(([heading, lines]) => [heading, lines.join("\n").trim()]))
}

const headingsOf = (markdown: string): ReadonlySet<string> =>
  new Set(
    linesOf(markdown)
      .filter((line) => !line.code)
      .map((line) => /^#{1,6} (.+)$/.exec(line.text)?.[1])
      .filter((heading) => heading !== undefined)
      .map(headingAnchor)
  )

/**
 * An inline link (its label may hold code spans) or a code span. Links are
 * tried first, so a code span that contains link syntax is consumed whole and
 * left alone.
 */
const linkOrCode = /(!?\[(?:[^\]`]|`[^`]*`)*\])\(([^)\s]+)\)|`[^`]*`/g

/** Rewrites every inline link outside code blocks and code spans. */
const rewriteLinks = (markdown: string, rewrite: (target: string) => string): string =>
  linesOf(markdown)
    .map((line) =>
      line.code
        ? line.text
        : line.text.replace(linkOrCode, (match, label: string | undefined, target: string | undefined) =>
            label === undefined || target === undefined ? match : `${label}(${rewrite(target)})`
          )
    )
    .join("\n")

/** GitHub's `> [!NOTE]` alert becomes a plain quote with a bold label, which renders everywhere. */
const plainAlerts = (markdown: string): string =>
  markdown.replace(/^> \[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\n> /gm, (_, kind: string) => {
    const label = kind.charAt(0) + kind.slice(1).toLowerCase()
    return `> **${label}:** `
  })

const yamlString = (value: string): string => JSON.stringify(value)

/** A skill's YAML frontmatter (its name and description, for the agent that loads it), which a page does not show. */
export const withoutFrontmatter = (markdown: string): string => markdown.replace(/^---\n[\s\S]*?\n---\n+/, "")

/** The H1 of a Markdown document, or undefined when it has none. */
export const titleOf = (markdown: string): string | undefined => /^# (.+)$/m.exec(markdown)?.[1]?.trim()

/** Builds one page from its source file's text. */
export const generatePage = (page: PageSource, source: string, context: LinkContext): GeneratedPage => {
  const markdown = withoutFrontmatter(source)
  const title = page.title ?? titleOf(markdown)
  if (title === undefined) throw new Error(`${page.source} has no H1 and no title in pages`)

  let body: string
  if (page.sections === undefined) {
    body = markdown.replace(/^# .+\n+/m, "")
  } else {
    const sections = sectionsOf(markdown)
    body = page.sections
      .map((heading) => {
        const section = sections.get(heading)
        if (section === undefined) throw new Error(`${page.source} has no section "## ${heading}"`)
        return section
      })
      .join("\n\n")
  }

  const anchors = headingsOf(body)
  body = plainAlerts(rewriteLinks(body, (target) => rewriteLink(target, page, context, anchors)))
  const sourceUrl = `${repository}/blob/${context.ref}/${page.source}`
  const frontmatter = [
    "---",
    `title: ${yamlString(title)}`,
    `description: ${yamlString(page.description)}`,
    `source: ${yamlString(sourceUrl)}`,
    "---"
  ].join("\n")
  return { file: page.slug === "" ? "index.md" : `${page.slug}.md`, text: `${frontmatter}\n\n${body.trim()}\n` }
}

/** The sidebar order, as Fumadocs reads it from `meta.json`, with a `---Label---` separator before each group. */
export const meta = (): GeneratedPage => ({
  file: "meta.json",
  text: `${JSON.stringify(
    {
      title: "Docs",
      pages: pages.flatMap((page) => [
        ...(page.group === undefined ? [] : [`---${page.group}---`]),
        page.slug === "" ? "index" : page.slug
      ])
    },
    null,
    2
  )}\n`
})
