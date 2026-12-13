/**
 * The Settings tab's Devices forms (add, edit, find, upload): which one a link asks for, and the title of the dialog it
 * opens in.
 */
import { type DeviceDraft, type EditableProtocol, isEditableProtocol } from "./device-editor"

/** The Devices card's form, shown in a dialog over the page. */
export type DevicePanel =
  | {
      readonly _tag: "device"
      readonly id: string | undefined
      readonly protocol: EditableProtocol
      /** A discovered device's fields, for a new one. */
      readonly initial?: DeviceDraft
    }
  | { readonly _tag: "discover" }
  | { readonly _tag: "scan" }
  | { readonly _tag: "upload" }

/** The panel a link asks for (`?add=modbus-tcp`, `?edit=meter`, `?upload=1`, `?find=1`, `?find=modbus`). */
export const panelFromLink = (search: string): DevicePanel | undefined => {
  const params = new URLSearchParams(search)
  const add = params.get("add")
  if (isEditableProtocol(add)) return { _tag: "device", id: undefined, protocol: add }
  const editId = params.get("edit")
  if (editId !== null && editId !== "") return { _tag: "device", id: editId, protocol: "modbus-tcp" }
  if (params.get("upload") !== null) return { _tag: "upload" }
  if (params.get("find") === "modbus") return { _tag: "scan" }
  if (params.get("find") !== null) return { _tag: "discover" }
  return undefined
}

/** The Devices dialog's title: what the form adds, edits or finds. */
export const panelTitle = (panel: DevicePanel) => {
  if (panel._tag === "upload") return "Upload a points list"
  if (panel._tag === "discover") return "Find BACnet devices"
  if (panel._tag === "scan") return "Find Modbus devices"
  if (panel.id !== undefined) return `Edit ${panel.id}`
  return panel.protocol === "bacnet-ip" ? "Add BACnet device" : "Add Modbus device"
}
