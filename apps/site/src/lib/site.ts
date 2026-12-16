import { repository } from "@/content/docs.ts"

export const site = {
  title: "OT Gateway",
  description:
    "Your sites' data, in your software: an open-source OT gateway that reads meters and controllers (Modbus TCP, BACnet/IP) and sends standard MQTT, set up and debugged with your AI agent, in Docker on any small computer.",
  /**
   * The address the docs are read at: ot-gateway.com, whose own site (a separate repository) serves them under /docs
   * by rewriting to this project (README.md, "ot-gateway.com"). Canonical links, the sitemap and the prompts that point
   * agents at a page's Markdown use it, also in a local build, since an agent cannot read localhost.
   */
  publicUrl: "https://ot-gateway.com",
  /** The landing page, on ot-gateway.com; this project's own `/` redirects there (vercel.json). */
  home: "https://ot-gateway.com",
  repository
} as const
