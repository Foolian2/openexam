// @vitest-environment happy-dom
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Inlined at build time in the app; read when the module is first imported.
const m = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_CAP_WIDGET_ENDPOINT = "/cap-api/key/"
  return {
    signIn: vi.fn(),
    signUp: vi.fn(),
    requestPasswordReset: vi.fn(),
    apiMutate: vi.fn(),
  }
})

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock("@/lib/auth-client", () => ({
  signIn: { email: m.signIn },
  signUp: { email: m.signUp },
  requestPasswordReset: m.requestPasswordReset,
}))
vi.mock("@/lib/api-mutate", () => ({ apiMutate: m.apiMutate }))
vi.mock("@/components/auth/passkey-signin-button", () => ({
  PasskeySignInButton: () => null,
}))
vi.mock("@/components/auth/microsoft-signin-button", () => ({
  MicrosoftSignInButton: () => null,
}))

import { CAPTCHA_LOAD_TIMEOUT_MS } from "@/components/auth/cap-widget"
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form"
import { LoginForm } from "@/components/auth/login-form"
import { RegisterForm } from "@/components/auth/register-form"
import { RegisterTeacherForm } from "@/components/auth/register-teacher-form"

const HINT = "Bitte bestätigen Sie zuerst «Ich bin ein Mensch»."

const widget = () => document.querySelector("cap-widget")!

/** What the Cap script does once its proof of work is accepted. */
function solve(token: string) {
  act(() => {
    widget().dispatchEvent(new CustomEvent("solve", { detail: { token } }))
  })
}

const headerToken = (call: unknown[]) =>
  (call[0] as { fetchOptions: { headers: Record<string, string> } })
    .fetchOptions.headers["x-captcha-response"]

const EMAIL = ["E-Mail-Adresse", "a.muster@schule.ch"]
const PASSWORD = ["Passwort", "Correct-horse-1"]
const ACCOUNT = [
  ["Name", "Anna Muster"],
  EMAIL,
  PASSWORD,
  ["Passwort bestätigen", "Correct-horse-1"],
]

const forms = [
  {
    name: "LoginForm",
    element: <LoginForm microsoftEnabled={false} />,
    button: "Anmelden",
    fields: [EMAIL, PASSWORD],
    privacy: false,
    send: m.signIn,
    failure: { error: { code: "INVALID_EMAIL_OR_PASSWORD", status: 401 } },
    tokenOf: headerToken,
  },
  {
    name: "RegisterForm",
    element: <RegisterForm microsoftEnabled={false} />,
    button: "Registrieren",
    fields: ACCOUNT,
    privacy: true,
    send: m.signUp,
    failure: { error: { code: "USER_ALREADY_EXISTS", status: 422 } },
    tokenOf: headerToken,
  },
  {
    name: "RegisterTeacherForm",
    element: <RegisterTeacherForm microsoftEnabled={false} />,
    button: "Lehrerkonto erstellen",
    fields: [...ACCOUNT, ["Lehrerzugangscode", "code-1234"]],
    privacy: true,
    send: m.apiMutate,
    failure: { ok: false, status: 403, message: "Falscher Code" },
    tokenOf: (call: unknown[]) =>
      (call[1] as { body: { captchaToken: string } }).body.captchaToken,
  },
  {
    name: "ForgotPasswordForm",
    element: <ForgotPasswordForm />,
    button: "Link senden",
    fields: [EMAIL],
    privacy: false,
    send: m.requestPasswordReset,
    failure: { error: { code: "UNKNOWN", status: 500 } },
    tokenOf: headerToken,
  },
]

async function fill(form: (typeof forms)[number]) {
  const user = userEvent.setup()
  for (const [label, value] of form.fields)
    await user.type(screen.getByLabelText(label), value)
  if (form.privacy) await user.click(screen.getByRole("checkbox"))
  return user
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe.each(forms)("$name captcha gate", (form) => {
  const submit = () => screen.getByRole("button", { name: form.button })

  it("holds the submit button and says why until the captcha is solved", async () => {
    render(form.element)
    const user = await fill(form)
    expect(submit()).toBeDisabled()
    expect(submit()).toHaveAccessibleDescription(HINT)
    expect(screen.getByRole("status")).toHaveTextContent(HINT)

    // Enter in a field must not slip past the disabled button either.
    await user.type(screen.getByLabelText("E-Mail-Adresse"), "{Enter}")
    expect(form.send).not.toHaveBeenCalled()

    solve("cap-token")
    expect(submit()).toBeEnabled()
    // Still mounted, so that the next hint is announced.
    expect(screen.getByRole("status")).toBeEmptyDOMElement()
  })

  it.each([
    ["refused", () => form.send.mockResolvedValue(form.failure)],
    ["lost", () => form.send.mockRejectedValue(new Error("Failed to fetch"))],
  ])(
    "asks for a new captcha after a %s attempt, since the token was spent",
    async (kind, arrange) => {
      // apiMutate reports network failures as a result instead of throwing.
      if (kind === "lost" && form.send === m.apiMutate) return
      arrange()
      render(form.element)
      const user = await fill(form)
      const spent = widget()
      solve("first")
      await user.click(submit())
      expect(await screen.findByRole("alert")).toBeInTheDocument()
      expect(submit()).toBeDisabled()
      expect(widget()).not.toBe(spent)

      solve("second")
      await user.click(submit())
      expect(form.send.mock.calls.map(form.tokenOf)).toEqual([
        "first",
        "second",
      ])
    }
  )
})

describe("captcha script that does not load", () => {
  afterEach(() => vi.useRealTimers())

  it("says so instead of pointing at a widget that never appears", () => {
    vi.useFakeTimers()
    render(<ForgotPasswordForm />)
    expect(screen.getByRole("status")).toHaveTextContent(HINT)
    act(() => vi.advanceTimersByTime(CAPTCHA_LOAD_TIMEOUT_MS))
    expect(screen.getByRole("status")).toHaveTextContent(
      /konnte nicht geladen werden/
    )
    expect(screen.getByRole("button", { name: "Link senden" })).toBeDisabled()
  })

  // Last: a custom element cannot be unregistered again.
  it("takes the message back when the script arrives late", async () => {
    vi.useFakeTimers()
    render(<ForgotPasswordForm />)
    act(() => vi.advanceTimersByTime(CAPTCHA_LOAD_TIMEOUT_MS))
    await act(async () => {
      customElements.define("cap-widget", class extends HTMLElement {})
    })
    expect(screen.getByRole("status")).toHaveTextContent(HINT)
  })
})

describe("CAPTCHA_GATE_ENABLED", () => {
  afterEach(() => vi.unstubAllEnvs())

  async function load(endpoint: string, disabled = "") {
    vi.resetModules()
    vi.stubEnv("NEXT_PUBLIC_CAP_WIDGET_ENDPOINT", endpoint)
    vi.stubEnv("NEXT_PUBLIC_CAPTCHA_DISABLED", disabled)
    return (await import("@/components/auth/cap-widget")).CAPTCHA_GATE_ENABLED
  }

  it("is on when the widget has an endpoint", async () => {
    expect(await load("/cap-api/key/")).toBe(true)
  })

  it("is off without an endpoint (the CI e2e build), so forms never wait on a token that cannot come", async () => {
    expect(await load("")).toBe(false)
  })

  it("is off when next.config.mjs disables the widget", async () => {
    expect(await load("/cap-api/key/", "true")).toBe(false)
  })
})
