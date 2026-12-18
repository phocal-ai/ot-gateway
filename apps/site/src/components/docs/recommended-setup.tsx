/**
 * The diagram of "Recommended setup" (docs/recommended-setup.md), in the docs' diagram design: the devices in their
 * own network, the gateway's machine with one leg in it, outbound TLS to your broker, and you over SSH. It says the
 * same as the Mermaid block it stands for; keep the two in step.
 */
import { Cpu, Gauge, HardDrive, LayoutDashboard, Radio, SquareTerminal, Thermometer, Workflow } from "lucide-react"
import { Eyebrow, Figure } from "./figure.tsx"

const devices = [
  { icon: Gauge, title: "Energy meter", detail: "Modbus TCP" },
  { icon: Thermometer, title: "Heat pump", detail: "BACnet/IP" }
] as const

const machine = [
  { icon: Cpu, title: "ot-gateway", detail: "Docker Compose, config/ot-gateway.json" },
  { icon: HardDrive, title: "Outbox and history", detail: "on disk, outlive the container" },
  { icon: LayoutDashboard, title: "Status page", detail: "127.0.0.1 only; you over SSH" }
] as const

/** A vertical connection between two rows, with what travels on it. */
const Pipe = ({ label }: { readonly label: string }) => (
  <div className="flex items-center justify-center gap-3 py-1">
    <div className="bg-fd-border relative h-8 w-px">
      <span className="absolute top-1/2 left-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--series-1)]" />
    </div>
    <span className="text-fd-muted-foreground font-mono text-[0.65rem]">{label}</span>
  </div>
)

type Item = { readonly icon: typeof Cpu; readonly title: string; readonly detail: string }

const Items = ({ items, columns }: { readonly items: ReadonlyArray<Item>; readonly columns: string }) => (
  <ul className={`mt-3 grid gap-3 ${columns}`}>
    {items.map(({ icon: Icon, title, detail }) => (
      <li className="flex items-start gap-2" key={title}>
        <Icon aria-hidden="true" className="text-fd-muted-foreground mt-0.5 size-4 shrink-0" />
        <span className="min-w-0 text-sm">
          {title}
          <span className="text-fd-muted-foreground block text-xs">{detail}</span>
        </span>
      </li>
    ))}
  </ul>
)

export const RecommendedSetup = () => (
  <Figure label="The devices in their own network, the gateway's machine with one leg in it, and outbound TLS to your broker">
    <div className="bg-fd-card rounded-xl border p-4">
      <Eyebrow>Device network or VLAN</Eyebrow>
      <Items columns="sm:grid-cols-2" items={devices} />
    </div>
    <Pipe label="read; write only allowed points" />
    <div className="rounded-xl border-2 border-[var(--series-1)] p-4">
      <Eyebrow>The gateway's machine: Linux with Docker</Eyebrow>
      <Items columns="sm:grid-cols-3" items={machine} />
    </div>
    <Pipe label="outbound TLS, nothing inbound" />
    <div className="bg-fd-card rounded-xl border p-4">
      <Eyebrow>Off the site</Eyebrow>
      <Items
        columns="sm:grid-cols-3"
        items={[
          { icon: Radio, title: "Your MQTT broker", detail: "mqtts://, one user per gateway" },
          { icon: Workflow, title: "Your software", detail: "dashboards, reports, alerts" },
          { icon: SquareTerminal, title: "You", detail: "SSH over a VPN, a tunnel to the page" }
        ]}
      />
    </div>
  </Figure>
)
