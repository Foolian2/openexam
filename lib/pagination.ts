/** Keeps `(page - 1) * limit` well inside what Prisma accepts as `skip`. */
const MAX_PAGE = 1_000_000

/**
 * Reads a positive integer query parameter, clamped to 1..max. A missing or
 * non-numeric value falls back: Math.max(1, NaN) is NaN, which Prisma rejects.
 */
export function parsePositiveInt(
  raw: string | null | undefined,
  fallback: number,
  max: number
): number {
  const parsed = parseInt(raw ?? "", 10)
  return Number.isNaN(parsed) ? fallback : Math.min(max, Math.max(1, parsed))
}

export function parsePage(raw: string | null | undefined): number {
  return parsePositiveInt(raw, 1, MAX_PAGE)
}
