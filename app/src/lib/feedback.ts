const MASK_KEY = [90, 60, 113, 25, 165, 110, 66, 141] as const
const ENC_ADDR = [
  50, 96, 43, 138, 230, 81, 78, 48, 119, 152, 139, 132, 26, 97, 133, 98,
] as const
const ENC_SCHEME = [116, 201, 17, 61, 13, 78, 36] as const

export type FeedbackSurface =
  | "stage"
  | "stage-fullscreen"
  | "chat"
  | "lobby"
  | "discovery"

export interface FeedbackContext {
  app?: string
  surface: FeedbackSurface
  humanCount: number
  width: number
  height: number
  userAgent: string
}

// A client-side deterrent for static harvesting, not a secret or an
// authentication boundary. Only decode when handling a real user gesture.
export function decodeFeedback(
  bytes: readonly number[],
  step: number,
  offset: number
): string {
  return String.fromCharCode(
    ...bytes.map(
      (byte, i) =>
        ((byte - i * step) & 0xff) ^ MASK_KEY[(i + offset) % MASK_KEY.length]
    )
  )
}

function coarseBrowser(userAgent: string): string {
  const browser = /Edg(?:e|A|iOS)?\//i.test(userAgent)
    ? "Edge"
    : /Firefox\//i.test(userAgent) || /FxiOS\//i.test(userAgent)
    ? "Firefox"
    : /Chrome\//i.test(userAgent) || /CriOS\//i.test(userAgent)
    ? "Chrome"
    : /Safari\//i.test(userAgent)
    ? "Safari"
    : "Other browser"
  const os = /iPhone|iPad|iPod/i.test(userAgent)
    ? "iOS"
    : /Android/i.test(userAgent)
    ? "Android"
    : /Windows/i.test(userAgent)
    ? "Windows"
    : /Macintosh|Mac OS/i.test(userAgent)
    ? "macOS"
    : /Linux/i.test(userAgent)
    ? "Linux"
    : "Other OS"
  return browser + " / " + os
}

export function prepareFeedback(
  gesture: Pick<Event, "isTrusted">,
  webdriver: boolean | undefined,
  context: FeedbackContext
) {
  if (gesture.isTrusted !== true || webdriver === true) return null

  const address = decodeFeedback(ENC_ADDR, 7, 0)
  const scheme = decodeFeedback(ENC_SCHEME, 5, 3)
  const app = context.app || "none"
  const subject =
    "[Free4Chat Feedback] " +
    (context.app ||
      (context.surface === "discovery" ? "Website" : "Voice & Chat Room"))
  const diagnostics = [
    "App: " + app,
    "View: " + context.surface,
    "Participants: " +
      (context.surface === "discovery"
        ? "Not in a room"
        : context.humanCount <= 1
        ? "1 (solo)"
        : "2+ (paired)"),
    "Viewport: " + context.width + "x" + context.height,
    "Browser: " + coarseBrowser(context.userAgent),
  ]
  const body = [
    "What happened or what could work better:",
    "",
    "",
    "---",
    "Diagnostic context (no room link or personal content included):",
    ...diagnostics,
  ].join("\n")
  return {
    address,
    diagnostics,
    template: "To: " + address + "\nSubject: " + subject + "\n\n" + body,
    uri:
      scheme +
      address +
      "?subject=" +
      encodeURIComponent(subject) +
      "&body=" +
      encodeURIComponent(body),
  }
}

export type FeedbackDraft = NonNullable<ReturnType<typeof prepareFeedback>>
