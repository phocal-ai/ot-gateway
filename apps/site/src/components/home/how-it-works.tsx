"use client"
/**
 * How to get from nothing to values on the broker, three ways: with an AI agent (the setup guide over MCP, or
 * from the web), with the CLI from npm or pnpm, and with Docker alone. Each path is a tab of three steps with a
 * small picture of what you type and see. Every command is one the README and docs/operations.md give; the names
 * and values match the rest of the home page (site-1, heat-pump, the 15-minute aggregate).
 */
import { ArrowRight, Check, Copy } from "lucide-react"
import Link from "next/link"
import type * as React from "react"
import { useId, useState } from "react"
import { CopyLabel, useCopy } from "@/components/home/copy-command.tsx"
import { tabAfterKey } from "@/lib/tabs.ts"

/** A line of a terminal: a shell command, a line typed into an agent, what it prints, or a comment. */
type Line = readonly ["$" | ">" | "out" | "#", string]

/** A copy button for one command, shown on hover and on keyboard focus (always on touch screens). */
const CopyLine = ({ text }: { readonly text: string }) => {
  const { copied, copy } = useCopy(text)
  return (
    <button
      aria-label={copied ? "Copied" : "Copy command"}
      className="press text-fd-muted-foreground hover:text-fd-foreground hover:bg-fd-accent -my-1.5 ml-1 inline-flex shrink-0 items-center rounded p-2 opacity-100 group-hover:opacity-100 focus-visible:opacity-100 md:opacity-0"
      onClick={copy}
      title="Copy"
      type="button"
    >
      {copied ? (
        <Check aria-hidden="true" className="size-4 text-[var(--status-good)]" />
      ) : (
        <Copy aria-hidden="true" className="size-4" />
      )}
    </button>
  )
}

/** Commands with their prompt and a copy button, and what they print, muted. */
const Terminal = ({ lines }: { readonly lines: ReadonlyArray<Line> }) => (
  <div className="w-full font-mono text-xs leading-relaxed">
    {lines.map(([kind, text]) =>
      kind === "$" || kind === ">" ? (
        <div className="group flex items-start justify-between gap-2" key={text}>
          <code className="min-w-0 py-0.5 [overflow-wrap:anywhere]">
            <span className="text-[var(--series-1)] select-none">{kind} </span>
            {text}
          </code>
          <CopyLine text={text} />
        </div>
      ) : (
        <p
          className={`text-fd-muted-foreground [overflow-wrap:anywhere] ${kind === "#" ? "mt-2 first:mt-0" : ""}`}
          key={text}
        >
          {kind === "#" ? `# ${text}` : text}
        </p>
      )
    )}
  </div>
)

/** The last step of every path: a subscription to the site, and what arrives for one datapoint (payloads shortened). */
const subscribeCommand = "mosquitto_sub -h broker.example.com -t 'v1/site-1/#' -v"
const arrivals = [
  ["v1/site-1/building-a/heat-pump/flow-temp/$meta", '{"name":"Heat pump flow temperature","unit":"unit:DEG_C",…}'],
  ["v1/site-1/building-a/heat-pump/flow-temp", '{"value":35.38,"min":34.9,"max":35.8,"avg":35.38,…}']
] as const

const Arrivals = ({ start }: { readonly start: ReadonlyArray<Line> }) => (
  <div className="w-full">
    <Terminal lines={[...start, ["$", subscribeCommand]]} />
    <p className="mt-1 font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">
      {arrivals.map(([topic, payload]) => (
        <span className="mt-1.5 block" key={topic}>
          <span className="text-[var(--series-1)]">{topic}</span>{" "}
          <span className="text-fd-muted-foreground">{payload}</span>
        </span>
      ))}
    </p>
  </div>
)

/** What a request to the agent looks like: the devices and the broker in plain words (the README's and docs/getting-started.md's example). */
const agentPrompt = `Set up OT Gateway for my site with the ot-gateway MCP server: follow its setup guide.
My devices: BACnet/IP on this network. Broker: mqtts://broker.example:8883, user gateway.`

const AgentPrompt = () => {
  const { copied, copy } = useCopy(agentPrompt)
  return (
    <div className="w-full text-xs">
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 font-mono leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
          <span className="text-[var(--series-1)] select-none">&gt; </span>
          {agentPrompt}
        </p>
        <button
          className="press text-fd-muted-foreground hover:text-fd-foreground hover:bg-fd-accent inline-flex shrink-0 items-center gap-1.5 rounded border px-2 py-1 font-medium"
          onClick={copy}
          type="button"
        >
          <CopyLabel copied={copied} idle="Copy" />
        </button>
      </div>
      <p className="text-fd-muted-foreground mt-2">
        Attach your points list, an EDE file or the datasheets if you have them.
      </p>
    </div>
  )
}

/** The wrapper that runs the CLI from the image on a machine without Node.js (docs/operations.md, Install). */
const wrapperInstall =
  "mkdir -p ~/.local/bin && curl -fsSL --retry 4 --retry-all-errors --retry-delay 2 https://raw.githubusercontent.com/phocal-ai/ot-gateway/main/packaging/ot-gateway -o ~/.local/bin/ot-gateway && chmod +x ~/.local/bin/ot-gateway && . ~/.profile"

/** What `init` writes into the folder (apps/gateway/src/Init.ts): the config in config/; compose.yaml only on Linux. */
const initWrote: ReadonlyArray<Line> = [
  ["out", "wrote site-1/config/ot-gateway.json"],
  ["out", "wrote site-1/compose.yaml"],
  ["out", "wrote site-1/config/ot-gateway.env"]
]

/** Into the folder: the devices, then the broker password when the broker needs a login. */
const addDevices: ReadonlyArray<Line> = [
  ["$", "cd site-1 && ot-gateway discover"],
  ["$", "ot-gateway secret set broker-password"]
]

type Step = {
  readonly title: string
  /** One or more paragraphs. */
  readonly text: ReadonlyArray<React.ReactNode>
  readonly picture: React.ReactNode
}

type Path = {
  readonly label: string
  /** What the path needs, under the tabs. */
  readonly needs: string
  readonly steps: readonly [Step, Step, Step]
  /** Where this path is written out in full. */
  readonly more: readonly [string, string]
}

const paths: ReadonlyArray<Path> = [
  {
    label: "With AI",
    needs: "Any coding agent that can run commands: Claude Code, Cursor, VS Code, Codex, Gemini CLI and others.",
    steps: [
      {
        title: "Give your agent the tools",
        text: [
          "The ot-gateway command carries an MCP server with every command as a tool, and the setup guide: the steps from nothing to values on your broker. Add the server to your agent, or install the Claude Code plugin."
        ],
        picture: (
          <Terminal
            lines={[
              ["#", "Claude Code"],
              [">", "/plugin marketplace add phocal-ai/ot-gateway"],
              [">", "/plugin install ot-gateway@ot-gateway"],
              ["#", "Codex"],
              ["$", "codex mcp add ot-gateway -- npx -y ot-gateway mcp"],
              ["#", "any other agent: the server is npx -y ot-gateway mcp"]
            ]}
          />
        )
      },
      {
        title: "Tell it what you have",
        text: [
          "Your devices and your broker, in your own words. The guide asks for the rest in one round.",
          "No MCP? An agent that can read the web follows the same guide from its address: copy the prompt at the top of the page."
        ],
        picture: <AgentPrompt />
      },
      {
        title: "Review, then let values flow",
        text: [
          "It writes the gateway's folder with init, turns discovery, your points list or the datasheets into the config, checks it and runs the gateway until every point has a value. You review and decide when it starts for good.",
          "It never makes a point writable unless you ask, and keeps the broker password out of the config and out of the chat."
        ],
        picture: <Arrivals start={[]} />
      }
    ],
    more: ["Set it up with any agent", "/docs/agents"]
  },
  {
    label: "npm or pnpm",
    needs:
      "Node.js 22.18 or newer, on a machine on the site's network or a laptop plugged in on site. On Linux, Docker Compose keeps it running.",
    steps: [
      {
        title: "Install the command",
        text: [
          "One package with the whole gateway inside: no checkout, git or Docker. Or run it without installing, with npx ot-gateway or pnpm dlx ot-gateway."
        ],
        picture: (
          <Terminal
            lines={[
              ["$", "npm i -g ot-gateway"],
              ["#", "or"],
              ["$", "pnpm add -g ot-gateway"]
            ]}
          />
        )
      },
      {
        title: "Create the folder and add devices",
        text: [
          "init asks for the broker and the site and writes the gateway's folder (compose.yaml on Linux only). discover finds BACnet devices or scans for Modbus, and saves the points you pick; import takes a points list instead. secret set keeps the broker password out of the config.",
          "Every site, building, device and point gets a short name. Together the names make the MQTT topic, so you always know where a value comes from."
        ],
        picture: <Terminal lines={[["$", "ot-gateway init site-1"], ...initWrote, ...addDevices]} />
      },
      {
        title: "Start it and subscribe",
        text: [
          "On Linux, up runs it with Docker Compose; on macOS, start runs it in the background. Both return once every point has a value, or say why not.",
          "The status page on port 8080 shows every device, its latest values and why one is failing."
        ],
        picture: <Arrivals start={[["$", "ot-gateway up"]]} />
      }
    ],
    more: ["The CLI from npm", "/docs/operations#the-cli-from-npm"]
  },
  {
    label: "Docker",
    needs: "Any Linux machine with Docker: a server, an industrial PC or a Raspberry Pi on the 64-bit OS. No Node.js.",
    steps: [
      {
        title: "Install the command",
        text: [
          "One line installs the ot-gateway command without sudo: it runs the same CLI from the gateway's image. Try it first with the demo: a simulated meter, heat pump and PV inverter, a test broker and the status page on localhost:8080, no devices needed."
        ],
        picture: (
          <Terminal
            lines={[
              ["$", wrapperInstall],
              ["#", "try it first, then Ctrl-C"],
              ["$", "ot-gateway demo"]
            ]}
          />
        )
      },
      {
        title: "Create the folder and add devices",
        text: [
          "init asks a few questions and writes compose.yaml and, in config/, the config and ot-gateway.env. discover finds BACnet devices or scans for Modbus, and saves the points you pick; import takes a points list instead.",
          "When the broker needs a login, secret set puts its password into ot-gateway.env, never into the config."
        ],
        picture: <Terminal lines={[["$", "ot-gateway init site-1"], ...initWrote, ...addDevices]} />
      },
      {
        title: "Start it and subscribe",
        text: [
          "compose.yaml pins a release, uses the host's network so BACnet discovery hears the building, and restarts the gateway after a crash and at boot.",
          "ot-gateway upgrade moves it to a newer release, and back again when values stop."
        ],
        picture: <Arrivals start={[["$", "docker compose up -d"]]} />
      }
    ],
    more: ["Docker Compose", "/docs/operations#docker-compose-recommended"]
  }
]

const Steps = ({ steps }: { readonly steps: ReadonlyArray<Step> }) => (
  <ol>
    {steps.map((step, index) => (
      <li className="grid grid-cols-[2rem_1fr] gap-x-4 md:grid-cols-[2rem_1fr_1fr] md:gap-x-10" key={step.title}>
        <div className="flex flex-col items-center">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full border-2 border-[var(--series-1)] text-sm font-semibold">
            {index + 1}
          </span>
          {index < steps.length - 1 ? <span aria-hidden="true" className="bg-fd-border w-px flex-1" /> : null}
        </div>
        <div className="min-w-0 pt-1 pb-8">
          <h3 className="mb-1 font-semibold">{step.title}</h3>
          {step.text.map((paragraph, at) => (
            <p className="text-fd-muted-foreground mt-2 text-sm first-of-type:mt-0" key={at}>
              {paragraph}
            </p>
          ))}
        </div>
        <div className="col-start-2 min-w-0 pb-8 md:col-start-3">
          <div className="bg-fd-card flex min-h-24 items-center rounded-xl border p-4">{step.picture}</div>
        </div>
      </li>
    ))}
  </ol>
)

export const HowItWorks = () => {
  const id = useId()
  const [selected, setSelected] = useState(0)

  /** The arrow keys, Home and End move between the tabs, as in the WAI-ARIA tabs pattern. */
  const onKeyDown = (event: React.KeyboardEvent) => {
    const next = tabAfterKey(event.key, selected, paths.length)
    if (next === undefined) return
    event.preventDefault()
    setSelected(next)
    document.getElementById(`${id}-tab-${next}`)?.focus()
  }

  return (
    <div className="viz">
      <div
        aria-label="Ways to set it up"
        className="bg-fd-muted mx-auto mb-4 grid w-full max-w-xl grid-cols-3 gap-1 rounded-lg border p-1"
        role="tablist"
      >
        {paths.map((path, index) => (
          <button
            aria-controls={`${id}-panel`}
            aria-selected={index === selected}
            className={`press rounded-md px-2 py-2 text-xs font-medium sm:text-sm ${
              index === selected
                ? "bg-fd-background text-fd-foreground shadow-sm"
                : "text-fd-muted-foreground hover:text-fd-foreground"
            }`}
            id={`${id}-tab-${index}`}
            key={path.label}
            onClick={() => setSelected(index)}
            onKeyDown={onKeyDown}
            role="tab"
            tabIndex={index === selected ? 0 : -1}
            type="button"
          >
            {path.label}
          </button>
        ))}
      </div>
      {/*
       * Every path is laid out in the same cell and only the selected one is shown, so the panel is as tall as the
       * longest path whichever tab is open, and switching tabs never moves the rest of the page.
       */}
      <div aria-labelledby={`${id}-tab-${selected}`} className="grid" id={`${id}-panel`} role="tabpanel">
        {paths.map((path, index) => (
          <div
            className={`col-start-1 row-start-1 ${index === selected ? "" : "invisible"}`}
            inert={index !== selected}
            key={path.label}
          >
            <p className="text-fd-muted-foreground mx-auto mb-10 max-w-xl text-center text-sm">{path.needs}</p>
            <Steps steps={path.steps} />
            <div className="grid grid-cols-[2rem_1fr] gap-x-4 md:gap-x-10">
              <Link
                className="text-fd-foreground group col-start-2 inline-flex items-center gap-1 text-sm font-medium"
                href={path.more[1]}
              >
                {path.more[0]}
                <ArrowRight aria-hidden="true" className="size-4 transition-transform group-hover:translate-x-0.5" />
              </Link>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
