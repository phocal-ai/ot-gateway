/**
 * packaging/ot-gateway, the CLI wrapper for machines with Docker and no Node, run with `sh` against a fake `docker`
 * (and `sleep`) first on PATH. The fake logs every call and simulates a missing image, a flaky or unreachable
 * registry and a container already running under the wrapper's name.
 */
import { describe, expect, it } from "@effect/vitest"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach } from "vitest"
import { withComposeName } from "../src/Folder.ts"

const wrapper = fileURLToPath(new URL("../../../packaging/ot-gateway", import.meta.url))
const image = "ghcr.io/phocal-ai/ot-gateway:v9.9.9"

// FAKE_IMAGE_PRESENT=1: the image is local. FAKE_PULL_FAILURES=n: the first n pulls fail (always when "always"),
// ending their stderr with FAKE_PULL_ERROR.
// FAKE_RUNNING=<name>: a running container of that name. FAKE_RUNNING_IMAGE: the image the gateway container runs. FAKE_DOCKER_ERROR: Docker cannot be reached, with that error.
const fakeDocker = [
  "#!/bin/sh",
  'echo "docker $*" >> "$FAKE_DIR/log"',
  'case "$1" in',
  "  image)",
  '    [ -z "${FAKE_DOCKER_ERROR:-}" ] || { echo "$FAKE_DOCKER_ERROR" >&2; exit 1; }',
  '    [ "${FAKE_IMAGE_PRESENT:-}" = 1 ] || { echo "Error response from daemon: No such image: $3" >&2; exit 1; }',
  "    ;;",
  "  pull)",
  '    count=$(cat "$FAKE_DIR/pulls" 2>/dev/null || echo 0)',
  "    count=$((count + 1))",
  '    echo "$count" > "$FAKE_DIR/pulls"',
  '    echo "layer progress on stdout"',
  '    echo "layer progress on stderr" >&2',
  '    case "${FAKE_PULL_FAILURES:-0}" in',
  '      always) echo "${FAKE_PULL_ERROR:-net/http: timeout awaiting response headers}" >&2; echo >&2; exit 1 ;;',
  '      *) [ "$count" -gt "${FAKE_PULL_FAILURES:-0}" ] || { echo "${FAKE_PULL_ERROR:-net/http: timeout awaiting response headers}" >&2; echo >&2; exit 1; } ;;',
  "    esac",
  "    ;;",
  "  inspect)",
  '    [ -z "${FAKE_OTHER_ONLY:-}" ] || case "$*" in *" ot-gateway") ;; *) exit 1 ;; esac',
  '    case "$*" in *Config.Image*) [ -n "${FAKE_RUNNING_IMAGE:-}" ] && { echo "$FAKE_RUNNING_IMAGE"; exit 0; } ;; esac',
  "    for last; do :; done",
  '    if [ -n "${FAKE_RUNNING:-}" ] && [ "$last" = "$FAKE_RUNNING" ]; then echo true; else exit 1; fi',
  "    ;;",
  '  run) echo "TZ=${TZ:-}" >> "$FAKE_DIR/env"; echo "cli output" ;;',
  "  *) exit 0 ;;",
  "esac",
  ""
].join("\n")
const linux = "#!/bin/sh\necho Linux\n"
const fakeSleep = ["#!/bin/sh", 'echo "sleep $*" >> "$FAKE_DIR/log"', ""].join("\n")

const directories: Array<string> = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const runWrapper = (
  args: ReadonlyArray<string>,
  env: Record<string, string>,
  executables: Readonly<Record<string, string>> = {}
) => {
  const directory = mkdtempSync(join(tmpdir(), "ot-gateway-wrapper-"))
  directories.push(directory)
  const files: ReadonlyArray<readonly [string, string]> = [
    ["docker", fakeDocker],
    ["sleep", fakeSleep],
    ...Object.entries(executables)
  ]
  for (const [name, body] of files) {
    mkdirSync(dirname(join(directory, name)), { recursive: true })
    writeFileSync(join(directory, name), body)
    chmodSync(join(directory, name), 0o755)
  }
  if (env["DOCKER_HOST"] === "fake") writeFileSync(join(directory, "docker.sock"), "")
  const result = spawnSync("sh", [wrapper, ...args], {
    cwd: directory,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: `${directory}:${process.env["PATH"] ?? ""}`,
      HOME: directory,
      OT_GATEWAY_TAG: "v9.9.9",
      FAKE_DIR: directory,
      ...env,
      // A file stands in for Docker's socket.
      ...(env["DOCKER_HOST"] === "fake" ? { DOCKER_HOST: `unix://${join(directory, "docker.sock")}` } : {})
    }
  })
  const log = readFileSync(join(directory, "log"), "utf8").trim().split("\n")
  const envFile = join(directory, "env")
  const passed = existsSync(envFile) ? readFileSync(envFile, "utf8").trim() : undefined
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, log, env: passed }
}

const runCall = (log: ReadonlyArray<string>) => log.find((line) => line.startsWith("docker run "))

describe("packaging/ot-gateway", () => {
  it("gives up, down, restart and upgrade this machine's docker, Compose and socket, and the folder at its own path", () => {
    const compose = ".docker/cli-plugins/docker-compose"
    for (const command of ["up", "down", "restart", "upgrade"]) {
      const result = runWrapper(
        [command],
        { FAKE_IMAGE_PRESENT: "1", DOCKER_HOST: "fake" },
        { [compose]: "#!/bin/sh\n", uname: linux }
      )
      expect(result.status).toBe(0)
      const call = runCall(result.log) ?? ""
      const folder = /-v (\S+):\1 -w \1 /.exec(call)?.[1]
      expect(folder).toBeDefined()
      expect(call).toContain(`/docker:/usr/local/bin/docker:ro -v `)
      expect(call).toContain(`/${compose}:/usr/local/lib/docker/cli-plugins/docker-compose:ro -v `)
      expect(call).toContain(`/docker.sock:/var/run/docker.sock --group-add `)
      expect(call).toContain(" -e OT_GATEWAY_TAG ")
      expect(call).not.toContain("/work")
      expect(call).toMatch(new RegExp(`${image} ${command}$`))
    }
  })

  it("refuses up for a folder it cannot mount", () => {
    const result = runWrapper(
      ["up", "/srv/site-1"],
      { FAKE_IMAGE_PRESENT: "1", DOCKER_HOST: "fake" },
      {
        ".docker/cli-plugins/docker-compose": "#!/bin/sh\n",
        uname: linux
      }
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("cd to the gateway's folder")
  })

  it("refuses up on Docker Desktop", () => {
    const desktop = runWrapper(["up"], { FAKE_IMAGE_PRESENT: "1" }, { uname: "#!/bin/sh\necho Darwin\n" })
    expect(desktop.status).toBe(1)
    expect(desktop.stderr).toContain("Docker Desktop cannot reach devices on the LAN")
  })

  it("runs a present image without pulling and without a name", () => {
    const result = runWrapper(["--version"], { FAKE_IMAGE_PRESENT: "1" })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("cli output\n")
    expect(result.stderr).toBe("")
    expect(result.log.some((line) => line.startsWith("docker pull"))).toBe(false)
    expect(runCall(result.log)).toMatch(new RegExp(`-w /work ${image} --version$`))
    expect(runCall(result.log)).not.toContain("--name")
  })

  it("runs the release the gateway runs, with the digest upgrade pinned", () => {
    const pinned = `ghcr.io/phocal-ai/ot-gateway:v9.9.8@sha256:${"ab".repeat(32)}`
    const result = runWrapper(["--version"], {
      FAKE_IMAGE_PRESENT: "1",
      OT_GATEWAY_TAG: "",
      FAKE_RUNNING_IMAGE: pinned
    })
    expect(result.status).toBe(0)
    expect(runCall(result.log)).toMatch(new RegExp(`-w /work ${pinned.replace(/[.]/g, "\\.")} --version$`))
  })

  it("passes the SSH session and the user into the container, by name only", () => {
    const result = runWrapper(["init"], {
      FAKE_IMAGE_PRESENT: "1",
      SSH_CONNECTION: "192.168.1.20 53412 192.168.1.50 22",
      USER: "pi"
    })
    expect(result.status).toBe(0)
    expect(runCall(result.log)).toContain(" -e SSH_CONNECTION -e USER ")
    expect(runCall(result.log)).not.toContain("192.168.1.50")
  })

  it("passes the time zone into the container by name, an explicit TZ winning", () => {
    const result = runWrapper(["status"], { FAKE_IMAGE_PRESENT: "1", TZ: "America/St_Johns" })
    expect(result.status).toBe(0)
    expect(runCall(result.log)).toContain(" -e TZ ")
    expect(result.env).toBe("TZ=America/St_Johns")
  })

  it("resolves the config's relative paths in the current folder, not in the image's data volume", () => {
    const result = runWrapper(["run"], { FAKE_IMAGE_PRESENT: "1" })
    expect(result.status).toBe(0)
    expect(runCall(result.log)).toContain(" -e OT_GATEWAY_DATA_DIR= -v ")
  })

  it("says what to do when Docker refuses this user or is not running, and pulls nothing", () => {
    const refused = runWrapper(["status"], {
      FAKE_DOCKER_ERROR: "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock",
      USER: "pi"
    })
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain("ot-gateway: Docker refused access to pi")
    expect(refused.stderr).toContain('sudo usermod -aG docker "$USER", then log out and in again')
    expect(refused.log.some((line) => line.startsWith("docker pull"))).toBe(false)
    const stopped = runWrapper(["status"], {
      FAKE_DOCKER_ERROR:
        "failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running"
    })
    expect(stopped.status).toBe(1)
    expect(stopped.stderr).toContain("ot-gateway: Docker is not running")
    // The wrapper asks uname: systemd's command on Linux, Docker Desktop elsewhere.
    expect(stopped.stderr).toContain(
      process.platform === "linux" ? "sudo systemctl start docker" : "start Docker Desktop, then run the command again"
    )
    expect(stopped.log.some((line) => line.startsWith("docker pull") || line.startsWith("docker run"))).toBe(false)
  })

  it("pulls when another engine says the image is missing in its own words", () => {
    const result = runWrapper(["--version"], { FAKE_DOCKER_ERROR: `Error: ${image}: image not known` })
    expect(result.log.some((line) => line.startsWith("docker pull"))).toBe(true)
    expect(result.stderr).not.toContain("Docker is not running")
  })

  it("pulls a missing image quietly, retrying twice with a backoff", () => {
    const result = runWrapper(["--version"], { FAKE_PULL_FAILURES: "2" })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("cli output\n")
    expect(result.log.filter((line) => !line.startsWith("docker run "))).toEqual([
      `docker image inspect ${image}`,
      `docker pull -q ${image}`,
      "sleep 2",
      `docker pull -q ${image}`,
      "sleep 5",
      `docker pull -q ${image}`
    ])
    expect(result.stderr).toBe(
      [
        `ot-gateway: pulling ${image} (about 460 MB)...`,
        "ot-gateway: pull failed, retrying in 2 s",
        "ot-gateway: pull failed, retrying in 5 s",
        ""
      ].join("\n")
    )
  })

  it("gives up after three pulls with one line naming the image", () => {
    const result = runWrapper(["--version"], { FAKE_PULL_FAILURES: "always" })
    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.log.filter((line) => line.startsWith("docker pull"))).toHaveLength(3)
    expect(runCall(result.log)).toBeUndefined()
    expect(result.stderr.trim().split("\n").at(-1)).toBe(
      `ot-gateway: could not pull ${image} after 3 attempts: net/http: timeout awaiting response headers`
    )
    expect(result.stderr).not.toContain("layer progress")
  })

  it.each([
    ["a wrong tag", "Error response from daemon: manifest unknown: manifest unknown"],
    ["no access to Docker", "permission denied while trying to connect to the Docker daemon socket"],
    [
      "no Docker daemon",
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"
    ]
  ])("fails after one pull on %s, showing Docker's line", (_, error) => {
    const result = runWrapper(["--version"], { FAKE_PULL_FAILURES: "always", FAKE_PULL_ERROR: error })
    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.log.filter((line) => line.startsWith("docker pull"))).toHaveLength(1)
    expect(result.log.some((line) => line.startsWith("sleep"))).toBe(false)
    expect(result.stderr).toBe(
      `ot-gateway: pulling ${image} (about 460 MB)...\not-gateway: could not pull ${image} after 1 attempt: ${error}\n`
    )
  })

  it.each(["dev", "latest"])("checks a present %s image for a newer one, once, before running it", (tag) => {
    const moving = `ghcr.io/phocal-ai/ot-gateway:${tag}`
    const result = runWrapper(["--version"], { FAKE_IMAGE_PRESENT: "1", OT_GATEWAY_TAG: tag })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("cli output\n")
    expect(result.stderr).toBe(`ot-gateway: checking for a newer ${moving}...\n`)
    expect(result.log.filter((line) => !line.startsWith("docker run "))).toEqual([
      `docker image inspect ${moving}`,
      `docker pull -q ${moving}`
    ])
    expect(runCall(result.log)).toMatch(new RegExp(`-w /work ${moving} --version$`))
  })

  it("runs the local dev image when the check for a newer one fails, without retrying", () => {
    const moving = "ghcr.io/phocal-ai/ot-gateway:dev"
    const result = runWrapper(["--version"], {
      FAKE_IMAGE_PRESENT: "1",
      OT_GATEWAY_TAG: "dev",
      FAKE_PULL_FAILURES: "always"
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("cli output\n")
    expect(result.log.filter((line) => line.startsWith("docker pull"))).toHaveLength(1)
    expect(result.log.some((line) => line.startsWith("sleep"))).toBe(false)
    expect(result.stderr).toBe(
      [
        `ot-gateway: checking for a newer ${moving}...`,
        "ot-gateway: could not check (net/http: timeout awaiting response headers), running the local image",
        ""
      ].join("\n")
    )
    expect(runCall(result.log)).toMatch(new RegExp(`-w /work ${moving} --version$`))
  })

  it("takes the release of this folder's gateway, not of another one on the machine", () => {
    const template = readFileSync(new URL("../../../packaging/compose.yaml", import.meta.url), "utf8")
    const compose = withComposeName(template, "ot-gateway-site-1-b").replace(
      /\$\{OT_GATEWAY_TAG:-[^}]*/,
      () => "${OT_GATEWAY_TAG:-v9.9.9"
    )
    const other = {
      OT_GATEWAY_TAG: "",
      FAKE_IMAGE_PRESENT: "1",
      FAKE_RUNNING_IMAGE: "ghcr.io/phocal-ai/ot-gateway:v1.0.0"
    }
    // Only `ot-gateway` runs, another folder's: this folder's compose.yaml says the release.
    const stopped = runWrapper(["--version"], { ...other, FAKE_OTHER_ONLY: "1" }, { "compose.yaml": compose })
    expect(runCall(stopped.log)).toContain(`${image} --version`)
    const running = runWrapper(["--version"], other, { "compose.yaml": compose })
    expect(running.log.some((line) => line.endsWith("{{.Config.Image}} ot-gateway-site-1-b"))).toBe(true)
    expect(runCall(running.log)).toContain("ot-gateway:v1.0.0 --version")
  })

  it("pulls a missing dev image like any other, with retries", () => {
    const moving = "ghcr.io/phocal-ai/ot-gateway:dev"
    const result = runWrapper(["--version"], { OT_GATEWAY_TAG: "dev", FAKE_PULL_FAILURES: "1" })
    expect(result.status).toBe(0)
    expect(result.log.filter((line) => line.startsWith("docker pull"))).toEqual([
      `docker pull -q ${moving}`,
      `docker pull -q ${moving}`
    ])
    expect(result.stderr).toBe(
      `ot-gateway: pulling ${moving} (about 460 MB)...\not-gateway: pull failed, retrying in 2 s\n`
    )
  })

  it("never checks a pinned dev-<sha> build for a newer one", () => {
    const pinned = "ghcr.io/phocal-ai/ot-gateway:dev-0123abc"
    const result = runWrapper(["--version"], { FAKE_IMAGE_PRESENT: "1", OT_GATEWAY_TAG: "dev-0123abc" })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe("")
    expect(result.log.some((line) => line.startsWith("docker pull"))).toBe(false)
    expect(runCall(result.log)).toMatch(new RegExp(`-w /work ${pinned} --version$`))
  })

  it.each(["demo", "run", "watch", "simulate"])("names the %s container after the command", (command) => {
    const result = runWrapper([command, "--seconds", "5"], { FAKE_IMAGE_PRESENT: "1" })
    expect(result.status).toBe(0)
    expect(runCall(result.log)).toMatch(new RegExp(`--name ot-gateway-${command} ${image} ${command} --seconds 5$`))
  })

  it("names the Modbus simulator on its own, so it runs next to the BACnet one", () => {
    const result = runWrapper(["simulate", "modbus"], { FAKE_IMAGE_PRESENT: "1", FAKE_RUNNING: "ot-gateway-simulate" })
    expect(result.status).toBe(0)
    expect(runCall(result.log)).toMatch(new RegExp(`--name ot-gateway-simulate-modbus ${image} simulate modbus$`))
  })

  it("names the BACnet/SC hub on its own, and leaves --certs unnamed, so both run next to the BACnet one", () => {
    const hub = runWrapper(["simulate", "sc"], { FAKE_IMAGE_PRESENT: "1", FAKE_RUNNING: "ot-gateway-simulate" })
    expect(hub.status).toBe(0)
    expect(runCall(hub.log)).toMatch(new RegExp(`--name ot-gateway-simulate-sc ${image} simulate sc$`))
    const certs = runWrapper(["simulate", "sc", "--certs", "config/sc"], {
      FAKE_IMAGE_PRESENT: "1",
      FAKE_RUNNING: "ot-gateway-simulate-sc"
    })
    expect(certs.status).toBe(0)
    expect(runCall(certs.log)).not.toContain("--name")
  })

  it("leaves a simulate that only prints a points list unnamed: it works while a simulator runs", () => {
    const result = runWrapper(["simulate", "modbus", "--points-list", "192.0.2.10", "--output", "points.csv"], {
      FAKE_IMAGE_PRESENT: "1",
      FAKE_RUNNING: "ot-gateway-simulate-modbus"
    })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe("")
    expect(runCall(result.log)).not.toContain("--name")
  })

  it("refuses a second demo while one is running, saying how to stop it", () => {
    const result = runWrapper(["demo"], { FAKE_IMAGE_PRESENT: "1", FAKE_RUNNING: "ot-gateway-demo" })
    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe(
      "ot-gateway: ot-gateway-demo is already running; stop it with: docker stop ot-gateway-demo\n"
    )
    expect(runCall(result.log)).toBeUndefined()
  })

  it("never names a container ot-gateway, the Compose service's", () => {
    const result = runWrapper(["status"], { FAKE_IMAGE_PRESENT: "1", FAKE_RUNNING: "ot-gateway" })
    expect(result.status).toBe(0)
    expect(runCall(result.log)).not.toContain("--name")
  })
})
