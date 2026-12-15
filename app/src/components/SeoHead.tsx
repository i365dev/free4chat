import Head from "next/head"

export const SITE_ORIGIN = "https://www.free4.chat"
export const SOCIAL_IMAGE_URL = `${SITE_ORIGIN}/og-card.png`
export const SOCIAL_IMAGE_WIDTH = "1200"
export const SOCIAL_IMAGE_HEIGHT = "630"
export const SOCIAL_IMAGE_ALT =
  "Free4Chat — Instant Voice Rooms & 30+ Multiplayer Browser Apps · Zero Signup"

export interface JsonLdFaqItem {
  question: string
  answer: string
}

export interface JsonLdOptions {
  name: string
  description: string
  url: string
  featureList?: string[]
  faq?: JsonLdFaqItem[]
}

/**
 * Build one valid schema.org JSON-LD graph. Pages with visible FAQs pass the
 * same question/answer strings they render, so structured data never drifts
 * from the page copy.
 */
export function buildJsonLd({
  name,
  description,
  url,
  featureList,
  faq,
}: JsonLdOptions): Record<string, unknown> {
  const graph: Array<Record<string, unknown>> = [
    {
      "@type": "WebApplication",
      name,
      url,
      description,
      applicationCategory: "CommunicationApplication",
      operatingSystem: "Any modern browser",
      browserRequirements: "Requires JavaScript and WebRTC support.",
      offers: {
        "@type": "Offer",
        price: "0",
        priceCurrency: "USD",
      },
      ...(featureList && featureList.length > 0 ? { featureList } : {}),
    },
  ]
  if (faq && faq.length > 0) {
    graph.push({
      "@type": "FAQPage",
      mainEntity: faq.map((item) => ({
        "@type": "Question",
        name: item.question,
        acceptedAnswer: {
          "@type": "Answer",
          text: item.answer,
        },
      })),
    })
  }
  return {
    "@context": "https://schema.org",
    "@graph": graph,
  }
}

export interface SeoHeadProps {
  title: string
  description: string
  /** Site-relative path, e.g. "/temporary-chat-room". Must start with "/". */
  path: string
  /** Disable canonical/index directives for transitional compatibility pages. */
  indexable?: boolean
  /** Valid schema.org JSON-LD graph, serialized into application/ld+json. */
  jsonLd?: Record<string, unknown> | Array<Record<string, unknown>>
}

/**
 * Per-page SEO tags for the small set of indexable discovery pages. Kept
 * separate from _document.tsx, which only owns site-wide fallbacks.
 */
export default function SeoHead({
  title,
  description,
  path,
  indexable = true,
  jsonLd,
}: SeoHeadProps) {
  const url = `${SITE_ORIGIN}${path}`
  return (
    <Head>
      <title>{title}</title>
      <meta name="description" content={description} />
      {indexable && <link rel="canonical" href={url} />}
      <meta
        name="robots"
        content={indexable ? "index, follow" : "noindex, follow"}
      />
      <meta property="og:type" content="website" />
      <meta property="og:site_name" content="Free4Chat" />
      <meta property="og:title" content={title} />
      <meta property="og:description" content={description} />
      {indexable && <meta property="og:url" content={url} />}
      <meta property="og:image" content={SOCIAL_IMAGE_URL} />
      <meta property="og:image:width" content={SOCIAL_IMAGE_WIDTH} />
      <meta property="og:image:height" content={SOCIAL_IMAGE_HEIGHT} />
      <meta property="og:image:alt" content={SOCIAL_IMAGE_ALT} />
      <meta name="twitter:card" content="summary_large_image" />
      <meta name="twitter:title" content={title} />
      <meta name="twitter:description" content={description} />
      <meta name="twitter:image" content={SOCIAL_IMAGE_URL} />
      <meta name="twitter:image:alt" content={SOCIAL_IMAGE_ALT} />
      {jsonLd && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(jsonLd)
              .replace(/</g, "\\u003c")
              .replace(/>/g, "\\u003e"),
          }}
        />
      )}
    </Head>
  )
}
