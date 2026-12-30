import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Client } from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

// Runs the data migration against real Postgres, on a temporary table that
// shadows "Answer" for this connection only, so no other row is touched. Point
// TEST_DATABASE_URL at an expendable DB; without it the suite is skipped.
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

const migration = readFileSync(
  join(
    process.cwd(),
    "prisma/migrations/20261230120000_answer_contract_fields/migration.sql"
  ),
  "utf8"
)

describe.skipIf(!TEST_DATABASE_URL)("answer contract migration", () => {
  let client: Client

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL })
    await client.connect()
    await client.query('CREATE TEMP TABLE "Answer" (id text, content jsonb)')
  })
  beforeEach(async () => {
    await client.query('TRUNCATE pg_temp."Answer"')
  })
  afterAll(async () => {
    await client?.end()
  })

  async function migrated(content: unknown): Promise<unknown> {
    await client.query('INSERT INTO pg_temp."Answer" VALUES ($1, $2::jsonb)', [
      "a",
      JSON.stringify(content),
    ])
    await client.query(migration)
    const { rows } = await client.query('SELECT content FROM pg_temp."Answer"')
    return rows[0].content
  }

  it.each([
    { type: "MULTIPLE_CHOICE", selectedOptionIds: ["b", "a"] },
    { type: "FREE_TEXT", text: "<p>ä & b</p>" },
    {
      type: "FILL_IN_THE_BLANK",
      blanks: [
        { id: "2", value: "y" },
        { id: "1", value: "x" },
      ],
    },
    { type: "FILE_UPLOAD", fileKey: "sessions/s/q/f.pdf", fileName: "f.pdf" },
    {
      type: "MATCHING",
      matches: [
        { leftId: "l2", rightId: "r1" },
        { leftId: "l1", rightId: "r2" },
      ],
    },
    { type: "CODE", code: "x = 1\n", language: "python" },
    { type: "TRUE_FALSE", selected: false },
    { type: "SHORT_ANSWER", text: "" },
    { type: "ORDERING", orderedIds: ["b", "a"] },
  ])("keeps a $type answer and drops only other fields", async (content) => {
    expect(await migrated({ ...content, note: [1] })).toStrictEqual(content)
  })

  it("drops other fields from blanks and matches, keeping their order", async () => {
    expect(
      await migrated({
        type: "MATCHING",
        matches: [
          { leftId: "l2", rightId: "r1", note: 1 },
          { leftId: "l1", rightId: "r2" },
        ],
      })
    ).toStrictEqual({
      type: "MATCHING",
      matches: [
        { leftId: "l2", rightId: "r1" },
        { leftId: "l1", rightId: "r2" },
      ],
    })
  })

  it("does not rewrite answers that hold nothing else", async () => {
    await client.query('INSERT INTO pg_temp."Answer" VALUES ($1, $2::jsonb)', [
      "a",
      JSON.stringify({ type: "FILL_IN_THE_BLANK", blanks: [] }),
    ])
    const version = async () =>
      (await client.query('SELECT ctid, content FROM pg_temp."Answer"')).rows
    const before = await version()
    await client.query(migration)
    expect(await version()).toStrictEqual(before)
  })

  it.each([
    { type: "UNKNOWN", other: 1 },
    { text: "no type" },
    "just a string",
    { type: "MATCHING", matches: "not a list" },
  ])("leaves content of another shape alone: %j", async (content) => {
    expect(await migrated(content)).toStrictEqual(content)
  })
})
