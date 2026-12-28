/**
 * Whether a retained message is one this gateway left on the broker: the topic and the message `clear_retained` (the
 * MCP tool) may clear. A person clears any topic with `publish <topic> --retain`.
 */
import { type GatewayConfig, healthTopic, parseConfig, topicPrefixOf } from "@ot-gateway/core"
import { Effect, FileSystem, Option, Schema } from "effect"
import { basename, dirname, join, resolve } from "node:path"
import { folderConfigName } from "./Folder.ts"
import { BrokerCommandError, sameBroker } from "./Broker.ts"
import { collectMessages } from "./Fleet.ts"
import { pointCatalog } from "./PointCatalog.ts"
import { ownFilesOnly } from "./SafeFile.ts"
import { withoutControls } from "./Discover.ts"

/** Long enough for a retained message, which follows the subscription. */
const RETAINED_WAIT = "2 seconds"

const Meta = Schema.fromJsonString(Schema.Struct({ gateway: Schema.optionalKey(Schema.String) }))

const refused = (topic: string, why: string) =>
  new BrokerCommandError({
    code: "usage",
    message: `${withoutControls(topic)} is not cleared: ${why}`,
    hint: "clear_retained takes the topics diff lists as stale; the person clears another one with ot-gateway publish <topic> --retain"
  })

/** Fails unless `topic` holds a message the gateway of `config` (the file at `path`), or of its `.bak`, left behind. */
export const ownLeftover = Effect.fn("ownLeftover")(function* (config: GatewayConfig, path: string, topic: string) {
  const fs = ownFilesOnly(yield* FileSystem.FileSystem)
  const read = (file: string) => fs.readFileString(file).pipe(Effect.flatMap(parseConfig), Effect.option)
  // After a move to another broker, diff's commands name the config from before (the .bak, or the file --against
  // named), whose broker still has it all: the folder's own config says what the gateway publishes now.
  const folderConfig = join(dirname(path), path.endsWith(".bak") ? basename(path, ".bak") : folderConfigName)
  const now =
    resolve(folderConfig) === resolve(path)
      ? Option.some(config)
      : Option.orElse(yield* read(folderConfig), () => (path.endsWith(".bak") ? Option.none() : Option.some(config)))
  const own = [config, ...Option.toArray(now), ...Option.toArray(yield* read(`${path}.bak`))]
  // What the gateway publishes to this broker now is no leftover.
  const current = Option.filter(now, (each) => sameBroker(each.mqtt.url, config.mqtt.url))
  if (Option.isSome(current) && topic === healthTopic(topicPrefixOf(current.value), current.value.id)) {
    return yield* refused(topic, "it is the health the gateway of this config keeps up to date")
  }
  if (own.some((each) => topic === healthTopic(topicPrefixOf(each), each.id))) return
  const point = topic.endsWith("/$meta") ? topic.slice(0, -"/$meta".length) : undefined
  if (point === undefined) return yield* refused(topic, "it is no $meta or health topic of this gateway")
  if (Option.isSome(current) && pointCatalog(current.value).points.some((each) => each.topic === point)) {
    return yield* refused(topic, "the point is in the config, and the gateway sends it again")
  }
  if (!own.some((each) => topic.startsWith(`${topicPrefixOf(each)}/`))) {
    return yield* refused(topic, "it is outside this gateway's topic prefix, now and in the config before (.bak)")
  }
  const [message] = yield* collectMessages(config.mqtt, [topic], RETAINED_WAIT, (latest) => latest.size > 0)
  if (message === undefined) return yield* refused(topic, "the broker keeps no message there")
  const meta = yield* Schema.decodeUnknownEffect(Meta)(message.payload).pipe(Effect.option)
  // Releases before the field name no gateway: the prefix decides there.
  const gateway = Option.isSome(meta) ? meta.value.gateway : undefined
  if (Option.isNone(meta) || (gateway !== undefined && !own.some((each) => each.id === gateway))) {
    return yield* refused(topic, "the message there is another gateway's")
  }
})
