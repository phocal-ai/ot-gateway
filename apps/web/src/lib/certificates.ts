/** The wording of the gateway's certificates (`certificates` in the status) where a line starts with it. */
import { certificateName } from "@ot-gateway/api"

export const capitalized = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`

/** `The gateway's certificate for the broker`. */
export const certificateTitle = (use: string) => capitalized(certificateName(use))
