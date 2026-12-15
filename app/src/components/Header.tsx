import Link from "next/link"

import SeoHead from "./SeoHead"

const DEFAULT_TITLE =
  "Free4Chat — Instant Voice Rooms & 30+ Multiplayer Browser Apps"
const DEFAULT_DESCRIPTION =
  "Spin up an instant zero-signup voice room with screen share and 30+ live multiplayer Room Apps — no account, no downloads, no Discord setup."
const DEFAULT_PATH = "/"

const NAV_LINKS = [
  { href: "/", label: "Instant Room" },
  { href: "/apps", label: "Room Apps" },
  { href: "/voice-chat", label: "Voice Chat" },
  { href: "/screen-share", label: "Screen Share" },
  { href: "/developers", label: "Developers" },
]

export interface HeaderProps {
  title?: string
  description?: string
  path?: string
  indexable?: boolean
  jsonLd?: Record<string, unknown> | Array<Record<string, unknown>>
}

/**
 * Global marketing/discovery navigation. /room renders its own working chrome
 * and never mounts Header, so the full-bleed Room viewport stays untouched.
 */
export function SiteNav() {
  return (
    <header className="border-b border-emerald-900/60 bg-black/80 font-mono backdrop-blur">
      <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Link
            href="/"
            className="text-sm font-bold uppercase tracking-widest text-emerald-200 hover:text-emerald-400 focus:outline-none focus:ring focus:ring-emerald-500/40"
          >
            Free4Chat
          </Link>
          <span className="border border-emerald-800/80 bg-emerald-950/40 px-2 py-0.5 text-[10px] uppercase tracking-wider text-emerald-500">
            No Signup · Instant Link
          </span>
        </div>
        <nav
          aria-label="Primary"
          className="ml-auto flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs"
        >
          {NAV_LINKS.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className="text-emerald-400 transition hover:text-emerald-200 focus:outline-none focus:ring focus:ring-emerald-500/40"
            >
              {link.label}
            </Link>
          ))}
        </nav>
      </div>
    </header>
  )
}

/**
 * Default page header: SEO metadata (with site-wide social card defaults) plus
 * the global top navigation.
 */
export default function Header({
  title = DEFAULT_TITLE,
  description = DEFAULT_DESCRIPTION,
  path = DEFAULT_PATH,
  indexable = true,
  jsonLd,
}: HeaderProps = {}) {
  return (
    <>
      <SeoHead
        title={title}
        description={description}
        path={path}
        indexable={indexable}
        jsonLd={jsonLd}
      />
      <SiteNav />
    </>
  )
}
