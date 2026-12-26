const SEB_SECRET_FIELDS = [
  "sebQuitPassword",
  "sebConfigKey",
  "sebExamKeySalt",
] as const

type SebSecretField = (typeof SEB_SECRET_FIELDS)[number]

/**
 * An Exam row as API routes may return it. The editor never needs the SEB
 * secrets, so they stay out of responses entirely; the quit password has its
 * own route (seb-quit-password). Use this wherever a full row is returned.
 */
export function toExamResponse<T extends object>(
  exam: T
): Omit<T, SebSecretField> {
  const copy = { ...exam } as Record<string, unknown>
  for (const field of SEB_SECRET_FIELDS) delete copy[field]
  return copy as Omit<T, SebSecretField>
}
