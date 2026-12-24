import { useEffect, useRef, useState } from "react"

import { createPortal } from "react-dom"

import type { FeedbackDraft } from "../lib/feedback"

type CopyTarget = "email" | "template"
const buttonClass =
  "min-h-11 rounded-md border border-gray-700 px-3 py-2 text-sm font-medium text-gray-200 hover:bg-gray-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-400"

export default function FeedbackDialog({
  draft,
  onClose,
  restoreFocusTo,
}: {
  draft: FeedbackDraft
  onClose: () => void
  restoreFocusTo: HTMLElement | null
}) {
  const dialog = useRef<HTMLDivElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const attempt = useRef({ sequence: 0 })
  const [copied, setCopied] = useState<CopyTarget | null>(null)
  const [copyFailed, setCopyFailed] = useState<CopyTarget | null>(null)
  const [openFailed, setOpenFailed] = useState(false)

  useEffect(() => {
    closeButton.current?.focus()
    const lifecycle = attempt.current
    return () => {
      lifecycle.sequence++
      clearTimeout(timer.current)
    }
  }, [])

  const close = () => {
    onClose()
    restoreFocusTo?.focus()
  }

  const copy = async (target: CopyTarget) => {
    const current = ++attempt.current.sequence
    clearTimeout(timer.current)
    setCopied(null)
    setCopyFailed(null)
    try {
      if (!navigator.clipboard) throw new Error("Clipboard unavailable")
      await navigator.clipboard.writeText(
        target === "email" ? draft.address : draft.template
      )
      if (attempt.current.sequence !== current) return
      setCopied(target)
      timer.current = setTimeout(() => setCopied(null), 2000)
    } catch {
      if (attempt.current.sequence === current) setCopyFailed(target)
    }
  }

  return createPortal(
    <div
      data-testid="feedback-backdrop"
      className="fixed inset-0 z-[100] flex items-center justify-center overflow-auto bg-black/60 p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label="Send feedback"
        className="max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-auto rounded-xl border border-gray-700 bg-gray-950 p-4 text-left font-sans text-gray-100 shadow-2xl sm:p-5"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation()
            close()
          } else if (event.key === "Tab") {
            const controls = dialog.current?.querySelectorAll<HTMLElement>(
              "button:not([disabled]), textarea, input, [tabindex='0']"
            )
            if (!controls?.length) return
            const first = controls[0]
            const last = controls[controls.length - 1]
            if (event.shiftKey && document.activeElement === first) {
              event.preventDefault()
              last.focus()
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault()
              first.focus()
            }
          }
        }}
      >
        <div className="mb-4 flex items-start justify-between gap-2">
          <h2 className="text-base font-semibold">
            Send feedback or report an issue
          </h2>
          <button
            ref={closeButton}
            type="button"
            aria-label="Close feedback"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded text-lg text-gray-400 hover:bg-gray-800 hover:text-gray-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-400"
            onClick={close}
          >
            ×
          </button>
        </div>
        <p className="mb-2 text-xs font-medium text-gray-400">Email</p>
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 select-all break-all rounded-md bg-gray-900 px-2 py-3 font-mono text-sm text-emerald-300">
            {draft.address}
          </span>
          <button
            type="button"
            className={buttonClass}
            onClick={() => void copy("email")}
          >
            {copied === "email" ? "Copied ✓" : "Copy email"}
          </button>
        </div>
        <p className="mb-3 text-sm text-gray-400">
          Use your email app, or copy the report into your webmail.
        </p>
        <div className="grid gap-2 sm:grid-cols-2">
          <button
            type="button"
            className={
              buttonClass +
              " border-emerald-700 bg-emerald-900/60 hover:bg-emerald-800/70"
            }
            onClick={() => {
              try {
                window.location.assign(draft.uri)
              } catch {
                setOpenFailed(true)
              }
            }}
          >
            Open Email App
          </button>
          <button
            type="button"
            className={buttonClass}
            onClick={() => void copy("template")}
          >
            {copied === "template"
              ? "Copied template ✓"
              : "Copy report template"}
          </button>
        </div>
        {(copyFailed || openFailed) && (
          <div role="status" className="mt-3 text-xs text-amber-300">
            {copyFailed === "email"
              ? "Copy unavailable. Select the email address above to copy it manually."
              : "You can copy this report manually into your webmail."}
            {(copyFailed === "template" || openFailed) && (
              <textarea
                aria-label="Report template"
                readOnly
                value={draft.template}
                rows={4}
                className="mt-2 w-full rounded border border-gray-700 bg-gray-900 p-2 font-mono text-xs text-gray-200"
              />
            )}
          </div>
        )}
        <div className="mt-4 border-t border-gray-800 pt-3 text-xs text-gray-400">
          <p className="mb-2 font-medium text-gray-300">
            Included in your report
          </p>
          <ul className="grid gap-x-3 gap-y-1 sm:grid-cols-2">
            {draft.diagnostics.map((field) => (
              <li key={field} className="break-words">
                {field}
              </li>
            ))}
          </ul>
          <p className="mt-2">
            No room link, nickname, or chat messages are included.
          </p>
        </div>
      </div>
    </div>,
    document.body
  )
}
