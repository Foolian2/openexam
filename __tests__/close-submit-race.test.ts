import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const { prismaMock, authMock, finalizeMock } = vi.hoisted(() => ({
  prismaMock: {
    exam: { findUnique: vi.fn() },
    examSession: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    auditLog: { createMany: vi.fn() },
    $transaction: vi.fn(),
  },
  authMock: { requireStaff: vi.fn() },
  finalizeMock: { finalizeSession: vi.fn() },
}))

vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }))
vi.mock("@/lib/api-auth", () => ({ requireStaff: authMock.requireStaff }))
vi.mock("@/lib/finalize-session", () => ({
  finalizeSession: finalizeMock.finalizeSession,
}))

const examId = "c000000000000000000000010"
const closedAt = new Date("2026-10-08T12:00:00.123Z")

/** The close transaction; `claimed` are the sessions its guarded claim won. */
function closeTransaction(claimed: { id: string }[]) {
  const exam = { id: examId, status: "CLOSED", closedAt }
  prismaMock.$transaction.mockImplementation(async (callback) =>
    callback({
      exam: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: vi.fn().mockResolvedValue(exam),
      },
      auditLog: prismaMock.auditLog,
      $queryRaw: vi.fn(async ({ text }: { text: string }) => {
        if (text.includes("clock_timestamp")) return [{ now: closedAt }]
        return text.includes("AUTO_SUBMITTED") ? claimed : []
      }),
    })
  )
}

async function close() {
  const { POST } = await import("@/app/api/exams/[id]/close/route")
  return POST(
    new NextRequest(`http://localhost/api/exams/${examId}/close`, {
      method: "POST",
      headers: { origin: "http://localhost:3000" },
    }),
    { params: Promise.resolve({ id: examId }) }
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  authMock.requireStaff.mockResolvedValue({ user: { id: "teacher-1" } })
  prismaMock.exam.findUnique.mockResolvedValue({
    id: examId,
    creatorId: "teacher-1",
    status: "ACTIVE",
  })
  finalizeMock.finalizeSession.mockResolvedValue(undefined)
})

// The locking and the claim's guard run against Postgres in
// exam-lifecycle-sql.test.ts; this covers what the route does with the result.
describe("POST /api/exams/[id]/close submission race", () => {
  it("finalizes the sessions it claimed", async () => {
    closeTransaction([{ id: "close-won" }])
    const response = await close()
    expect(response.status).toBe(200)
    expect(finalizeMock.finalizeSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIds: ["close-won"] })
    )
    expect(await response.json()).toMatchObject({ forcedSubmissions: 1 })
  })

  it("does not finalize sessions already won by submit or the deadline sweeper", async () => {
    closeTransaction([])
    const response = await close()
    expect(response.status).toBe(200)
    expect(finalizeMock.finalizeSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIds: [] })
    )
    expect(await response.json()).toMatchObject({ forcedSubmissions: 0 })
    expect(prismaMock.auditLog.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          action: "EXAM_CLOSED",
          examId,
          metadata: { forcedSubmissions: 0 },
        }),
      ],
      skipDuplicates: true,
    })
  })
})
