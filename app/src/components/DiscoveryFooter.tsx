import { useEffect, useRef, useState, type MouseEvent } from "react"

import Link from "next/link"

import { prepareFeedback } from "../lib/feedback"

const GROUPS: Array<{
  heading: string
  links: Array<{ href: string; label: string }>
}> = [
  {
    heading: "Explore",
    links: [
      { href: "/use-cases", label: "Use cases" },
      { href: "/remote-agent", label: "Remote Agent" },
      { href: "/temporary-chat-room", label: "Temporary rooms" },
      { href: "/voice-chat", label: "Voice Chat" },
      { href: "/screen-share", label: "Screen Share" },
      { href: "/agent-tasks", label: "Agent Tasks" },
      { href: "/ai-agent-room", label: "AI Agent rooms" },
      {
        href: "/multi-agent-collaboration",
        label: "Multi-Agent collaboration",
      },
      { href: "/apps", label: "Room Apps" },
    ],
  },
  {
    heading: "Developers",
    links: [
      { href: "/developers", label: "Developers" },
      { href: "/docs", label: "Documentation" },
      { href: "/docs/reference/mcp", label: "MCP Room API" },
      { href: "https://github.com/i365dev/free4chat", label: "GitHub" },
    ],
  },
  {
    heading: "Project",
    links: [
      { href: "/privacy", label: "Privacy" },
      {
        href: "https://github.com/i365dev/free4chat/discussions",
        label: "Discussions",
      },
      {
        href: "https://github.com/i365dev/free4chat/issues",
        label: "Report a bug",
      },
    ],
  },
]

/**
 * Grouped internal link structure shared by the discovery pages, the
 * homepage, and the docs. Intentionally compact — not a docs portal.
 */
export default function DiscoveryFooter() {
  const [feedbackStatus, setFeedbackStatus] = useState("")
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const attempt = useRef(0)
  useEffect(
    () => () => {
      attempt.current++
      clearTimeout(timer.current)
    },
    []
  )
  const contact = (event: MouseEvent<HTMLButtonElement>) => {
    const draft = prepareFeedback(event.nativeEvent, navigator.webdriver, {
      surface: "discovery",
      humanCount: 0,
      width: window.innerWidth,
      height: window.innerHeight,
      userAgent: navigator.userAgent,
    })
    if (!draft) return
    const current = ++attempt.current
    clearTimeout(timer.current)
    setFeedbackStatus("Opening your email app")
    try {
      void navigator.clipboard
        ?.writeText(draft.address)
        .then(() => {
          if (current === attempt.current) {
            setFeedbackStatus(
              "Opening your email app (address copied to clipboard)"
            )
          }
        })
        .catch(() => {})
    } catch {
      // Clipboard support is optional; keep the draft available.
    }
    try {
      window.location.assign(draft.uri)
    } catch {
      setFeedbackStatus("Could not open your email app")
    }
    timer.current = setTimeout(() => {
      attempt.current++
      setFeedbackStatus("")
    }, 3500)
  }
  return (
    <nav
      aria-label="Learn more"
      className="mx-auto grid w-full max-w-4xl flex-none grid-cols-2 gap-x-6 gap-y-6 border-t border-emerald-900/50 px-4 py-8 font-mono text-xs sm:grid-cols-3 sm:gap-x-10"
    >
      {GROUPS.map((group) => (
        <div key={group.heading} className="min-w-0">
          <p className="mb-2 font-semibold uppercase tracking-widest text-emerald-600">
            {group.heading}
          </p>
          <ul className="space-y-1.5">
            {group.links.map((link) => (
              <li key={link.href}>
                <Link
                  href={link.href}
                  className="text-emerald-500 hover:text-emerald-200"
                  {...(link.href.startsWith("http")
                    ? { target: "_blank", rel: "noopener noreferrer" }
                    : {})}
                >
                  {link.label}
                </Link>
              </li>
            ))}
            {group.heading === "Project" && (
              <li>
                <button
                  type="button"
                  className="text-left text-emerald-500 hover:text-emerald-200"
                  onClick={contact}
                >
                  Contact
                </button>
              </li>
            )}
          </ul>
        </div>
      ))}
      {feedbackStatus && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed bottom-4 left-1/2 z-50 max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded border border-gray-700 bg-gray-950 px-3 py-2 text-center text-sm text-gray-200 shadow-lg"
        >
          {feedbackStatus}
        </div>
      )}
    </nav>
  )
}
