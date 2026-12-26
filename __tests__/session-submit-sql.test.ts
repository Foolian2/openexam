import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { NextRequest } from "next/server"
import { randomUUID } from "node:crypto"
import type { PrismaClient } from "@/generated/prisma/client"

// Real-Postgres check of the submit route's row lock and database clock,
// which mocks can't exercise. Point TEST_DATABASE_URL at an expendable,
// migrated DB, ideally one whose server timezone is not UTC; without it the
// suite is skipped.
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

const { authMock } = vi.hoisted(() => ({
  authMock: { api: { getSession: vi.fn() } },
}))

vi.mock("@/lib/auth", () => ({ auth: authMock }))
vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn(async () => ({ allowed: true })),
}))
vi.mock("@/lib/seb-guard", () => ({
  verifySebAccess: vi.fn(async () => ({ ok: true })),
}))
vi.mock("@/lib/seb-urls", () => ({
  publicRequestUrl: () => "https://localhost/submit",
}))
vi.mock("@/lib/finalize-session", () => ({ finalizeSession: vi.fn() }))

type Route = typeof import("@/app/api/sessions/[id]/submit/route")

const MINUTE = 60_000

describe.skipIf(!TEST_DATABASE_URL)("submit route against Postgres", () => {
  let prisma: PrismaClient
  let POST: Route["POST"]
  // Checked before every cleanup: Prisma drops `undefined` filters.
  let userId: string | undefined
  let examId: string | undefined
  let sessionId: string | undefined

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL
    ;({ prisma } = await import("@/lib/prisma"))
    ;({ POST } = await import("@/app/api/sessions/[id]/submit/route"))

    const tag = randomUUID()
    userId = (
      await prisma.user.create({
        data: { email: `submit-sql-${tag}@test.invalid`, name: "SQL Test" },
      })
    ).id
    examId = (
      await prisma.exam.create({
        data: {
          title: "submit-sql",
          accessCode: `S${tag.slice(0, 8)}`,
          timeLimitMin: 60,
          creatorId: userId,
        },
      })
    ).id
    sessionId = (
      await prisma.examSession.create({
        data: { examId, userId, status: "IN_PROGRESS" },
      })
    ).id
    authMock.api.getSession.mockResolvedValue({
      user: { id: userId, role: "STUDENT" },
      session: { id: "submit-sql-auth-session" },
    })
  })

  afterAll(async () => {
    if (!prisma) return
    if (examId) {
      await prisma.examSession.deleteMany({ where: { examId } })
      await prisma.exam.deleteMany({ where: { id: examId } })
    }
    if (userId) await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
  })

  function fixture() {
    if (!sessionId) throw new Error("fixture setup failed")
    return sessionId
  }

  async function reset(effectiveEndTime: Date | null) {
    await prisma.examSession.update({
      where: { id: fixture() },
      data: {
        status: "IN_PROGRESS",
        effectiveEndTime,
        submittedAt: null,
        submissionType: null,
        idempotencyKey: null,
        activeAuthSessionId: null,
        activeDeviceId: null,
      },
    })
  }

  beforeEach(() => reset(new Date(Date.now() + 10 * MINUTE)))

  function submit(reason?: "timeout", idempotencyKey = "submit-sql-key") {
    const id = fixture()
    return POST(
      new NextRequest(`https://localhost/api/sessions/${id}/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idempotencyKey, reason }),
      }),
      { params: Promise.resolve({ id }) }
    )
  }

  const row = () =>
    prisma.examSession.findUniqueOrThrow({ where: { id: fixture() } })

  // Holds a lock on the session row while `during` runs, as another writer
  // would, and resolves once that writer has committed.
  async function whileLocked(
    mode: "SHARE" | "UPDATE",
    during: () => Promise<unknown>,
    change?: Date
  ) {
    let pending: Promise<Response> | undefined
    await prisma.$transaction(async (tx) => {
      if (mode === "SHARE")
        await tx.$queryRaw`SELECT id FROM "ExamSession" WHERE id = ${fixture()} FOR SHARE`
      else
        await tx.$queryRaw`SELECT id FROM "ExamSession" WHERE id = ${fixture()} FOR UPDATE`
      if (change)
        await tx.examSession.update({
          where: { id: fixture() },
          data: { effectiveEndTime: change },
        })
      pending = submit("timeout")
      await new Promise((resolve) => setTimeout(resolve, 300))
      await during()
    })
    return pending as Promise<Response>
  }

  it("refuses a timeout submit while the stored deadline is ahead", async () => {
    const end = (await row()).effectiveEndTime as Date
    const before = Date.now()
    const res = await submit("timeout")

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe("DEADLINE_NOT_REACHED")
    expect(body.effectiveEndTime).toBe(end.toISOString())
    expect(Math.abs(Date.parse(body.serverNow) - before)).toBeLessThan(5_000)
    expect(await row()).toMatchObject({
      status: "IN_PROGRESS",
      submittedAt: null,
      idempotencyKey: null,
    })
  })

  it("never refuses a manual submit for that reason", async () => {
    expect((await submit()).status).toBe(200)
    expect(await row()).toMatchObject({
      status: "SUBMITTED",
      submissionType: "MANUAL",
    })
  })

  it("accepts a timeout submit within the skew allowance, and its replay", async () => {
    await reset(new Date(Date.now() + 3_000))
    const before = Date.now()
    expect((await submit("timeout")).status).toBe(200)

    const submitted = await row()
    expect(submitted.status).toBe("AUTO_SUBMITTED")
    // Stored as UTC whatever the server's timezone.
    const offset = (submitted.submittedAt as Date).getTime() - before
    expect(Math.abs(offset)).toBeLessThan(5_000)

    // The deadline moving afterwards must not turn a replay into a refusal.
    await prisma.examSession.update({
      where: { id: fixture() },
      data: { effectiveEndTime: new Date(Date.now() + 10 * MINUTE) },
    })
    const replay = await submit("timeout")
    expect(await replay.json()).toEqual({ submitted: true, replay: true })
  })

  it("accepts a timeout submit for a session without a clock", async () => {
    await reset(null)
    expect((await submit("timeout")).status).toBe(200)
    expect((await row()).status).toBe("SUBMITTED")
  })

  it("takes submittedAt only after it holds the row lock", async () => {
    await reset(new Date(Date.now() - MINUTE))
    let released = 0
    // ws-backend holds FOR SHARE while it accepts an answer.
    const res = await whileLocked("SHARE", async () => {
      released = Date.now()
    })
    expect(res.status).toBe(200)
    expect(
      ((await row()).submittedAt as Date).getTime()
    ).toBeGreaterThanOrEqual(released)
  })

  it("judges the deadline on an extension that commits while it waits", async () => {
    await reset(new Date(Date.now() - 1_000))
    const res = await whileLocked(
      "UPDATE",
      async () => {},
      new Date(Date.now() + 10 * MINUTE)
    )
    expect((await res.json()).error.code).toBe("DEADLINE_NOT_REACHED")
    expect((await row()).status).toBe("IN_PROGRESS")
  })
})
