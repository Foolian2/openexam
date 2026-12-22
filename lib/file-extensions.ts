import { FILE_EXTENSION_PATTERN } from "@/lib/answer-file-key"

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
 * A normalised entry that a file name can end with: ".pdf", ".tar.gz". The
 * upload route applies the same rule (FILE_EXTENSION_RE) to the last part.
 */
export const ALLOWED_EXTENSION_RE = new RegExp(`^(${FILE_EXTENSION_PATTERN})+$`)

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
