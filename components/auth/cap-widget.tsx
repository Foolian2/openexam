"use client"

import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react"

// Same SSR-safe "is this client-rendered yet" pattern as
// components/theme-toggle.tsx's useMounted.
function useMounted() {
  return useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  )
}

declare module "react" {
  // Module augmentation for a custom element requires the `namespace` form —
  // there's no ES2015-module equivalent for extending JSX.IntrinsicElements.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      "cap-widget": React.DetailedHTMLProps<
        React.HTMLAttributes<HTMLElement> & {
          "data-cap-api-endpoint"?: string
          "data-cap-lang"?: string
          "data-cap-i18n-verify-aria-label"?: string
        },
        HTMLElement
      >
    }
  }
}

/**
 * Whether the auth forms hold their submit button until the widget has
 * produced a token. Without a token the request carries an empty
 * `x-captcha-response` and the server rejects it with a 400, which users saw
 * as a failed login when they clicked before solving the widget.
 *
 * This is about the browser only: the server decides for itself whether it
 * demands a captcha (DISABLE_CAPTCHA). Off when there is no endpoint to solve
 * against (the CI e2e build) or when next.config.mjs disables the widget
 * (`next dev` with DISABLE_CAPTCHA=true), so a form there never waits for a
 * token that cannot arrive. Both values are inlined at build time.
 */
export const CAPTCHA_GATE_ENABLED =
  process.env.NEXT_PUBLIC_CAPTCHA_DISABLED !== "true" &&
  Boolean(process.env.NEXT_PUBLIC_CAP_WIDGET_ENDPOINT)

/** How long the widget script may take before the form reports it missing. */
export const CAPTCHA_LOAD_TIMEOUT_MS = 10_000

/**
 * The captcha state of one auth form. Render `<CapWidget>` and
 * `<CaptchaPendingHint>` with the returned gate and spread `submitProps` onto
 * the submit button.
 *
 * Cap tokens are single-use, and the server spends one on every attempt, even
 * a failed one (wrong password, duplicate email). Call `reset` after each
 * failure: it drops the token and remounts the widget for a fresh one.
 */
export function useCaptchaGate(isSubmitting: boolean) {
  const [token, setToken] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [unavailable, setUnavailable] = useState(false)
  const hintId = useId()
  const pending = CAPTCHA_GATE_ENABLED && !token

  // A blocked or unreachable CDN leaves no widget to confirm. The element is
  // registered by the script, so its definition is the signal that it loaded.
  useEffect(() => {
    if (!CAPTCHA_GATE_ENABLED) return
    const timer = setTimeout(
      () => setUnavailable(true),
      CAPTCHA_LOAD_TIMEOUT_MS
    )
    void customElements.whenDefined("cap-widget").then(() => {
      clearTimeout(timer)
      setUnavailable(false)
    })
    return () => clearTimeout(timer)
  }, [])

  return {
    token: token ?? "",
    attempt,
    setToken,
    hintId,
    pending,
    unavailable,
    reset() {
      setToken(null)
      setAttempt((n) => n + 1)
    },
    submitProps: {
      disabled: isSubmitting || pending,
      "aria-describedby": pending ? hintId : undefined,
    },
  }
}

type CaptchaGate = ReturnType<typeof useCaptchaGate>

/**
 * Says why the gate holds the submit button; a disabled button alone gives no
 * reason. The live region stays mounted, because screen readers only announce
 * changes inside one that already exists.
 */
export function CaptchaPendingHint({ gate }: { gate: CaptchaGate }) {
  if (!CAPTCHA_GATE_ENABLED) return null
  return (
    <p
      id={gate.hintId}
      role="status"
      className="text-center text-sm text-muted-foreground"
    >
      {gate.pending &&
        (gate.unavailable
          ? "Die Sicherheitsprüfung konnte nicht geladen werden. Bitte laden Sie die Seite neu oder prüfen Sie, ob Ihr Netzwerk oder ein Werbeblocker sie blockiert."
          : "Bitte bestätigen Sie zuerst «Ich bin ein Mensch».")}
    </p>
  )
}

/**
 * Cap (trycap.dev) invisible proof-of-work widget. Renders nothing visible
 * on success — the gate receives the token to attach as the
 * `x-captcha-response` header on the next request. NEXT_PUBLIC_CAP_WIDGET_ENDPOINT
 * already has the site key baked in (see .env.example) — it's public, unlike
 * the server-side secret key.
 */
export function CapWidget({ gate }: { gate: CaptchaGate }) {
  // Keyed here, not in each form, so that a reset always remounts the widget.
  return <CapWidgetElement key={gate.attempt} onSolve={gate.setToken} />
}

function CapWidgetElement({ onSolve }: { onSolve: (token: string) => void }) {
  const ref = useRef<HTMLElement>(null)
  // The custom element upgrades itself post-mount and injects a hidden
  // <input name="cap-token">, which the server never rendered — mounting it
  // only after the client's first paint keeps it out of the SSR diff
  // entirely instead of causing a hydration mismatch.
  const mounted = useMounted()

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const handleSolve = (e: Event) => {
      const token = (e as CustomEvent<{ token: string }>).detail?.token
      if (token) onSolve(token)
    }
    el.addEventListener("solve", handleSolve)
    return () => el.removeEventListener("solve", handleSolve)
  }, [onSolve, mounted])

  if (!mounted || !CAPTCHA_GATE_ENABLED) return null

  return (
    <>
      {/* Pinned version — see .env.example note on rebuilding when it changes.
          Regenerate the hash on every version bump:
          curl -fsSL <url> | openssl dgst -sha384 -binary | openssl base64 -A */}
      <script
        src="https://cdn.jsdelivr.net/npm/cap-widget@0.1.69/cap.min.js"
        integrity="sha384-rUhgADsCWGL/OZbESx5emY1HFSQQ0XjeitUhXJi7xgRGT5u0tKKQ3jaxc3Lnfwq8"
        crossOrigin="anonymous"
        async
      />
      <cap-widget
        ref={ref}
        data-cap-api-endpoint={process.env.NEXT_PUBLIC_CAP_WIDGET_ENDPOINT}
        // The widget otherwise follows the browser language, not the page's
        // lang="de". Its default aria-label also omits the visible text
        // ("Ich bin ein Mensch"), which breaks WCAG 2.5.3 (label in name)
        // for voice-control users, so the label starts with that text.
        data-cap-lang="de"
        data-cap-i18n-verify-aria-label="Ich bin ein Mensch – klicken, um zu bestätigen"
      />
    </>
  )
}
