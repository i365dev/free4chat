import type { ReactNode } from "react"

import Link from "next/link"

import DiscoveryFooter from "./DiscoveryFooter"
import { SiteNav } from "./Header"
import SeoHead from "./SeoHead"
import { trackAnalyticsEvent } from "../common/utils"

export interface DiscoveryPageLayoutProps {
  /** <title> and og:title. */
  title: string
  /** meta description and og:description. */
  description: string
  /** Site-relative path, e.g. "/temporary-chat-room". */
  path: string
  /** Transitional route retained for compatibility but owned elsewhere. */
  indexable?: boolean
  /** Valid schema.org JSON-LD graph serialized into application/ld+json. */
  jsonLd?: Record<string, unknown> | Array<Record<string, unknown>>
  /** Bounded page identifier sent with the CTA click event — never room/user data. */
  ctaId: string
  h1: string
  children: ReactNode
  /** Optional extra link shown next to the primary "Open a room" CTA. */
  secondaryCta?: {
    href: string
    label: string
    /** Small, static destination bucket — never a URL or user-provided value. */
    analyticsTarget: "mcp-docs" | "bring-agent" | "github" | "docs" | "apps"
  }
  /** Optional action CTA for a page that creates a Room before navigation. */
  primaryCta?: {
    label: string
    onClick: () => void
  }
}

export default function DiscoveryPageLayout({
  title,
  description,
  path,
  indexable,
  jsonLd,
  ctaId,
  h1,
  children,
  secondaryCta,
  primaryCta,
}: DiscoveryPageLayoutProps) {
  const primaryCtaClassName =
    "group flex items-center justify-center rounded-none border border-emerald-300/60 bg-emerald-500 px-5 py-3 font-mono text-sm font-bold uppercase tracking-widest text-black transition hover:bg-emerald-400 focus:outline-none focus:ring focus:ring-emerald-300"
  return (
    <div className="flex min-h-screen flex-col font-mono text-emerald-100">
      <SeoHead
        title={title}
        description={description}
        path={path.split(/[?#]/, 1)[0]}
        indexable={indexable}
        jsonLd={jsonLd}
      />
      <SiteNav />
      <main className="flex-1 px-4 py-16">
        <div className="mx-auto max-w-3xl">
          <h1 className="text-3xl font-extrabold uppercase tracking-tight text-emerald-200 sm:text-4xl">
            {h1}
          </h1>
          <div className="prose prose-invert mt-6 max-w-none font-mono text-emerald-300/90 prose-headings:text-emerald-100 prose-a:text-emerald-400 prose-strong:text-emerald-50 prose-code:text-emerald-300 prose-code:before:content-none prose-code:after:content-none">
            {children}
          </div>
          <div className="mt-10 flex flex-wrap items-center gap-4">
            {primaryCta ? (
              <button
                type="button"
                onClick={() => {
                  trackAnalyticsEvent("DiscoveryCtaClicked", { page: ctaId })
                  primaryCta.onClick()
                }}
                className={primaryCtaClassName}
              >
                {primaryCta.label}
              </button>
            ) : (
              <Link
                href="/"
                onClick={() =>
                  trackAnalyticsEvent("DiscoveryCtaClicked", { page: ctaId })
                }
                className={primaryCtaClassName}
              >
                Open a room
              </Link>
            )}
            {secondaryCta && (
              <Link
                href={secondaryCta.href}
                onClick={() =>
                  trackAnalyticsEvent("DiscoverySecondaryCtaClicked", {
                    page: ctaId,
                    target: secondaryCta.analyticsTarget,
                  })
                }
                className="font-mono text-sm text-emerald-600 underline-offset-4 hover:text-emerald-300 hover:underline"
              >
                {secondaryCta.label}
              </Link>
            )}
          </div>
        </div>
      </main>
      <DiscoveryFooter />
    </div>
  )
}
