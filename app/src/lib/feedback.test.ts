import { createHash } from "node:crypto"

import { describe, expect, test } from "vitest"

import {
  decodeFeedback,
  prepareFeedback,
  type FeedbackContext,
} from "./feedback"

const context: FeedbackContext = {
  app: "example-app",
  surface: "stage",
  humanCount: 2,
  width: 390,
  height: 844,
  userAgent: "Mozilla/5.0 (iPhone) Version/18.0 Safari/605.1",
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex")

describe("Room feedback", () => {
  test("production values decode only through a permitted gesture", () => {
    const draft = prepareFeedback({ isTrusted: true }, false, context)!
    expect(hash(draft.address)).toBe(
      "d5efd471345bb14430ee2070c3ed7a341a04249a4f24ec458cd402abba178431"
    )
    expect(hash(draft.uri.slice(0, draft.uri.indexOf(":") + 1))).toBe(
      "de1eaa596f93759e848313dd4b4427c5c8b1ce6168bc5f17b4f5f50ff32db7ac"
    )
  })

  test("round trips a synthetic address with the positional salt", () => {
    const fixture = "feedback@example.invalid"
    const key = [90, 60, 113, 25, 165, 110, 66, 141]
    const encoded = Array.from(
      fixture,
      (char, i) => ((char.charCodeAt(0) ^ key[i % key.length]) + i * 7) & 0xff
    )
    expect(decodeFeedback(encoded, 7, 0)).toBe(fixture)
  })

  test("discovery feedback does not pretend to have a room or participants", () => {
    const draft = prepareFeedback({ isTrusted: true }, false, {
      ...context,
      app: undefined,
      surface: "discovery",
      humanCount: 0,
    })!
    const params = new URLSearchParams(draft.uri.split("?")[1])
    expect(params.get("subject")).toBe("[Free4Chat Feedback] Website")
    expect(params.get("body")).toContain("View: discovery")
    expect(params.get("body")).toContain("Participants: Not in a room")
    expect(draft.template).toBe(
      "To: " +
        draft.address +
        "\nSubject: " +
        params.get("subject") +
        "\n\n" +
        params.get("body")
    )
    expect(draft.diagnostics).toContain("Participants: Not in a room")
  })

  test("rejects synthetic events and automated browsers", () => {
    expect(prepareFeedback({ isTrusted: false }, false, context)).toBeNull()
    expect(prepareFeedback({ isTrusted: true }, true, context)).toBeNull()
  })

  test("only whitelisted coarse diagnostic fields enter the draft", () => {
    const state = {
      ...context,
      roomId: "secret-room-id",
      pathname: "/secret-path",
      nickname: "secret-name",
      chat: "secret-chat",
      userAgent: context.userAgent + " secret-ua-marker",
    }
    const draft = prepareFeedback({ isTrusted: true }, undefined, state)!
    const params = new URLSearchParams(draft.uri.split("?")[1])
    expect(params.get("subject")).toBe("[Free4Chat Feedback] example-app")
    expect(params.get("body")).toContain("Browser: Safari / iOS")
    expect(params.get("body")).toContain("Participants: 2+ (paired)")
    expect(params.get("body")).toContain("Viewport: 390x844")
    expect(decodeURIComponent(draft.uri)).not.toContain("secret-")
    const lobby = prepareFeedback({ isTrusted: true }, false, {
      ...context,
      app: undefined,
      surface: "lobby",
      humanCount: 1,
    })!
    expect(new URLSearchParams(lobby.uri.split("?")[1]).get("subject")).toBe(
      "[Free4Chat Feedback] Voice & Chat Room"
    )
  })
})
