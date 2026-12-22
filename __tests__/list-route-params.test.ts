import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    exam: { findMany: vi.fn(), count: vi.fn() },
    question: { groupBy: vi.fn() },
    questionBankItem: { findMany: vi.fn(), count: vi.fn() },
  },
}))
vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }))
vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: async () => ({ user: { id: "t1", role: "TEACHER" } }),
    },
  },
}))
vi.mock("@/lib/audit", () => ({ createAuditLog: vi.fn() }))

import { GET as listExams } from "@/app/api/exams/route"
import { GET as listBank } from "@/app/api/question-bank/route"
import { GET as exportBank } from "@/app/api/question-bank/export/route"

const get = (path: string) => new NextRequest(`http://localhost:3000${path}`)

beforeEach(() => {
  vi.clearAllMocks()
  prismaMock.exam.findMany.mockResolvedValue([])
  prismaMock.exam.count.mockResolvedValue(0)
  prismaMock.question.groupBy.mockResolvedValue([])
  prismaMock.questionBankItem.findMany.mockResolvedValue([])
  prismaMock.questionBankItem.count.mockResolvedValue(0)
})

describe("list routes with unusable paging parameters", () => {
  // Prisma rejects NaN and anything past a 32/64-bit integer, which reached
  // the client as a 500.
  it.each(["abc", "", "-3", "0", "99999999999999999999999"])(
    "page=%s still queries with a valid offset",
    async (page) => {
      expect((await listExams(get(`/api/exams?page=${page}`))).status).toBe(200)
      expect(
        (await listBank(get(`/api/question-bank?page=${page}`))).status
      ).toBe(200)
      for (const mock of [
        prismaMock.exam.findMany,
        prismaMock.questionBankItem.findMany,
      ]) {
        const { skip } = mock.mock.calls[0][0]
        expect(Number.isSafeInteger(skip)).toBe(true)
        expect(skip).toBeGreaterThanOrEqual(0)
      }
    }
  )

  it.each([
    ["abc", 20],
    ["0", 1],
    ["5", 5],
    ["1000", 100],
  ])("limit=%s takes %i exams", async (limit, take) => {
    await listExams(get(`/api/exams?limit=${limit}`))
    expect(prismaMock.exam.findMany.mock.calls[0][0].take).toBe(take)
  })
})

describe("question bank type filter", () => {
  it("answers 422 for an unknown type", async () => {
    const list = await listBank(get("/api/question-bank?type=garbage"))
    const file = await exportBank(get("/api/question-bank/export?type=garbage"))
    expect(list.status).toBe(422)
    expect(file.status).toBe(422)
    expect(prismaMock.questionBankItem.findMany).not.toHaveBeenCalled()
  })

  it("passes a known type through", async () => {
    await listBank(get("/api/question-bank?type=MATCHING"))
    expect(
      prismaMock.questionBankItem.findMany.mock.calls[0][0].where.type
    ).toBe("MATCHING")
  })
})
