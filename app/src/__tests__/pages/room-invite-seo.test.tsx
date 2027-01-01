import type { ReactNode } from "react"

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import type { GetServerSidePropsContext } from "next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const routerState = vi.hoisted(() => ({
  isReady: false,
  query: {} as Record<string, unknown>,
  push: vi.fn(),
}))

const analyticsMocks = vi.hoisted(() => ({
  umamiEvent: vi.fn(),
}))

vi.mock("next/router", () => ({ useRouter: () => routerState }))
vi.mock("../../common/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../common/utils")>()
  return {
    ...actual,
    umamiEvent: analyticsMocks.umamiEvent,
  }
})
vi.mock("next/head", () => ({
  default: ({ children }: { children?: ReactNode }) => <>{children}</>,
}))
vi.mock("next/dynamic", () => ({
  default:
    () =>
    (props: {
      nickName: string
      roomName: string
      initialRoomAppId?: string
      onRenameParticipant?: (nextName: string) => void
    }) =>
      (
        <div
          data-testid="room-content-stub"
          data-nickname={props.nickName}
          data-room={props.roomName}
          data-app={props.initialRoomAppId ?? ""}
        >
          <button
            type="button"
            onClick={() => props.onRenameParticipant?.("Nova Star")}
          >
            rename-stub
          </button>
        </div>
      ),
}))

import Room, {
  getServerSideProps,
  ROOM_APP_SOCIAL_META,
  roomAppSocialMeta,
  sanitizeRoomId,
} from "../../pages/room"

const metaContent = (selector: string) =>
  document.querySelector<HTMLMetaElement>(selector)?.content

describe("Room invite SSR metadata and auto-admit", () => {
  beforeEach(() => {
    routerState.isReady = false
    routerState.query = {}
    routerState.push.mockReset()
    analyticsMocks.umamiEvent.mockReset()
    window.localStorage.removeItem("rooms")
  })

  afterEach(() => {
    cleanup()
    window.localStorage.removeItem("rooms")
  })

  it("extracts only bounded Room ids and validated App ids with zero network work", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    try {
      const valid = await getServerSideProps({
        query: { id: "room_42-ok", app: "wavelength" },
      } as unknown as GetServerSidePropsContext)
      expect(valid).toEqual({
        props: { initialRoomId: "room_42-ok", initialAppId: "wavelength" },
      })

      const invalid = await getServerSideProps({
        query: { id: "../evil room", app: "Bad App!" },
      } as unknown as GetServerSidePropsContext)
      expect(invalid).toEqual({
        props: { initialRoomId: "", initialAppId: null },
      })
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(sanitizeRoomId("a".repeat(65))).toBe("")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("renders app-aware social metadata for a mapped Room App invite", () => {
    render(<Room initialRoomId="test-room" initialAppId="wavelength" />)

    const title = document.title
    expect(title).toContain("Spectrum Dial (Wavelength)")
    expect(title).toContain("test-room")
    expect(title.trim().length).toBeGreaterThan(0)
    expect(metaContent('meta[name="robots"]')).toBe("noindex, nofollow")
    expect(metaContent('meta[name="description"]')).toContain(
      "Spectrum Dial (Wavelength)"
    )
    expect(metaContent('meta[property="og:type"]')).toBe("website")
    expect(metaContent('meta[property="og:site_name"]')).toBe("Free4Chat")
    expect(metaContent('meta[property="og:title"]')).toBe(title)
    expect(metaContent('meta[property="og:description"]')).toContain(
      "test-room"
    )
    expect(metaContent('meta[property="og:image"]')).toBe(
      "https://www.free4.chat/apps/og/wavelength-game.png"
    )
    expect(metaContent('meta[property="og:image:width"]')).toBe("1200")
    expect(metaContent('meta[property="og:image:height"]')).toBe("630")
    expect(metaContent('meta[name="twitter:card"]')).toBe("summary_large_image")
    expect(metaContent('meta[name="twitter:title"]')).toBe(title)
    expect(metaContent('meta[name="twitter:description"]')).toContain(
      "test-room"
    )
    expect(metaContent('meta[name="twitter:image"]')).toBe(
      "https://www.free4.chat/apps/og/wavelength-game.png"
    )
  })

  it("maps the curated social slugs and falls back cleanly for future App ids", () => {
    expect(roomAppSocialMeta("charades")).toEqual({
      label: "Charades",
      ogSlug: "charades-generator",
    })
    expect(roomAppSocialMeta("undercover")).toEqual({
      label: "Undercover & Imposter",
      ogSlug: "undercover",
    })
    expect(roomAppSocialMeta("chess")).toEqual({
      label: "Chess",
      ogSlug: "chess-with-friends",
    })
    expect(roomAppSocialMeta("availability")).toEqual({
      label: "Availability Scheduler",
      ogSlug: "when2meet-alternative",
    })
    expect(roomAppSocialMeta("expense")).toEqual({
      label: "Expense Splitter",
      ogSlug: "split-bill-calculator",
    })
    expect(roomAppSocialMeta("beat-machine")).toEqual({
      label: "Collaborative Beat Maker",
      ogSlug: "collaborative-beat-maker",
    })
    expect(roomAppSocialMeta("trip-planner")).toEqual({
      label: "Group Trip Planner",
      ogSlug: "group-trip-planner",
    })
    expect(roomAppSocialMeta("temporary-kanban")).toEqual({
      label: "Kanban Board",
      ogSlug: "kanban-board",
    })
    expect(roomAppSocialMeta("shared-mermaid")).toEqual({
      label: "Mermaid Diagram Editor",
      ogSlug: "mermaid-editor",
    })
    expect(roomAppSocialMeta("dice-roller")).toEqual({
      label: "Online Dice",
      ogSlug: "online-dice",
    })
    expect(roomAppSocialMeta("online-clipboard")).toEqual({
      label: "Online Clipboard",
      ogSlug: "online-clipboard",
    })
    expect(roomAppSocialMeta("one-time-secret")).toEqual({
      label: "One-Time Secret",
      ogSlug: "one-time-secret",
    })
    expect(roomAppSocialMeta("stereo-audio-check")).toEqual({
      label: "Stereo & Speaker Test",
      ogSlug: "left-right-audio-test",
    })
    expect(roomAppSocialMeta("alignment-chart")).toEqual({
      label: "Alignment Chart",
      ogSlug: "alignment-chart-maker",
    })
    expect(roomAppSocialMeta("encounter-builder-5e")).toEqual({
      label: "5e Encounter Builder",
      ogSlug: "encounter-calculator-5e",
    })
    expect(roomAppSocialMeta("farkle-dice")).toEqual({
      label: "Farkle Dice",
      ogSlug: "farkle-online",
    })
    expect(Object.keys(ROOM_APP_SOCIAL_META)).toHaveLength(59)
    expect(roomAppSocialMeta("my-cool-app")).toEqual({
      label: "My Cool App",
      ogSlug: null,
    })

    render(<Room initialRoomId="room-x" initialAppId="my-cool-app" />)
    expect(document.title).toContain("My Cool App")
    expect(metaContent('meta[property="og:image"]')).toBe(
      "https://www.free4.chat/og-card.png"
    )
    expect(metaContent('meta[name="twitter:image"]')).toBe(
      "https://www.free4.chat/og-card.png"
    )
  })

  it("keeps a non-empty title even when the Room id is absent", () => {
    render(<Room />)
    expect(document.title.trim().length).toBeGreaterThan(0)
    expect(metaContent('meta[property="og:image"]')).toBe(
      "https://www.free4.chat/og-card.png"
    )
  })

  it("never reflects an unsanitized router query id in SSR metadata", () => {
    routerState.query = { id: "../evil room name", app: "Bad App!" }
    render(<Room />)
    expect(document.title).not.toContain("evil")
    expect(document.title.trim().length).toBeGreaterThan(0)
    expect(metaContent('meta[name="description"]')).not.toContain("evil")
    expect(metaContent('meta[property="og:title"]')).toBe(document.title)
    expect(metaContent('meta[property="og:description"]')).not.toContain("evil")
    expect(metaContent('meta[name="twitter:title"]')).toBe(document.title)
    expect(metaContent('meta[name="twitter:description"]')).not.toContain(
      "evil"
    )
    expect(metaContent('meta[property="og:image"]')).toBe(
      "https://www.free4.chat/og-card.png"
    )
  })

  it("auto-admits a cold invitee with a generated name and supports inline rename", async () => {
    routerState.isReady = true
    routerState.query = { id: "invite-room", app: "wavelength" }

    render(<Room initialRoomId="invite-room" initialAppId="wavelength" />)

    const stub = await screen.findByTestId("room-content-stub")
    expect(screen.queryByText("Input Your Nick Name")).not.toBeInTheDocument()
    const generatedName = stub.getAttribute("data-nickname")
    expect(generatedName).toBeTruthy()
    expect(stub).toHaveAttribute("data-room", "invite-room")
    expect(stub).toHaveAttribute("data-app", "wavelength")

    const stored = JSON.parse(
      window.localStorage.getItem("rooms") ?? "[]"
    ) as Array<{ roomName: string; nickName: string }>
    expect(stored).toContainEqual({
      roomName: "invite-room",
      nickName: generatedName,
    })

    fireEvent.click(screen.getByRole("button", { name: "rename-stub" }))
    await waitFor(() =>
      expect(screen.getByTestId("room-content-stub")).toHaveAttribute(
        "data-nickname",
        "Nova Star"
      )
    )
    const renamed = JSON.parse(
      window.localStorage.getItem("rooms") ?? "[]"
    ) as Array<{ roomName: string; nickName: string }>
    expect(renamed).toContainEqual({
      roomName: "invite-room",
      nickName: "Nova Star",
    })
    expect(analyticsMocks.umamiEvent).toHaveBeenCalledTimes(1)
  })

  it("reuses an existing browser Room nickname without a modal", async () => {
    routerState.isReady = true
    routerState.query = { id: "invite-room" }
    window.localStorage.setItem(
      "rooms",
      JSON.stringify([{ roomName: "invite-room", nickName: "Returning Star" }])
    )

    render(<Room initialRoomId="invite-room" />)

    const stub = await screen.findByTestId("room-content-stub")
    expect(stub).toHaveAttribute("data-nickname", "Returning Star")
    expect(screen.queryByText("Input Your Nick Name")).not.toBeInTheDocument()
  })
})
