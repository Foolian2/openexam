import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

/** Released results are for submitted sessions only, also by direct URL. */
const m = vi.hoisted(() => ({ session: { findUnique: vi.fn() } }))
vi.mock("@/lib/prisma", () => ({ prisma: { examSession: m.session } }))
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => ({ user: { id: "student" } }) } },
}))
vi.mock("@/lib/api-auth", () => ({
  requireSession: async () => ({ user: { id: "student" } }),
}))
vi.mock("@/lib/audit", () => ({ createAuditLog: vi.fn() }))
vi.mock("@/lib/finalize-session", () => ({ regradeFlaggedSessions: vi.fn() }))
vi.mock("next/headers", () => ({ headers: async () => new Headers() }))
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`)
  },
  notFound: () => {
    throw new Error("not found")
  },
}))

function serve(status: string) {
  m.session.findUnique.mockResolvedValue({
    id: "s1",
    userId: "student",
    status,
    submittedAt: null,
    user: { name: "Ada", email: "ada@example.com" },
    exam: {
      id: "e1",
      title: "Klausur",
      status: "GRADED",
      showResults: true,
      questions: [],
    },
    answers: [],
    grades: [],
  })
}

const openPage = async () => {
  const { default: Page } =
    await import("@/app/dashboard/student/results/[sessionId]/page")
  return Page({ params: Promise.resolve({ sessionId: "s1" }) })
}
const print = async () => {
  const { GET } = await import("@/app/api/sessions/[id]/print/route")
  return GET(new NextRequest("http://localhost/api/sessions/s1/print"), {
    params: Promise.resolve({ id: "s1" }),
  })
}

beforeEach(() => vi.clearAllMocks())

describe("results of a graded exam", () => {
  it.each(["WAITING", "IN_PROGRESS", "LOCKED"])(
    "are refused for a %s session",
    async (status) => {
      serve(status)
      await expect(openPage()).rejects.toThrow("redirect /dashboard/student")
      expect((await print()).status).toBe(409)
    }
  )

  it("are shown for a submitted one", async () => {
    serve("SUBMITTED")
    await expect(openPage()).resolves.toBeTruthy()
    expect((await print()).status).toBe(200)
  })
})
