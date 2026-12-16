import React from "react"

import Document, {
  Html,
  Head,
  Main,
  NextScript,
  DocumentContext,
} from "next/document"

class MyDocument extends Document {
  static async getInitialProps(ctx: DocumentContext) {
    const initialProps = await Document.getInitialProps(ctx)
    return { ...initialProps }
  }

  render() {
    return (
      <Html>
        <Head>
          {/* No description meta here: next/document's <Head> renders on
              every page unconditionally and next/head does not dedupe plain
              <meta> tags, so a "fallback" here would just duplicate the
              page-specific one each route sets itself (see Header/SeoHead). */}
          <link rel="describedby" href="https://www.free4.chat/llms.txt" />
          <link rel="preconnect" href="https://challenges.cloudflare.com" />
          <link rel="icon" href="/favicon.ico" />
          <link
            href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap"
            rel="stylesheet"
          />
          <script
            async
            defer
            data-website-id="656d3289-e627-409c-a9d7-a272cf789f0b"
            src="https://umami.bmpi.dev/script.js"
          ></script>
          {/* Global Site Tag (gtag.js) - Google Analytics */}
          <script
            async
            src={`https://www.googletagmanager.com/gtag/js?id=G-J1JHM0XNR4`}
          />
          <script
            dangerouslySetInnerHTML={{
              __html: `
            window.dataLayer = window.dataLayer || [];
            function gtag(){dataLayer.push(arguments);}
            gtag('js', new Date());
            window.gtag = gtag;
            gtag('config', 'G-J1JHM0XNR4', {
              page_title: document.title,
              page_path: window.location.pathname,
            });
          `,
            }}
          />
        </Head>
        <body>
          <Main />
          <NextScript />
        </body>
      </Html>
    )
  }
}

export default MyDocument
