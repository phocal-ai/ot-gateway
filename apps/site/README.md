# @ot-gateway/site

The docs site, built with [Fumadocs](https://fumadocs.dev) on Next.js as a static export. It runs no server. Readers find it at https://ot-gateway.com/docs; the landing page at https://ot-gateway.com is another app, in the private repository `phocal-ai/ot-gateway-platform` (below, "ot-gateway.com").

The docs pages are not written here. `scripts/content.ts` generates them into `content/docs/` (git-ignored) from the repository's `docs/*.md`, `CHANGELOG.md` and the setup guide. The docs index is `docs/getting-started.md`. It also rewrites links: a link to another docs page goes to its site URL, and a link to any other repository file goes to GitHub. To change a page, edit the Markdown in `docs/`; `src/content/docs.ts` lists the pages, their order and descriptions, and a new page needs an entry there. `test/docs.test.ts` fails when a listed file or a section it names is missing, or a relative link is left unrewritten.

A ` ```mermaid ` block in that Markdown is a diagram, which GitHub draws. When its first line is the Mermaid comment `%% site: <name>`, the site draws the React component of that name instead (`src/components/docs/diagrams.tsx`, in the home page's design), and `test/docs.test.ts` fails for a name without one. Keep the block and its component saying the same.

```bash
pnpm --filter @ot-gateway/site dev     # http://localhost:3001, regenerates the docs on start
pnpm --filter @ot-gateway/site build   # writes out/
python3 -m http.server 3001 -d apps/site/out   # preview the export (add .html to docs URLs; Vercel serves clean URLs)
```

Each docs page also exists as Markdown. The build writes it to `/llms.mdx/docs/<page>/content.md`, and `vercel.json` serves it at the page's URL plus `.md`. `/llms.txt` indexes the pages and `/llms-full.txt` holds all of them in one file. Search uses a static index that the browser downloads from `/docs/search.json` (`/api/search`, its old address, still serves it).

Every docs page opens with "Explore with an AI agent": prompts to copy into any agent that can read a web page (a TL;DR and one about the reader's own site), each pointing at the page's `.md` twin on the production address (also in a local build, since an agent cannot read localhost), so a reader gets the page explained and keeps asking in their own chat. The prompts are in `src/content/explore.ts`, the block in `src/components/docs/explore-prompt.tsx`.

## Icon, social image and sitemap

Next's file conventions serve them from `src/app`:

- `icon.svg` is the favicon. It swaps its colors in a dark browser.
- `apple-icon.png` and `opengraph-image.png` are rendered from `scripts/social-image.html`. After changing it, render both again with any headless browser at these sizes:

  ```bash
  npx playwright screenshot --viewport-size=1200,630 apps/site/scripts/social-image.html apps/site/src/app/opengraph-image.png
  npx playwright screenshot --viewport-size=180,180 "file://$PWD/apps/site/scripts/social-image.html?icon" apps/site/src/app/apple-icon.png
  ```

- `docs/sitemap.ts` writes `/docs/sitemap.xml` from the pages of `src/content/docs.ts`, and `robots.ts` writes this project's own `/robots.txt`, which names it. Both use the public address, ot-gateway.com, whose own robots.txt names this sitemap too.

## ot-gateway.com

The docs live here, next to the code they describe, and ship with each release. The landing page at https://ot-gateway.com, and later the paid platform, live in the private `phocal-ai/ot-gateway-platform`. At that address Cloudflare serves these pages from a Worker of their own ("Cloudflare" below), and Vercel, the way back, by rewriting (proxying) to this project: `/docs/**`, `/docs.md`, `/docs.txt` (the docs index's payload for a client-side navigation), `/llms.txt`, `/llms-full.txt`, `/llms.mdx/**`, `/mqtt-contract/**` and `/docs-assets/**`. Three things here make that work:

- On Vercel, `next.config.ts` sets `assetPrefix` to `/docs-assets`, so the pages load their scripts and styles from `/docs-assets/_next/...` rather than from `/_next`, which at ot-gateway.com is the landing page's. `vercel.json` maps `/docs-assets/_next` back to `/_next`.
- `src/components/provider.tsx` renders Fumadocs' links to anything but the docs (the title's `/`, say) as plain links. Next's client-side navigation would ask this app for the landing page, which it does not have.
- `src/lib/site.ts` names ot-gateway.com as the public address: canonical links, the sitemap and the prompts for agents use it.

The favicon, the Apple icon and the social image stay at the root (`/icon.svg`, `/apple-icon.png`, `/opengraph-image.png`), so at ot-gateway.com the landing page serves them: it keeps the same files, rendered from `scripts/social-image.html`. This project's own `/` redirects to https://ot-gateway.com (`vercel.json`). Every other URL at https://ot-gateway.vercel.app keeps working, including the MQTT contract's JSON Schemas, whose `$id`s name that address.

## Vercel

The site is the Vercel project `ot-gateway` (team `wimluks-projects`), at https://ot-gateway.vercel.app. The docs at https://ot-gateway.com/docs come from Cloudflare (below). Vercel's GitHub integration builds it:

- a push to `main` (a release) deploys production, so https://ot-gateway.vercel.app matches the latest release;
- a push to `dev` deploys a preview when the site, the lockfile or the Markdown it renders (`docs/`, `CHANGELOG.md`, the setup guide) changed: the docs of the next release;
- a push to a `site/...` branch deploys a preview when the site's code or build setup changed (`apps/site`, the root's `package.json`, workspace, `tsconfig.base.json` and `.nvmrc`);
- a push to any other branch deploys nothing.

The plan allows 100 deployments a day, and most pull requests change only the gateway and its docs. `git.deploymentEnabled` in `vercel.json` turns deployments off for every branch but `main`, `dev` and `site/**`, so their pushes create no deployment at all. On the branches left, `scripts/ignore-build.sh` is the Ignored Build Step (`ignoreCommand`): it compares with the commit Vercel last deployed for the branch and skips the build when nothing the site reads changed (a skipped deployment may still count toward the daily limit, but costs no build time). `scripts/test-ignore-build.sh` tests it in CI. Change its lists when the site starts reading another file.

A pull request gets no Vercel preview unless its branch is named `site/...`; CI builds the site on every pull request instead (`Build the docs site` in `ci.yml`), so a page that no longer builds fails there. For a one-off preview of another branch, run `vercel deploy` from `apps/site` or redeploy it from the Vercel dashboard.

Project settings: root directory `apps/site` and Node.js 24.x. The rest lives in this directory, so it is reviewed with the code:

- `vercel.json` sets the Next.js framework, the branches that deploy and the Ignored Build Step, redirects `/` to ot-gateway.com, maps `/docs-assets/_next` to `/_next` and serves the `.md` twins.
- `package.json` pins `engines.node` to `24.x`, the version in `.nvmrc`. Vercel otherwise resolves the root's open range (`>=24`) to whatever Node version is newest, which it may not support.

Links to GitHub point at the commit being built (`VERCEL_GIT_COMMIT_SHA`), or at `dev` in a local build.

## Cloudflare

Since 29 December 2026 Cloudflare serves the website and the docs at ot-gateway.com. Vercel still builds https://ot-gateway.vercel.app, which the MQTT contract's `$id` addresses name and which is the way back. `pnpm --filter @ot-gateway/site build:cloudflare` builds the same export and `scripts/cloudflare.ts` lays it out in `dist/`, so that every address of the docs at ot-gateway.com is a file (`/api/search`, the old address of the search index, ended with the move): the pages' scripts and styles in `docs-assets/_next`, the `.md` twins beside their pages, and the redirects of `vercel.json` in `_redirects`. `wrangler.jsonc` serves those files as the Worker `ot-gateway-docs`, which has no code of its own, and Cloudflare does not count requests for files.

`.github/workflows/docs-site.yml` deploys it with each release (a push to `main`), to the docs' routes at ot-gateway.com, once the repository variable `CLOUDFLARE_DOCS` is `on` and the secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set. The DNS entry of ot-gateway.com at Cloudflare is "Proxied"; set to "DNS only", the routes do nothing and Vercel serves the docs again. **Until the workflow is on, a release does not change the docs at ot-gateway.com by itself.** Deploy them by hand from the release's tag, signed in to Cloudflare: `VERCEL_GIT_COMMIT_SHA=$(git rev-parse HEAD) pnpm --filter @ot-gateway/site build:cloudflare` (the commit is for the links to GitHub), then `pnpm dlx wrangler@4.176.0 deploy` in `apps/site`, first with `--dry-run`. To look at the result on this machine, run `pnpm dlx wrangler@4.176.0 dev` in `apps/site` after the build.
