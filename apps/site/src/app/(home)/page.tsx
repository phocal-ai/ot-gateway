/**
 * The landing page. Its claims come from docs/VISION.md and the README; keep
 * them in step with those rather than adding numbers the repo does not back.
 */
import { Activity, MonitorCheck, RadioTower, ScanSearch } from "lucide-react"
import Link from "next/link"
import type * as React from "react"
import { PublishChart } from "@/components/home/publish-chart.tsx"
import { Flow } from "@/components/home/flow.tsx"
import { AiSetup } from "@/components/home/ai-setup.tsx"
import { Fleet } from "@/components/home/fleet.tsx"
import { Audiences } from "@/components/home/audiences.tsx"
import { CopyPrompt } from "@/components/home/copy-command.tsx"
import { HowItWorks } from "@/components/home/how-it-works.tsx"
import { StatusMock } from "@/components/home/status-mock.tsx"
import { site } from "@/lib/site.ts"

type Icon = React.ComponentType<{ readonly className?: string; readonly "aria-hidden"?: "true" }>

/** Where to look when something is wrong (docs/operations.md: Status page, Telemetry, Debug mode; observability/README.md). */
const debugging: ReadonlyArray<readonly [Icon, string, React.ReactNode]> = [
  [
    MonitorCheck,
    "Status page",
    "On the gateway, port 8080, or HTTPS with your certificate: devices, alarms, values, messages, logs and history, for whoever is on site."
  ],
  [
    RadioTower,
    "Health on MQTT",
    <>
      <code>…/$gateway/main/health</code>, retained: online or offline and which devices fail, for your alerts.
    </>
  ],
  [
    Activity,
    "OpenTelemetry",
    <>
      Metrics, logs and every failed read traced, to Grafana or any OpenTelemetry backend.{" "}
      <code>ot-gateway telemetry grafana</code> connects a site in one command.
    </>
  ],
  [
    ScanSearch,
    "Field tests",
    <>
      <code>run --debug</code> records every BACnet request on a laptop in the building, and <code>debug analyze</code>{" "}
      says what went wrong. Replay the devices at your desk.
    </>
  ]
]

/** The README's "Set it up with AI" prompt for an agent without the MCP server: the guide holds the steps. */
const setupPrompt = `Set up OT Gateway for my site: follow ${site.publicUrl}/docs/setup-guide.md. Never write to a device unless I name the point, and keep secrets out of the config.`

/** A horizontal line of the page's frame, with a small square where it meets each side rail. */
const Rule = () => (
  <div aria-hidden="true" className="relative border-t">
    <span className="bg-fd-background absolute -top-[5px] -left-[5px] size-[9px] border" />
    <span className="bg-fd-background absolute -top-[5px] -right-[5px] size-[9px] border" />
  </div>
)

/** A row of the page: a centered heading cell with its lead, a rule, then the content. */
const Section = ({
  id,
  title,
  lead,
  flush = false,
  children
}: {
  /** An anchor to link to the section. */
  readonly id?: string
  readonly title: string
  readonly lead?: React.ReactNode
  /** Content that brings its own cells, edge to edge, instead of padding. */
  readonly flush?: boolean
  readonly children: React.ReactNode
}) => (
  <section className="scroll-mt-14" id={id}>
    <Rule />
    <header className="px-6 py-14 text-center md:px-12 md:py-20">
      <h2 className="mx-auto max-w-3xl text-3xl font-semibold tracking-tight md:text-4xl">{title}</h2>
      {lead === undefined ? null : <p className="text-fd-muted-foreground mx-auto mt-4 max-w-2xl">{lead}</p>}
    </header>
    <Rule />
    <div className={flush ? "" : "px-6 py-10 md:px-12 md:py-14"}>{children}</div>
  </section>
)

const primaryButton = "press bg-fd-primary text-fd-primary-foreground rounded-md px-4 py-2 text-sm font-medium"

const HomePage = () => (
  // Clipped sideways: the rules' corner squares stick out past the side rails, and past the screen's edge when the
  // page is as wide as the screen.
  <div className="home-dots overflow-x-clip">
    <main className="bg-fd-background mx-auto w-full max-w-6xl border-x border-dashed">
      <section className="px-6 py-16 md:px-12 md:py-24">
        <p className="text-fd-muted-foreground mb-3 text-sm font-medium">Open source · MIT</p>
        <h1 className="mb-5 max-w-3xl tracking-tight">
          <span className="block text-4xl font-semibold md:text-5xl">OT Gateway</span>
          <span className="text-fd-muted-foreground mt-2 block text-2xl font-medium md:text-3xl">
            Building and industrial data in. Standard MQTT out.
          </span>
        </h1>
        <p className="text-fd-muted-foreground mb-8 max-w-2xl text-lg">
          Reads your meters and controllers and sends their values as standard MQTT. Nothing is lost when the connection
          drops. Built for AI-native setup and debugging.
        </p>
        <div className="flex flex-wrap items-start gap-3">
          <Link className={`${primaryButton} shrink-0`} href="/docs">
            Get started
          </Link>
          <CopyPrompt prompt={setupPrompt} />
        </div>
        <p className="text-fd-muted-foreground mt-8 max-w-2xl text-sm">
          Modbus TCP · BACnet/IP · MQTT 3.1.1 and 5 · one command from npm or pnpm · runs in Docker, from a Raspberry Pi
          to a server
        </p>
      </section>

      <Rule />
      <section className="px-6 py-12 md:px-12 md:py-16">
        <Flow />
      </section>

      <Section
        id="how-it-works"
        lead="Three steps from the devices on your site to data on your broker. Let your AI agent take them, or take them yourself with npm, pnpm or Docker."
        title="How it works"
      >
        <HowItWorks />
      </Section>

      <Section
        flush
        id="ai-native"
        lead="Tell your AI agent what you need from a site. It sets up the gateway, checks the config and, when a device fails, finds out why. You review and decide."
        title="AI-native setup and debugging"
      >
        <div className="grid gap-10 px-6 py-10 md:grid-cols-[1fr_1.5fr] md:items-center md:px-12 md:py-14">
          <div className="text-sm">
            <p className="text-fd-muted-foreground text-xs font-medium tracking-wide uppercase">You bring</p>
            <ul className="mt-2 list-disc space-y-1.5 pl-4">
              <li>A machine on the site's network</li>
              <li>Your datapoint list, or the device datasheets</li>
              <li>What to read, how often, and where it goes</li>
            </ul>
            <p className="text-fd-muted-foreground mt-4">
              The agent drives the CLI, through its MCP server or in a shell: <code>init</code>, <code>discover</code>,{" "}
              <code>import</code>, <code>check</code>, <code>doctor</code> and <code>up</code>. Every command answers in
              JSON, a failure with a code, a hint and the next command, and <code>check</code> names every mistake with
              its path.
            </p>
            <p className="text-fd-muted-foreground mt-4">
              Copy the prompt from the top of the page into any agent, or give yours the MCP server (Claude Code,
              Cursor, VS Code, Codex, Gemini CLI and others) or the Claude Code plugin:{" "}
              <Link className="text-fd-foreground font-medium underline" href="/docs/agents">
                Set it up with any agent
              </Link>
              . Each follows the same{" "}
              <Link className="text-fd-foreground font-medium underline" href="/docs/setup-guide">
                setup guide
              </Link>
              . Rather do it yourself?{" "}
              <Link className="text-fd-foreground font-medium underline" href="/docs/first-building">
                Your first site
              </Link>{" "}
              walks you through it by hand.
            </p>
          </div>
          <AiSetup />
        </div>
      </Section>

      <Section
        lead="Every gateway has a status page, a health message on MQTT and OpenTelemetry: each device ok or failing with the reason, what broke lately, and the values as they arrive."
        title="Debugging built in"
      >
        <StatusMock />
        <dl className="mt-8 grid gap-6 text-sm md:grid-cols-2 lg:grid-cols-4">
          {debugging.map(([Icon, title, text]) => (
            <div className="flex gap-3" key={title}>
              <Icon aria-hidden="true" className="text-fd-muted-foreground mt-0.5 size-5 shrink-0" />
              <div>
                <dt className="font-medium">{title}</dt>
                <dd className="text-fd-muted-foreground mt-1">{text}</dd>
              </div>
            </div>
          ))}
        </dl>
      </Section>

      <Section
        id="fleet"
        lead="Every gateway already tells the broker how it is doing. So one command, or your AI agent, shows every site from anywhere: no database, no server to run."
        title="Your whole fleet, from the broker"
      >
        <Fleet />
      </Section>

      <Section
        lead="Read a device every few seconds and send only what your software needs: every read, an average per window, or only the changes."
        title="Read often, send what you need"
      >
        <PublishChart />
      </Section>

      <Section
        flush
        lead="The people who run the sites, set them up, build on the data and keep the network safe."
        title="Who it is for"
      >
        <Audiences />
      </Section>

      <Rule />
      <footer className="text-fd-muted-foreground flex flex-wrap gap-6 px-6 py-10 text-sm md:px-12">
        <span>OT Gateway, MIT licensed</span>
        <Link href="/docs">Docs</Link>
        <Link href="/docs/how-it-works">How it works</Link>
        <Link href="/docs/agents">Set it up with any agent</Link>
        <Link href="/docs/supported-devices">Supported devices</Link>
        <Link href="/docs/mqtt-contract">MQTT contract</Link>
        <Link href="/docs/security">Security</Link>
        <Link href="/docs/faq">FAQ</Link>
        <Link href="/docs/operations">Operations</Link>
        <Link href="/docs/fleet">Your fleet</Link>
        <Link href="/docs/troubleshooting">Troubleshooting</Link>
        <Link href="/docs/vision">Vision</Link>
        <a href={site.repository}>GitHub</a>
      </footer>
    </main>
  </div>
)

export default HomePage
