import { betterAuth } from "better-auth"
import { memoryAdapter } from "better-auth/adapters/memory"
import { beforeEach, describe, expect, it, vi } from "vitest"

const { prismaMock, redisMock } = vi.hoisted(() => ({
  prismaMock: {
    user: { findUnique: vi.fn() },
    account: { findFirst: vi.fn() },
    session: { deleteMany: vi.fn() },
    $transaction: vi.fn(),
  },
  redisMock: { set: vi.fn(), del: vi.fn(), on: vi.fn(), disconnect: vi.fn() },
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
    auditLog: { create: vi.fn() },
  }
  let store: Map<string, string>
  let committed: boolean

  /**
   * A real better-auth on the same "Redis" as the script, so that the key
   * names the script writes are checked against the installed version.
   */
  function realAuth() {
    return betterAuth({
      secret: "create-teacher-contract-test-secret-0123456789",
      baseURL: "http://localhost:3000",
      database: memoryAdapter({
        user: [],
        session: [],
        account: [],
        verification: [],
      }),
      secondaryStorage: {
        get: async (key) => store.get(key) ?? null,
        set: async (key, value) => void store.set(key, value),
        delete: async (key) => void store.delete(key),
        getAndDelete: async (key) => {
          const value = store.get(key) ?? null
          store.delete(key)
          return value
        },
        increment: async () => 1,
      },
      emailAndPassword: { enabled: true },
    })
  }

  beforeEach(() => {
    vi.resetAllMocks()
    store = new Map()
    committed = false
    prismaMock.user.findUnique.mockResolvedValue({ id: "user1" })
    prismaMock.account.findFirst.mockResolvedValue({ id: "account1" })
    prismaMock.$transaction.mockImplementation(async (run) => {
      const result = await run(tx)
      committed = true
      return result
    })
    tx.session.findMany.mockResolvedValue([{ token: "t1" }, { token: "t2" }])
    redisMock.set.mockImplementation(async (key, value) => {
      expect(committed).toBe(true)
      store.set(key, value)
    })
    redisMock.del.mockImplementation(async (key) => {
      // Purging before the commit would let getSession re-read the old rows.
      expect(committed).toBe(true)
      return store.delete(key) ? 1 : 0
    })
  })

  it("ends every older better-auth session, also one the transaction missed", async () => {
    const auth = realAuth()
    const credentials = { email: options.email, password: TEST_PW }
    const signUp = await auth.api.signUpEmail({
      body: { ...credentials, name: "A B" },
      returnHeaders: true,
    })
    const userId = signUp.response.user.id
    const signIn = () =>
      auth.api.signInEmail({ body: credentials, returnHeaders: true })
    const isSignedIn = async ({ headers }: { headers: Headers }) =>
      (await auth.api.getSession({
        headers: new Headers({
          cookie: headers.get("set-cookie")!.split(";")[0],
        }),
      })) !== null
    const missed = await signIn()
    expect(await isSignedIn(signUp)).toBe(true)
    expect(await isSignedIn(missed)).toBe(true)

    prismaMock.user.findUnique.mockResolvedValue({ id: userId })
    tx.session.findMany.mockResolvedValue([{ token: signUp.response.token }])
    await new Promise((r) => setTimeout(r, 5))
    expect(await createTeacher(options)).toBe("password-reset")

    expect(await isSignedIn(signUp)).toBe(false)
    expect(await isSignedIn(missed)).toBe(false)
    expect(store.has(`active-sessions-${userId}`)).toBe(false)
    await new Promise((r) => setTimeout(r, 5))
    expect(await isSignedIn(await signIn())).toBe(true)
  })

  it("deletes the rows ws-backend reads, before and after the commit", async () => {
    await createTeacher(options)
    expect(tx.session.deleteMany).toHaveBeenCalledWith({
      where: { userId: "user1" },
    })
    expect(prismaMock.session.deleteMany).toHaveBeenCalledWith({
      where: { userId: "user1", createdAt: { lt: expect.any(Date) } },
    })
    // Or the script would not exit.
    expect(redisMock.disconnect).toHaveBeenCalled()
  })

  it("records the reset in the audit log", async () => {
    await createTeacher(options)
    expect(tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "PASSWORD_RESET_COMPLETED",
        entityId: "user1",
      }),
    })
  })

  it("says so when Redis is unreachable", async () => {
    redisMock.set.mockRejectedValue(new Error("ECONNREFUSED"))
    redisMock.del.mockRejectedValue(new Error("ECONNREFUSED"))
    expect(await createTeacher(options)).toBe("password-reset-sessions-kept")
    expect(committed).toBe(true)
    expect(redisMock.disconnect).toHaveBeenCalled()
  })
})
