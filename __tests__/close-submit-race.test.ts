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

/** Raw queries of the close transaction: session locks, clock, claim. */
function closeQueries(claimed: { id: string }[]) {
  return vi
    .fn()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ closedAt }])
    .mockResolvedValueOnce(claimed)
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

describe("POST /api/exams/[id]/close submission race", () => {
  it("finalizes only sessions returned by the guarded AUTO_SUBMITTED update", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 })
    const findUniqueOrThrow = vi.fn().mockResolvedValue({
      id: examId,
      status: "CLOSED",
    })
    const queryRaw = closeQueries([{ id: "close-won" }])
    prismaMock.$transaction.mockImplementation(async (callback) =>
      callback({
        exam: { updateMany, findUniqueOrThrow },
        auditLog: prismaMock.auditLog,
        $queryRaw: queryRaw,
      })
    )

    const { POST } = await import("@/app/api/exams/[id]/close/route")
    const request = new NextRequest(
      `http://localhost/api/exams/${examId}/close`,
      { method: "POST", headers: { origin: "http://localhost:3000" } }
    )
    const response = await POST(request, {
      params: Promise.resolve({ id: examId }),
    })

    expect(response.status).toBe(200)
    expect(queryRaw).toHaveBeenCalledTimes(3)
    const query = queryRaw.mock.calls[2][0]
    const sql = query.text as string
    expect(query.values).toEqual(
      expect.arrayContaining([examId, "IN_PROGRESS", "LOCKED"])
    )
    expect(sql).toContain('"status"::text IN')
    expect(sql).toContain('RETURNING "id"')
    expect(finalizeMock.finalizeSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIds: ["close-won"] })
    )
    expect(await response.json()).toMatchObject({ forcedSubmissions: 1 })
  })

  it("does not finalize sessions already won by submit or the deadline sweeper", async () => {
    const queryRaw = closeQueries([])
    prismaMock.$transaction.mockImplementation(async (callback) =>
      callback({
        exam: {
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: examId,
            status: "CLOSED",
          }),
        },
        auditLog: prismaMock.auditLog,
        $queryRaw: queryRaw,
      })
    )

    const { POST } = await import("@/app/api/exams/[id]/close/route")
    const request = new NextRequest(
      `http://localhost/api/exams/${examId}/close`,
      { method: "POST", headers: { origin: "http://localhost:3000" } }
    )
    const response = await POST(request, {
      params: Promise.resolve({ id: examId }),
    })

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

  it("takes the closing time only after it has locked the open sessions", async () => {
    // A save is acknowledged while it holds a share lock on its session row,
    // and dropped at flush time if it was received after submittedAt. A time
    // read before these locks would therefore discard acknowledged answers.
    const queryRaw = closeQueries([{ id: "s1" }])
    const updateMany = vi.fn().mockResolvedValue({ count: 1 })
    prismaMock.$transaction.mockImplementation(async (callback) =>
      callback({
        exam: {
          updateMany,
          findUniqueOrThrow: vi.fn().mockResolvedValue({ id: examId }),
        },
        auditLog: prismaMock.auditLog,
        $queryRaw: queryRaw,
      })
    )

    const { POST } = await import("@/app/api/exams/[id]/close/route")
    const response = await POST(
      new NextRequest(`http://localhost/api/exams/${examId}/close`, {
        method: "POST",
        headers: { origin: "http://localhost:3000" },
      }),
      { params: Promise.resolve({ id: examId }) }
    )

    expect(response.status).toBe(200)
    // The status gate carries no time taken before the locks.
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: examId, status: "ACTIVE" },
      data: { status: "CLOSED" },
    })
    const [[lock], [clock], [claim]] = queryRaw.mock.calls
    expect(lock.text).toMatch(
      /FROM "ExamSession"[\s\S]*ORDER BY "id"\s+FOR UPDATE/
    )
    expect(lock.values).toEqual([examId, "IN_PROGRESS", "LOCKED", "WAITING"])
    expect(clock.text).toContain("clock_timestamp() AT TIME ZONE 'UTC'")
    expect(claim.values).toContain(closedAt)
    expect(claim.values).not.toContain("WAITING")
  })
})
