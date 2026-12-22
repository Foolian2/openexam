import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const root = join(__dirname, "..")
const read = (file: string) => readFileSync(join(root, file), "utf8")

/** The lines of one service's block, comments dropped. */
function service(file: string, name: string): string {
  const lines = read(file)
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
  const start = lines.indexOf(`  ${name}:`)
  if (start === -1) return ""
  const end = lines.findIndex((l, i) => i > start && /^ {0,2}\S/.test(l))
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n")
}

/** Settings of a service's `command: … -c name=value …`, list or flow style. */
function settings(file: string, name: string): Record<string, string> {
  const command = service(file, name).match(
    /^ {4}command:(?: *\[(.*)\]|\n((?: {6}.*\n?)+))/m
  )
  if (!command) return {}
  const [, flow, block] = command
  const args = flow
    ? flow.split(",")
    : [...block.matchAll(/^ {6}- (.*)$/gm)].map((m) => m[1])
  const clean = args.map((a) => a.trim().replace(/^"(.*)"$/, "$1"))
  return Object.fromEntries(
    clean.flatMap((arg, i) => {
      if (clean[i - 1] !== "-c") return []
      const eq = arg.indexOf("=")
      return [[arg.slice(0, eq), arg.slice(eq + 1)]]
    })
  )
}

// Compose replaces a `command` list instead of merging it, so an overlay that
// sets one has to repeat every setting of the base file.
describe("compose overlays keep the base Postgres settings", () => {
  const base = settings("docker-compose.prod.yml", "postgres")
  const overlays = readdirSync(root).filter(
    (f) =>
      /^docker-compose\..+\.yml$/.test(f) && f !== "docker-compose.prod.yml"
  )

  it("reads the base settings and finds the overlay", () => {
    expect(base).toMatchObject({ archive_mode: "off" })
    expect(base.max_connections).toBeDefined()
    expect(overlays).toContain("docker-compose.sftp.yml")
  })

  it.each(overlays)("%s", (overlay) => {
    const own = settings(overlay, "postgres")
    if (Object.keys(own).length === 0) return
    // archive_mode is what the backup overlay is there to change.
    expect(own).toMatchObject({ ...base, archive_mode: own.archive_mode })
  })
})

// scripts/create-teacher.ts --reset-password runs in the migrate service and
// has to reach Redis to sign the account out.
describe("the migrate service", () => {
  const migrate = service("docker-compose.prod.yml", "migrate")

  it("knows where Redis is", () => {
    expect(migrate).toMatch(/^ {6}REDIS_URL: redis:\/\/redis:6379$/m)
    expect(migrate).toMatch(/^ {6}- internal$/m)
  })

  it("does not wait for Redis, so migrations run without it", () => {
    expect(migrate).not.toMatch(/^ {6}redis:$/m)
  })
})

// backup.sh and pitr-backup.sh put a `job` label on their textfile metric and
// the backup alerts select on it (monitoring/prometheus/tests/ covers those).
describe("the node scrape job", () => {
  it("keeps the labels of the textfile metrics", () => {
    expect(read("monitoring/prometheus/prometheus.yml")).toMatch(
      /^ {2}- job_name: node\n {4}honor_labels: true$/m
    )
  })
})
