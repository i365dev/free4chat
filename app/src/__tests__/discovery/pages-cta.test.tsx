import type { ReactElement } from "react"

import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import DiscoveryFooter from "../../components/DiscoveryFooter"
import { prepareFeedback } from "../../lib/feedback"
import * as feedback from "../../lib/feedback"
import AgentTasksPage from "../../pages/agent-tasks"
import AiAgentRoomPage from "../../pages/ai-agent-room"
import DevelopersPage from "../../pages/developers"
import MultiAgentCollaborationPage from "../../pages/multi-agent-collaboration"
import PrivacyPage from "../../pages/privacy"
import RemoteAgentPage from "../../pages/remote-agent"
import ScreenSharePage from "../../pages/screen-share"
import TemporaryChatRoomPage from "../../pages/temporary-chat-room"
import UseCasesPage from "../../pages/use-cases"
import VoiceChatPage from "../../pages/voice-chat"

const PAGES: Array<{ name: string; Component: () => ReactElement }> = [
  { name: "use-cases", Component: UseCasesPage },
  { name: "remote-agent", Component: RemoteAgentPage },
  { name: "temporary-chat-room", Component: TemporaryChatRoomPage },
  { name: "voice-chat", Component: VoiceChatPage },
  { name: "screen-share", Component: ScreenSharePage },
  { name: "developers", Component: DevelopersPage },
  { name: "ai-agent-room", Component: AiAgentRoomPage },
  { name: "multi-agent-collaboration", Component: MultiAgentCollaborationPage },
  { name: "privacy", Component: PrivacyPage },
]

describe("Discovery pages — CTA", () => {
  it.each(PAGES)(
    "$name renders a working 'Open a room' CTA back to the room product",
    ({ Component }) => {
      const { unmount } = render(<Component />)
      const cta = screen.getByRole("link", { name: "Open a room" })
      expect(cta).toHaveAttribute("href", "/")
      unmount()
    }
  )
})

describe("Discovery pages — CTA analytics", () => {
  beforeEach(() => {
    ;(window as unknown as { umami?: unknown }).umami = {
      track: vi.fn(),
    }
  })

  it.each(PAGES)(
    "$name's CTA click sends only a bounded page identifier, never room/user data",
    ({ Component }) => {
      const track = (
        window as unknown as { umami: { track: ReturnType<typeof vi.fn> } }
      ).umami.track
      const { unmount } = render(<Component />)
      screen.getByRole("link", { name: "Open a room" }).click()

      expect(track).toHaveBeenCalledTimes(1)
      const [eventName, eventData] = track.mock.calls[0]
      expect(eventName).toBe("DiscoveryCtaClicked")
      expect(Object.keys(eventData as object)).toEqual(["page"])
      expect(typeof (eventData as { page: unknown }).page).toBe("string")
      unmount()
    }
  )

  it.each([
    {
      Component: AiAgentRoomPage,
      label: "Read the MCP docs",
      page: "ai-agent-room",
      target: "mcp-docs",
    },
    {
      Component: MultiAgentCollaborationPage,
      label: "Bring your Agent",
      page: "multi-agent-collaboration",
      target: "bring-agent",
    },
    {
      Component: AgentTasksPage,
      label: "Read the Agent Tasks guide",
      page: "agent-tasks",
      target: "docs",
    },
    {
      Component: RemoteAgentPage,
      label: "Read the Agent Room quick start",
      page: "remote-agent",
      target: "docs",
    },
  ])(
    "tracks a secondary discovery CTA with bounded page and target buckets",
    ({ Component, label, page, target }) => {
      const track = (
        window as unknown as { umami: { track: ReturnType<typeof vi.fn> } }
      ).umami.track
      const { unmount } = render(<Component />)
      screen.getByRole("link", { name: label }).click()

      expect(track).toHaveBeenCalledTimes(1)
      const [eventName, eventData] = track.mock.calls[0]
      expect(eventName).toBe("DiscoverySecondaryCtaClicked")
      expect(eventData).toEqual({ page, target })
      unmount()
    }
  )
})

describe("Room Apps discovery link", () => {
  it("includes Room Apps in the shared discovery footer", () => {
    render(<DiscoveryFooter />)

    expect(
      screen.getByRole("navigation", { name: "Learn more" })
    ).toContainElement(screen.getByRole("link", { name: "Room Apps" }))
    expect(screen.getByRole("link", { name: "Room Apps" })).toHaveAttribute(
      "href",
      "/apps"
    )
  })

  it("includes the new scenario pages in the shared discovery footer", () => {
    render(<DiscoveryFooter />)

    expect(screen.getByRole("link", { name: "Use cases" })).toHaveAttribute(
      "href",
      "/use-cases"
    )
    expect(screen.getByRole("link", { name: "Remote Agent" })).toHaveAttribute(
      "href",
      "/remote-agent"
    )
  })

  it("includes the Project privacy and community links", () => {
    render(<DiscoveryFooter />)

    expect(screen.getByRole("link", { name: "Privacy" })).toHaveAttribute(
      "href",
      "/privacy"
    )
    expect(screen.getByRole("link", { name: "Discussions" })).toHaveAttribute(
      "href",
      "https://github.com/i365dev/free4chat/discussions"
    )
    expect(screen.getByRole("link", { name: "Report a bug" })).toHaveAttribute(
      "href",
      "https://github.com/i365dev/free4chat/issues"
    )
    expect(screen.getByRole("button", { name: "Contact" })).toHaveAttribute(
      "type",
      "button"
    )
  })

  it("keeps the feedback recipient out of the footer and ignores synthetic clicks", () => {
    const draft = prepareFeedback({ isTrusted: true }, false, {
      surface: "discovery",
      humanCount: 0,
      width: 390,
      height: 844,
      userAgent: "test",
    })!
    const scheme = draft.uri.slice(0, draft.uri.indexOf(":") + 1)
    const { container } = render(<DiscoveryFooter />)
    expect(container.innerHTML).not.toContain(draft.address)
    expect(container.innerHTML).not.toContain(scheme)
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard")
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })
    try {
      fireEvent.click(screen.getByRole("button", { name: "Contact" }))
      expect(writeText).not.toHaveBeenCalled()
      expect(
        screen.queryByRole("dialog", { name: "Send feedback" })
      ).not.toBeInTheDocument()
      expect(container.innerHTML).not.toContain(draft.address)
    } finally {
      if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor)
      else Reflect.deleteProperty(navigator, "clipboard")
    }
  })
  it("reveals the draft only after a permitted gesture, with explicit email and copy actions", async () => {
    const actual = feedback.prepareFeedback
    const spy = vi
      .spyOn(feedback, "prepareFeedback")
      .mockImplementation((_gesture, _webdriver, context) =>
        actual({ isTrusted: true }, false, context)
      )
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard")
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })
    try {
      render(<DiscoveryFooter />)
      const contact = screen.getByRole("button", { name: "Contact" })
      fireEvent.click(contact)
      const dialog = screen.getByRole("dialog", { name: "Send feedback" })
      expect(dialog).toHaveTextContent(
        "No room link, nickname, or chat messages are included."
      )
      const draft = spy.mock.results[0].value!
      expect(dialog).toHaveTextContent(draft.address)
      expect(writeText).not.toHaveBeenCalled()
      expect(
        within(dialog).getByRole("button", { name: "Open Email App" })
      ).toBeVisible()
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Copy email" })
      )
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(draft.address))
      expect(
        await within(dialog).findByRole("button", { name: "Copied ✓" })
      ).toBeVisible()
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Copy report template" })
      )
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith(draft.template)
      )
      expect(
        await within(dialog).findByRole("button", { name: "Copied template ✓" })
      ).toBeVisible()
      fireEvent.keyDown(
        within(dialog).getByRole("button", { name: "Close feedback" }),
        { key: "Escape" }
      )
      expect(
        screen.queryByRole("dialog", { name: "Send feedback" })
      ).not.toBeInTheDocument()
      expect(contact).toHaveFocus()
    } finally {
      spy.mockRestore()
      if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor)
      else Reflect.deleteProperty(navigator, "clipboard")
    }
  })
})

describe("Use cases discovery links", () => {
  it("connects each scenario to its canonical product or documentation page", () => {
    render(<UseCasesPage />)

    expect(
      screen.getByRole("link", {
        name: "See how cross-device supervision works",
      })
    ).toHaveAttribute("href", "/remote-agent")
    expect(
      screen.getByRole("link", { name: "Learn about Agent Tasks" })
    ).toHaveAttribute("href", "/agent-tasks")
    expect(
      screen.getByRole("link", { name: "Explore multi-Agent collaboration" })
    ).toHaveAttribute("href", "/multi-agent-collaboration")
    expect(
      screen.getByRole("link", { name: "How AI Agent Rooms work" })
    ).toHaveAttribute("href", "/ai-agent-room")
    expect(
      screen.getByRole("link", { name: "Browse Room Apps" })
    ).toHaveAttribute("href", "/apps")
    expect(
      screen.getByRole("link", {
        name: "Bring your own Agent to the shared Whiteboard",
      })
    ).toHaveAttribute("href", "/apps/ai-whiteboard")
    expect(
      screen.getByRole("link", { name: "Agent participation in Room Apps" })
    ).toHaveAttribute("href", "/docs/concepts/agent-room-app-participation")
    expect(
      screen.getByRole("link", { name: "Free collaborative Whiteboard" })
    ).toHaveAttribute("href", "/apps/whiteboard")
    expect(
      screen.getByRole("link", { name: "Interactive Task outputs" })
    ).toHaveAttribute("href", "/docs/guides/interactive-task-outputs")
    expect(
      screen.getByRole("link", { name: "Explore the Room App catalog" })
    ).toHaveAttribute("href", "/apps")
  })

  it("links Agent Rooms to the bounded shared-artifact example and generic concept", () => {
    render(<AiAgentRoomPage />)

    expect(
      screen.getByRole("link", {
        name: "See how your Agent works on the shared Whiteboard",
      })
    ).toHaveAttribute("href", "/apps/ai-whiteboard")
    expect(
      screen.getByRole("link", {
        name: "Read the generic Room App participation concept",
      })
    ).toHaveAttribute("href", "/docs/concepts/agent-room-app-participation")
  })

  it("links remote supervision to Tasks and both Agent Runtime references", () => {
    render(<RemoteAgentPage />)

    screen
      .getAllByRole("link", { name: "Agent Tasks" })
      .forEach((link) => expect(link).toHaveAttribute("href", "/agent-tasks"))
    expect(
      screen.getByRole("link", { name: "Agent Room quick start" })
    ).toHaveAttribute("href", "/docs/getting-started/agent-room")
    expect(
      screen.getByRole("link", { name: "Runtime and Harness" })
    ).toHaveAttribute("href", "/docs/concepts/runtime-harness")
  })
})
