import { expect, test, type Locator, type Page } from "@playwright/test"

import { FIXTURE_ROOM_APP_DOCUMENT } from "../fixtures/fixture-room-app-document"
import {
  enterLocalRoom,
  installMediaShim,
  installMicrophoneCallCounter,
  microphoneRequestCount,
  openLocalRoom,
} from "../fixtures/local-room"
import {
  FIXTURE_ROOM_APP_EXTRA_IDS,
  FIXTURE_ROOM_APP_EXTRA_LABELS,
  FIXTURE_ROOM_APP_ID,
  FIXTURE_ROOM_APP_LABEL,
  FIXTURE_ROOM_APP_ORIGIN,
  FIXTURE_ROOM_APP_PATHS,
  fixtureRoomAppCatalogJson,
} from "../fixtures/room-app-fixture"

/**
 * Core Room App host compatibility gate (#398).
 *
 * Owned by Core, deliberately narrow: it proves the GENERIC host contract —
 * catalog lookup, iframe sandbox, bootstrap handshake, host chrome, fullscreen
 * focus mode, hide/reopen — on desktop / phone / tablet viewports. It does not
 * test any Lab App's business behaviour, and it never touches production.
 *
 * Only the network *responses* are local: the fixture catalog and the fixture
 * App document are fulfilled at the real trusted origin, while Core's catalog
 * loader, schema validation, origin allow-list, iframe sandbox, bootstrap
 * handshake and MessagePort bridge stay production code.
 */

/** Geometry assertions allow sub-pixel rounding, never real overflow. */
const TOLERANCE = 1

/** A Stage-hosted iframe must be a real surface, not a collapsed box. */
const MIN_IFRAME_WIDTH = 200
const MIN_IFRAME_HEIGHT = 120

const WARP_VIEWPORTS = [
  { name: "desktop", width: 1280, height: 900 },
  { name: "phone", width: 390, height: 844 },
] as const

/** External runtime resources used by the production document. Fulfilling them
 * locally keeps this gate hermetic (no Google Fonts, no analytics) and keeps CI
 * traffic out of the production analytics property. Content types must match
 * what the document requested: WebKit refuses a stylesheet served as script. */
const EXTERNAL_RUNTIME_RESOURCES: Array<{
  pattern: string
  contentType: string
}> = [
  { pattern: "https://fonts.googleapis.com/**", contentType: "text/css" },
  { pattern: "https://fonts.gstatic.com/**", contentType: "font/woff2" },
  {
    pattern: "https://cdnjs.cloudflare.com/ajax/libs/webrtc-adapter/**",
    contentType: "text/javascript",
  },
  { pattern: "https://umami.bmpi.dev/**", contentType: "text/javascript" },
  {
    pattern: "https://www.googletagmanager.com/**",
    contentType: "text/javascript",
  },
  {
    pattern: "https://www.google-analytics.com/**",
    contentType: "text/javascript",
  },
]

function installExternalRuntimeStubs(page: Page) {
  return Promise.all(
    EXTERNAL_RUNTIME_RESOURCES.map(({ pattern, contentType }) =>
      page.route(pattern, (route) =>
        route.fulfill({ status: 200, contentType, body: "" })
      )
    )
  )
}

/** Serves the fixture catalog and the fixture App at the trusted App origin. */
async function installFixtureRoomApp(page: Page) {
  await page.route(`${FIXTURE_ROOM_APP_ORIGIN}/**`, async (route) => {
    const { pathname } = new URL(route.request().url())
    if (pathname === "/_catalog.json") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: fixtureRoomAppCatalogJson(),
      })
      return
    }
    if (FIXTURE_ROOM_APP_PATHS.includes(pathname)) {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: FIXTURE_ROOM_APP_DOCUMENT,
      })
      return
    }
    await route.fulfill({
      status: 404,
      contentType: "text/plain",
      body: "fixture: no such resource",
    })
  })
}

const host = (page: Page) => page.getByTestId("room-app-host")
const appIframe = (page: Page) => page.getByTestId("room-app-iframe")
const launcherEntry = (page: Page) => page.getByTestId("stage-apps-launcher")
const launcher = (page: Page) => page.getByTestId("room-app-launcher")
const launcherAppButton = (page: Page) =>
  page.getByTestId(`launcher-app-${FIXTURE_ROOM_APP_ID}`)
const stageAppButton = (page: Page) =>
  page.getByTestId(`stage-app-${FIXTURE_ROOM_APP_ID}`)

/**
 * #98: the Stage strip no longer renders the whole Lab catalog. Opening an App
 * is still one action — it is just the launcher entry plus the App row — so the
 * compatibility gate goes through the same progressive-disclosure surface a
 * Human uses instead of assuming a permanent chip per App.
 */
async function openRoomAppFromLauncher(page: Page) {
  await expect(launcherEntry(page)).toBeVisible()
  await launcherEntry(page).click()
  await expect(launcher(page)).toBeVisible()
  await expect(launcherAppButton(page)).toBeVisible()
  await launcherAppButton(page).click()
  // Selection closes the launcher: one quick action, no lingering surface.
  await expect(launcher(page)).toHaveCount(0)
}
const exitControl = (page: Page) =>
  page.locator(
    '[data-testid="room-app-host"] button[aria-label="Exit fullscreen"]'
  )
const enterControl = (page: Page) =>
  page.getByRole("button", { name: "Fullscreen", exact: true })
const closeControl = (page: Page) =>
  (isTwoPaneRoom(page)
    ? host(page)
    : page.getByTestId("stage-switcher")
  ).getByRole("button", { name: "Close", exact: true })
async function expectReady(page: Page, slot = host(page)) {
  await expect(
    slot
      .getByTestId("room-app-iframe")
      .contentFrame()
      .getByTestId("fixture-status")
  ).toHaveText("ready")
  await expect(slot.getByText("ready", { exact: true })).toHaveCount(
    isTwoPaneRoom(page) ? 1 : 0
  )
}

/** The control must fit inside the profile's viewport, not merely exist. */
async function expectInsideViewport(page: Page, target: Locator, what: string) {
  const viewport = page.viewportSize()
  expect(
    viewport,
    "every profile must define an explicit viewport"
  ).not.toBeNull()
  const box = await target.boundingBox()
  expect(box, `${what} must have a bounding box`).not.toBeNull()
  const { x, y, width, height } = box!
  expect(x, `${what}: left edge inside viewport`).toBeGreaterThanOrEqual(
    -TOLERANCE
  )
  expect(y, `${what}: top edge inside viewport`).toBeGreaterThanOrEqual(
    -TOLERANCE
  )
  expect(
    x + width,
    `${what}: right edge inside viewport (${viewport!.width}px)`
  ).toBeLessThanOrEqual(viewport!.width + TOLERANCE)
  expect(
    y + height,
    `${what}: bottom edge inside viewport (${viewport!.height}px)`
  ).toBeLessThanOrEqual(viewport!.height + TOLERANCE)
  return box!
}

/** Visibility is not reachability: the control must be the topmost hit target. */
async function expectReceivesPointer(
  page: Page,
  target: Locator,
  what: string
) {
  const box = await target.boundingBox()
  expect(box, `${what} must have a bounding box`).not.toBeNull()
  const center = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 }
  const hit = await page.evaluate(({ x, y }) => {
    const element = document.elementFromPoint(x, y)
    if (!element) return null
    const button = element.closest("button")
    return {
      tag: element.tagName,
      label: button?.getAttribute("aria-label") ?? null,
    }
  }, center)
  expect(
    hit?.label,
    `${what} must own the pointer at its center (hit ${
      hit ? hit.tag : "nothing"
    })`
  ).toBe("Exit fullscreen")
}

const roomStage = (page: Page) => page.getByTestId("room-stage")
const roomContent = (page: Page) => page.locator(".room-content")
const roomStagePlanets = (page: Page) =>
  page
    .getByTestId("room-stage-participants")
    .locator(".participant-avatar__planet")

async function meanPlanetCenterY(page: Page, expectedCount: number) {
  const planets = roomStagePlanets(page)
  await expect(planets).toHaveCount(expectedCount)
  const centers = await planets.evaluateAll((elements) =>
    elements.map((element) => {
      const box = element.getBoundingClientRect()
      return box.top + box.height / 2
    })
  )
  return centers.reduce((sum, center) => sum + center, 0) / centers.length
}

/**
 * The real-iPad regression was structural, not geometric: fullscreen kept the
 * Stage at its normal split width and relied on a `position: fixed` descendant
 * escaping that clipped, overflow-hidden ancestor. iPad Safari clips that
 * escape, which cut off the host's right-side chrome. Emulated WebKit paints it
 * correctly, so assert the LAYOUT OWNERSHIP instead of the painted result:
 * while focus mode is active the Stage itself must own the whole Room content
 * region, and the resident host must fill that Stage.
 */
async function expectFullscreenStageOwnsRoomContent(page: Page) {
  const stage = await roomStage(page).boundingBox()
  const content = await roomContent(page).boundingBox()
  const hostBox = await host(page).boundingBox()
  expect(stage, "room-stage must have a bounding box").not.toBeNull()
  expect(content, ".room-content must have a bounding box").not.toBeNull()
  expect(hostBox, "room-app-host must have a bounding box").not.toBeNull()
  expect(
    Math.abs(stage!.x - content!.x),
    `fullscreen room-stage must start at the Room content left edge (stage ${
      stage!.x
    }, content ${content!.x})`
  ).toBeLessThanOrEqual(TOLERANCE)
  expect(
    Math.abs(stage!.width - content!.width),
    `fullscreen room-stage must own the full Room content width (stage ${
      stage!.width
    }, content ${content!.width})`
  ).toBeLessThanOrEqual(TOLERANCE)
  expect(
    Math.abs(stage!.x + stage!.width - (content!.x + content!.width)),
    "fullscreen room-stage must reach the Room content right edge"
  ).toBeLessThanOrEqual(TOLERANCE)
  expect(
    Math.abs(hostBox!.x - stage!.x),
    "the resident host must fill the fullscreen Stage horizontally"
  ).toBeLessThanOrEqual(TOLERANCE)
  expect(
    Math.abs(hostBox!.width - stage!.width),
    `the resident host must fill the fullscreen Stage width (host ${
      hostBox!.width
    }, stage ${stage!.width})`
  ).toBeLessThanOrEqual(TOLERANCE)
  // Vertical ownership too; the Stage carries a 1px border at the sub-md
  // breakpoint, hence the slightly looser bound.
  expect(
    Math.abs(hostBox!.y - stage!.y),
    "the resident host must start at the fullscreen Stage top"
  ).toBeLessThanOrEqual(2)
  expect(
    stage!.height - hostBox!.height,
    "the resident host must fill the fullscreen Stage height"
  ).toBeLessThanOrEqual(2)
  // A focus-mode Stage must never keep the normal split width while the right
  // pane is hidden.
  expect(stage!.width).toBeGreaterThan(content!.width * 0.9)
}

/**
 * The two-pane Stage/Chat split only exists at or above Core's `md` breakpoint.
 * Below it the Room is a single column and the Stage already owns the whole
 * content region, so the normal-layout assertion must follow that contract
 * instead of assuming a split everywhere.
 */
function isTwoPaneRoom(page: Page): boolean {
  return (page.viewportSize()?.width ?? 0) >= 768
}

async function expectNormalStageLayout(page: Page) {
  const stage = await roomStage(page).boundingBox()
  const content = await roomContent(page).boundingBox()
  expect(stage, "room-stage must have a bounding box").not.toBeNull()
  expect(content, ".room-content must have a bounding box").not.toBeNull()
  if (isTwoPaneRoom(page)) {
    expect(
      stage!.width,
      "normal Room layout must keep the Stage at its split width"
    ).toBeLessThan(content!.width)
    return
  }
  expect(
    Math.abs(stage!.width - content!.width),
    "single-column Room layout has no Stage/Chat split"
  ).toBeLessThanOrEqual(TOLERANCE)
}

/**
 * Pins the iframe DOM node and reports whether it is still the same element.
 * A fullscreen toggle must be visual ownership only: no reload, no remount.
 */
async function pinIframeIdentity(page: Page, marker: string) {
  await page.evaluate((value) => {
    const frame = document.querySelector('[data-testid="room-app-iframe"]')
    if (!frame) throw new Error("room-app-iframe missing")
    ;(window as unknown as Record<string, unknown>).__hostCompatIframe = frame
    frame.setAttribute("data-host-compat-identity", value)
  }, marker)
}

/** The phone people-first surface must only change Stage layout, never remount. */
async function pinStageIdentity(page: Page, marker: string) {
  await page.evaluate((value) => {
    const stage = document.querySelector('[data-testid="room-stage"]')
    if (!stage) throw new Error("room-stage missing")
    ;(window as unknown as Record<string, unknown>).__hostCompatStage = stage
    stage.setAttribute("data-host-compat-stage-identity", value)
  }, marker)
}

async function stageIdentityStatus(page: Page): Promise<string> {
  return page.evaluate(() => {
    const stage = document.querySelector('[data-testid="room-stage"]')
    const pinned = (window as unknown as Record<string, unknown>)
      .__hostCompatStage
    if (!stage || !pinned) return "missing"
    if (stage !== pinned) return "replaced"
    return stage.getAttribute("data-host-compat-stage-identity") ?? "unmarked"
  })
}

async function iframeIdentityStatus(page: Page): Promise<string> {
  return page.evaluate(() => {
    const frame = document.querySelector('[data-testid="room-app-iframe"]')
    const pinned = (window as unknown as Record<string, unknown>)
      .__hostCompatIframe
    if (!frame || !pinned) return "missing"
    if (frame !== pinned) return "replaced"
    return frame.getAttribute("data-host-compat-identity") ?? "unmarked"
  })
}

/** Room-level horizontal overflow is a layout failure; local scrollers are not. */
async function expectNoPageOverflow(page: Page, what: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }))
  expect(
    metrics.scrollWidth,
    `${what}: no page-level horizontal overflow`
  ).toBeLessThanOrEqual(metrics.clientWidth + TOLERANCE)
}

/**
 * Measure the iframe's actual layout viewport, not just the outer shell.
 * The 1px desktop divider is outside clientWidth. The fixture loads
 * cross-origin through the normal sandbox; Playwright evaluates in the frame.
 */
async function expectAppFillsStage(page: Page, state: string) {
  const stage = await roomStage(page).evaluate((element) => ({
    x: element.getBoundingClientRect().left + element.clientLeft,
    width: element.clientWidth,
  }))
  const outer = await host(page).boundingBox()
  const iframe = await appIframe(page).boundingBox()
  expect(outer).not.toBeNull()
  expect(iframe).not.toBeNull()
  for (const box of [outer!, iframe!]) {
    expect(Math.abs(box.x - stage.x), state).toBeLessThanOrEqual(TOLERANCE)
    expect(Math.abs(box.width - stage.width), state).toBeLessThanOrEqual(
      TOLERANCE
    )
  }
  const inner = await appIframe(page)
    .contentFrame()
    .locator("html")
    .evaluate(() => window.innerWidth)
  expect(Math.abs(inner - stage.width), state).toBeLessThanOrEqual(TOLERANCE)
  await expectNoPageOverflow(page, state)
}

test("direct App fills Stage during verification, failure and connected retry", async ({
  browser,
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop")
  await installFixtureRoomApp(page)
  await installExternalRuntimeStubs(page)
  await installMediaShim(page)
  for (const { width, height } of [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize({ width, height })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    // A local, single-use failure models verification rejection without
    // sending an actual request to Turnstile. Retry uses the local Worker.
    await page.route(
      "**/api/sfu/session",
      async (route) => {
        await gate
        await route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ error: "turnstile_error" }),
        })
      },
      { times: 1 }
    )
    const slug = `stage-geometry-${width}-${Date.now().toString(36)}`
    try {
      await page.goto(`/room?id=${slug}&app=${FIXTURE_ROOM_APP_ID}`)
      await expect(page.getByTestId("room-app-connecting-banner")).toBeVisible()
      await expect(appIframe(page)).toBeVisible()
      await expectAppFillsStage(page, `${width}px connecting`)
      if (width < 768)
        await expect(page.getByTestId("room-mobile-signal")).toHaveText(
          "Solo preview"
        )
    } finally {
      release()
    }

    const retry = page.getByRole("button", { name: "Retry verification" })
    await expect(retry).toHaveCount(1)
    await expect(page.getByText(/Human check couldn't complete/)).toHaveCount(1)
    await expect(
      page.getByText("turnstile_error", { exact: true })
    ).toHaveCount(0)
    await expectAppFillsStage(page, `${width}px verification_failed`)
    await expect(
      host(page).getByRole("button", { name: "Invite to this activity" })
    ).toHaveCount(0)
    await expect(host(page).getByTestId("room-app-solo-invite")).toHaveCount(
      width < 768 ? 0 : 1
    )

    await retry.click()
    await expect(page.getByTestId("room-optimistic-app-bar")).not.toContainText(
      "Human check couldn't complete"
    )
    await expectReady(page)
    await expect(page.getByTestId("room-app-connecting-banner")).toHaveCount(0)
    await expectAppFillsStage(page, `${width}px connected`)
    if (width === 390) {
      const second = await browser.newContext({ viewport: { width, height } })
      try {
        const guest = await second.newPage()
        await installFixtureRoomApp(guest)
        await installExternalRuntimeStubs(guest)
        await installMediaShim(guest)
        await guest.goto(`/room?id=${slug}&app=${FIXTURE_ROOM_APP_ID}`)
        await expect(
          page
            .getByTestId("stage-voice-bar")
            .getByTestId(/^stage-voice-participant-/)
        ).toHaveCount(2)
        const invite = page.getByRole("button", { name: "Invite", exact: true })
        await expect(invite).toBeVisible()
        await expect(
          host(page).getByTestId("room-app-solo-invite")
        ).toHaveCount(0)
        await enterControl(page).click()
        const close = host(page).getByRole("button", { name: "Close" })
        for (const control of [exitControl(page), close]) {
          await expectInsideViewport(page, control, "two-person app control")
          await control.click({ trial: true })
        }
        await exitControl(page).click()
        await expect(host(page)).toHaveAttribute("data-layout", "stage")
      } finally {
        await second.close()
      }
    }
  }
})

test("joining warp fills desktop and phone viewports", async ({
  page,
}, testInfo) => {
  // One real browser engine is enough for this geometry invariant; the shared
  // compatibility matrix continues to cover normal Room/App behavior on both
  // Chromium and WebKit.
  test.skip(testInfo.project.name !== "chromium-desktop")
  await installMediaShim(page)

  for (const viewport of WARP_VIEWPORTS) {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    })

    let requestArrived = false
    let signalRequest!: () => void
    let releaseSessionResponse!: () => void
    let finishSessionResponse!: () => void
    const sessionRequestSeen = new Promise<void>((resolve) => {
      signalRequest = resolve
    })
    const sessionResponseGate = new Promise<void>((resolve) => {
      releaseSessionResponse = resolve
    })
    const sessionResponseFinished = new Promise<void>((resolve) => {
      finishSessionResponse = resolve
    })

    await page.route("**/api/sfu/session", async (route) => {
      requestArrived = true
      signalRequest()
      try {
        await sessionResponseGate
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "geometry_test_complete" }),
        })
      } finally {
        finishSessionResponse()
      }
    })

    try {
      await openLocalRoom(page, `warp-geometry-${viewport.name}-${Date.now()}`)
      await sessionRequestSeen

      const warp = page.getByTestId("room-joining-warp")
      await expect(warp).toBeVisible()

      const warpBox = await warp.boundingBox()
      const hudBox = await page.locator(".room-warp__hud").boundingBox()
      const copyBox = await page.locator(".room-warp__copy").boundingBox()
      expect(
        warpBox,
        `${viewport.name} warp surface should have a box`
      ).not.toBeNull()
      expect(hudBox, `${viewport.name} HUD should have a box`).not.toBeNull()
      expect(
        copyBox,
        `${viewport.name} status copy should have a box`
      ).not.toBeNull()
      if (!warpBox || !hudBox || !copyBox) {
        throw new Error("warp geometry missing")
      }

      expect(
        Math.abs(warpBox.width - viewport.width),
        `${viewport.name} warp width should match the viewport`
      ).toBeLessThanOrEqual(2)
      expect(
        Math.abs(warpBox.height - viewport.height),
        `${viewport.name} warp height should match the viewport`
      ).toBeLessThanOrEqual(2)
      expect(
        Math.abs(hudBox.x + hudBox.width / 2 - viewport.width / 2),
        `${viewport.name} HUD should be centered horizontally in the viewport`
      ).toBeLessThanOrEqual(2)
      const contentCenterY = (hudBox.y + copyBox.y + copyBox.height) / 2
      expect(
        Math.abs(contentCenterY - viewport.height / 2),
        `${viewport.name} HUD and status group should be vertically centered`
      ).toBeLessThanOrEqual(2)
      console.info("[warp-geometry]", viewport.name, {
        viewport: `${viewport.width}x${viewport.height}`,
        warp: `${warpBox.width}x${warpBox.height}`,
        hudCenter: `${(hudBox.x + hudBox.width / 2).toFixed(1)},${(
          hudBox.y +
          hudBox.height / 2
        ).toFixed(1)}`,
        contentCenterY: contentCenterY.toFixed(1),
      })
    } finally {
      releaseSessionResponse()
      if (requestArrived) await sessionResponseFinished
      await page.unroute("**/api/sfu/session")
    }
  }
})

async function expectPhoneHeader(page: Page) {
  const row = page.getByTestId("room-header-identity")
  await expect(row.getByRole("button")).toHaveCount(5)
  await expect(row.getByTestId("room-mobile-signal")).toContainText("1 online")
  for (const name of [
    "Edit nickname",
    "Enable microphone",
    "Invite",
    "More tools",
  ]) {
    await expect(row.getByRole("button", { name, exact: true })).toBeVisible()
  }
  const geometry = await row.evaluate((element) => {
    const bounds = element.getBoundingClientRect()
    const buttons = [...element.querySelectorAll("button")].map((button) =>
      button.getBoundingClientRect()
    )
    return {
      fits: buttons.every(
        (r, i) =>
          r.left >= (buttons[i - 1]?.right ?? bounds.left) &&
          r.right <= bounds.right &&
          r.width > 0
      ),
      rows: new Set(buttons.map((r) => r.top)).size,
    }
  })
  expect(geometry).toEqual({ fits: true, rows: 1 })
  await expectNoPageOverflow(page, "phone header")
}

for (const [width, profile] of [
  [320, "webkit-phone-narrow"],
  [520, "webkit-phone-roomy"],
] as const) {
  test(`${width}px phone toolbar controls fit on one row`, async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== profile)
    await installMediaShim(page)
    await openLocalRoom(
      page,
      `toolbar-${width}-${Date.now().toString(36)}`,
      "Alice"
    )
    await enterLocalRoom(page, "Alice")
    await expectPhoneHeader(page)
    await page.getByTestId("room-mobile-more-tools").click()
    await page.getByRole("button", { name: "Live Transcript" }).click()
    const dialog = page.getByRole("dialog", { name: "Live Transcript" })
    await expect(dialog).toBeVisible()
    await expectInsideViewport(page, dialog, "Transcript")
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
    await expect(page.getByTestId("room-mobile-sheet")).toBeVisible()
  })
}

test("Room App host contract survives open, fullscreen, exit, hide and reopen", async ({
  page,
  browser,
}, testInfo) => {
  const profile = testInfo.project.name
  test.skip(
    profile === "webkit-phone-narrow" || profile === "webkit-phone-roomy"
  )
  const roomSlug = `compat-${profile}-${Date.now().toString(36)}`
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.message))
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text())
  })

  const fixtureFrame = () =>
    page.frameLocator('[data-testid="room-app-iframe"]')
  let fixtureSession: string | null = null

  await test.step("join the local Room", async () => {
    await installFixtureRoomApp(page)
    await installExternalRuntimeStubs(page)
    // No OS microphone, no permission prompt, identical on every engine.
    await installMediaShim(page)
    // #402: this whole suite is a non-voice Room App flow. Joining must never
    // ask for microphone permission, so no synthetic device is installed at
    // all — only a counter that proves no request happened.
    await installMicrophoneCallCounter(page)
    await openLocalRoom(page, roomSlug, "Ilyyven")
    expect(
      await microphoneRequestCount(page),
      "opening a Room must not request microphone access"
    ).toBe(0)
    await enterLocalRoom(page, "Ilyyven")
    await expect(roomStage(page)).toHaveAttribute(
      "data-stage-surface",
      "people"
    )
    await expect(roomStage(page).locator(".room-cosmos-sky")).toHaveCount(1)
    // The full participant card has an extra layout wrapper around UserCard.
    // Keep the self tint attached to UserCard's data-self marker through it.
    const selfCard = page
      .getByTestId("room-stage-participants")
      .locator('[data-self="true"] .participant-card-shell--full')
    await expect(selfCard).toHaveCount(1)
    expect(
      await selfCard.evaluate((element) =>
        getComputedStyle(element)
          .getPropertyValue("--planet-glow")
          .split(",")
          .map(Number)
      )
    ).toEqual([223, 166, 100])
    expect(
      await selfCard.evaluate(
        (element) => getComputedStyle(element).borderWidth
      )
    ).toBe("0px")
    await expect(page.getByText("01 / DEEP SPACE RELAY")).toHaveCount(0)
    await expect(
      page.getByRole("button", { name: "Invite Agent" })
    ).toHaveCount(0)
    const stageIntro = page.locator(".room-stage-intro")
    const stageGrid = page.getByTestId("room-stage-participants")
    if (isTwoPaneRoom(page)) {
      await expect(page.getByTestId("room-header-toolbar")).toBeVisible()
      const feedback = page.getByTestId("room-report-issue")
      await expect(feedback).toBeVisible()
      await expect(
        page.getByTestId("room-header-toolbar").getByTestId("room-report-issue")
      ).toHaveCount(0)
      await feedback.dispatchEvent("click")
      await expect(
        page.getByRole("dialog", { name: "Send feedback" })
      ).toHaveCount(0)
      if (await page.evaluate(() => navigator.webdriver === true)) {
        await feedback.click()
        await expect(
          page.getByRole("dialog", { name: "Send feedback" })
        ).toHaveCount(0)
      }
      await expect(page.getByTestId("room-mobile-more-tools")).toHaveCount(0)
      await expect(stageIntro.locator("strong")).toHaveCount(0)
      expect((await stageIntro.boundingBox())?.height).toBeLessThanOrEqual(40)
      expect(
        await stageGrid.evaluate(
          (grid) => getComputedStyle(grid, "::after").content
        )
      ).toBe("none")
      const stageSpacing = await stageIntro.evaluate((intro) => {
        const introBox = intro.getBoundingClientRect()
        const gridBox = intro
          .closest(".room-stage-inner")!
          .querySelector("[data-testid='room-stage-participants']")!
          .getBoundingClientRect()
        return { introBottom: introBox.bottom, gridTop: gridBox.top }
      })
      expect(stageSpacing.introBottom).toBeLessThanOrEqual(stageSpacing.gridTop)
    } else {
      await expect(stageIntro).toHaveCount(0)
      await expect(page.getByText("People in this Room")).toHaveCount(0)
    }
    const selfActions = selfCard.locator(".participant-card__self-action")
    await expect(selfActions.first()).toBeVisible()
    for (const action of await selfActions.all()) {
      const target = await action.evaluate((button) => {
        const box = button.getBoundingClientRect()
        const hit = document.elementFromPoint(
          box.left + box.width / 2,
          box.top + box.height / 2
        )
        return {
          width: box.width,
          height: box.height,
          zIndex: getComputedStyle(button).zIndex,
          receivesPointer: hit === button || button.contains(hit),
        }
      })
      expect(target.width).toBeGreaterThanOrEqual(44)
      expect(target.height).toBeGreaterThanOrEqual(44)
      expect(target.zIndex).toBe("3")
      expect(target.receivesPointer).toBe(true)
    }
    if (profile === "chromium-desktop" || profile === "webkit-desktop") {
      await test.step("desktop single and two-person planets share a baseline", async () => {
        const singlePlanetCenterY = await meanPlanetCenterY(page, 1)
        const secondContext = await browser.newContext({
          viewport: page.viewportSize()!,
        })
        const secondPage = await secondContext.newPage()
        let twoPeoplePlanetCenterY = Number.NaN
        try {
          await installFixtureRoomApp(secondPage)
          await installExternalRuntimeStubs(secondPage)
          await installMediaShim(secondPage)
          await openLocalRoom(secondPage, roomSlug, "Bob")
          await enterLocalRoom(secondPage, "Bob")
          twoPeoplePlanetCenterY = await meanPlanetCenterY(page, 2)

          const aliceSelfPlanet = page
            .getByTestId("room-stage-participants")
            .locator('[data-self="true"] .participant-avatar__planet')
          const aliceRemoteCard = secondPage
            .locator('[data-testid="room-stage-participants"] > div')
            .filter({ hasText: "Ilyyven" })
          const aliceRemotePlanet = aliceRemoteCard.locator(
            ".participant-avatar__planet"
          )
          await expect(aliceSelfPlanet).toHaveCount(1)
          await expect(aliceRemotePlanet).toHaveCount(1)
          const [selfSvg, remoteSvg] = await Promise.all([
            aliceSelfPlanet.locator("svg").evaluate((svg) => svg.outerHTML),
            aliceRemotePlanet.locator("svg").evaluate((svg) => svg.outerHTML),
          ])
          expect(remoteSvg).toBe(selfSvg)
          const [selfPlanetFilter, remotePlanetFilter] = await Promise.all([
            aliceSelfPlanet.evaluate(
              (planet) => getComputedStyle(planet).filter
            ),
            aliceRemotePlanet.evaluate(
              (planet) => getComputedStyle(planet).filter
            ),
          ])
          expect(selfPlanetFilter).toBe("none")
          expect(remotePlanetFilter).toBe("none")

          const aliceSelfShell = page
            .getByTestId("room-stage-participants")
            .locator('[data-self="true"] .participant-card-shell--full')
          const aliceRemoteShell = aliceRemoteCard.locator(
            ".participant-card-shell--full"
          )
          const [selfHalo, remoteHalo] = await Promise.all([
            aliceSelfShell.evaluate((shell) =>
              getComputedStyle(shell).getPropertyValue("--planet-glow").trim()
            ),
            aliceRemoteShell.evaluate((shell) =>
              getComputedStyle(shell).getPropertyValue("--planet-glow").trim()
            ),
          ])
          expect(selfHalo).not.toBe(remoteHalo)
        } finally {
          await secondContext.close()
        }
        await expect(roomStagePlanets(page)).toHaveCount(1)
        expect(
          Math.abs(singlePlanetCenterY - twoPeoplePlanetCenterY),
          `one-person and two-person planet centers should share a vertical baseline (single ${singlePlanetCenterY}px, two-person ${twoPeoplePlanetCenterY}px)`
        ).toBeLessThan(40)
      })
    }
    // #438 makes people and Stage the initial phone surface. The Stage stays
    // one mounted element: switching to Room chat must hide it, not recreate
    // participant/media/App state when People is opened again.
    if (isTwoPaneRoom(page)) {
      await expect(page.getByTestId("room-stage")).toBeVisible()
    } else {
      await expect(page.getByTestId("room-mobile-sheet")).toBeVisible()
      await expect(page.getByTestId("room-stage")).toBeVisible()
      await expect(page.getByTestId("room-mobile-overflow")).toHaveAttribute(
        "aria-expanded",
        "true"
      )
      await pinStageIdentity(page, "people-first")
    }
    await expect(page.getByTestId("room-timeline")).toBeVisible()
    await expectNoPageOverflow(page, "joined Room")
  })

  await test.step("phone lobby and chat share a single header row", async () => {
    if (isTwoPaneRoom(page)) return
    await expectPhoneHeader(page)
    const switcher = page.getByTestId("stage-switcher")
    await expect(launcherEntry(page)).toBeVisible()
    await expect(
      switcher.getByRole("button", { name: /Fullscreen|Close/ })
    ).toHaveCount(0)
    const toggle = page.getByTestId("room-mobile-overflow")
    await toggle.click()
    await expectPhoneHeader(page)
    const input = page.getByRole("textbox", { name: "Message the room…" })
    await input.fill("Hello")
    await expectInsideViewport(page, input, "Chat input")
    await expect(input).toHaveValue("Hello")
    await toggle.click()
    expect(await stageIdentityStatus(page)).toBe("people-first")
  })

  await test.step("open the fixture Room App through the real host boundary", async () => {
    // A fresh Room starts with no recent Apps: the strip is the launcher entry
    // alone, and nothing is inline until something is actually opened.
    await expect(launcherEntry(page)).toBeVisible()
    await expect(stageAppButton(page)).toHaveCount(0)
    await openRoomAppFromLauncher(page)
    await expect(roomStage(page)).toHaveAttribute(
      "data-stage-surface",
      "content"
    )
    await expect(roomStage(page).locator(".room-cosmos-sky")).toHaveCount(0)
    // The opened App is now both the current Stage App and an inline shortcut.
    await expect(stageAppButton(page)).toBeVisible()
    await expect(appIframe(page)).toBeVisible()
    await expect(host(page)).toHaveAttribute("data-layout", "stage")
    // The real bootstrap handshake completed inside the real sandbox.
    await expectReady(page)
    await expect(fixtureFrame().getByTestId("fixture-status")).toHaveText(
      "ready"
    )
    if (isTwoPaneRoom(page))
      await expect(host(page).getByText(FIXTURE_ROOM_APP_LABEL)).toBeVisible()
    else
      await expect(stageAppButton(page)).toContainText(FIXTURE_ROOM_APP_LABEL)
  })

  await test.step("the App iframe has sensible geometry and the Room shell survives", async () => {
    const box = await appIframe(page).boundingBox()
    expect(box, "App iframe must have a bounding box").not.toBeNull()
    expect(box!.width).toBeGreaterThanOrEqual(MIN_IFRAME_WIDTH)
    expect(box!.height).toBeGreaterThanOrEqual(MIN_IFRAME_HEIGHT)
    await expectInsideViewport(page, appIframe(page), "App iframe")
    await expectInsideViewport(page, enterControl(page), "fullscreen control")
    // Opening the App must not destroy the Room conversation.
    await expect(page.getByTestId("interaction-tablist")).toBeVisible()
    await expectNoPageOverflow(page, "App visible")

    if (profile === "chromium-desktop") {
      await expect(page.getByTestId("room-report-issue")).toBeVisible()
      const header = await page.locator("header.room-header").boundingBox()
      expect(header!.height).toBeLessThanOrEqual(54)
      expect(box!.y).toBeLessThanOrEqual(206.5)
      expect(box!.height).toBeGreaterThanOrEqual(693)
      const screenshot = testInfo.outputPath("feedback-desktop.png")
      await page.screenshot({ path: screenshot })
      await testInfo.attach("feedback-desktop", {
        path: screenshot,
        contentType: "image/png",
      })
      await testInfo.attach("feedback-desktop-geometry", {
        body: JSON.stringify({ header, iframe: box }),
        contentType: "application/json",
      })
    }

    // Normal Room layout: at md+ the Stage owns only its share of the content.
    await expectNormalStageLayout(page)

    // Pin everything a fullscreen toggle must NOT recreate: the iframe DOM
    // node, the App's bootstrap session token, and some App-local state.
    await pinIframeIdentity(page, "before-fullscreen")
    await fixtureFrame().getByTestId("fixture-tick").click()
    await expect(fixtureFrame().getByTestId("fixture-ticks")).toHaveText("1")
    fixtureSession = await fixtureFrame()
      .getByTestId("fixture-session")
      .textContent()
    expect(fixtureSession).toMatch(/^[a-z0-9]{6,}$/)
  })

  await test.step("compact Stage leaves room for the App and keeps tools reachable", async () => {
    if (isTwoPaneRoom(page)) return
    const box = await appIframe(page).boundingBox()
    expect(box!.y).toBeLessThanOrEqual(100)
    expect(
      await page.evaluate(
        () => document.body.scrollWidth <= document.body.clientWidth
      )
    ).toBe(true)
    const nickname = page.getByTestId("room-nickname-edit")
    await expect(nickname).toHaveText("Ilyyven")
    expect(
      await nickname
        .locator("span")
        .evaluate((el) => el.scrollWidth <= el.clientWidth)
    ).toBe(true)
    await nickname.click()
    await expect(page.getByTestId("room-nickname-input")).toHaveValue("Ilyyven")
    await page.getByTestId("room-nickname-editor").getByText("Cancel").click()
    await expect(page.getByTestId("stage-voice-bar")).toHaveCount(0)
    await expectPhoneHeader(page)
    const more = page.getByTestId("room-mobile-more-tools")
    await more.click()
    const panel = page.getByTestId("room-mobile-more-tools-panel")
    await expect(panel).toContainText("#" + roomSlug)
    const report = panel.getByTestId("room-report-issue")
    await expect(report).toBeVisible()
    await expectInsideViewport(page, report, "Report issue")
    if (profile === "webkit-phone") {
      expect(box!.y).toBeLessThanOrEqual(84)
      const header = await page.locator("header.room-header").boundingBox()
      expect(header!.height).toBeLessThanOrEqual(45)
      const screenshot = testInfo.outputPath("feedback-phone.png")
      await page.screenshot({ path: screenshot })
      await testInfo.attach("feedback-phone", {
        path: screenshot,
        contentType: "image/png",
      })
      await testInfo.attach("feedback-phone-geometry", {
        body: JSON.stringify({
          header: await page.locator("header.room-header").boundingBox(),
          iframe: box,
        }),
        contentType: "application/json",
      })
    }
    // An untrusted programmatic click must not open a draft or change UI.
    await report.dispatchEvent("click")
    await expect(panel).toBeVisible()
    await expect(
      page.getByRole("dialog", { name: "Send feedback" })
    ).toHaveCount(0)
    if (await page.evaluate(() => navigator.webdriver === true)) {
      await report.click()
      await expect(
        page.getByRole("dialog", { name: "Send feedback" })
      ).toHaveCount(0)
      await expect(panel).toBeVisible()
    }
    await expect(
      panel.getByRole("button", { name: "Live Transcript" })
    ).toBeVisible()
    await expect(
      panel.getByRole("button", { name: "Leave Room" })
    ).toBeVisible()
    await expect(
      page.getByRole("button", { name: "Invite Agent" })
    ).toHaveCount(0)
    expect(await appIframe(page).boundingBox()).toEqual(box)
    expect(await iframeIdentityStatus(page)).toBe("before-fullscreen")
    await expectNoPageOverflow(page, "More")
    await page.keyboard.press("Escape")
    await expect(panel).toHaveCount(0)
    await expect(more).toBeFocused()
    const invite = page.getByRole("button", { name: "Invite", exact: true })
    await invite.click()
    await expect(page.getByTestId("room-app-invite-qr-svg")).toBeVisible()
    await expect(
      page.getByRole("button", { name: "Copy Link", exact: true })
    ).toBeVisible()
    expect(await appIframe(page).boundingBox()).toEqual(box)
    expect(await iframeIdentityStatus(page)).toBe("before-fullscreen")
    await expectNoPageOverflow(page, "Invite")
    const backdrop = page.getByTestId("mobile-room-backdrop")
    expect(await backdrop.boundingBox()).toEqual({
      x: 0,
      y: 0,
      ...page.viewportSize()!,
    })
    await page.mouse.click(10, page.viewportSize()!.height - 1)
    await expect(backdrop).toHaveCount(0)
    expect(await appIframe(page).boundingBox()).toEqual(box)
    expect(await iframeIdentityStatus(page)).toBe("before-fullscreen")
    await expect(invite).toHaveAttribute("aria-expanded", "false")
    await launcherEntry(page).click()
    await launcherAppButton(page).click()
    expect(await iframeIdentityStatus(page)).toBe("before-fullscreen")
  })

  await test.step("phone Room chat hides and People restores the same Stage", async () => {
    if (isTwoPaneRoom(page)) return

    await expect(page.getByTestId("room-mobile-sheet")).toBeVisible()

    // This fixture Room has no Agent, so it cannot create a canonical Task.
    // Task selection's identical "hide Stage, give interaction the viewport"
    // contract is covered by roomMobileComposition's real Task projection.
    await page.getByTestId("room-mobile-overflow").click()
    await expect(page.getByTestId("room-mobile-sheet")).toHaveCount(0)
    await expect(page.getByTestId("room-stage")).toBeHidden()
    await expect(page.getByTestId("interaction-content")).toBeVisible()
    await expect(page.getByTestId("room-mobile-overflow")).toHaveAttribute(
      "aria-expanded",
      "false"
    )
    await expect(page.getByTestId("room-mobile-overflow")).toHaveText("← Stage")

    await page.getByTestId("room-mobile-overflow").click()
    await expect(page.getByTestId("room-mobile-sheet")).toBeVisible()
    await expect(page.getByTestId("room-stage")).toBeVisible()
    await expect(page.getByTestId("room-mobile-overflow")).toHaveAttribute(
      "aria-expanded",
      "true"
    )
    await expect(page.getByTestId("room-mobile-overflow")).toHaveText("Chat")
    expect(await stageIdentityStatus(page)).toBe("people-first")
    expect(await iframeIdentityStatus(page)).toBe("before-fullscreen")
    await expect(fixtureFrame().getByTestId("fixture-session")).toHaveText(
      fixtureSession!
    )
    await expect(fixtureFrame().getByTestId("fixture-ticks")).toHaveText("1")
    await expect(appIframe(page)).toBeVisible()
  })

  await test.step("enter App fullscreen and keep the exit control reachable", async () => {
    await enterControl(page).click()
    await expect(host(page)).toHaveAttribute("data-layout", "fullscreen")
    // Structural ownership: the Stage itself, not a fixed descendant, fills
    // the Room content region while the right pane is hidden.
    await expectFullscreenStageOwnsRoomContent(page)
    // Focus mode is visual ownership only: same iframe node, same bootstrap
    // session, same App-local state.
    expect(await iframeIdentityStatus(page)).toBe("before-fullscreen")
    await expect(fixtureFrame().getByTestId("fixture-session")).toHaveText(
      fixtureSession!
    )
    await expect(fixtureFrame().getByTestId("fixture-ticks")).toHaveText("1")
    const exit = exitControl(page)
    await expect(exit).toBeVisible()
    await expect(exit).toBeEnabled()
    await expectInsideViewport(page, exit, "fullscreen exit control")
    await expectReceivesPointer(page, exit, "fullscreen exit control")
    // The focused App surface still owns a real iframe.
    await expect(appIframe(page)).toBeVisible()
    const box = await appIframe(page).boundingBox()
    expect(box!.width).toBeGreaterThanOrEqual(MIN_IFRAME_WIDTH)
    expect(box!.height).toBeGreaterThanOrEqual(MIN_IFRAME_HEIGHT)
    await expectNoPageOverflow(page, "App fullscreen")
  })

  await test.step("App content scrolling never pushes the exit control out of reach", async () => {
    // The fixture has an inner scroller AND a document taller than the frame.
    await fixtureFrame()
      .getByTestId("fixture-scroll")
      .evaluate((element) => {
        element.scrollTop = element.scrollHeight
      })
    await fixtureFrame()
      .getByTestId("fixture-rows")
      .evaluate(() => {
        window.scrollTo(0, document.documentElement.scrollHeight)
      })
    await expectInsideViewport(
      page,
      exitControl(page),
      "fullscreen exit control after App scroll"
    )
    await expectReceivesPointer(
      page,
      exitControl(page),
      "fullscreen exit control after App scroll"
    )
    await expectNoPageOverflow(page, "App scrolled")
  })

  await test.step("exit fullscreen and recover the Room shell", async () => {
    // A real click: it only works if the control is genuinely reachable.
    await exitControl(page).click()
    await expect(host(page)).toHaveAttribute("data-layout", "stage")
    await expect(exitControl(page)).toHaveCount(0)
    await expect(page.getByTestId("room-stage")).toBeVisible()
    await expect(page.getByTestId("room-timeline")).toBeVisible()
    await expect(appIframe(page)).toBeVisible()
    // The exact normal Room layout returns, and the App was never reloaded.
    await expectNormalStageLayout(page)
    expect(await iframeIdentityStatus(page)).toBe("before-fullscreen")
    await expect(fixtureFrame().getByTestId("fixture-session")).toHaveText(
      fixtureSession!
    )
    await expect(fixtureFrame().getByTestId("fixture-ticks")).toHaveText("1")
    await expectNoPageOverflow(page, "after exit fullscreen")
  })

  await test.step("hide the App and keep the Room usable", async () => {
    await closeControl(page).click()
    await expect(appIframe(page)).toBeHidden()
    await expect(page.getByTestId("room-stage")).toBeVisible()
    await expect(page.getByTestId("room-timeline")).toBeVisible()
    await expect(page.getByTestId("room-stage-participants")).toBeVisible()
    await expect(roomStage(page)).toHaveAttribute(
      "data-stage-surface",
      "people"
    )
    await expect(roomStage(page).locator(".room-cosmos-sky")).toHaveCount(1)
    await expectNoPageOverflow(page, "App hidden")
  })

  await test.step("reopen the App without a stale fullscreen state", async () => {
    // It stayed current/recent, so the one-action inline shortcut is enough.
    await expect(stageAppButton(page)).toBeVisible()
    await stageAppButton(page).click()
    await expect(appIframe(page)).toBeVisible()
    await expect(host(page)).toHaveAttribute("data-layout", "stage")
    await expectReady(page)
    await expect(fixtureFrame().getByTestId("fixture-status")).toHaveText(
      "ready"
    )
    await expectInsideViewport(
      page,
      enterControl(page),
      "fullscreen control after reopen"
    )
    await expectNoPageOverflow(page, "App reopened")
  })

  await test.step("the launcher is a searchable, bounded catalog surface", async () => {
    // Start from the Room: the launcher must be reachable without an App open.
    await closeControl(page).click()
    await expect(appIframe(page)).toBeHidden()
    await launcherEntry(page).click()
    await expect(launcher(page)).toBeVisible()

    // The whole supplied catalog stays reachable — not just the Apps this Room
    // happened to open — with the canonical catalog labels.
    await expect(launcherAppButton(page)).toBeVisible()
    const rows = launcher(page).getByRole("menuitem")
    await expect(rows).toHaveCount(FIXTURE_ROOM_APP_EXTRA_IDS.length + 1)
    const listedApps = await rows.evaluateAll((items) =>
      items.map((item) => [item.getAttribute("data-testid"), item.textContent])
    )
    for (const [index, id] of FIXTURE_ROOM_APP_EXTRA_IDS.entries()) {
      expect(listedApps).toContainEqual([
        `launcher-app-${id}`,
        expect.stringContaining(FIXTURE_ROOM_APP_EXTRA_LABELS[index]),
      ])
    }

    // The search box really filters the catalog, and says so when nothing
    // matches instead of rendering an empty box.
    const search = page.getByTestId("room-app-launcher-search")
    await search.fill("no such Room App")
    await expect(page.getByTestId("room-app-search-empty")).toBeVisible()
    await expect(launcherAppButton(page)).toHaveCount(0)
    await page.getByRole("button", { name: "Clear search" }).click()
    await expect(search).toHaveValue("")
    await expect(launcherAppButton(page)).toBeVisible()

    // The 390px profile must not be able to push the launcher off-screen.
    await expectInsideViewport(page, launcher(page), "Room App launcher")
    await expectNoPageOverflow(page, "launcher open")

    // Keyboard path: type to filter, then open with Enter alone.
    await search.fill("fixture")
    await search.press("Enter")
    await expect(launcher(page)).toHaveCount(0)
    await expect(appIframe(page)).toBeVisible()
    await expect(host(page)).toHaveAttribute("data-layout", "stage")
    await expectNoPageOverflow(page, "opened by keyboard")
  })

  await test.step("the fixture App stays interactive inside the sandbox", async () => {
    const fixture = fixtureFrame()
    await expect(fixture.getByTestId("fixture-participants")).toHaveText("1")

    if (isTwoPaneRoom(page)) {
      const splitter = page.getByTestId("room-splitter")
      const splitterBox = await splitter.boundingBox()
      const iframeBox = await appIframe(page).boundingBox()
      expect(splitterBox).not.toBeNull()
      expect(iframeBox).not.toBeNull()

      const before = await roomStage(page).evaluate(
        (element) => element.style.width
      )
      const start = {
        x: splitterBox!.x + splitterBox!.width / 2,
        y: splitterBox!.y + splitterBox!.height / 2,
      }
      const overApp = {
        x: iframeBox!.x + iframeBox!.width / 2,
        y: iframeBox!.y + iframeBox!.height / 2,
      }

      await page.mouse.move(start.x, start.y)
      await page.mouse.down()
      await page.mouse.move(overApp.x, overApp.y)
      await expect
        .poll(() => roomStage(page).evaluate((element) => element.style.width))
        .not.toBe(before)
      const afterDrag = await roomStage(page).evaluate(
        (element) => element.style.width
      )

      // Release over the iframe, then move again to prove the drag has ended.
      await page.mouse.up()
      await page.mouse.move(start.x, start.y)
      expect(
        await roomStage(page).evaluate((element) => element.style.width)
      ).toBe(afterDrag)
    }

    // "fixture-ticks" was already incremented to 1 before fullscreen, and every
    // click/outbound message adds one: the App-local state carried through the
    // whole focus-mode round trip.
    await fixture.getByTestId("fixture-tick").click()
    await expect(fixture.getByTestId("fixture-ticks")).toHaveText("2")
    // One deterministic outbound host message through the real MessagePort.
    await fixture.getByTestId("fixture-ping").click()
    await expect(fixture.getByTestId("fixture-ticks")).toHaveText("3")
    await expect(fixture.getByTestId("fixture-session")).toHaveText(
      fixtureSession!
    )
    await expect(appIframe(page)).toBeVisible()
  })

  await test.step("the whole non-voice session never requested a microphone", async () => {
    // join -> open App -> fullscreen -> exit -> hide -> reopen -> interact,
    // all without a single microphone request or permission prompt.
    expect(
      await microphoneRequestCount(page),
      "the non-voice Room App session must not request microphone access"
    ).toBe(0)
    expect(pageErrors, "unexpected page errors").toEqual([])
    expect(consoleErrors, "unexpected console errors").toEqual([])
  })
})

test("100-App launcher search preserves the active Stage geometry and iframe", async ({
  page,
}, testInfo) => {
  const profile = testInfo.project.name
  test.skip(profile !== "chromium-desktop" && profile !== "webkit-phone")
  await installFixtureRoomApp(page)
  await installExternalRuntimeStubs(page)
  await installMediaShim(page)
  await page.goto(
    `/room?id=launcher-geometry-${profile}-${Date.now().toString(
      36
    )}&app=${FIXTURE_ROOM_APP_ID}`
  )
  await expectReady(page)
  // App readiness can precede Room connection. Exclude the temporary
  // verification/connecting bar from the connected Stage baseline.
  await expect(page.getByTestId("room-optimistic-app-bar")).toHaveClass(
    "contents"
  )
  await expectAppFillsStage(page, "before opening the launcher")
  await pinIframeIdentity(page, "before-launcher")
  const iframe = await appIframe(page).boundingBox()
  const header = await page.locator("header.room-header").boundingBox()
  expect(iframe).not.toBeNull()
  expect(header).not.toBeNull()
  await testInfo.attach("launcher-stage-geometry", {
    body: JSON.stringify({ iframe, header }),
    contentType: "application/json",
  })
  console.log("LAUNCHER_GEOMETRY", profile, JSON.stringify({ iframe, header }))
  const expectOriginalStage = async () => {
    expect(await appIframe(page).boundingBox()).toEqual(iframe)
    expect(await page.locator("header.room-header").boundingBox()).toEqual(
      header
    )
    expect(await iframeIdentityStatus(page)).toBe("before-launcher")
    await expectNoPageOverflow(page, "100-App launcher filtering")
  }
  const last = "app-100"
  const openLauncher = async () => {
    await launcherEntry(page).click()
    await expect(launcher(page)).toBeVisible()
    await expect(launcher(page).getByRole("menuitem")).toHaveCount(100)
    await expectOriginalStage()
  }
  await openLauncher()
  const search = page.getByTestId("room-app-launcher-search")
  const target = page.getByTestId(`launcher-app-${last}`)
  await search.fill("FIXTURE APP 100")
  await expect(launcher(page).getByRole("menuitem")).toHaveCount(1)
  await expect(target).toContainText("Fixture App 100")
  await expectOriginalStage()
  await search.fill("APP-100")
  await expect(launcher(page).getByRole("menuitem")).toHaveCount(1)
  await expect(target).toBeVisible()
  await expectOriginalStage()
  await search.fill("no such Room App")
  await expect(
    page.getByText("No matching apps", { exact: true })
  ).toBeVisible()
  await expectOriginalStage()
  await page.getByRole("button", { name: "Clear search" }).click()
  await expect(search).toHaveValue("")
  await expect(launcher(page).getByRole("menuitem")).toHaveCount(100)
  await expectOriginalStage()
  await search.fill("app-100")
  await search.press("Escape")
  await expect(search).toHaveValue("")
  await expect(launcher(page)).toBeVisible()
  await expectOriginalStage()
  await search.press("Escape")
  await expect(launcher(page)).toHaveCount(0)
  await expectOriginalStage()

  // The final catalog row is not merely rendered: it can be mounted through
  // the authority's real lookup and sandbox handshake on both viewports.
  await openLauncher()
  await search.fill(last)
  await expect(target).toContainText("Fixture App 100")
  await expectOriginalStage()
  await target.click()
  const selected = page.getByTestId(`room-app-slot-${last}`)
  await expectReady(page, selected)
  await expect(launcher(page)).toHaveCount(0)
  await expectInsideViewport(
    page,
    selected.getByTestId("room-app-iframe"),
    last
  )
  await expectNoPageOverflow(page, "last catalog App mounted")
})

test("direct entry and launcher switches report the visible curated App", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop")
  await installFixtureRoomApp(page)
  await installExternalRuntimeStubs(page)
  await installMediaShim(page)
  const events: Array<{ name: string; data: Record<string, unknown> }> = []
  await page.exposeFunction(
    "recordAppEvent",
    (name: string, data: Record<string, unknown>) => {
      if (name.startsWith("RoomApp")) events.push({ name, data })
    }
  )
  await page.addInitScript(() => {
    Object.assign(window, {
      umami: { track: Reflect.get(window, "recordAppEvent") },
    })
  })
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport)
    events.length = 0
    const slug = `app-entry-${viewport.width}-${Date.now().toString(36)}`
    await page.goto(`/room?id=${slug}&app=${FIXTURE_ROOM_APP_ID}`)
    await expectReady(page)
    await expectAppFillsStage(page, "direct entry")
    await expect
      .poll(() => events)
      .toContainEqual({
        name: "RoomAppMounted",
        data: expect.objectContaining({
          app: FIXTURE_ROOM_APP_ID,
          surface: "url_boot",
        }),
      })
    await page
      .frameLocator('[data-testid="room-app-iframe"]')
      .getByTestId("fixture-ping")
      .click()
    await expect
      .poll(() => events)
      .toContainEqual({
        name: "RoomAppEngaged",
        data: expect.objectContaining({
          app: FIXTURE_ROOM_APP_ID,
          milestone: "engaged",
        }),
      })
    const next = FIXTURE_ROOM_APP_EXTRA_IDS[0]
    await launcherEntry(page).click()
    await page.getByTestId(`launcher-app-${next}`).click()
    const slot = page.getByTestId(`room-app-slot-${next}`)
    await expectReady(page, slot)
    await expectInsideViewport(
      page,
      slot.getByTestId("room-app-iframe"),
      "selected app"
    )
    await expect
      .poll(() => events)
      .toContainEqual({
        name: "RoomAppSwitched",
        data: expect.objectContaining({
          fromApp: FIXTURE_ROOM_APP_ID,
          toApp: next,
        }),
      })
    await expect
      .poll(() => events)
      .toContainEqual({
        name: "RoomAppMounted",
        data: expect.objectContaining({ app: next, surface: "launcher" }),
      })
  }
})
