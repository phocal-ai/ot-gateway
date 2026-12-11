# Device profiles

One Modbus device model's register map per file: each point's name, register, table, type, unit, scale and how it is best sent. A BACnet device lists its own points; a Modbus device has no names on the wire, so its points come from a profile. `ot-gateway profiles list` shows the library, `ot-gateway profiles show <id>` prints one, and `ot-gateway profiles schema --json` describes the format.

The library is in git and ships with every release, in the npm package and the container image, so a model one site adds reaches everyone with the next release.

## How a profile is used

- **Recognized.** A profile with `identification` names what its model answers to Read Device Identification (Modbus FC 43): vendor name and product code. `ot-gateway discover modbus` asks each unit it finds, and a device that names a library profile is drafted, or with `--save all` saved, with that profile's points. The demo room of `ot-gateway simulate modbus` is recognized this way, by `ot-gateway-demo-room.json`.
- **Named.** A device that does not identify itself (most meters behind a Modbus gateway) gets its profile with `discover modbus <address> --profile <id> --save all`, or in a points list row: `profile` set and `point` `*` ([docs/first-building.md](../docs/first-building.md), "Meters with a profile").
- **Neither.** `discover modbus` lists the device as needing a profile and saves nothing for it: no guessed registers.

## Library profiles and site profiles

A **library profile** describes a product model whose registers are the same on every device, written from the vendor's register map. To add one, see "Device profiles" in [CONTRIBUTING.md](../CONTRIBUTING.md).

A **site profile** is one site's own register map, such as an existing BMS controller that offers everything it knows through registers an integrator chose. It is a `.json` file next to the config, in the same format, without `identification`: two controllers of one product can hold different registers, so it is never recognized and never goes into the library. Name it by its path: `discover modbus 10.0.0.50 --profile ./bms-controller.json --save all`, or `profile: ./bms-controller.json` in a points list.
