import { useCallback, useEffect, useRef, useState } from "react"

import { roomLifecycleDiagnostics } from "../common/roomLifecycleDiagnostics"
import { TURNSTILE_ACTION } from "../common/turnstile"

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: string | HTMLElement,
        options: Record<string, unknown>
      ) => string
      execute: (
        container: string | HTMLElement,
        options?: Record<string, unknown>
      ) => void
      reset: (widgetId?: string) => void
      remove: (widgetId?: string) => void
    }
  }
}

const TURNSTILE_SCRIPT_SRC =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"

// Cloudflare's published "always passes" test sitekey. Used automatically
// when NEXT_PUBLIC_TURNSTILE_SITE_KEY is not configured (local dev).
const TURNSTILE_SITEKEY =
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? "1x00000000000000000000AA"

// Build-time kill switch for fully offline/local stacks: bake
// NEXT_PUBLIC_TURNSTILE_DISABLED=1 and the widget never loads while
// requestToken() resolves immediately with a placeholder. The placeholder
// itself proves nothing: the server skips Siteverify only through its own
// explicit TURNSTILE_DISABLED bypass. Production builds set neither, so real
// verification is untouched.

let scriptPromise: Promise<void> | null = null

function loadTurnstileScript(): Promise<void> {
  if (typeof window === "undefined")
    return Promise.reject(new Error("turnstile_unavailable"))
  if (window.turnstile) {
    roomLifecycleDiagnostics.recordTurnstileStage("turnstile_script_ready")
    return Promise.resolve()
  }
  if (!scriptPromise) {
    // Always create a brand-new <script> element for this attempt. Reusing
    // whatever the DOM happens to have is what caused the retry hang: a
    // previously-failed element has already fired its one-shot "error"
    // event, so listeners attached to it after the fact never fire and the
    // returned promise never settles.
    scriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script")
      script.src = TURNSTILE_SCRIPT_SRC
      script.async = true
      script.defer = true
      const onReady = () => {
        roomLifecycleDiagnostics.recordTurnstileStage("turnstile_script_ready")
        resolve()
      }
      const onFail = () => {
        script.removeEventListener("load", onReady)
        script.removeEventListener("error", onFail)
        script.remove()
        scriptPromise = null
        roomLifecycleDiagnostics.recordTurnstileStage("turnstile_script_error")
        reject(new Error("turnstile_script_failed"))
      }
      script.addEventListener("load", onReady, { once: true })
      script.addEventListener("error", onFail, { once: true })
      document.head.appendChild(script)
    })
  }
  return scriptPromise
}

export type TurnstileStatus = "idle" | "loading" | "verifying" | "error"

interface Settlement {
  resolve: (token: string) => void
  reject: (error: Error) => void
}

/**
 * Action-scoped Turnstile challenge. Unlike a page-wide gate, this renders a
 * bounded (appearance: interaction-only) widget that stays invisible unless
 * Cloudflare decides interaction is required, and only runs a challenge when
 * requestToken() is called. Every call resets the widget first, so a token
 * is never reused across two protected actions.
 */
export function useTurnstile() {
  const containerRef = useRef<HTMLDivElement>(null)
  const widgetIdRef = useRef<string | null>(null)
  const renderedContainerRef = useRef<HTMLDivElement | null>(null)
  const settlementRef = useRef<Settlement | null>(null)
  const pendingRef = useRef<Promise<string> | null>(null)
  const mountedRef = useRef(true)
  const [status, setStatus] = useState<TurnstileStatus>("idle")
  // True while Cloudflare is showing an interactive challenge that the Human
  // must see and click. The owning screen uses this to keep the widget
  // container visible instead of hiding it off-screen.
  const [interactive, setInteractive] = useState(false)

  // Tears down the actual Cloudflare-owned widget UI (which is not
  // guaranteed to live only inside our container element — Turnstile can
  // position it as a body-level overlay) and clears the id so the next
  // ensureWidget() call always renders a genuinely fresh widget rather than
  // reusing one that has already settled.
  const removeWidget = useCallback(() => {
    const ts = window.turnstile
    const widgetId = widgetIdRef.current
    widgetIdRef.current = null
    renderedContainerRef.current = null
    if (widgetId && ts) {
      try {
        ts.remove(widgetId)
      } catch {
        // The widget may already be gone (e.g. script never finished loading).
      }
    }
  }, [])

  const settle = useCallback(
    (token?: string, error?: Error) => {
      const settlement = settlementRef.current
      settlementRef.current = null
      if (!settlement) return
      // Every settlement — success or failure — is terminal for this widget
      // instance: a completed challenge must not linger visibly once the
      // protected action has resolved, and a failed one must not be reused
      // by a retry (see requestToken()'s reset-before-execute comment).
      removeWidget()
      if (!mountedRef.current) return
      setInteractive(false)
      if (error) {
        setStatus("error")
        settlement.reject(error)
      } else {
        setStatus("idle")
        settlement.resolve(token as string)
      }
    },
    [removeWidget]
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      removeWidget()
      settlementRef.current = null
      pendingRef.current = null
    }
  }, [removeWidget])

  const ensureWidget = useCallback(async (): Promise<string> => {
    const existingContainer = containerRef.current
    if (widgetIdRef.current) {
      if (
        existingContainer &&
        renderedContainerRef.current === existingContainer
      )
        return widgetIdRef.current
      removeWidget()
    }
    setStatus("loading")
    await loadTurnstileScript()
    const ts = window.turnstile
    const container = containerRef.current
    if (!ts || !container) throw new Error("turnstile_unavailable")
    const widgetId = ts.render(container, {
      sitekey: TURNSTILE_SITEKEY,
      // #406: the Worker requires Siteverify to echo this action back, so a
      // token minted by any other widget on this sitekey is not accepted for
      // a fresh Human session.
      action: TURNSTILE_ACTION,
      appearance: "interaction-only",
      execution: "execute",
      retry: "auto",
      "retry-interval": 1500,
      "refresh-expired": "manual",
      "before-interactive-callback": () => {
        if (mountedRef.current) setInteractive(true)
      },
      "after-interactive-callback": () => {
        if (mountedRef.current) setInteractive(false)
      },
      callback: (token: string) => {
        roomLifecycleDiagnostics.recordTurnstileStage("turnstile_success")
        settle(token)
      },
      "error-callback": (errorCode: unknown) => {
        roomLifecycleDiagnostics.recordTurnstileError(errorCode)
        settle(undefined, new Error("turnstile_error"))
        return false
      },
      "expired-callback": () => {
        roomLifecycleDiagnostics.recordTurnstileStage("turnstile_expired")
        settle(undefined, new Error("turnstile_expired"))
      },
      "timeout-callback": () => {
        roomLifecycleDiagnostics.recordTurnstileStage("turnstile_timeout")
        settle(undefined, new Error("turnstile_timeout"))
      },
    })
    widgetIdRef.current = widgetId
    renderedContainerRef.current = container
    roomLifecycleDiagnostics.recordTurnstileStage("turnstile_widget_rendered")
    return widgetId
  }, [removeWidget, settle])

  // If React swaps the container DOM node while a widget exists, the old
  // Cloudflare widget is orphaned. Tear it down and, for an in-flight
  // requestToken(), render and execute a fresh widget in the new container so
  // the pending promise settles instead of stranding pendingRef.
  useEffect(() => {
    const container = containerRef.current
    const renderedContainer = renderedContainerRef.current
    if (!widgetIdRef.current || renderedContainer === container) return
    const hadSettlement = settlementRef.current !== null
    removeWidget()
    if (!container) {
      if (hadSettlement)
        settle(undefined, new Error("turnstile_container_changed"))
      return
    }
    if (!hadSettlement) return
    void (async () => {
      try {
        const widgetId = await ensureWidget()
        const ts = window.turnstile
        const activeContainer = containerRef.current
        if (!ts || !activeContainer || !settlementRef.current) return
        ts.reset(widgetId)
        roomLifecycleDiagnostics.recordTurnstileStage("turnstile_execute")
        ts.execute(activeContainer)
      } catch (err) {
        settle(
          undefined,
          err instanceof Error ? err : new Error("turnstile_container_changed")
        )
      }
    })()
  })

  /** Resolves with a freshly generated, single-use Turnstile token. */
  const requestToken = useCallback((): Promise<string> => {
    if (pendingRef.current) return pendingRef.current
    if (process.env.NEXT_PUBLIC_TURNSTILE_DISABLED === "1")
      return Promise.resolve("turnstile-disabled")

    const run = async (): Promise<string> => {
      const widgetId = await ensureWidget()
      const ts = window.turnstile
      const container = containerRef.current
      if (!ts || !container) throw new Error("turnstile_unavailable")
      return await new Promise<string>((resolve, reject) => {
        settlementRef.current = { resolve, reject }
        setStatus("verifying")
        try {
          // Reset first so a stale/consumed token can never be handed back.
          ts.reset(widgetId)
          roomLifecycleDiagnostics.recordTurnstileStage("turnstile_execute")
          ts.execute(container)
        } catch (err) {
          settlementRef.current = null
          reject(
            err instanceof Error ? err : new Error("turnstile_execute_failed")
          )
        }
      })
    }

    const promise = run().finally(() => {
      pendingRef.current = null
    })
    pendingRef.current = promise
    return promise
  }, [ensureWidget])

  return { containerRef, requestToken, status, interactive }
}
