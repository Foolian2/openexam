import { beforeEach, describe, expect, it, vi } from "vitest"

const { prismaMock, redisMock } = vi.hoisted(() => ({
  prismaMock: {
    user: { findUnique: vi.fn() },
    account: { findFirst: vi.fn() },
    $transaction: vi.fn(),
  },
  redisMock: { get: vi.fn(), del: vi.fn(), on: vi.fn(), disconnect: vi.fn() },
}))

vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }))
vi.mock("@/lib/redis", () => ({ redis: redisMock }))
vi.mock("better-auth/crypto", () => ({
  hashPassword: vi.fn(async () => "hashed"),
}))

import {
  createTeacher,
  MIN_PASSWORD_LENGTH,
  parseCreateTeacherArgs,
} from "../scripts/create-teacher"

const TEST_PW = "correct-horse-battery"

describe("parseCreateTeacherArgs", () => {
  it("parses flags, lowercases the email and defaults the role to TEACHER", () => {
    const result = parseCreateTeacherArgs(
      ["--email", "Anna.Muster@Example-School.CH", "--name", "Anna Muster"],
      { TEACHER_PASSWORD: TEST_PW }
    )
    expect(result).toEqual({
      ok: true,
      options: {
        email: "anna.muster@example-school.ch",
        name: "Anna Muster",
        role: "TEACHER",
        password: TEST_PW,
        resetPassword: false,
      },
    })
  })

  it("accepts --flag=value and a lowercase role", () => {
    const result = parseCreateTeacherArgs(
      ["--email=a@b.ch", "--name=Admin Person", "--role=admin"],
      { TEACHER_PASSWORD: TEST_PW }
    )
    expect(result.ok && result.options.role).toBe("ADMIN")
  })

  it("never reads the password from argv", () => {
    const result = parseCreateTeacherArgs(
      ["--email", "a@b.ch", "--name", "A B", "--password", TEST_PW],
      {}
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors).toContain("unknown argument: --password")
      expect(result.errors).toContain(
        "TEACHER_PASSWORD must be set in the environment"
      )
    }
  })

  it("rejects short passwords, bad emails and unknown roles", () => {
    const result = parseCreateTeacherArgs(
      ["--email", "not-an-email", "--name", "A B", "--role", "STUDENT"],
      { TEACHER_PASSWORD: "x".repeat(MIN_PASSWORD_LENGTH - 1) }
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors).toEqual(
        expect.arrayContaining([
          "--email must be a valid email address",
          "--role must be TEACHER or ADMIN",
          `TEACHER_PASSWORD needs at least ${MIN_PASSWORD_LENGTH} characters`,
        ])
      )
    }
  })

  it("reports missing --email and --name", () => {
    const result = parseCreateTeacherArgs([], { TEACHER_PASSWORD: TEST_PW })
    expect(result).toEqual({
      ok: false,
      errors: ["--email is required", "--name is required"],
    })
  })

  it("does not need --name for a password reset", () => {
    const result = parseCreateTeacherArgs(
      ["--email", "a@b.ch", "--reset-password"],
      { TEACHER_PASSWORD: TEST_PW }
    )
    expect(result.ok && result.options.resetPassword).toBe(true)
  })
})

describe("createTeacher --reset-password", () => {
  const options = {
    email: "a@b.ch",
    role: "TEACHER" as const,
    password: TEST_PW,
    resetPassword: true,
  }
  const tx = {
    account: { update: vi.fn(), create: vi.fn() },
    user: { update: vi.fn() },
    session: { findMany: vi.fn(), deleteMany: vi.fn() },
  }
  let committed: boolean

  beforeEach(() => {
    vi.resetAllMocks()
    committed = false
    prismaMock.user.findUnique.mockResolvedValue({ id: "user1" })
    prismaMock.account.findFirst.mockResolvedValue({ id: "account1" })
    prismaMock.$transaction.mockImplementation(async (run) => {
      const result = await run(tx)
      committed = true
      return result
    })
    tx.session.findMany.mockResolvedValue([{ token: "t1" }, { token: "t2" }])
    redisMock.get.mockResolvedValue(null)
    redisMock.del.mockImplementation(async () => {
      // Purging before the commit would let getSession re-read the old rows.
      expect(committed).toBe(true)
      return 1
    })
  })

  it("removes the Redis session snapshots better-auth reads first", async () => {
    expect(await createTeacher(options)).toBe("password-reset")
    expect(tx.session.deleteMany).toHaveBeenCalledWith({
      where: { userId: "user1" },
    })
    expect(redisMock.del.mock.calls).toEqual([["t1"], ["t2"]])
    // Or the script would not exit.
    expect(redisMock.disconnect).toHaveBeenCalled()
  })

  it("also purges the tokens in better-auth's list, so a rerun after a failed purge works", async () => {
    tx.session.findMany.mockResolvedValue([])
    redisMock.get.mockResolvedValue(
      JSON.stringify([{ token: "left-over", expiresAt: 1 }])
    )
    expect(await createTeacher(options)).toBe("password-reset")
    expect(redisMock.get).toHaveBeenCalledWith("active-sessions-user1")
    expect(redisMock.del.mock.calls).toEqual([["left-over"]])
  })

  it("says so when Redis is unreachable", async () => {
    redisMock.get.mockRejectedValue(new Error("ECONNREFUSED"))
    redisMock.del.mockRejectedValue(new Error("ECONNREFUSED"))
    expect(await createTeacher(options)).toBe("password-reset-sessions-kept")
    expect(committed).toBe(true)
    expect(redisMock.disconnect).toHaveBeenCalled()
  })
})
