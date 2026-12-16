import type { Metadata } from "next"
import type * as React from "react"
import { Provider } from "@/components/provider.tsx"
import { site } from "@/lib/site.ts"
import "./globals.css"

export const metadata: Metadata = {
  metadataBase: new URL(site.publicUrl),
  title: { default: site.title, template: `%s | ${site.title}` },
  description: site.description,
  // The image is src/app/opengraph-image.png, which Next adds to every page (scripts/social-image.html is its source).
  openGraph: { siteName: site.title, type: "website" },
  twitter: { card: "summary_large_image" }
}

const RootLayout = ({ children }: { readonly children: React.ReactNode }) => (
  <html lang="en" suppressHydrationWarning>
    <body className="flex min-h-dvh flex-col antialiased">
      <Provider>{children}</Provider>
    </body>
  </html>
)

export default RootLayout
