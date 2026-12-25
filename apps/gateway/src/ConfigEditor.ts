/**
 * The status page's config editor, behind `/api/config/edit`, `/api/config/file` and `/api/config/check`: the
 * store (ConfigStore.ts) for the file, the edit guard (EditGuard.ts) for who may write, and the gateway's apply
 * (Gateway.ts) for running a saved config without a restart.
 *
 * A save is checked, written, then applied. When the new config does not start, the gateway runs the previous one
 * again and the file gets the previous text back, so the file always says what runs.
 */
import {
  type ConfigChange,
  ConfigApplyFailed,
  type ConfigCheck,
  type ConfigConflict,
  type ConfigFile,
  ConfigInvalid,
  type ConfigIssue,
  type ConfigPrevious,
  type ConfigSaved,
  type ConfigUnreadable,
  ConfigWriteFailed,
  EditingDisabled,
  type EditStatus
} from "@ot-gateway/api"
import type { GatewayConfig, MqttSettings } from "@ot-gateway/core"
import { Config, Effect, Fiber, Option, type Redacted, Result, Semaphore } from "effect"
import { brokerEndpoint } from "./Broker.ts"
import { describeConfigChange } from "./ConfigChange.ts"
import { certificateIssues, pathIssues, rememberPaths } from "./ConfigPaths.ts"
import { describeIssues, makeConfigStore } from "./ConfigStore.ts"
import { type EditAccess, editAccess, editToken } from "./EditGuard.ts"
import { type HeldSecret, MAX_PASSWORD_LENGTH, type PageSecretsShape } from "./PageSecrets.ts"
import { envValue, isVariableName, SecretFailed } from "./Secret.ts"

/**
 * What the page may not do with the broker password's variable. Without a password in the same request, it keeps
 * the variable the gateway runs with, or removes it: another one would have to be set outside the page first. With
 * a password, the config names the variable the gateway runs with, or `MQTT_PASSWORD` when it runs with none.
 */

/** The variable a password from the page goes under when the running config names none, as `init` names it. */
export const PAGE_PASSWORD_VARIABLE = "MQTT_PASSWORD"

export const pageIssues = (
  candidate: GatewayConfig,
  running: GatewayConfig,
  withPassword = false
): ReadonlyArray<ConfigIssue> => {
  const variable = candidate.mqtt.passwordEnv
  if (withPassword) {
    if (variable === undefined) {
      return [
        {
          path: ["mqtt", "passwordEnv"],
          message:
            "a password needs the variable it is kept under in ot-gateway.env: set mqtt.passwordEnv (MQTT_PASSWORD is the usual name)"
        }
      ]
    }
    // The page writes into ot-gateway.env under this name, so it is never the request's free choice: the variable
    // the gateway runs with, or the usual one when it runs with none. Any other name (NODE_OPTIONS, the edit
    // token's) would let a save set that variable for the next start.
    const allowed = running.mqtt.passwordEnv ?? PAGE_PASSWORD_VARIABLE
    if (variable !== allowed) {
      return [
        {
          path: ["mqtt", "passwordEnv"],
          message: `the page keeps the password under ${allowed}: to use another variable, set it in ot-gateway.env, edit ot-gateway.json by hand and restart the gateway`
        }
      ]
    }
    return isVariableName(variable)
      ? []
      : [
          {
            path: ["mqtt", "passwordEnv"],
            message: `${JSON.stringify(variable)} is no name an env file can hold: letters, digits and _ (MQTT_PASSWORD is the usual name)`
          }
        ]
  }
  // Without a password the save only reads: the variable the gateway runs with, to the broker it runs with. A
  // variable named again after a login was removed needs its password typed too, even while ot-gateway.env still
  // holds it: one save could first move the broker without a login, and the next name the variable there again.
  const kept = running.mqtt.passwordEnv
  if (variable === undefined) return []
  if (variable === kept) {
    const moved = brokerMove(candidate.mqtt, running.mqtt)
    return moved === undefined ? [] : [{ path: ["mqtt", "url"], message: moved }]
  }
  return [
    {
      path: ["mqtt", "passwordEnv"],
      message:
        kept === undefined && variable === PAGE_PASSWORD_VARIABLE
          ? `${PAGE_PASSWORD_VARIABLE} needs its password in the same save: type it into the Password field`
          : `the page keeps ${kept ?? "no password variable"} here: to read the password from another variable, set it in ot-gateway.env, edit ot-gateway.json by hand and restart the gateway`
    }
  ]
}

/**
 * Why the stored broker password may not go to the broker `candidate` names without being typed again, or
 * undefined when it may: another host or port, `mqtts://` to `mqtt://`, or other TLS settings (the CA, the client
 * certificate, the name the broker's certificate is checked against), which decide who may answer as the broker.
 * Whoever may edit (a local process on a loopback page, a token holder on the network) would otherwise point the
 * broker test or a save at a broker of theirs, and the gateway would log in there with the real password, or send
 * it in clear text.
 */
export const brokerMove = (
  candidate: Pick<MqttSettings, "url" | "tls">,
  running: Pick<MqttSettings, "url" | "tls">
): string | undefined => {
  const to = URL.parse(candidate.url)
  const from = URL.parse(running.url)
  if (to === null || from === null) return undefined
  if (brokerEndpoint(to) !== brokerEndpoint(from)) {
    return `the broker moves to ${brokerEndpoint(to)}: type its password into the Password field, so the password kept for ${brokerEndpoint(from)} is never sent there`
  }
  if (from.protocol === "mqtts:" && to.protocol === "mqtt:") {
    return "mqtt:// would send the kept password without TLS: type it into the Password field to use it there"
  }
  if (JSON.stringify(candidate.tls ?? {}) !== JSON.stringify(running.tls ?? {})) {
    return "the broker's TLS settings change (its CA, the client certificate or the name it is checked against): type the password into the Password field to send it there"
  }
  return undefined
}

/** Where the page's password field puts an issue: not a key of the file. */
export const PASSWORD_ISSUE_PATH = ["mqtt", "password"] as const

/** Why a typed password cannot be kept, as an issue under its field; undefined when it can. */
export const passwordIssue = (password: string): ConfigIssue | undefined => {
  if (password === "") return { path: PASSWORD_ISSUE_PATH, message: "the password is empty" }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return { path: PASSWORD_ISSUE_PATH, message: `longer than ${MAX_PASSWORD_LENGTH} characters` }
  }
  const written = envValue(password)
  return written instanceof SecretFailed ? { path: PASSWORD_ISSUE_PATH, message: written.message } : undefined
}

/** The gateway runs with a password its env file does not hold: the next start would not have it. */
const notKept = (error: SecretFailed) =>
  Effect.logError(
    "the broker password could not be written into ot-gateway.env: set it with ot-gateway secret set broker-password before the next restart"
  ).pipe(Effect.annotateLogs({ error: error.message }))

/** No config to go back to, and why. */
const none = (reason: string): ConfigPrevious => ({ available: false, reason, changes: [] })

/** The file the running config came from, and how its relative paths were resolved at start. */
export interface ConfigFileSource {
  readonly path: string
  /** The config as the gateway runs it: its file paths (`buffer.path`, `mqtt.tls`) resolved as `loadConfig` does. */
  readonly resolve: (config: GatewayConfig) => GatewayConfig
}

export interface ConfigEditor {
  /** Whether the bind address lets the page edit, and with what proof; the edit guard enforces it on every write. */
  readonly access: EditAccess
  readonly token: Option.Option<Redacted.Redacted>
  /** Runs `effect` with no save applying, or not at all (none) while one does. */
  readonly betweenSaves: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<Option.Option<A>, E, R>
  readonly status: Effect.Effect<EditStatus>
  /**
   * For the gateway to run once the config it started with has done what an apply would have asked of it: a page
   * save of that config which was cut off, and which the start could not take back, is not taken back any more.
   */
  readonly forgetCutOffSave: Effect.Effect<void>
  readonly file: Effect.Effect<ConfigFile, ConfigUnreadable>
  /** The config from before the last save and what going back to it changes; the page's Undo saves its text. */
  readonly previous: Effect.Effect<ConfigPrevious, ConfigUnreadable>
  /** `withPassword`: the save will carry a broker password, so the config may name its variable. */
  readonly check: (text: string, withPassword?: boolean) => Effect.Effect<ConfigCheck>
  /**
   * `password`: the broker password to set with the save, into ot-gateway.env and for the running gateway. The
   * broker is dialled again with it even when the config is the same, and it is taken back when that fails.
   */
  readonly save: (
    text: string,
    etag: string,
    password?: string
  ) => Effect.Effect<
    ConfigSaved,
    EditingDisabled | ConfigConflict | ConfigInvalid | ConfigUnreadable | ConfigWriteFailed | ConfigApplyFailed
  >
}

/**
 * How long a save waits for its config to be applied: stopping the old one, starting the new one and, when the
 * broker changed, its first connect (10 s at most). Inside the status server's 30 s request deadline.
 */
const APPLY_TIMEOUT = "25 seconds"

export const makeConfigEditor = Effect.fn("makeConfigEditor")(function* (deps: {
  readonly file: ConfigFileSource
  /** The status page's bind address: loopback, or the LAN with a token. */
  readonly bindAddress: string
  /** The config running now. */
  readonly running: () => GatewayConfig
  /** Run `config` in place of the running one; fails when it did not start, after the previous one runs again. */
  readonly apply: (config: GatewayConfig, secret?: HeldSecret) => Effect.Effect<ConfigChange, ConfigApplyFailed>
  /** Where a broker password from the page goes. */
  readonly secrets: PageSecretsShape
}) {
  const store = yield* makeConfigStore(deps.file.path)
  // The database paths this process has run with: the start config's, then those of every config a save applied
  // (each check reads the running config). Undo may bring one of them back. In memory only: after a restart, the
  // paths of the config it started with alone.
  const ranWith = { buffer: new Set<string>(), history: new Set<string>(), certificates: new Set<string>() }
  const movedPaths = (candidate: GatewayConfig) => {
    const running = deps.running()
    rememberPaths(ranWith, running)
    const resolved = deps.file.resolve(candidate)
    return [
      ...pathIssues(candidate, resolved, running, ranWith),
      ...certificateIssues(candidate, resolved, running, ranWith.certificates)
    ]
  }
  rememberPaths(ranWith, deps.running())
  const token = yield* editToken
  const access = editAccess(deps.bindAddress, token)
  // tla:config-save begin (test/tla/config-save/ConfigSave.tla: the editor's permit, saving)
  // One save at a time, from the check of the ETag to the end of the apply.
  const saving = yield* Semaphore.make(1)
  // A save outlives the request that started it: the gateway's scope owns it, so a timeout or a closed tab cannot
  // stop it between the write and the restore.
  const scope = yield* Effect.scope
  // A .pending still there names a save cut off before it ended, which the start could not take back
  // (recoverPending: a full disk), so the gateway starts with it. Left behind once that config is known to run, a
  // later restart would take it for one that never did, and put the text from before it back.
  const startedWith = yield* Effect.option(store.read)
  const forgetCutOffSave = Option.match(startedWith, {
    onNone: () => Effect.void,
    onSome: ({ text }) => store.clearPending(text)
  })
  // tla:config-save end

  /** The variable `mqtt.passwordEnv` names and whether it is set; never its value. */
  const password = Effect.gen(function* () {
    const variable = deps.running().mqtt.passwordEnv
    if (variable === undefined) return undefined
    const value = yield* Config.option(Config.String(variable)).pipe(
      Effect.catchTag("ConfigError", () => Effect.succeed(Option.none<string>()))
    )
    return { variable, set: Option.isSome(value) }
  })

  const status = Effect.gen(function* () {
    const named = yield* password
    const common = {
      auth: access.allowed ? access.auth : ("none" as const),
      path: store.path,
      ...(deps.secrets.file === undefined ? {} : { envFile: deps.secrets.file }),
      ...(named === undefined ? {} : { password: named })
    }
    if (!access.allowed) return { enabled: false, reason: access.reason, fix: access.fix, ...common }
    const editable = yield* store.editability
    if (!editable.writable) return { enabled: false, reason: editable.reason, fix: editable.fix, ...common }
    return { enabled: true, ...common }
  })

  const check = (text: string, withPassword = false) =>
    store.check(text).pipe(
      Effect.map((result): ConfigCheck => {
        if (Result.isFailure(result)) return { valid: false, issues: result.failure }
        const issues = [...pageIssues(result.success, deps.running(), withPassword), ...movedPaths(result.success)]
        return issues.length === 0 ? { valid: true, issues: [] } : { valid: false, issues }
      })
    )

  /**
   * What Undo would go back to. It only reads: going back is a save of this text like any other, so the ETag check,
   * the `.bak`, the apply and the rollback are the save's.
   */
  const previous = Effect.gen(function* () {
    const backup = `${store.path}.bak`
    const file = yield* store.read
    const kept = yield* store.previous
    if (Option.isNone(kept)) {
      return none(`Nothing to undo yet: a save keeps the config from before it as ${backup}, and there is none.`)
    }
    if (kept.value === file.text) return none(`Nothing to undo: ${backup} holds the same config as the file.`)
    const restored = yield* store.check(kept.value)
    if (Result.isFailure(restored)) {
      return none(
        `${backup} is not a config this release reads, so the page does not go back to it: ${describeIssues(restored.failure).slice(0, 3).join("; ")}`
      )
    }
    const moved = movedPaths(restored.success)
    if (moved.length > 0) {
      return none(
        `Undo cannot go back to the config from before from this page, as it moves a file path (${describeIssues(moved).join("; ")}); a path the gateway ran with comes back only until it restarts. Edit ot-gateway.json by hand to go back.`
      )
    }
    const refused = pageIssues(restored.success, deps.running(), false)
    if (refused.length > 0)
      return none(
        `Undo cannot go back to the config from before, as it needs the broker password typed again (${describeIssues(refused).join("; ")}). Open the Broker card instead, enter the settings from before and type the password.`
      )
    // A file that is not valid now (a hand edit) is the one most in need of the previous one: it only cannot be compared.
    const current = yield* store.check(file.text)
    const change = Result.isSuccess(current) ? describeConfigChange(current.success, restored.success) : undefined
    return {
      available: true,
      text: kept.value,
      etag: file.etag,
      changes: change?.changes ?? [`${store.path} is not a valid config now`],
      restartNeeded: change?.restartNeeded ?? []
    } satisfies ConfigPrevious
  }).pipe(Effect.withSpan("ConfigEditor.previous"))

  // tla:config-save begin (test/tla/config-save/ConfigSave.tla: a page save, Save to Restore; the timeout is not a step)
  const saveAndApply = Effect.fn("ConfigEditor.saveAndApply")(function* (
    text: string,
    etag: string,
    newPassword: string | undefined
  ) {
    const editable = yield* store.editability
    if (!editable.writable) return yield* new EditingDisabled({ message: `${editable.reason} ${editable.fix}` })
    const candidate = yield* store.check(text)
    if (Result.isSuccess(candidate)) {
      const typed = newPassword === undefined ? undefined : passwordIssue(newPassword)
      const issues = [
        ...pageIssues(candidate.success, deps.running(), newPassword !== undefined),
        ...movedPaths(candidate.success),
        ...(typed === undefined ? [] : [typed])
      ]
      if (issues.length > 0) {
        return yield* new ConfigInvalid({
          message: `not a valid config:\n${describeIssues(issues).join("\n")}`,
          issues
        })
      }
    }
    // A password alone leaves the file as it is: nothing to write, and the backup keeps the config before.
    const onDisk = newPassword === undefined ? undefined : yield* store.read
    const unchanged = onDisk !== undefined && onDisk.text === text && onDisk.etag === etag
    // The password goes into the gateway's memory first, so the new connection dials with it, and is taken back when
    // the broker does not take it. ot-gateway.env gets it once the config it is for runs, so a gateway cut off in
    // between starts with the broker and the password from before.
    const variable = Result.isSuccess(candidate) ? candidate.success.mqtt.passwordEnv : undefined
    const secret =
      newPassword === undefined || variable === undefined
        ? undefined
        : yield* deps.secrets
            .set(variable, newPassword)
            .pipe(
              Effect.catchTag("SecretFailed", (error) =>
                Effect.fail(new ConfigWriteFailed({ message: `The password was not set: ${error.message}.` }))
              )
            )
    const takeBack = secret === undefined ? Effect.void : secret.restore
    const passwordNote = secret === undefined ? "" : " The broker password is the one from before again."
    if (unchanged && Result.isSuccess(candidate)) {
      const change = yield* deps.apply(deps.file.resolve(candidate.success), secret).pipe(
        Effect.tapError(() => takeBack),
        Effect.mapError((failed) => new ConfigApplyFailed({ message: `${failed.message}${passwordNote}` }))
      )
      yield* secret === undefined ? Effect.void : secret.keep.pipe(Effect.catchTag("SecretFailed", notKept))
      yield* Effect.logInfo("broker password set from the status page")
      return { etag, applied: change }
    }
    // .pending until it runs or the previous text is back: a gateway that ends in between puts it back at its start.
    const saved = yield* store.save(text, etag, { pending: true }).pipe(Effect.tapError(() => takeBack))
    const applied = yield* deps.apply(deps.file.resolve(saved.config), secret).pipe(Effect.result)
    if (Result.isSuccess(applied)) {
      const change = applied.success
      // The file's password is the previous broker's until it is written: emptied while .pending still goes back to
      // the previous config, written after, so no start in between logs in at one broker with the other's password.
      if (secret !== undefined) yield* secret.clearKept().pipe(Effect.catchTag("SecretFailed", notKept))
      yield* store.clearPending(text)
      if (secret !== undefined) {
        yield* secret.keep.pipe(Effect.catchTag("SecretFailed", notKept))
        yield* Effect.logInfo("broker password set from the status page")
      }
      // Writes are a decision (VISION.md): the line says which points take commands now, and within what.
      const writes = change.changes.filter((line) => line.startsWith("write"))
      if (writes.length > 0) {
        yield* Effect.logWarning("writes changed from the status page").pipe(
          Effect.annotateLogs({ writes: writes.join("; ") })
        )
      }
      return { etag: saved.etag, applied: change }
    }
    const failed = applied.failure
    // The previous config runs again: so the file says what runs, it gets the previous text back, unless the file
    // changed since this save (an edit from the CLI), which is kept. And .bak gets back what it held before this
    // save, so undo still goes back to the config from before the last change that took.
    const restored = yield* Effect.result(store.restore(saved.previous, text, saved.backupBefore))
    // The file may still name the broker that did not take the login: the password kept is not for that one.
    if (secret !== undefined && !(Result.isSuccess(restored) && restored.success === "restored")) {
      const left = yield* store.read.pipe(
        Effect.flatMap((file) => store.check(file.text)),
        Effect.result
      )
      const named = Result.isSuccess(left) && Result.isSuccess(left.success) ? left.success.success.mqtt : undefined
      if (named === undefined || brokerMove(named, deps.running().mqtt) !== undefined) {
        yield* secret
          .clearKept({ ifUnchanged: true })
          .pipe(
            Effect.andThen(
              Effect.logWarning(
                "ot-gateway.env no longer holds the broker password: the config file names another broker than the running one; set it with ot-gateway secret set broker-password before a restart"
              )
            ),
            Effect.catchTag("SecretFailed", notKept)
          )
      }
    }
    yield* takeBack
    return yield* new ConfigApplyFailed({
      message: `${
        Result.isSuccess(restored)
          ? restored.success === "restored"
            ? `${failed.message} Nothing changed: ${store.path} holds the previous config again.`
            : `${failed.message} ${store.path} changed since this save (edited from the CLI or by hand) and is left as it is; the gateway runs the previous config until it restarts. That edit may have been made on top of the config that did not start: check the file (ot-gateway check) before a restart.`
          : `${failed.message} Putting the previous config back into ${store.path} failed too (${restored.failure.message})${saved.backedUp ? `; ${store.path}.bak has it` : ""}.`
      }${passwordNote}`
    })
  }, Semaphore.withPermit(saving))

  const save = Effect.fn("ConfigEditor.save")(function* (text: string, etag: string, newPassword?: string) {
    const running = yield* Effect.forkIn(saveAndApply(text, etag, newPassword), scope)
    const outcome = yield* Fiber.await(running).pipe(Effect.timeoutOption(APPLY_TIMEOUT))
    if (Option.isNone(outcome)) {
      return yield* new ConfigApplyFailed({
        message: `The config is saved, and the gateway is still applying it after ${APPLY_TIMEOUT}. If it does not start, the previous config runs again and ${store.path} gets it back. Reload the page in a minute: the events say which.`
      })
    }
    return yield* outcome.value
  })
  // tla:config-save end

  // While a save applies, the kept password may already be the new broker's while the running config still names the
  // old one: whoever reads both reads them between saves only.
  const betweenSaves = <A, E, R>(effect: Effect.Effect<A, E, R>) => Semaphore.withPermitsIfAvailable(saving, 1)(effect)

  return {
    access,
    betweenSaves,
    forgetCutOffSave,
    token,
    status,
    file: store.read,
    previous,
    check,
    save
  } satisfies ConfigEditor
})
