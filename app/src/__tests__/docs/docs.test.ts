import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import {
  buildDocsStaticPaths,
  buildDocsStaticProps,
  listDocsMarkdownSlugs,
  loadDocsNavigation,
} from "../../common/docsContent.server"
import {
  DOCS_ROOT_PATH,
  docsPathFromSlug,
  flattenDocsPages,
  resolveDocHref,
  type DocsNavigation,
} from "../../common/docsNav"

const ROOT = process.cwd()
const SITE_ORIGIN = "https://www.free4.chat"

const nav: DocsNavigation = loadDocsNavigation()
const pages = flattenDocsPages(nav)

describe("docs navigation", () => {
  it("has a unique slug and title for every page (unique <title> + canonical URLs)", () => {
    const slugs = pages.map((page) => page.slug)
    const titles = pages.map((page) => page.title)
    expect(new Set(slugs).size).toBe(slugs.length)
    expect(new Set(titles).size).toBe(titles.length)
    for (const page of pages) {
      expect(page.title.trim()).not.toBe("")
      expect(page.description.trim()).not.toBe("")
    }
  })

  it("resolves every navigation entry to real Markdown (navigation -> filesystem)", () => {
    for (const page of pages) {
      const result = buildDocsStaticProps(
        page.slug === "" ? [] : page.slug.split("/")
      )
      if (!("props" in result)) {
        throw new Error(`navigation entry not resolvable: ${page.slug}`)
      }
      expect(result.props.title).toBe(page.title)
      expect(result.props.description).toBe(page.description)
    }
  })

  it("represents every Markdown file in navigation (filesystem -> navigation)", () => {
    expect(listDocsMarkdownSlugs().sort()).toEqual(
      pages.map((page) => page.slug).sort()
    )
  })

  it("keeps locale content in docs/en only (no fake translated pages)", () => {
    expect(nav.locale).toBe("en")
    expect(
      listDocsMarkdownSlugs().every((slug) => !slug.startsWith("zh"))
    ).toBe(true)
  })

  it("groups user tasks and machine contracts separately", () => {
    expect(nav.sections.map((section) => section.title)).toEqual([
      "Getting started",
      "Using Free4Chat",
      "Room & Sharing",
      "Agent Runtime",
      "Reference",
    ])
    expect(nav.external.map((link) => link.title)).toContain(
      "Agent contract (agent.md)"
    )
    expect(nav.sections.at(-1)?.title).not.toBe("Machine contracts")
    expect(
      nav.sections.flatMap((section) => section.pages).map((p) => p.title)
    ).toContain("Interactive Task outputs")
  })

  it("keeps the former Task guide URL and adds the output guide", () => {
    expect(
      pages.find((page) => page.slug === "guides/tasks-and-live-views")?.title
    ).toBe("Agent Tasks")
    expect(
      pages.some((page) => page.slug === "guides/interactive-task-outputs")
    ).toBe(true)
  })
})

describe("docs static generation", () => {
  it("enumerates every navigation route at build time with fallback: false", () => {
    const staticPaths = buildDocsStaticPaths()
    expect(staticPaths.fallback).toBe(false)
    expect(staticPaths.paths).toHaveLength(pages.length)
    const pathSlugs = staticPaths.paths.map((path) =>
      (path.params.slug ?? []).join("/")
    )
    expect(new Set(pathSlugs)).toEqual(new Set(pages.map((page) => page.slug)))
    expect(pathSlugs).toContain("")
  })

  it("renders the docs root from index.md with canonical metadata", () => {
    const result = buildDocsStaticProps([])
    if (!("props" in result)) throw new Error("docs root must resolve")
    expect(result.props.canonicalPath).toBe(DOCS_ROOT_PATH)
    expect(result.props.source).toContain("# What is Free4Chat?")
    expect(result.props.title).toBe(nav.home.title)
    expect(result.props.prev).toBeNull()
    expect(result.props.next?.href).toBe(docsPathFromSlug(pages[1].slug))
  })

  it("renders nested routes with prev/next following navigation order", () => {
    const slug = "concepts/room"
    const result = buildDocsStaticProps(slug.split("/"))
    if (!("props" in result)) throw new Error(`${slug} must resolve`)
    expect(result.props.canonicalPath).toBe(`${DOCS_ROOT_PATH}/${slug}`)
    expect(result.props.source).toContain("# Rooms and ownership")
    const order = pages.map((page) => page.slug)
    const index = order.indexOf(slug)
    expect(result.props.prev?.href).toBe(docsPathFromSlug(order[index - 1]))
    expect(result.props.next?.href).toBe(docsPathFromSlug(order[index + 1]))
  })

  it("produces unique canonical paths for every route", () => {
    const canonicals = pages.map((page) => {
      const result = buildDocsStaticProps(
        page.slug === "" ? [] : page.slug.split("/")
      )
      if (!("props" in result)) throw new Error(`unresolvable: ${page.slug}`)
      return result.props.canonicalPath
    })
    expect(new Set(canonicals).size).toBe(canonicals.length)
    expect(canonicals.every((path) => path.startsWith("/docs"))).toBe(true)
  })

  it("fails closed on path traversal and unknown slugs, even for internally generated paths", () => {
    for (const parts of [
      ["..", ".."],
      ["..", "agent-runtime", "node-reference"],
      ["....", ".."],
      ["getting-started", "..", "..", "secrets"],
      ["does-not-exist"],
    ]) {
      expect(buildDocsStaticProps(parts)).toEqual({ notFound: true })
    }
    expect(buildDocsStaticProps(undefined)).not.toEqual({ notFound: true })
    expect(buildDocsStaticProps(["concepts", "room.md"])).toEqual({
      notFound: true,
    })
  })

  it("resolves relative Markdown links against the current page directory", () => {
    expect(resolveDocHref("shared-context", ["concepts", "room"])).toBe(
      "/docs/concepts/shared-context"
    )
    expect(
      resolveDocHref("../guides/live-transcript", ["concepts", "room"])
    ).toBe("/docs/guides/live-transcript")
    expect(resolveDocHref("getting-started/browser-room", [])).toBe(
      "/docs/getting-started/browser-room"
    )
    expect(resolveDocHref("/agent.md", [])).toBe("/agent.md")
    expect(resolveDocHref("https://www.free4.chat/", [])).toBe(
      "https://www.free4.chat/"
    )
    expect(resolveDocHref("#section", ["concepts", "room"])).toBe("#section")
  })
})

describe("llms.txt", () => {
  const llms = readFileSync(join(ROOT, "public/llms.txt"), "utf-8")
  const urls = [...llms.matchAll(/https?:\/\/[^\s)]+/g)].map((m) => m[0])

  it("identifies Free4Chat with the primary consumer product sentence and the canonical Room sentence", () => {
    expect(llms).toContain(
      "Free4Chat is a free, zero-signup browser voice chat, screen sharing, and multiplayer Room App platform where 1–10+ people talk and use interactive apps together in one shared link."
    )
    expect(llms).toContain(
      "Free4Chat is a temporary Room where people and independently running Agents can talk, work, and share bounded context."
    )
  })

  it("uses canonical https://www.free4.chat/ URLs everywhere", () => {
    expect(urls.length).toBeGreaterThan(0)
    for (const url of urls) {
      expect(url.startsWith(`${SITE_ORIGIN}/`), url).toBe(true)
    }
  })

  it("links the core consumer pages, the developer pages, the full corpus, and the machine contracts", () => {
    for (const link of [
      `${SITE_ORIGIN}/`,
      `${SITE_ORIGIN}/temporary-chat-room`,
      `${SITE_ORIGIN}/voice-chat`,
      `${SITE_ORIGIN}/screen-share`,
      `${SITE_ORIGIN}/apps`,
      `${SITE_ORIGIN}/apps/browser-games-with-friends`,
      `${SITE_ORIGIN}/developers`,
      `${SITE_ORIGIN}/docs`,
      `${SITE_ORIGIN}/llms-full.txt`,
      `${SITE_ORIGIN}/docs/reference/mcp`,
      `${SITE_ORIGIN}/agent.md`,
      `${SITE_ORIGIN}/speech.md`,
    ]) {
      expect(llms).toContain(`(${link})`)
    }
  })

  it("is a dual-layer guide covering all 30 Room Apps and high-intent landings", () => {
    expect(llms).toContain(
      "## Section 1 — Primary Product: Consumer & Team Rooms"
    )
    expect(llms).toContain("## Section 2 — Developer & BYO Agent Protocol")
    const appPaths = [
      "whiteboard",
      "typing-race",
      "draw-and-guess",
      "pomodoro",
      "bingo",
      "planning-poker",
      "random-wheel",
      "meeting-timer",
      "shared-pad",
      "live-qa",
      "retro",
      "undercover",
      "tier-list",
      "bracket",
      "buzzer",
      "random-teams",
      "live-poll",
      "arena-shooter",
      "icebreakers",
      "live-word-cloud",
      "code-workspace",
      "squaretato",
      "availability",
      "shared-mermaid",
      "wiki-race",
      "expense",
      "temporary-kanban",
      "chess",
      "trip-planner",
      "beat-machine",
    ]
    for (const app of appPaths) {
      expect(llms).toContain(`(${SITE_ORIGIN}/apps/${app})`)
    }
    for (const landing of [
      "imposter-game",
      "classroom-buzzer",
      "availability-scheduler",
      "expense-splitter",
      "chess-with-friends",
      "collaborative-beat-maker",
    ]) {
      expect(llms).toContain(`(${SITE_ORIGIN}/apps/${landing})`)
    }
  })

  it("links every docs navigation page", () => {
    for (const page of pages) {
      expect(llms).toContain(`(${SITE_ORIGIN}${docsPathFromSlug(page.slug)})`)
    }
  })
})

describe("llms-full.txt", () => {
  const corpus = readFileSync(join(ROOT, "public/llms-full.txt"), "utf-8")
  const urls = [...corpus.matchAll(/https?:\/\/[^\s)]+/g)].map((m) => m[0])

  it("is the expanded dual-layer guide with canonical https://www.free4.chat/ URLs", () => {
    expect(corpus).toContain(
      "## Section 1 — Primary Product: Consumer & Team Rooms"
    )
    expect(corpus).toContain("## Section 2 — Developer & BYO Agent Protocol")
    expect(urls.length).toBeGreaterThan(0)
    for (const url of urls) {
      expect(url.startsWith(`${SITE_ORIGIN}/`), url).toBe(true)
    }
  })

  it("links every English docs page and the machine contracts", () => {
    for (const page of pages) {
      expect(corpus).toContain(`(${SITE_ORIGIN}${docsPathFromSlug(page.slug)})`)
    }
    expect(corpus).toContain(`(${SITE_ORIGIN}/agent.md)`)
    expect(corpus).toContain(`(${SITE_ORIGIN}/speech.md)`)
  })

  it("preserves the developer protocol pointers and CLI commands", () => {
    for (const needle of [
      "free4chat-agent room create --agent pi --name Pi",
      "free4chat-agent room join <room-id> --agent codex --name Codex",
      "https://www.free4.chat/mcp",
      "ACP",
      "MCP",
      "Runtime and Harness",
    ]) {
      expect(corpus).toContain(needle)
    }
  })
})

describe("no runtime filesystem dependency for deployed docs", () => {
  it("keeps Node builtins out of the pure navigation module and the client layout", () => {
    for (const file of [
      "src/common/docsNav.ts",
      "src/components/DocsLayout.tsx",
    ]) {
      const source = readFileSync(join(ROOT, file), "utf-8")
      expect(source).not.toMatch(/from "(node:)?(fs|path|url)"/)
    }
  })

  it("reads Markdown only inside the server loader used by getStaticProps/getStaticPaths", () => {
    const page = readFileSync(
      join(ROOT, "src/pages/docs/[[...slug]].tsx"),
      "utf-8"
    )
    expect(page).toContain("buildDocsStaticPaths")
    expect(page).toContain("buildDocsStaticProps")
    const loader = readFileSync(
      join(ROOT, "src/common/docsContent.server.ts"),
      "utf-8"
    )
    expect(loader).toMatch(/from "node:(fs|path)"/)
    for (const file of [
      "src/common/docsNav.ts",
      "src/components/DocsLayout.tsx",
    ]) {
      expect(readFileSync(join(ROOT, file), "utf-8")).not.toContain(
        "docsContent.server"
      )
    }
  })
})

describe("docs Markdown links", () => {
  const LINK_RE = /\[[^\]]*\]\(([^)\s]+)\)/g
  const SITE_ROUTES = new Set([
    "/",
    "/privacy",
    "/temporary-chat-room",
    "/agent-tasks",
    "/ai-agent-room",
    "/multi-agent-collaboration",
    "/apps",
  ])

  it("resolves every link to a real docs page, public file, or site route", () => {
    const slugs = new Set(pages.map((page) => page.slug))
    for (const page of pages) {
      const file =
        page.slug === "" ? "docs/en/index.md" : `docs/en/${page.slug}.md`
      const content = readFileSync(join(ROOT, "..", file), "utf-8")
      const slugParts = page.slug === "" ? [] : page.slug.split("/")
      for (const match of content.matchAll(LINK_RE)) {
        const href = match[1]
        // External URLs and same-page fragments have nothing to resolve.
        if (/^([a-z][a-z0-9+.-]*:|#)/i.test(href)) continue
        const resolved = resolveDocHref(href, slugParts)
        if (resolved === "/docs" || resolved.startsWith("/docs/")) {
          const target =
            resolved === "/docs" ? "" : resolved.slice("/docs/".length)
          expect(
            slugs.has(target),
            `broken docs link in ${file}: ${href} -> ${resolved}`
          ).toBe(true)
        } else if (resolved.startsWith("/")) {
          const ok =
            existsSync(join(ROOT, "public", resolved)) ||
            SITE_ROUTES.has(resolved)
          expect(
            ok,
            `broken site link in ${file}: ${href} -> ${resolved}`
          ).toBe(true)
        }
      }
    }
  })
})
