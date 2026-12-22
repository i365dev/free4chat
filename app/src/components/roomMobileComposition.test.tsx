import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("next/router", () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

// Observe the long-lived analytics calls without allowing the browser analytics
// fallback timer to outlive jsdom teardown.
vi.mock("@common/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@common/utils")>()
  return { ...actual, trackAnalyticsEvent: vi.fn(), umamiEvent: vi.fn() }
})

const mockUseSfuChatRoom = vi.fn()
vi.mock("../hooks/useSfuChatRoom", () => ({
  useSfuChatRoom: (...args: unknown[]) => mockUseSfuChatRoom(...args),
}))

// Every case here renders the already-connected Room, so the verification
// widget never mounts. Stub the hook instead of loading Cloudflare's script.
vi.mock("../hooks/useTurnstile", () => ({
  useTurnstile: () => ({
    containerRef: { current: null },
    requestToken: vi.fn(),
  }),
}))

import type { Message } from "@common/types"
import { trackAnalyticsEvent } from "@common/utils"

import RoomContent from "./RoomContent"
import {
  EMPTY_ROOM_APP_CATALOG,
  setProductionRoomAppCatalog,
} from "../common/roomApp"

const PHONE_WIDTH = 390
const DESKTOP_WIDTH = 1024
const MD_BREAKPOINT = 768

/**
 * A minimal valid catalog: the narrow-screen composition only needs the Stage
 * switcher and the App launcher to exist, and one curated App is enough.
 */
const TEST_ROOM_APP_CATALOG = ["test-app-1", "test-app-2"].map((id) => ({
  id,
  label: `Test App ${id.slice(-1)}`,
  url: `https://room-apps.free4.chat/${id}`,
  origin: "https://room-apps.free4.chat",
}))

const baseHookReturn = {
  participants: [] as unknown[],
  messages: [] as unknown[],
  sendTextMessage: vi.fn(),
  sendFileMessage: vi.fn(),
  sendActionMessage: vi.fn(),
  getLocalRoomAuth: vi.fn(() => null),
  sendCollabResponse: vi.fn(() => true),
  localParticipantId: "human-local",
  localMicState: "not_enabled" as const,
  toggleMicrophone: vi.fn(),
  toggleScreenShare: vi.fn(),
  retryVerification: vi.fn(),
  error: "",
  expiryWarning: "",
  connectionStatus: "verifying" as string,
  resolvedRoomType: "audio" as const,
  timeLeft: 0,
  liveTranscript: { active: false } as { active: boolean },
  liveTranscriptSegments: [],
  runtimeHosts: {},
  liveTranscriptMediaAvailable: false,
  startLiveTranscript: vi.fn(),
  stopLiveTranscript: vi.fn(),
  runtimeConnectionStatus: "idle" as const,
  leaveRoom: vi.fn(),
  roomAppsEnabled: false,
  sendRoomAppMessage: vi.fn(() => "delivery_unavailable" as const),
  subscribeRoomAppMessages: vi.fn(() => () => undefined),
  sendRoomAppUnicast: vi.fn(() => "delivery_unavailable"),
  subscribeRoomAppUnicast: vi.fn(() => () => undefined),
  subscribeRoomAppUnicastResults: vi.fn(() => () => undefined),
}

// `LOCAL_PEER_ID` is the Room's preserved local sentinel; the local card is the
// only participant the Room App host projection can resolve a self for.
const localParticipant = {
  peerId: "local-peer",
  name: "Alice",
  kind: "human" as const,
  room: "test-room",
  muteState: false,
}
const bobParticipant = {
  peerId: "peer-bob",
  name: "Bob",
  kind: "human" as const,
  room: "test-room",
  muteState: false,
}
const piParticipant = {
  peerId: "agent-pi",
  name: "Pi",
  kind: "agent" as const,
  room: "test-room",
  muteState: false,
}
const codexParticipant = {
  peerId: "agent-codex",
  name: "Codex",
  kind: "agent" as const,
  room: "test-room",
  muteState: false,
}

const taskRequest: Message = {
  peerId: "human-local",
  name: "Alice",
  kind: "human",
  type: "action",
  actionType: "collab",
  sequence: 1,
  collab: {
    requestId: "task-live",
    kind: "request",
    fromParticipantId: "human-local",
    targetParticipantId: "agent-codex",
    summary: "Review this task",
  },
}

/** Class tokens, so `overflow-hidden` can never be mistaken for `hidden`. */
function classes(element: Element): string[] {
  return element.className.split(/\s+/).filter(Boolean)
}

function renderRoom(overrides: Record<string, unknown> = {}) {
  mockUseSfuChatRoom.mockReturnValue({
    ...baseHookReturn,
    connectionStatus: "connected",
    participants: [localParticipant, bobParticipant, piParticipant],
    ...overrides,
  })
  return render(
    <RoomContent roomName="test-room" nickName="Alice" roomType="audio" />
  )
}

function chatPanel(): Element {
  return screen.getByTestId("interaction-chat").closest(".room-chat-panel")!
}

function resizeHandle(container: HTMLElement): Element {
  return container.querySelector(".cursor-col-resize")!
}

describe("RoomContent — narrow-screen composition", () => {
  let originalWidth: number

  beforeEach(() => {
    originalWidth = window.innerWidth
    vi.stubEnv("NODE_ENV", "test")
    mockUseSfuChatRoom.mockReset()
    setProductionRoomAppCatalog(TEST_ROOM_APP_CATALOG)
    // jsdom doesn't implement scrollIntoView; TextChatCard calls it on every
    // message-list update.
    Element.prototype.scrollIntoView = vi.fn()
  })

  afterEach(() => {
    window.innerWidth = originalWidth
    // Recents are remembered per browser tab, so one case's opened Apps must
    // never leak into the next case's inline Stage strip.
    window.sessionStorage.clear()
    setProductionRoomAppCatalog(EMPTY_ROOM_APP_CATALOG)
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it.each([PHONE_WIDTH, DESKTOP_WIDTH])(
    "gates the relay and invite on Agent or Task context at %i px",
    (width) => {
      window.innerWidth = width
      for (const [participants, messages, visible] of [
        [[localParticipant], [], false],
        [[localParticipant, piParticipant], [], true],
        [[localParticipant], [taskRequest], true],
      ] as const) {
        const view = renderRoom({ participants, messages })
        expect(Boolean(screen.queryByText("01 / DEEP SPACE RELAY"))).toBe(
          visible
        )
        if (width === PHONE_WIDTH) {
          fireEvent.click(screen.getByTestId("room-mobile-more-tools"))
          expect(screen.getByTestId("mobile-room-backdrop")).toHaveClass(
            "fixed",
            "inset-0",
            "z-40"
          )
        }
        expect(
          Boolean(screen.queryByRole("button", { name: "Invite Agent" }))
        ).toBe(visible)
        view.unmount()
      }
    }
  )

  it("opens people and the Stage first on a phone, with Room chat as an explicit choice", () => {
    // Narrow BEFORE mount so the responsive path is the one under test.
    window.innerWidth = PHONE_WIDTH
    renderRoom({
      participants: [localParticipant, codexParticipant],
      messages: [taskRequest],
    })

    const sheet = screen.getByTestId("room-mobile-sheet")
    expect(screen.getByTestId("room-mobile-overflow")).toHaveAttribute(
      "aria-expanded",
      "true"
    )
    expect(screen.getByTestId("room-mobile-overflow")).toHaveTextContent("Chat")
    expect(within(sheet).queryByText("People in this Room")).toBeNull()
    expect(within(sheet).getByText("01 / DEEP SPACE RELAY")).toBeVisible()
    expect(screen.getByRole("main").className).toContain(
      "supports-[height:100dvh]:h-[100dvh]"
    )
    expect(within(sheet).getByTestId("room-stage")).toBeInTheDocument()

    // The interaction remains mounted, but it no longer wins the initial phone
    // viewport over presence and the Stage.
    expect(screen.getByTestId("interaction-content")).toBeInTheDocument()
    expect(screen.getByTestId("interaction-tablist")).toBeInTheDocument()

    // The participant/Stage panel remains one mounted element and is visible.
    const stage = screen.getByTestId("room-stage")
    expect(classes(stage)).toContain("flex")
    expect(classes(stage)).not.toContain("hidden")
    expect(stage).toHaveClass("room-panel", "room-participants-panel")
    expect(stage).toContainElement(
      screen.getByTestId("room-stage-participants")
    )

    fireEvent.click(screen.getByTestId("room-mobile-overflow"))
    expect(screen.queryByTestId("room-mobile-sheet")).toBeNull()
    expect(classes(screen.getByTestId("room-stage"))).toContain("hidden")
    expect(screen.getByTestId("room-mobile-overflow")).toHaveTextContent(
      "← Stage"
    )

    fireEvent.click(screen.getByTestId("interaction-tab-task-task-live"))
    expect(screen.queryByTestId("room-mobile-sheet")).toBeNull()
    expect(
      screen.getByTestId("interaction-tab-task-task-live")
    ).toHaveAttribute("aria-selected", "true")
  })

  it("summarises the connected count and the active Agent's coarse state on one line", () => {
    window.innerWidth = PHONE_WIDTH

    // Room scope: the Room-scope AgentActivity supplies the coarse verb.
    const roomScope = renderRoom({
      agentActivities: [
        {
          agentParticipantId: "agent-pi",
          scopeId: "room",
          state: "waiting_approval",
          turnSequence: 11,
        },
      ],
    })
    const signal = screen.getByTestId("room-mobile-signal")
    expect(signal.tagName).toBe("P")
    expect(signal).toHaveTextContent("3 online")
    expect(signal.title).toBe("3 participants · Pi · Waiting for approval")
    roomScope.unmount()

    // Nothing is invented when no Agent reports any state at all.
    const idle = renderRoom({
      participants: [localParticipant, bobParticipant],
    })
    expect(screen.getByTestId("room-mobile-signal").title).toBe(
      "2 participants"
    )
    idle.unmount()

    // Active Task with no surviving AgentActivity: the AUTHORITATIVE execution
    // label (#421 Fix C) is the state, and the Task's canonical Agent is named.
    const task = renderRoom({
      participants: [localParticipant, codexParticipant],
      messages: [taskRequest],
      agentActivities: [],
      taskExecutions: [
        {
          taskRequestId: "task-live",
          agentParticipantId: "agent-codex",
          phase: "running",
          currentTurnSequence: 7,
          queuedCount: 0,
        },
      ],
    })
    fireEvent.click(screen.getByTestId("interaction-tab-task-task-live"))
    expect(screen.getByTestId("room-mobile-signal").title).toBe(
      "2 participants · Codex · Running"
    )
    task.unmount()
  })

  it("keeps one mounted participant/Stage panel in the people-first sheet", () => {
    window.innerWidth = PHONE_WIDTH
    // Room Apps on, so the Stage switcher and its launcher are part of the
    // panel whose single mount the sheet must reuse.
    renderRoom({ roomAppsEnabled: true })

    const header = screen.getByTestId("room-header-identity")
    // The default sheet is a pure layout around the existing panel. Its exact
    // nodes are retained, so participant media, Room App iframes and
    // MessagePorts are never remounted.
    const stageBefore = screen.getByTestId("room-stage")
    const gridBefore = screen.getByTestId("room-stage-participants")
    const launcherBefore = screen.getByTestId("stage-apps-launcher")

    fireEvent.click(screen.getByTestId("room-mobile-overflow"))
    fireEvent.click(screen.getByTestId("room-mobile-overflow"))
    const sheet = screen.getByTestId("room-mobile-sheet")
    expect(sheet).toBeInTheDocument()
    // The Stage panel moved INTO the sheet; it is the same single mount.
    expect(sheet).toContainElement(screen.getByTestId("room-stage"))
    expect(screen.getByTestId("room-stage")).toBe(stageBefore)
    // Participant cards are reachable inside it, and they are the SAME nodes.
    const grid = within(sheet).getByTestId("room-stage-participants")
    expect(grid).toBe(gridBefore)
    expect(within(grid).getByText(/Alice/)).toBeInTheDocument()
    expect(within(grid).getByText(/Bob/)).toBeInTheDocument()
    expect(within(grid).getByText(/Pi/)).toBeInTheDocument()
    // The App launcher lives in the same panel, also exactly once and unmoved.
    expect(within(sheet).getAllByTestId("stage-apps-launcher")).toHaveLength(1)
    expect(within(sheet).getByTestId("stage-apps-launcher")).toBe(
      launcherBefore
    )

    expect(screen.getByTestId("room-header-identity")).toBe(header)
    expect(screen.getAllByTestId("room-mic-control")).toHaveLength(1)
    // Having the sheet open means the panel is shown, never both classes.
    const stage = screen.getByTestId("room-stage")
    expect(classes(stage)).toContain("flex")
    expect(classes(stage)).not.toContain("hidden")
  })

  it("keeps compact secondary Room controls with the people-first surface", () => {
    window.innerWidth = PHONE_WIDTH
    renderRoom()

    const more = screen.getByTestId("room-mobile-more-tools")
    const sheet = screen.getByTestId("room-mobile-sheet")
    const surfaceSwitch = screen.getByTestId("room-mobile-overflow")
    expect(surfaceSwitch).toHaveAccessibleName("Open Room chat")
    for (const surface of ["Chat", "← Stage"]) {
      expect(surfaceSwitch).toHaveTextContent(surface)
      fireEvent.click(more)
      const panel = screen.getByRole("region", { name: "More tools" })
      expect(panel).toHaveClass("absolute", "top-full")
      for (const name of [
        "Copy room link",
        "Live Transcript",
        "Leave Room",
        "Invite Agent",
      ])
        expect(within(panel).getByRole("button", { name })).toBeVisible()
      fireEvent.keyDown(window, { key: "Escape" })
      expect(more).toHaveFocus()
      expect(panel).not.toBeInTheDocument()
      const invite = screen.getByRole("button", { name: "Invite" })
      fireEvent.click(invite)
      expect(invite).toHaveAttribute("aria-expanded", "true")
      fireEvent.pointerDown(document.body)
      expect(invite).toHaveAttribute("aria-expanded", "false")
      expect(sheet).toContainElement(screen.getByTestId("room-stage"))
      fireEvent.click(surfaceSwitch)
    }
    expect(screen.getByTestId("room-mobile-sheet")).toBe(sheet)
  })

  it("closes the sheet with Escape and the header surface switch", () => {
    window.innerWidth = PHONE_WIDTH
    renderRoom()

    expect(screen.getByTestId("room-mobile-sheet")).toBeInTheDocument()
    expect(screen.getByTestId("room-mobile-overflow")).toHaveAttribute(
      "aria-expanded",
      "true"
    )

    fireEvent.keyDown(window, { key: "Escape" })
    expect(screen.queryByTestId("room-mobile-sheet")).toBeNull()
    expect(screen.getByTestId("room-mobile-overflow")).toHaveAttribute(
      "aria-expanded",
      "false"
    )

    fireEvent.click(screen.getByTestId("room-mobile-overflow"))
    expect(screen.getByTestId("room-mobile-sheet")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("room-mobile-overflow"))
    expect(screen.queryByTestId("room-mobile-sheet")).toBeNull()
    // The panel itself is never unmounted by closing the sheet.
    expect(screen.getByTestId("room-stage")).toBeInTheDocument()
  })

  it("closes the sheet when the viewport crosses to md", () => {
    window.innerWidth = PHONE_WIDTH
    renderRoom()
    expect(screen.getByTestId("room-mobile-sheet")).toBeInTheDocument()

    act(() => {
      window.innerWidth = DESKTOP_WIDTH
      window.dispatchEvent(new Event("resize"))
    })

    // Phone-only overlay state never leaks into the desktop split.
    expect(window.innerWidth).toBeGreaterThanOrEqual(MD_BREAKPOINT)
    expect(screen.queryByTestId("room-mobile-sheet")).toBeNull()
    expect(screen.queryByTestId("room-mobile-sheet-close")).toBeNull()
    expect(classes(screen.getByTestId("room-stage"))).not.toContain("flex")
  })

  it("leaves the desktop split exactly as it was at md and above", () => {
    window.innerWidth = DESKTOP_WIDTH
    const { container } = renderRoom()

    // The one desktop split structure, unchanged.
    expect(classes(screen.getByTestId("room-stage"))).toEqual(
      expect.arrayContaining([
        "room-panel",
        "room-participants-panel",
        "hidden",
        "md:flex",
        "md:flex-none",
        "md:border-r",
      ])
    )
    expect(screen.getByTestId("room-stage")).toHaveStyle({ width: "50%" })
    expect(classes(resizeHandle(container))).toContain("hidden")
    expect(classes(resizeHandle(container))).toContain("md:block")
    // The chat panel is unchanged. It carries no `md:` utility of its own in
    // the shipped markup — it is the `flex-1` pane of the `md:flex-row` content
    // region — so its EXACT class list (plus the region's `md:flex-row` below)
    // is the strongest available "desktop unchanged" assertion.
    expect(classes(chatPanel())).toEqual([
      "room-panel",
      "room-chat-panel",
      "flex",
      "flex-1",
      "flex-col",
      "overflow-hidden",
    ])
    expect(
      classes(screen.getByTestId("interaction-content").parentElement!)
    ).toContain("room-chat-panel")
    expect(classes(container.querySelector(".room-content")!)).toContain(
      "md:flex-row"
    )
    // The sheet and its phone-only triggers are irrelevant here: they stay in
    // the desktop DOM only because they cannot change it.
    expect(screen.queryByTestId("room-mobile-sheet")).toBeNull()
    expect(classes(screen.getByTestId("room-mobile-overflow"))).toContain(
      "md:hidden"
    )
    expect(classes(screen.getByTestId("room-mobile-signal"))).toContain(
      "md:hidden"
    )
  })

  it("captures desktop splitter drags across content and clears them on release, cancel, blur, and unmount", () => {
    window.innerWidth = DESKTOP_WIDTH
    const { container, unmount } = renderRoom()
    const splitter = screen.getByTestId("room-splitter") as HTMLDivElement
    const room = container.querySelector(".room-content") as HTMLDivElement
    room.getBoundingClientRect = vi.fn(
      () => ({ left: 0, width: 1000 } as DOMRect)
    )
    const setCapture = vi.fn()
    const hasCapture = vi.fn(() => true)
    const releaseCapture = vi.fn()
    splitter.setPointerCapture = setCapture
    splitter.hasPointerCapture = hasCapture
    splitter.releasePointerCapture = releaseCapture

    const stage = screen.getByTestId("room-stage")
    const sendPointer = (
      target: Element | Window,
      type: string,
      pointerId: number,
      clientX = 0
    ) => {
      const event = new Event(type, { bubbles: true })
      Object.defineProperties(event, {
        pointerId: { value: pointerId },
        clientX: { value: clientX },
      })
      fireEvent(target, event)
    }

    sendPointer(splitter, "pointerdown", 1)
    sendPointer(window, "pointermove", 1, 700)
    expect(stage).toHaveStyle({ width: "70%" })
    expect(setCapture).toHaveBeenCalledWith(1)

    // A release outside the divider ends the active drag. Later movement over
    // App/content surfaces cannot leave a stale resize listener working.
    sendPointer(window, "pointerup", 1)
    sendPointer(window, "pointermove", 1, 800)
    expect(stage).toHaveStyle({ width: "70%" })
    expect(releaseCapture).toHaveBeenCalledWith(1)

    sendPointer(splitter, "pointerdown", 2)
    sendPointer(window, "pointermove", 2, 600)
    sendPointer(window, "pointercancel", 2)
    sendPointer(window, "pointermove", 2, 800)
    expect(stage).toHaveStyle({ width: "60%" })

    sendPointer(splitter, "pointerdown", 3)
    sendPointer(window, "pointermove", 3, 400)
    fireEvent.blur(window)
    sendPointer(window, "pointermove", 3, 800)
    expect(stage).toHaveStyle({ width: "40%" })

    sendPointer(splitter, "pointerdown", 4)
    unmount()
    expect(releaseCapture).toHaveBeenCalledWith(4)
  })

  it("keeps a fullscreen Room App owning the phone content region", () => {
    window.innerWidth = PHONE_WIDTH
    renderRoom({ roomAppsEnabled: true })

    fireEvent.click(screen.getByTestId("stage-apps-launcher"))
    fireEvent.click(screen.getByTestId("launcher-app-test-app-1"))
    const host = screen.getByTestId("room-app-host")
    fireEvent.click(
      within(screen.getByTestId("stage-switcher")).getByRole("button", {
        name: "Fullscreen",
      })
    )

    // Focus mode is a Room layout state, not a phone sheet: it replaces the
    // initial people-first overlay with the same single panel.
    expect(screen.queryByTestId("room-mobile-sheet")).toBeNull()
    const stage = screen.getByTestId("room-stage")
    expect(classes(stage)).toContain("flex")
    expect(classes(stage)).not.toContain("hidden")
    expect(stage).toHaveStyle({ width: "100%" })
    expect(stage).toContainElement(host)
  })

  it("opens the Room Stage directly for a 390px direct Room App with one prominent invite", () => {
    window.innerWidth = PHONE_WIDTH
    const tierList = {
      id: "tier-list",
      label: "Tier List",
      url: "https://room-apps.free4.chat/tier-list",
      origin: "https://room-apps.free4.chat",
    }
    setProductionRoomAppCatalog([...TEST_ROOM_APP_CATALOG, tierList])
    mockUseSfuChatRoom.mockReturnValue({
      ...baseHookReturn,
      connectionStatus: "connected",
      roomAppsEnabled: true,
      participants: [localParticipant, piParticipant],
    })
    render(
      <RoomContent
        roomName="test-room"
        nickName="Alice"
        roomType="audio"
        initialRoomAppId="tier-list"
      />
    )

    const stage = screen.getByTestId("room-stage")
    expect(classes(stage)).toContain("flex")
    expect(classes(stage)).not.toContain("hidden")
    expect(screen.getByTestId("room-mobile-sheet")).toContainElement(stage)
    const host = screen.getByTestId("room-app-host")
    expect(within(host).queryByTestId("room-app-solo-invite")).toBeNull()
    expect(screen.getByRole("button", { name: "Invite" })).toHaveClass(
      "bg-emerald-400"
    )
    expect(within(host).getByTestId("room-app-iframe")).toBeVisible()
    expect(
      classes(screen.getByTestId("room-app-slot-tier-list"))
    ).not.toContain("hidden")
  })

  it("copies the curated App URL from the 390px phone header", async () => {
    window.innerWidth = PHONE_WIDTH
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })
    renderRoom({
      roomAppsEnabled: true,
      participants: [localParticipant, piParticipant],
    })

    fireEvent.click(screen.getByTestId("stage-apps-launcher"))
    fireEvent.click(screen.getByTestId("launcher-app-test-app-1"))

    const sheet = screen.getByTestId("room-mobile-sheet")
    const host = within(sheet).getByTestId("room-app-host")
    fireEvent.click(screen.getByRole("button", { name: "Invite" }))
    const iframe = within(host).getByTestId("room-app-iframe")
    expect(iframe).toBeVisible()
    expect(classes(iframe)).toContain("flex-1")
    expect(classes(iframe)).toContain("min-h-0")

    vi.mocked(trackAnalyticsEvent).mockClear()
    fireEvent.click(screen.getByRole("button", { name: "Copy Link" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    expect(writeText).toHaveBeenLastCalledWith(
      `${window.location.origin}/room?id=test-room&app=test-app-1`
    )
    expect(trackAnalyticsEvent).toHaveBeenLastCalledWith("InviteLinkCopied", {
      surface: "room_app",
      roomType: "audio",
      app: "test-app-1",
    })
    expect(await screen.findByText("Copied!")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("room-mobile-more-tools"))
    fireEvent.click(screen.getByRole("button", { name: "Copy room link" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2))
    expect(writeText).toHaveBeenLastCalledWith(
      `${window.location.origin}/room?id=test-room`
    )
    expect(screen.getByTestId("room-app-iframe")).toBe(iframe)
  })

  it("collapses secondary tools and hides the people label while a Room App owns the phone Stage", () => {
    window.innerWidth = PHONE_WIDTH
    renderRoom({ roomAppsEnabled: true })

    fireEvent.click(screen.getByTestId("stage-apps-launcher"))
    fireEvent.click(screen.getByTestId("launcher-app-test-app-1"))

    expect(screen.queryByText("People in this Room")).toBeNull()
    const more = screen.getByTestId("room-mobile-more-tools")
    expect(more).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByRole("button", { name: "Invite Agent" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Live Transcript" })).toBeNull()
    expect(screen.getByRole("button", { name: "Invite" })).toBeVisible()
    expect(screen.getByTestId("room-mic-control")).toBeVisible()

    fireEvent.click(more)
    expect(more).toHaveAttribute("aria-expanded", "true")
    const panel = screen.getByTestId("room-mobile-more-tools-panel")
    expect(
      within(panel).getByRole("button", { name: "Invite Agent" })
    ).toBeInTheDocument()
    expect(
      within(panel).getByRole("button", { name: "Live Transcript" })
    ).toBeInTheDocument()
  })

  it("keeps a compact Room mic control in the mobile top bar while viewing Room chat", () => {
    window.innerWidth = PHONE_WIDTH
    vi.mocked(baseHookReturn.toggleMicrophone).mockClear()
    renderRoom()

    expect(screen.getAllByTestId("room-mic-control")).toHaveLength(1)
    expect(screen.getByTestId("room-mic-control")).toBeVisible()

    fireEvent.click(screen.getByTestId("room-mobile-overflow"))
    expect(screen.queryByTestId("room-mobile-sheet")).toBeNull()
    expect(screen.getAllByTestId("room-mic-control")).toHaveLength(1)
    const control = screen.getByTestId("room-mic-control")
    expect(control).toBeVisible()
    expect(control).toHaveAccessibleName("Enable microphone")
    fireEvent.click(control)
    expect(baseHookReturn.toggleMicrophone).toHaveBeenCalledTimes(1)
  })
})
