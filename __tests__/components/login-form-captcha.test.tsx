// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({
  required: true,
  signInEmail: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock("@/lib/auth-client", () => ({
  signIn: { email: (...args: unknown[]) => m.signInEmail(...args) },
}))
vi.mock("@/components/auth/passkey-signin-button", () => ({
  PasskeySignInButton: () => null,
}))
vi.mock("@/components/auth/microsoft-signin-button", () => ({
  MicrosoftSignInButton: () => null,
}))
// The real widget loads Cap from a CDN; this stand-in hands the form a token
// on click, the same callback the real one fires on "solve".
vi.mock("@/components/auth/cap-widget", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/components/auth/cap-widget")>()
  return {
    CaptchaPendingHint: real.CaptchaPendingHint,
    get CAPTCHA_REQUIRED() {
      return m.required
    },
    CapWidget: ({ onSolve }: { onSolve: (token: string) => void }) => (
      <button type="button" onClick={() => onSolve("cap-token")}>
        Ich bin ein Mensch
      </button>
    ),
  }
})

import { LoginForm } from "@/components/auth/login-form"

async function fillCredentials() {
  const user = userEvent.setup()
  await user.type(screen.getByLabelText("E-Mail-Adresse"), "lehrer@schule.ch")
  await user.type(screen.getByLabelText("Passwort"), "correct-horse-battery")
  return user
}

beforeEach(() => {
  m.required = true
  m.signInEmail.mockReset()
  m.signInEmail.mockResolvedValue({ error: null })
})

describe("LoginForm captcha gate", () => {
  it("holds the submit button and says why until the captcha is solved", async () => {
    render(<LoginForm microsoftEnabled={false} />)
    const user = await fillCredentials()
    const submit = screen.getByRole("button", { name: "Anmelden" })

    expect(submit).toBeDisabled()
    expect(
      screen.getByText("Bitte bestätigen Sie zuerst «Ich bin ein Mensch».")
    ).toBeInTheDocument()
    expect(submit).toHaveAttribute("aria-describedby", "login-captcha-pending")

    // Enter in a field must not slip past the disabled button either.
    await user.type(screen.getByLabelText("Passwort"), "{Enter}")
    expect(m.signInEmail).not.toHaveBeenCalled()
  })

  it("sends the solved token with the sign-in", async () => {
    render(<LoginForm microsoftEnabled={false} />)
    const user = await fillCredentials()
    await user.click(screen.getByRole("button", { name: "Ich bin ein Mensch" }))

    const submit = screen.getByRole("button", { name: "Anmelden" })
    expect(submit).toBeEnabled()
    expect(
      screen.queryByText("Bitte bestätigen Sie zuerst «Ich bin ein Mensch».")
    ).not.toBeInTheDocument()

    await user.click(submit)
    expect(m.signInEmail).toHaveBeenCalledTimes(1)
    expect(m.signInEmail.mock.calls[0][0]).toMatchObject({
      fetchOptions: { headers: { "x-captcha-response": "cap-token" } },
    })
  })

  it("holds the button again after a failed attempt, since the token was spent", async () => {
    m.signInEmail.mockResolvedValue({
      error: { code: "INVALID_EMAIL_OR_PASSWORD", status: 401 },
    })
    render(<LoginForm microsoftEnabled={false} />)
    const user = await fillCredentials()
    await user.click(screen.getByRole("button", { name: "Ich bin ein Mensch" }))
    await user.click(screen.getByRole("button", { name: "Anmelden" }))

    expect(await screen.findByRole("alert")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Anmelden" })).toBeDisabled()
  })

  it("does not hold the button when no captcha is configured", async () => {
    m.required = false
    render(<LoginForm microsoftEnabled={false} />)
    const user = await fillCredentials()
    const submit = screen.getByRole("button", { name: "Anmelden" })
    expect(submit).toBeEnabled()
    await user.click(submit)
    expect(m.signInEmail).toHaveBeenCalledTimes(1)
  })
})

describe("CAPTCHA_REQUIRED", () => {
  async function load(env: Record<string, string | undefined>) {
    vi.resetModules()
    vi.unstubAllEnvs()
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
    vi.doUnmock("@/components/auth/cap-widget")
    const mod = await import("@/components/auth/cap-widget")
    vi.unstubAllEnvs()
    return mod.CAPTCHA_REQUIRED
  }

  it("is on when the widget has an endpoint", async () => {
    expect(
      await load({ NEXT_PUBLIC_CAP_WIDGET_ENDPOINT: "/cap-api/key/" })
    ).toBe(true)
  })

  it("is off without an endpoint (the CI e2e build), so forms never wait on a token that cannot come", async () => {
    expect(await load({ NEXT_PUBLIC_CAP_WIDGET_ENDPOINT: "" })).toBe(false)
  })

  it("is off when the widget is disabled", async () => {
    expect(
      await load({
        NEXT_PUBLIC_CAP_WIDGET_ENDPOINT: "/cap-api/key/",
        NEXT_PUBLIC_CAPTCHA_DISABLED: "true",
      })
    ).toBe(false)
  })
})
