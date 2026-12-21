# Equipment as assets

Software that reads the broker, an asset register, a platform, a digital twin, usually wants equipment: the air handler, the heat pump, the meter, each with its points. Since contract 2.1 every point's retained `$meta` names the equipment it belongs to in `equip` ([The MQTT contract](mqtt-contract.md#messages)). This page says how to turn that into assets without guessing.

## What arrives

Each point's `$meta` carries its equipment, the same object on every point of it:

```json
{
  "name": "AHU 1 supply air",
  "unit": "unit:DEG_C",
  "writable": false,
  "publish": { "mode": "sample" },
  "semantics": { "brick": "Supply_Air_Temperature_Sensor" },
  "equip": { "id": "ahu-1", "name": "AHU 1", "semantics": { "brick": "AHU", "haystack": ["ahu", "equip"] } }
}
```

Equipment has no topic and no message of its own. It exists while at least one point's `$meta` names it, and you build it by grouping points by their `equip`.

## Identity

- **A point** is its topic, `{prefix}/{device}/{point}`. It does not change when the point moves to other equipment.
- **An asset** is `{prefix}/{device}` plus `equip.id`. An equipment id is unique within its device only: two devices that both have an `ahu-1` have two different air handlers.
- **`equip.name`** is for people. A new name with the same id is the same asset, renamed.
- **A new `equip.id`** is a new asset. The gateway sends no rename: an id that changes looks like one asset losing its points and another gaining them. Offer a merge in your software if people need one.

## A device without equipment is the equipment

A device in the config is the connection the gateway reads. When it lists no equipment, it is itself the machine (a heat pump, a meter), and its points' `equip` says so: `id` is the device id, `name` is the device id too, and `semantics` are the device's own when the config gives them. Treat it like any other asset. Do not add a second asset for the device on top of it.

When a device does list equipment, every one of its points names one piece, and the device itself is only the controller they share. It is no asset of its own, unless your software tracks controllers apart from what they run.

## Regrouping

Grouping points into equipment is a judgement that people and agents revise. A regrouping changes `$meta` only: the gateway publishes its points' retained `$meta` again with the new `equip`, and no topic or value changes. So:

- Update a point's membership from its latest `$meta`. Keep the point's history on the point, since its topic did not change.
- An asset that no point names any more is gone. Retire it rather than delete it, because a later regrouping can bring its id back.
- If you need to know what belonged to what at a given time, record each membership change with the time its `$meta` arrived. The `$meta` carries no time of its own.
- `equip.name` and `equip.semantics` repeat on every point of the asset. While a new config is being published they can differ for a moment; take the latest.

A device that leaves the config keeps its points' retained `$meta` on the broker until someone clears it (`ot-gateway diff` lists each such topic with the `publish --retain` that clears it, [Change the config](change-config.md)). The online health message lists every configured device under `devices`, so a point whose device the gateway no longer lists is a leftover. Compare a point only with the health of the gateway its `$meta.gateway` names, since several gateways can share a prefix, and only while that gateway is online: the offline message has no `devices`. Leave a point alone when its `$meta` names no gateway.

## 2.0 gateways

A 2.0 gateway sends `$meta` without `equip`, and its health message says `"contract": "2.0"`. Treat each of its devices as its own equipment, exactly as a 2.1 device without an equipment list: `id` and `name` the device id, no semantics. When that gateway is upgraded and its devices list no equipment, the asset keeps its id, and gains semantics when the device's config gives them. When a device gains an equipment list, its points move to the new assets as in any regrouping.

A consumer checks the major version in the health message and ignores fields it does not know ([Versioning](mqtt-contract.md#versioning)), so the same code reads 2.0 and 2.1.

## What not to infer

`$meta` says which equipment a point belongs to and what the equipment is, nothing more. Spaces, zones, floors and what feeds or meters what belong to the building model upstream. So do not derive:

- **Spaces or zones** from a device, a prefix level or a name. The building in the default prefix is where the gateway reads, not which rooms an air handler serves.
- **Relations between assets**: two pieces of equipment on one device share a controller, not a duct. Nothing in `$meta` says one feeds or meters another.
- **Equipment from names**: the gateway suggests equipment from object name prefixes (`AHU1.SAT`) for a person to confirm, and sends only what was confirmed. Do not repeat the guess on points that name the device itself.
- **A point's semantics from its equipment**: a point's `semantics` are its own. What it inherits from `equip` is which asset it belongs to, never what it measures.
- **One asset across devices or gateways** from a shared id or name.

Brick classes are of Brick 1.5.0 and Haystack tags of the Haystack 4.0.0 defs. `semantics` is open, so keep a class or tag you do not know rather than dropping the asset.
