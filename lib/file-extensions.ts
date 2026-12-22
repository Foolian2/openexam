/**
 * The allowedExtensions of a FILE_UPLOAD question. The schema stores them
 * normalised, but older rows can say "PDF", "pdf" or ".pdf, docx", so every
 * reader normalises too instead of relying on a migration.
 */
export function normalizeExtensions(entries: readonly string[]): string[] {
  return [
    ...new Set(
      entries
        .flatMap((entry) => entry.toLowerCase().split(/[\s,;]+/))
        .filter(Boolean)
        .map((ext) => "." + ext.replace(/^\.+/, ""))
    ),
  ]
}

/**
 * A normalised entry that a file name can end with: ".pdf", ".tar.gz". Each
 * part follows FILE_EXTENSION_RE, which the upload route applies to the last.
 */
export const ALLOWED_EXTENSION_RE = /^(\.[a-z0-9]{1,16})+$/

export function invalidExtensionMessage(ext: string): string {
  return `«${ext}» ist keine gültige Dateiendung (nur a–z und 0–9, z.B. .pdf)`
}

/** Suffix match, so compound extensions such as ".tar.gz" work. */
export function hasAllowedExtension(
  fileName: string,
  allowed: readonly string[]
): boolean {
  const name = fileName.toLowerCase()
  return allowed.some((ext) => name.endsWith(ext))
}
