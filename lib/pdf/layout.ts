import type { Font } from "@react-pdf/renderer"

type HyphenationCallback = Parameters<
  typeof Font.registerHyphenationCallback
>[0]

// Deliberately low estimates of what fits: a line of even the widest letters
// holds more than this, and a page more lines.
const CHARS_PER_LINE = 45
const MAX_LINES_KEPT_TOGETHER = 30

function estimatedLines(value: unknown): number {
  if (typeof value === "string") {
    return value
      .split("\n")
      .reduce(
        (sum, line) =>
          sum + Math.max(1, Math.ceil(line.length / CHARS_PER_LINE)),
        0
      )
  }
  if (!value || typeof value !== "object") return 0
  return Object.values(value).reduce<number>(
    (sum, entry) => sum + estimatedLines(entry),
    0
  )
}

/**
 * Whether a block printing these texts may be `wrap={false}`. react-pdf does
 * not break such a block when it is taller than a page: it cuts it off or
 * prints it over itself. So only blocks that surely fit one are kept together.
 */
export function keepTogether(...content: unknown[]): boolean {
  return estimatedLines(content) <= MAX_LINES_KEPT_TOGETHER
}

const LONGEST_UNBROKEN = 20

/**
 * react-pdf only breaks a line at spaces and syllables, so a longer run (URL,
 * hash, code without spaces) would leave the page. Such a run may break every
 * few characters, without a hyphen that is not part of the text.
 */
export const breakLongWords: HyphenationCallback = (word, syllables) =>
  syllables(word).flatMap<string | { string: string; hyphen: null }>((part) =>
    part.length <= LONGEST_UNBROKEN
      ? [part]
      : Array.from(part.match(/[\s\S]{1,5}/gu)!, (string) => ({
          string,
          hyphen: null,
        }))
  )
