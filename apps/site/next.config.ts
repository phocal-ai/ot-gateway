/**
 * The docs site is a static export: `pnpm --filter @ot-gateway/site build` writes apps/site/out, which Vercel serves
 * (vercel.json adds the `.md` URLs).
 *
 * ot-gateway.com serves these pages under its own address by rewriting /docs/** to this project, next to its own Next
 * app. So on Vercel the pages load their scripts and styles from /docs-assets/_next, which that site rewrites here
 * too and vercel.json maps back to /_next, rather than from /_next, which is that site's own. On Cloudflare the files
 * are really there (scripts/cloudflare.ts).
 */
import { createMDX } from "fumadocs-mdx/next"
import type { NextConfig } from "next"

const config: NextConfig = {
  output: "export",
  ...(process.env["VERCEL"] === "1" || process.env["CLOUDFLARE"] === "1" ? { assetPrefix: "/docs-assets" } : {}),
  // Types are checked by the repo's `pnpm typecheck` (TypeScript 7).
  typescript: { ignoreBuildErrors: true },
  images: { unoptimized: true },
  poweredByHeader: false,
  experimental: {
    // Next's own TypeScript step needs the TypeScript CLI under TypeScript 7.
    useTypeScriptCli: true
  }
}

export default createMDX()(config)
