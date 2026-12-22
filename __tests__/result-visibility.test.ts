import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

const { prismaMock, renderPdfMock } = vi.hoisted(() => ({
  prismaMock: {
    examSession: { findUnique: vi.fn(), findMany: vi.fn() },
  },
  renderPdfMock: vi.fn(),
}))

vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }))
vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: async () => ({
        user: { id: "student1", role: "STUDENT", name: "Ada" },
      }),
    },
  },
}))
vi.mock("@/lib/audit", () => ({ createAuditLog: vi.fn() }))
vi.mock("@/lib/finalize-session", () => ({ regradeFlaggedSessions: vi.fn() }))
vi.mock("@react-pdf/renderer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@react-pdf/renderer")>()),
  renderToBuffer: renderPdfMock,
}))
vi.mock("next/headers", () => ({ headers: async () => new Headers() }))
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`)
  },
  notFound: () => {
    throw new Error("notFound")
  },
}))
vi.mock("@/components/dashboard/page-header", () => ({
  PageHeader: () => null,
}))
vi.mock("@/components/exam-taking/join-exam-form", () => ({
  JoinExamForm: () => null,
}))

import type { ExamStatus } from "@/generated/prisma/client"
import { ResultsVisibilityControl } from "@/components/exams/results-visibility-control"
import { GET as printResult } from "@/app/api/sessions/[id]/print/route"
import StudentDashboardPage from "@/app/dashboard/student/page"
import StudentResultPage from "@/app/dashboard/student/results/[sessionId]/page"

type ExamState = {
  status: ExamStatus
  statusBeforeArchive: ExamStatus | null
  showResults: boolean
}

const exam = (state: ExamState) => ({
  id: "exam1",
  title: "Klausur",
  description: null,
  accessCode: "ABC123",
  timeLimitMin: 60,
  questions: [],
  ...state,
})

const examSession = (state: ExamState) => ({
  id: "session1",
  userId: "student1",
  examId: "exam1",
  status: "SUBMITTED",
  submittedAt: null,
  exam: exam(state),
  user: { name: "Ada", email: "ada@example.com" },
  answers: [],
  grades: [{ questionId: "q1", points: 3, maxPoints: 5, feedback: null }],
})

const released = (
  status: ExamStatus,
  statusBeforeArchive: ExamStatus | null
) => ({
  status,
  statusBeforeArchive,
  showResults: true,
})

const VISIBLE: [string, ExamState][] = [
  ["graded", released("GRADED", null)],
  ["archived after grading", released("ARCHIVED", "GRADED")],
  ["archived before the status was recorded", released("ARCHIVED", null)],
]
const HIDDEN: [string, ExamState][] = [
  ["closed", released("CLOSED", null)],
  ["archived before grading", released("ARCHIVED", "CLOSED")],
  [
    "graded but not released",
    { ...released("GRADED", null), showResults: false },
  ],
]

const openResultPage = () =>
  StudentResultPage({ params: Promise.resolve({ sessionId: "session1" }) })

const downloadPdf = () =>
  printResult(
    new NextRequest("http://localhost:3000/api/sessions/session1/print"),
    { params: Promise.resolve({ id: "session1" }) }
  )

async function dashboard(state: ExamState) {
  // Honour the query's `select`, as Prisma would: a status field the page
  // does not ask for must not reach it.
  prismaMock.examSession.findMany.mockImplementation(async (args) => {
    // Only the ids of submitted sessions, for clearing their leftovers.
    if (!args.include) return [{ id: "session1" }]
    return [
      {
        ...examSession(state),
        exam: Object.fromEntries(
          Object.entries(exam(state)).filter(
            ([key]) => args.include.exam.select[key]
          )
        ),
      },
    ]
  })
  return renderToStaticMarkup(await StudentDashboardPage())
}

beforeEach(() => {
  vi.clearAllMocks()
  renderPdfMock.mockResolvedValue(Buffer.from("%PDF-"))
})

describe.each(VISIBLE)("results of an exam that is %s", (_name, state) => {
  beforeEach(() => {
    prismaMock.examSession.findUnique.mockResolvedValue(examSession(state))
  })

  it("are shown on the dashboard, the result page and as PDF", async () => {
    expect(await dashboard(state)).toContain(
      'href="/dashboard/student/results/session1"'
    )
    await expect(openResultPage()).resolves.toBeTruthy()
    expect((await downloadPdf()).status).toBe(200)
  })
})

describe.each(HIDDEN)("results of an exam that is %s", (_name, state) => {
  beforeEach(() => {
    prismaMock.examSession.findUnique.mockResolvedValue(examSession(state))
  })

  it("are not linked from the dashboard", async () => {
    const html = await dashboard(state)
    expect(html).not.toContain("/dashboard/student/results/")
    expect(html).toContain(
      state.showResults ? "Wird noch bewertet" : "Noch nicht freigegeben"
    )
  })

  it("redirect away from the result page", async () => {
    await expect(openResultPage()).rejects.toThrow(
      "redirect:/dashboard/student"
    )
  })

  it("cannot be downloaded as PDF", async () => {
    expect((await downloadPdf()).status).toBe(409)
    expect(renderPdfMock).not.toHaveBeenCalled()
  })
})

describe("ResultsVisibilityControl after releasing results", () => {
  const badge = (
    examStatus: ExamStatus,
    statusBeforeArchive: ExamStatus | null
  ) =>
    renderToStaticMarkup(
      createElement(ResultsVisibilityControl, {
        examId: "exam1",
        initialShowResults: true,
        examStatus,
        statusBeforeArchive,
      })
    )

  it("does not call them public while grading is unfinished", () => {
    expect(badge("ARCHIVED", "CLOSED")).toContain("sichtbar nach Bewertung")
    expect(badge("ARCHIVED", "GRADED")).toContain("Ergebnisse öffentlich")
  })
})
