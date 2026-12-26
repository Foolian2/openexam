import { createParser, parseAsString, type Options } from "nuqs/server"
import { parsePage } from "@/lib/pagination"

export const serverRoundTrip = {
  shallow: false,
  history: "push",
} satisfies Options

export const parseAsPage = createParser({
  parse: parsePage,
  serialize: (value) => String(value),
})
  .withDefault(1)
  .withOptions(serverRoundTrip)

export const parseAsFilter = parseAsString
  .withDefault("")
  .withOptions(serverRoundTrip)

export const tablePendingClass = (pending: boolean) =>
  pending ? "opacity-50 transition-opacity" : "transition-opacity"
