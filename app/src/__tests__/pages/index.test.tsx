import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("next/router", () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

import Home from "../../pages/index"

const FEATURED_APP_HREFS = [
  "/apps/random-wheel",
  "/apps/tier-list",
  "/apps/imposter-game",
  "/apps/buzzer",
  "/apps/whiteboard",
  "/apps/availability-scheduler",
  "/apps/expense-splitter",
  "/apps/browser-games-with-friends",
]

describe("Home page", () => {
  it("leads with the consumer hero and instant room form, with no Turnstile challenge blocking the view", () => {
    render(<Home />)

    const heroHeading = screen.getByRole("heading", {
      name: "Talk, Play & Decide in One Link.",
    })
    expect(heroHeading).toBeInTheDocument()
    const pageContent = heroHeading.closest("main")?.firstElementChild
    expect(pageContent).not.toHaveClass("overflow-y-auto")
    const heroCopy = heroHeading.closest(".home-cosmic-hero")?.textContent ?? ""
    expect(heroCopy).toMatch(/zero-signup/i)
    expect(heroCopy).toMatch(/voice room/i)
    expect(heroCopy).toMatch(/screen share/i)
    expect(heroCopy).toMatch(/Room Apps/i)
    expect(
      screen.getByText("FREE4CHAT://RELAY — LINK READY")
    ).toBeInTheDocument()

    const joinButton = screen.getByRole("button", { name: "Start Room" })
    expect(joinButton).toBeInTheDocument()
    expect(joinButton).toHaveTextContent("START ROOM →")
    expect(screen.getByPlaceholderText("room_name")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("nickname")).toBeInTheDocument()

    expect(
      screen.getByRole("link", { name: "Browse 30+ Room Apps →" })
    ).toHaveAttribute("href", "/apps")

    // The broken-English warning must not come back.
    expect(
      screen.queryByText(/collect some runtime technical data/i)
    ).not.toBeInTheDocument()

    // The stale immediate-expiry wording must not come back.
    expect(
      screen.queryByText(/once everyone has left/i)
    ).not.toBeInTheDocument()

    // The old global gate rendered this instead of the page. It must be gone.
    expect(
      screen.queryByText(/verifying you.re human/i)
    ).not.toBeInTheDocument()
  })

  it("links every featured Room App directly from the quick-launch grid", () => {
    const { container } = render(<Home />)
    for (const href of FEATURED_APP_HREFS) {
      expect(
        container.querySelector(`a[href="${href}"]`),
        `missing featured app link ${href}`
      ).not.toBeNull()
    }
  })

  it("renders the three consumer value pillars and routes developer detail off the hero", () => {
    render(<Home />)

    expect(
      screen.getByRole("heading", {
        name: "Instant Voice & Screen Share",
      })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("heading", {
        name: "30+ Multiplayer Room Apps",
      })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("heading", {
        name: "Developer & AI Agent Ready",
      })
    ).toBeInTheDocument()

    expect(screen.getByRole("link", { name: "Developers →" })).toHaveAttribute(
      "href",
      "/developers"
    )
    expect(
      screen.getByRole("link", { name: "Documentation →" })
    ).toHaveAttribute("href", "/docs")
    expect(screen.getByRole("link", { name: "Voice Chat →" })).toHaveAttribute(
      "href",
      "/voice-chat"
    )
    expect(
      screen.getByRole("link", { name: "Screen Share →" })
    ).toHaveAttribute("href", "/screen-share")

    // The terminal quick start belongs on /developers now.
    expect(
      screen.queryByText("$ free4chat-agent room create --agent pi --name Pi")
    ).not.toBeInTheDocument()
  })

  it("keeps FAQ content and a scoped ephemeral-room privacy note", () => {
    render(<Home />)

    expect(
      screen.getByText("Do I need an account to start a room?")
    ).toBeInTheDocument()
    expect(
      screen.getByText(/no permanent Room history is kept on our servers/i)
    ).toBeInTheDocument()
  })

  it("prefills separate cosmic defaults and keeps both dice controls wired", async () => {
    render(<Home />)

    await waitFor(() => {
      const room = screen.getByLabelText("Room") as HTMLInputElement
      const nickname = screen.getByLabelText("Nickname") as HTMLInputElement
      expect(room.value).toMatch(/^[a-z]+-[a-z]+-[a-z0-9]+$/)
      expect(nickname.value).toMatch(/^[A-Z][a-z]+$/)
    })

    fireEvent.click(screen.getByTitle("Randomize room name"))
    fireEvent.click(screen.getByTitle("Randomize nickname"))
    expect((screen.getByLabelText("Room") as HTMLInputElement).value).toMatch(
      /^[a-z]+-[a-z]+-[a-z0-9]+$/
    )
    expect(
      (screen.getByLabelText("Nickname") as HTMLInputElement).value
    ).toMatch(/^[A-Z][a-z]+$/)
  })
})
