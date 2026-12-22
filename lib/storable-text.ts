/**
 * Characters Postgres cannot store in a jsonb column: NUL, and half of a
 * surrogate pair. Both are valid in JavaScript strings and in JSON, so they
 * pass every type and length check and only fail at the INSERT. The `u` flag
 * makes \p{Cs} match lone surrogates only, never a complete pair (an emoji).
 *
 * storableJSON in ws-backend/internal/hub/answer_validation.go applies the
 * same rule to answers sent over the WebSocket; both are pinned by
 * testdata/answer-vectors.json.
 */
const UNSTORABLE = /[\u0000\p{Cs}]/u
const UNSTORABLE_ALL = new RegExp(UNSTORABLE.source, "gu")

export function hasUnstorableText(value: unknown): boolean {
  if (typeof value === "string") return UNSTORABLE.test(value)
  if (value === null || typeof value !== "object") return false
  return Object.values(value).some(hasUnstorableText)
}

/**
 * Copies `value` without those characters. The exam client runs every answer
 * through this before sending it: a student who pasted an invisible NUL would
 * otherwise have the answer refused, and could not submit manually.
 */
export function stripUnstorableText<T>(value: T): T {
  if (typeof value === "string")
    return value.replace(UNSTORABLE_ALL, "") as typeof value
  if (Array.isArray(value))
    return value.map(stripUnstorableText) as typeof value
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, stripUnstorableText(v)])
  ) as typeof value
}
