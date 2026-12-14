/**
 * A temporary file's name beside `target`, for a write that is renamed over it: random, and opened with `wx`
 * (created, never followed or reused). A fixed name could be a link planted in a folder another process may write
 * (Compose mounts config/ into the gateway's container), and the CLI on the host would write through it as the
 * person running it.
 */
import { randomBytes } from "node:crypto"

export const temporaryBeside = (target: string) => `${target}.${randomBytes(6).toString("hex")}.tmp`
