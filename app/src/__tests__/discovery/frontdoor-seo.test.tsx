import { readFileSync } from "node:fs"
import { join } from "node:path"

import type { ReactNode } from "react"

import { fireEvent, render, screen, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("next/head", () => ({
  default: ({ children }: { children?: ReactNode }) => <>{children}</>,
}))
vi.mock("next/router", () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

import type { DocsNavigation } from "../../common/docsNav"
import { flattenDocsPages } from "../../common/docsNav"
import DiscoveryPageLayout from "../../components/DiscoveryPageLayout"
import Header, { SiteNav } from "../../components/Header"
import SeoHead from "../../components/SeoHead"
import DevelopersPage from "../../pages/developers"
import Home from "../../pages/index"
import ScreenSharePage from "../../pages/screen-share"
import TemporaryChatRoomPage from "../../pages/temporary-chat-room"
import VoiceChatPage from "../../pages/voice-chat"

const ROOT = process.cwd()
const SITE_ORIGIN = "https://www.free4.chat"

const docsNav = JSON.parse(
  readFileSync(join(ROOT, "../docs/en/navigation.json"), "utf-8")
) as DocsNavigation
const docsRoutes = flattenDocsPages(docsNav).map((page) =>
  page.slug === "" ? "/docs" : `/docs/${page.slug}`
)

const SITE_ROUTES = new Set([
  "/",
  "/use-cases",
  "/remote-agent",
  "/temporary-chat-room",
  "/voice-chat",
  "/screen-share",
  "/developers",
  "/agent-tasks",
  "/ai-agent-room",
  "/multi-agent-collaboration",
  "/privacy",
  "/agent.md",
  "/speech.md",
  "/apps",
  "/docs",
  ...docsRoutes,
])

function parseJsonLd(container: HTMLElement) {
  const scripts = [
    ...container.querySelectorAll<HTMLScriptElement>(
      'script[type="application/ld+json"]'
    ),
  ]
  expect(scripts.length).toBeGreaterThan(0)
  return scripts.map((script) => JSON.parse(script.textContent ?? ""))
}

describe("Global navigation", () => {
  it("renders the brand pill and every primary marketing route", () => {
    render(<SiteNav />)

    expect(screen.getByRole("link", { name: "Free4Chat" })).toHaveAttribute(
      "href",
      "/"
    )
    expect(screen.getByText("No Signup · Instant Link")).toBeInTheDocument()

    const nav = screen.getByRole("navigation", { name: "Primary" })
    for (const [label, href] of [
      ["Instant Room", "/"],
      ["Room Apps", "/apps"],
      ["Voice Chat", "/voice-chat"],
      ["Screen Share", "/screen-share"],
      ["Developers", "/developers"],
    ]) {
      expect(within(nav).getByRole("link", { name: label })).toHaveAttribute(
        "href",
        href
      )
    }
  })

  it("keeps homepage metadata defaults while rendering the global nav", () => {
    render(<Header />)
    expect(
      screen.getByRole("navigation", { name: "Primary" })
    ).toBeInTheDocument()
    expect(document.querySelector('meta[name="description"]')).not.toBeNull()
  })
})

describe("SeoHead social card and JSON-LD", () => {
  it("wires the 1200x630 og-card and summary_large_image Twitter metadata", () => {
    const { container } = render(
      <SeoHead
        title="Voice Chat Online | Free4Chat"
        description="Instant voice chat in the browser."
        path="/voice-chat"
      />
    )

    const meta = (selector: string) =>
      document.querySelector<HTMLMetaElement>(selector)?.content

    expect(container.querySelector('script[type="application/ld+json"]')).toBe(
      null
    )
    expect(meta('meta[property="og:image"]')).toBe(`${SITE_ORIGIN}/og-card.png`)
    expect(meta('meta[property="og:image:width"]')).toBe("1200")
    expect(meta('meta[property="og:image:height"]')).toBe("630")
    expect(meta('meta[name="twitter:card"]')).toBe("summary_large_image")
    expect(meta('meta[name="twitter:image"]')).toBe(
      `${SITE_ORIGIN}/og-card.png`
    )
    expect(
      document.querySelector('link[rel="canonical"]')?.getAttribute("href")
    ).toBe(`${SITE_ORIGIN}/voice-chat`)
  })

  it("serializes a valid schema.org WebApplication + FAQPage graph", () => {
    const { container } = render(
      <SeoHead
        title="Voice Chat Online | Free4Chat"
        description="Instant voice chat in the browser."
        path="/voice-chat"
        jsonLd={{
          "@context": "https://schema.org",
          "@graph": [
            { "@type": "WebApplication", name: "Free4Chat" },
            {
              "@type": "FAQPage",
              mainEntity: [
                {
                  "@type": "Question",
                  name: "How do I start?",
                  acceptedAnswer: { "@type": "Answer", text: "Open a room." },
                },
              ],
            },
          ],
        }}
      />
    )

    const [data] = parseJsonLd(container)
    expect(data["@context"]).toBe("https://schema.org")
    const types = data["@graph"].map(
      (node: { "@type": string }) => node["@type"]
    )
    expect(types).toEqual(["WebApplication", "FAQPage"])
  })

  it("escapes angle brackets in serialized JSON-LD so payloads cannot close the script tag", () => {
    const payload = "</script><script>alert(1)</script>"
    const { container } = render(
      <SeoHead
        title="Escaping test | Free4Chat"
        description="Escaping test."
        path="/"
        jsonLd={{ "@context": "https://schema.org", description: payload }}
      />
    )

    const script = container.querySelector('script[type="application/ld+json"]')
    const serialized = script?.textContent ?? ""
    expect(serialized).not.toContain("</script>")
    expect(serialized).toContain("\\u003c")
    expect(serialized).toContain("\\u003e")
    expect(JSON.parse(serialized).description).toBe(payload)
  })
})

describe("Consumer discovery pages", () => {
  const PAGES = [
    {
      name: "temporary-chat-room",
      Component: TemporaryChatRoomPage,
      path: "/temporary-chat-room",
      keywords: [/temporary chat room/i, /temporary chat/i, /temp chat/i],
    },
    {
      name: "screen-share",
      Component: ScreenSharePage,
      path: "/screen-share",
      keywords: [
        /screen share online/i,
        /screen share browser/i,
        /browser screen sharing/i,
      ],
    },
    {
      name: "voice-chat",
      Component: VoiceChatPage,
      path: "/voice-chat",
      keywords: [/voice chat online/i, /steam/i],
    },
    {
      name: "developers",
      Component: DevelopersPage,
      path: "/developers",
      keywords: [
        /\$ free4chat-agent room create --agent pi --name Pi/,
        /Agent Runtime: macOS \+ Linux/,
      ],
    },
  ]

  it.each(PAGES)(
    "$name emits valid WebApplication + FAQPage JSON-LD that matches visible FAQ copy",
    ({ Component, path }) => {
      const { container } = render(<Component />)
      const [data] = parseJsonLd(container)
      expect(data["@context"]).toBe("https://schema.org")
      const graph = data["@graph"] as Array<Record<string, unknown>>
      const webApp = graph.find((node) => node["@type"] === "WebApplication")
      const faqPage = graph.find((node) => node["@type"] === "FAQPage")
      expect(webApp).toBeTruthy()
      expect(webApp?.url).toBe(`${SITE_ORIGIN}${path}`)
      expect(faqPage).toBeTruthy()

      const questions = (
        faqPage?.mainEntity as Array<{
          "@type": string
          name: string
          acceptedAnswer: { "@type": string; text: string }
        }>
      ).map((item) => {
        expect(item["@type"]).toBe("Question")
        expect(item.acceptedAnswer["@type"]).toBe("Answer")
        expect(item.acceptedAnswer.text.length).toBeGreaterThan(20)
        return item.name
      })
      expect(questions.length).toBeGreaterThan(0)
      const text = container.textContent ?? ""
      for (const question of questions) {
        expect(text, `visible FAQ missing: ${question}`).toContain(question)
      }
    }
  )

  it.each(PAGES)(
    "$name covers its target search language",
    ({ Component, keywords }) => {
      const { container } = render(<Component />)
      const text = (container.textContent ?? "").replace(/\s+/g, " ")
      for (const keyword of keywords) {
        expect(text, `missing ${keyword}`).toMatch(keyword)
      }
    }
  )

  it("homepage emits WebApplication + FAQPage JSON-LD too", () => {
    const { container } = render(<Home />)
    const [data] = parseJsonLd(container)
    const graph = data["@graph"] as Array<Record<string, unknown>>
    expect(graph.map((node) => node["@type"])).toEqual([
      "WebApplication",
      "FAQPage",
    ])
  })

  it("developers page leads with the installer and a copyable one-paste Agent prompt", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })

    const { container } = render(<DevelopersPage />)
    const text = container.textContent ?? ""
    expect(text).toContain("install-agent.sh")
    expect(text).toContain("FREE4CHAT_AGENT_VERSION")
    expect(text.indexOf("install-agent.sh")).toBeLessThan(
      text.indexOf("$ free4chat-agent room create --agent pi --name Pi")
    )

    const prompt =
      "Read https://www.free4.chat/agent.md, install the official free4chat-agent Runtime for this OS/arch, create a temporary Free4Chat Room, and print the browser Room URL so I can join."
    const copyBlock = screen.getByTestId("developer-agent-bootstrap-copy")
    expect(copyBlock.textContent).toContain(prompt)

    fireEvent.click(
      within(copyBlock).getByRole("button", { name: "Copy prompt" })
    )
    expect(writeText).toHaveBeenCalledWith(prompt)
    expect(await within(copyBlock).findByRole("status")).toHaveTextContent(
      /copied/i
    )
  })

  it("has no broken internal links across the marketing pages", () => {
    const components = [
      Home,
      TemporaryChatRoomPage,
      ScreenSharePage,
      VoiceChatPage,
      DevelopersPage,
    ]
    for (const Component of components) {
      const { container, unmount } = render(<Component />)
      const hrefs = [
        ...container.querySelectorAll<HTMLAnchorElement>("a[href]"),
      ].map((anchor) => anchor.getAttribute("href") ?? "")
      for (const href of hrefs) {
        if (!href.startsWith("/")) continue
        const clean = href.split("#")[0].split("?")[0]
        const ok =
          SITE_ROUTES.has(clean) ||
          clean.startsWith("/docs/") ||
          clean.startsWith("/apps/")
        expect(ok, `broken internal link: ${href}`).toBe(true)
      }
      unmount()
    }
  })
})

describe("public verification and social assets", () => {
  it("publishes the exact root IndexNow verification key", () => {
    expect(
      readFileSync(
        join(ROOT, "public/free4chat-apps-indexnow-2026.txt"),
        "utf-8"
      )
    ).toBe("free4chat-apps-indexnow-2026")
  })

  it("publishes an RFC 9116 security.txt with Contact and Expires fields", () => {
    const securityTxt = readFileSync(
      join(ROOT, "public/.well-known/security.txt"),
      "utf-8"
    )
    const fields = new Map(
      securityTxt
        .split(/\r?\n/)
        .filter((line) => line.includes(":"))
        .map((line) => {
          const index = line.indexOf(":")
          return [line.slice(0, index).trim(), line.slice(index + 1).trim()]
        })
    )
    expect(fields.get("Contact")).toBe("mailto:security@free4.chat")
    expect(fields.get("Expires")).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/
    )
    expect(fields.get("Canonical")).toBe(
      `${SITE_ORIGIN}/.well-known/security.txt`
    )
    expect(fields.get("Policy")).toBe(
      "https://github.com/i365dev/free4chat/blob/cf-sfu/SECURITY.md"
    )
  })

  it("ships SECURITY.md with the private contact and in-scope boundaries", () => {
    const policy = readFileSync(join(ROOT, "../SECURITY.md"), "utf-8")
    expect(policy).toContain("security@free4.chat")
    expect(policy).toContain("The supported production branch is `cf-sfu`.")
    expect(policy).toContain("Qedix by Qohere")
    expect(policy).toContain("085d8866")
    for (const scope of [
      "https://www.free4.chat",
      "https://room-apps.free4.chat",
      "RoomAppHost",
      "RoomSession",
      "free4chat-agent",
      "?id=<room>",
    ]) {
      expect(policy).toContain(scope)
    }
  })

  it("pins the developers page and agent-room doc to the canonical agent.md Runtime version", () => {
    const agentDoc = readFileSync(join(ROOT, "public/agent.md"), "utf-8")
    const expectedVersion = agentDoc.match(/expected_version="([^"]+)"/)?.[1]
    expect(expectedVersion).toBeTruthy()
    for (const file of [
      "src/pages/developers.tsx",
      "../docs/en/getting-started/agent-room.md",
    ]) {
      expect(readFileSync(join(ROOT, file), "utf-8")).toContain(
        `expected_version="${expectedVersion}"`
      )
    }
  })

  it("ships a 1200x630 og-card PNG under 100 KB", () => {
    const png = readFileSync(join(ROOT, "public/og-card.png"))
    expect(png.subarray(1, 4).toString("ascii")).toBe("PNG")
    expect(png.readUInt32BE(16)).toBe(1200)
    expect(png.readUInt32BE(20)).toBe(630)
    expect(png.length).toBeLessThan(100 * 1024)
  })
})

describe("sitemap.xml", () => {
  it("is well-formed XML with canonical https://www.free4.chat/ URLs", () => {
    const xml = readFileSync(join(ROOT, "public/sitemap.xml"), "utf-8")
    const doc = new DOMParser().parseFromString(xml, "application/xml")
    expect(doc.querySelector("parsererror")).toBeNull()
    const urls = [...doc.querySelectorAll("url")]
    expect(urls.length).toBeGreaterThan(0)
    for (const url of urls) {
      expect(url.querySelector("loc")?.textContent).toMatch(
        /^https:\/\/www\.free4\.chat\//
      )
    }
  })
})

it("keeps discovery canonicals independent of navigation context", () => {
  render(
    <DiscoveryPageLayout
      path="/apps/whiteboard?from=apps#start"
      title="Whiteboard"
      h1="Whiteboard"
      description="Draw"
      ctaId="whiteboard"
    >
      Draw
    </DiscoveryPageLayout>
  )
  expect(document.querySelector('link[rel="canonical"]')).toHaveAttribute(
    "href",
    SITE_ORIGIN + "/apps/whiteboard"
  )
})
