// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({ findUnique: vi.fn() }))
vi.mock("next/headers", () => ({ headers: async () => new Headers() }))
vi.mock("next/navigation", () => ({ redirect: vi.fn() }))
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => ({ user: { id: "u" } }) } },
}))
vi.mock("@/lib/prisma", () => ({
  prisma: { examSession: { findUnique: m.findUnique } },
}))

import ExamCompletePage from "@/app/exam/[id]/complete/page"

const KEY = "openexam:pending:s1:tab"

beforeEach(() => {
  // Node 26 defines its own localStorage global, undefined without a backing
  // file, which hides happy-dom's.
  vi.stubGlobal("localStorage", new Storage())
  localStorage.setItem(KEY, "{}")
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

async function renderPage(status: string) {
  m.findUnique.mockResolvedValue({
    id: "s1",
    status,
    submittedAt: new Date(),
    exam: { title: "Klausur", sebRequired: false },
  })
  render(await ExamCompletePage({ params: Promise.resolve({ id: "e" }) }))
}

it.each(["SUBMITTED", "AUTO_SUBMITTED"])(
  "removes leftover answers of a session that is %s",
  async (status) => {
    localStorage.setItem("openexam:pending:s2:tab", "{}")
    await renderPage(status)
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(localStorage.getItem("openexam:pending:s2:tab")).not.toBeNull()
  }
)

it("keeps them while the session is not submitted", async () => {
  await renderPage("IN_PROGRESS")
  expect(localStorage.getItem(KEY)).not.toBeNull()
})
