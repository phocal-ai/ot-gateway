/**
 * R8.1: public text names no controller or router brand, employer or customer. The terms are kept as SHA-256
 * hashes in `public-terms.json`, so the list does not name them either. Add one with
 * `pnpm rules hash "<term>"`. A term is one word or two (`two words`), matched as whole words in any case.
 * Device profiles (`profiles/`) name the meter model they describe, so they are not checked for terms.
 *
 * R8.2: no personal home folder or personal email outside test fixtures. Tests may use made-up ones to test
 * redaction.
 */
import { createHash } from "node:crypto"
import { Schema } from "effect"
import { isExcluded, isTestPath, lines, type Repo, type Violation } from "../Repo.ts"

export const termsFile = "tools/rules/public-terms.json"

const binary = /\.(png|jpe?g|gif|webp|ico|svg|woff2?|ttf|otf|webm|mp4|pdf|zip|gz|tgz|sqlite|db|bin|ede)$/i

export const normalizeTerm = (term: string): string =>
  term
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0)
    .join(" ")

export const hashTerm = (term: string): string => createHash("sha256").update(normalizeTerm(term)).digest("hex")

/** Home folders that name nobody. */
const anonymousHomes = new Set([
  "example",
  "you",
  "user",
  "username",
  "me",
  "name",
  "runner",
  "node",
  "root",
  "pi",
  "ot-routine"
])

/** Email domains that reach nobody (RFC 2606) or are ours to name. */
const anonymousEmail = (domain: string): boolean =>
  /(^|\.)(example|test|invalid|localhost)$/.test(domain) ||
  /(^|\.)example[a-z0-9-]*\./.test(domain) ||
  /^example\.(com|org|net)$/.test(domain) ||
  domain === "users.noreply.github.com"

/** Addresses that are not a person's: commit trailers and the SSH form of a git remote. */
const anonymousAddress = new Set(["noreply@anthropic.com", "git@github.com"])

const decodeTerms = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ sha256: Schema.Array(Schema.String) }))
)

export const publicSurface = (repo: Repo): ReadonlyArray<Violation> => {
  const termsText = repo.read(termsFile)
  const hashes = new Set(termsText === undefined ? [] : decodeTerms(termsText).sha256)
  const violations: Array<Violation> = []
  for (const file of repo.files) {
    if (isExcluded(file) || binary.test(file) || file === termsFile) continue
    const text = repo.read(file)
    if (text === undefined) continue
    const checkTerms = hashes.size > 0 && !file.startsWith("profiles/")
    const fixture = isTestPath(file)
    for (const [line, content] of lines(text)) {
      if (checkTerms) {
        const words = normalizeTerm(content).split(" ")
        for (let i = 0; i < words.length; i++) {
          const one = words[i] ?? ""
          const two = `${one} ${words[i + 1] ?? ""}`
          if (hashes.has(hashTerm(one)) || (i + 1 < words.length && hashes.has(hashTerm(two)))) {
            violations.push({
              rule: "R8.1",
              file,
              line,
              message: "names a brand, employer or customer listed in tools/rules/public-terms.json"
            })
            break
          }
        }
      }
      if (fixture) continue
      // An absolute path, not a route in a URL (`site.example/home/x`) or a relative import (`./home/x.tsx`).
      for (const match of content.matchAll(/(?<![\w.-])(?:\/Users|\/home)\/([A-Za-z0-9._-]+)/g)) {
        const name = match[1] ?? ""
        // `/home/<folder>` in a URL path of the site (a route, not a person) is fine.
        if (anonymousHomes.has(name.toLowerCase()) || /\.(tsx?|mdx?)$/.test(name) || /^\$|^<|^\{/.test(name)) continue
        violations.push({
          rule: "R8.2",
          file,
          line,
          message: `a personal home folder (${match[0]}): use /Users/example or /home/example`
        })
      }
      // Not the user part of a URL (`mqtt://user:pass@host`), which names a login, not a person.
      for (const match of content.matchAll(/(?<![\w.%+:/-])[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g)) {
        const domain = (match[1] ?? "").toLowerCase()
        if (anonymousEmail(domain) || anonymousAddress.has(match[0].toLowerCase()) || !/\.[a-z]{2,}$/.test(domain))
          continue
        violations.push({
          rule: "R8.2",
          file,
          line,
          message: `an email address (${match[0]}): use one at example.com`
        })
      }
    }
  }
  return violations
}
