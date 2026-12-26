import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

/**
 * Every route that answers with a full Exam row must leave out the SEB
 * secrets, the way GET /api/exams/[id] does.
 */
const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    exam: {
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
    },
    examSession: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
      count: vi.fn(),
    },
    auditLog: { createMany: vi.fn() },
    question: { findMany: vi.fn(), createMany: vi.fn(), count: vi.fn() },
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
vi.mock("@/lib/redis", () => ({ redis: { publish: vi.fn() } }))
vi.mock("@/lib/finalize-session", () => ({
  finalizeSession: vi.fn(),
  regradeFlaggedSessions: vi.fn(),
}))

import * as examsRoute from "@/app/api/exams/route"
import * as examRoute from "@/app/api/exams/[id]/route"
import * as publishRoute from "@/app/api/exams/[id]/publish/route"
import * as activateRoute from "@/app/api/exams/[id]/activate/route"
import * as closeRoute from "@/app/api/exams/[id]/close/route"
import * as markGradedRoute from "@/app/api/exams/[id]/mark-graded/route"
import * as showResultsRoute from "@/app/api/exams/[id]/show-results/route"
import * as archiveRoute from "@/app/api/exams/[id]/archive/route"
import * as duplicateRoute from "@/app/api/exams/[id]/duplicate/route"
import * as folderRoute from "@/app/api/exams/[id]/folder/route"

vi.mock("next/headers", () => ({ headers: async () => new Headers() }))
vi.mock("next/navigation", () => ({
  redirect: vi.fn(),
  notFound: vi.fn(),
  useRouter: vi.fn(),
}))

const ID = "c000000000000000000000001"

function row(status: string) {
  return {
    id: ID,
    title: "Prüfung",
    creatorId: "t1",
    status,
    sebRequired: false,
    sebQuitPassword: "SECRET-quit",
    sebConfigKey: "SECRET-key",
    sebExamKeySalt: "SECRET-salt",
    _count: { questions: 1 },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  prismaMock.$transaction.mockImplementation((arg: unknown) =>
    typeof arg === "function" ? arg(prismaMock) : Promise.all(arg as never)
  )
  prismaMock.exam.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.examSession.findMany.mockResolvedValue([])
  prismaMock.examSession.updateMany.mockResolvedValue({ count: 0 })
  prismaMock.examSession.count.mockResolvedValue(0)
  prismaMock.question.findMany.mockResolvedValue([])
  prismaMock.question.count.mockResolvedValue(1)
})

type Handler = (
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) => Promise<Response>

const cases: [string, Handler, string, string, unknown?][] = [
  [
    "create",
    examsRoute.POST as Handler,
    "POST",
    "DRAFT",
    { title: "Prüfung", timeLimitMin: 60 },
  ],
  ["update", examRoute.PATCH, "PATCH", "DRAFT", { title: "Neu" }],
  ["publish", publishRoute.POST, "POST", "DRAFT"],
  ["activate", activateRoute.POST, "POST", "PUBLISHED"],
  ["close", closeRoute.POST, "POST", "ACTIVE"],
  ["mark-graded", markGradedRoute.POST, "POST", "CLOSED"],
  [
    "show-results",
    showResultsRoute.PATCH,
    "PATCH",
    "GRADED",
    { showResults: true },
  ],
  ["archive", archiveRoute.POST, "POST", "CLOSED"],
  ["unarchive", archiveRoute.DELETE, "DELETE", "ARCHIVED"],
  ["duplicate", duplicateRoute.POST, "POST", "DRAFT"],
  ["folder", folderRoute.PATCH, "PATCH", "DRAFT", { folderId: null }],
]

describe("exam responses never carry SEB secrets", () => {
  it.each(cases)("%s", async (_name, handler, method, status, body) => {
    const exam = row(status)
    prismaMock.exam.findUnique.mockResolvedValue(exam)
    prismaMock.exam.findUniqueOrThrow.mockResolvedValue(exam)
    prismaMock.exam.update.mockResolvedValue(exam)
    prismaMock.exam.create.mockResolvedValue(exam)
    prismaMock.$queryRaw.mockResolvedValue([exam])

    const res = await handler(
      new NextRequest(`http://localhost:3000/api/exams/${ID}`, {
        method,
        headers: {
          origin: "http://localhost:3000",
          "content-type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      { params: Promise.resolve({ id: ID }) }
    )
    const text = await res.text()

    expect(res.status, text).toBeLessThan(300)
    expect(JSON.parse(text).exam).toMatchObject({ id: ID, title: "Prüfung" })
    expect(text).not.toContain("SECRET")
  })

  it("nor does the edit page hand them to the client component", async () => {
    prismaMock.exam.findUnique.mockResolvedValue(row("DRAFT"))
    const { default: EditExamPage } =
      await import("@/app/dashboard/teacher/exams/[id]/edit/page")
    const page = await EditExamPage({ params: Promise.resolve({ id: ID }) })
    const serialized = JSON.stringify(page)
    expect(serialized).toContain(ID)
    expect(serialized).not.toContain("SECRET")
  })
})
