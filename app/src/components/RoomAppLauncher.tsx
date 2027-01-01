import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react"

import type { RoomAppDefinition } from "../common/roomApp"

/**
 * #98: the lightweight in-Room App launcher.
 *
 * Progressive disclosure for a growing Lab-owned catalog: the Stage strip keeps
 * the Room plus a tiny recent/current set, and every promoted runtime stays one
 * action away here. This is a launcher, not a store — search, this Room's
 * recent Apps, and the canonical catalog labels only. It introduces no catalog
 * of its own, no ranking, no categories, no favorites and no accounts.
 */

/** The existing public App discovery page. Reached only by explicit click. */
export const ROOM_APP_DISCOVERY_URL = "https://www.free4.chat/apps"

export type RoomAppLauncherMethod = "search" | "recent" | "category"

interface RoomAppLauncherProps {
  /** The current canonical catalog (Lab-owned; Core renders labels verbatim). */
  apps: readonly RoomAppDefinition[]
  /** Recently opened Apps in this Room, most recent first. */
  recentAppIds: readonly string[]
  /** The App currently on the Stage, if any. */
  activeAppId: string | null
  /** Opens the App: same host lifecycle as the inline strip. */
  onSelect: (appId: string, launcherMethod?: RoomAppLauncherMethod) => void
  onClose: () => void
  /** True at/above Core's `md` Stage/Chat split breakpoint. */
  isDesktop: boolean
  /**
   * The `Apps…` control this surface anchors to and returns focus to. The
   * control belongs to the Stage strip, so it is tracked as an element (which
   * may still be null on the first render) rather than assumed to exist.
   */
  anchorRef: RefObject<HTMLDivElement | null>
}

const SEARCH_THRESHOLD = 12
const VIEWPORT_MARGIN = 8
const DESKTOP_MIN_LAUNCHER_WIDTH = 320
const DESKTOP_MAX_LAUNCHER_WIDTH = 384
const DESKTOP_MAX_LAUNCHER_HEIGHT = 420

type RoomAppCategoryId = "party" | "decisions" | "boards" | "timers" | "more"

interface RoomAppLauncherMeta {
  category: Exclude<RoomAppCategoryId, "more">
  aliases: readonly string[]
}

const ROOM_APP_CATEGORIES: readonly {
  id: Exclude<RoomAppCategoryId, "more">
  label: string
}[] = [
  { id: "party", label: "Party & Games" },
  { id: "decisions", label: "Polls & Decisions" },
  { id: "boards", label: "Boards & Collaboration" },
  { id: "timers", label: "Timers & Dev" },
]

const MORE_APPS_CATEGORY = { id: "more" as const, label: "More Apps" }

/**
 * Bounded presentation metadata for the curated catalog: a category for the
 * launcher sections and a small set of plain-language search aliases. Unknown
 * future catalog ids stay launchable and fall into `More Apps`.
 */
const ROOM_APP_LAUNCHER_META: Readonly<Record<string, RoomAppLauncherMeta>> = {
  undercover: {
    category: "party",
    aliases: [
      "imposter",
      "impostor",
      "spy",
      "werewolf",
      "mafia",
      "social deduction",
      "secret word",
    ],
  },
  "draw-and-guess": {
    category: "party",
    aliases: [
      "pictionary",
      "skribbl",
      "skribbl.io",
      "drawing",
      "draw",
      "guess",
    ],
  },
  charades: {
    category: "party",
    aliases: ["heads up", "headsup", "act", "acting", "mime"],
  },
  wavelength: {
    category: "party",
    aliases: ["spectrum", "dial", "psychic", "telepathy", "wavelength"],
  },
  bingo: { category: "party", aliases: ["lotto", "cards", "numbers"] },
  "wiki-race": {
    category: "party",
    aliases: ["wikipedia", "race", "trivia", "link hopping"],
  },
  chess: {
    category: "party",
    aliases: ["chessboard", "checkmate", "board game"],
  },
  "random-wheel": {
    category: "party",
    aliases: ["spinner", "name picker", "wheel", "random pick", "picker"],
  },
  "random-teams": {
    category: "party",
    aliases: ["teams", "group maker", "shuffle", "split teams"],
  },
  bracket: {
    category: "party",
    aliases: ["tournament", "elimination", "bracket maker"],
  },
  icebreakers: {
    category: "party",
    aliases: ["conversation", "prompts", "warmup", "questions"],
  },
  squaretato: { category: "party", aliases: ["square", "potato", "game"] },
  "arena-shooter": {
    category: "party",
    aliases: ["shooter", "arena", "battle", "game"],
  },
  buzzer: {
    category: "party",
    aliases: ["quiz", "trivia", "classroom", "first to buzz"],
  },
  "typing-race": {
    category: "party",
    aliases: ["typing", "speed", "keyboard", "race"],
  },
  "tier-list": {
    category: "decisions",
    aliases: ["ranking", "tier", "tierlist", "rank"],
  },
  "planning-poker": {
    category: "decisions",
    aliases: ["poker", "estimation", "story points", "agile", "scrum"],
  },
  availability: {
    category: "decisions",
    aliases: ["when2meet", "schedule", "scheduler", "meeting time", "calendar"],
  },
  expense: {
    category: "decisions",
    aliases: ["split bill", "settle", "expense splitter", "bill", "money"],
  },
  "live-qa": {
    category: "decisions",
    aliases: ["q&a", "questions", "audience", "qa"],
  },
  "live-poll": {
    category: "decisions",
    aliases: ["poll", "vote", "voting", "survey"],
  },
  "live-word-cloud": {
    category: "decisions",
    aliases: ["word cloud", "words", "audience", "brainstorm"],
  },
  "trip-planner": {
    category: "decisions",
    aliases: ["trip", "travel", "itinerary", "vacation", "group trip planner"],
  },
  whiteboard: {
    category: "boards",
    aliases: ["canvas", "draw", "sketch", "board", "ai whiteboard"],
  },
  "shared-pad": {
    category: "boards",
    aliases: ["notepad", "notes", "text", "pad", "collab"],
  },
  "shared-mermaid": {
    category: "boards",
    aliases: ["mermaid", "diagram", "flowchart", "sequence", "mermaid editor"],
  },
  "temporary-kanban": {
    category: "boards",
    aliases: ["kanban", "tasks", "board", "todo", "kanban board"],
  },
  retro: {
    category: "boards",
    aliases: ["retrospective", "retro board", "reflection", "sprint"],
  },
  "beat-machine": {
    category: "boards",
    aliases: ["beat", "music", "sequencer", "drums", "beat maker"],
  },
  pomodoro: {
    category: "timers",
    aliases: ["timer", "focus", "pomodoro timer", "study"],
  },
  "meeting-timer": {
    category: "timers",
    aliases: ["timer", "meeting", "countdown", "agenda"],
  },
  "code-workspace": {
    category: "timers",
    aliases: ["code", "editor", "scratchpad", "pair programming", "snippet"],
  },
  "dice-roller": {
    category: "party",
    aliases: ["dice", "d20", "dnd", "roll", "rpg", "d6"],
  },
  "online-clipboard": {
    category: "boards",
    aliases: ["clipboard", "copy", "paste", "qr", "share text", "transfer"],
  },
  "one-time-secret": {
    category: "timers",
    aliases: [
      "secret",
      "password",
      "api key",
      "burn after reading",
      "share secret",
    ],
  },
  "initiative-tracker": {
    category: "party",
    aliases: ["dnd", "ttrpg", "rpg", "combat", "turn order", "5e"],
  },
  "diff-checker": {
    category: "timers",
    aliases: ["diff", "compare", "json diff", "text diff", "code diff"],
  },
  "word-chain": {
    category: "party",
    aliases: ["last letter", "word game", "shiritori", "vocabulary"],
  },
  fishbowl: {
    category: "party",
    aliases: ["salad bowl", "taboo", "charades", "password", "party game"],
  },
  trivia: {
    category: "party",
    aliases: ["quiz", "questions", "pub quiz", "trivia night"],
  },
  "synth-piano": {
    category: "boards",
    aliases: ["piano", "synth", "synthesizer", "keyboard", "music", "midi"],
  },
  "chess-clock": {
    category: "timers",
    aliases: ["clock", "timer", "chess timer", "board game timer", "fischer"],
  },
  minesweeper: {
    category: "party",
    aliases: ["mines", "puzzle", "co-op", "sweep"],
  },
  reversi: {
    category: "party",
    aliases: ["othello", "board game", "strategy", "discs"],
  },
  "twenty-questions": {
    category: "party",
    aliases: ["20 questions", "guessing game", "yes or no", "mystery"],
  },
  hangman: {
    category: "party",
    aliases: ["word guess", "spelling", "custom hangman", "letters"],
  },
  "cps-race": {
    category: "party",
    aliases: ["cps", "click test", "click speed", "mouse click", "cps test"],
  },
  "vocal-range": {
    category: "timers",
    aliases: ["vocal", "pitch", "singing", "voice test", "tuner"],
  },
  "stereo-audio-check": {
    category: "timers",
    aliases: [
      "stereo",
      "left right",
      "speaker test",
      "headphones",
      "audio test",
      "mic check",
    ],
  },
  "screen-pixel-check": {
    category: "timers",
    aliases: [
      "dead pixel",
      "screen test",
      "monitor test",
      "display",
      "stuck pixel",
    ],
  },
  "live-soundboard": {
    category: "party",
    aliases: ["soundboard", "sfx", "sound effects", "rimshot", "dj", "buzzer"],
  },
  "morse-telegraph": {
    category: "timers",
    aliases: ["morse", "morse code", "telegraph", "cw", "sos", "audio"],
  },
  "aspect-ratio-stage": {
    category: "timers",
    aliases: [
      "aspect ratio",
      "resolution",
      "16:9",
      "css",
      "dimensions",
      "viewport",
    ],
  },
  "p2p-csv-table": {
    category: "boards",
    aliases: ["csv", "tsv", "spreadsheet", "table", "data", "viewer"],
  },
  "football-squares": {
    category: "party",
    aliases: ["super bowl", "squares", "grid", "nfl", "pool"],
  },
  "alignment-chart": {
    category: "decisions",
    aliases: ["alignment", "3x3", "2x2", "chaotic good", "meme", "matrix"],
  },
  "dnd-point-buy": {
    category: "party",
    aliases: ["dnd", "5e", "point buy", "ability scores", "character", "rpg"],
  },
  "encounter-builder-5e": {
    category: "party",
    aliases: ["dnd", "5e", "encounter", "cr", "monsters", "rpg"],
  },
  "farkle-dice": {
    category: "party",
    aliases: ["farkle", "dice game", "zilch", "10000", "hot dice"],
  },
}

function launcherMetaFor(appId: string): RoomAppLauncherMeta | undefined {
  return Object.hasOwn(ROOM_APP_LAUNCHER_META, appId)
    ? ROOM_APP_LAUNCHER_META[appId]
    : undefined
}

function categoryForApp(appId: string): RoomAppCategoryId {
  return launcherMetaFor(appId)?.category ?? "more"
}

function matchesQuery(app: RoomAppDefinition, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) return true
  if (
    app.label.toLowerCase().includes(needle) ||
    app.id.toLowerCase().includes(needle)
  )
    return true
  const aliases = launcherMetaFor(app.id)?.aliases ?? []
  return aliases.some((alias) => alias.toLowerCase().includes(needle))
}

function groupAppsByCategory(apps: readonly RoomAppDefinition[]): Array<{
  id: RoomAppCategoryId
  label: string
  apps: RoomAppDefinition[]
}> {
  const buckets = new Map<RoomAppCategoryId, RoomAppDefinition[]>()
  for (const app of apps) {
    const category = categoryForApp(app.id)
    const bucket = buckets.get(category)
    if (bucket) bucket.push(app)
    else buckets.set(category, [app])
  }
  const groups: Array<{
    id: RoomAppCategoryId
    label: string
    apps: RoomAppDefinition[]
  }> = []
  for (const category of ROOM_APP_CATEGORIES) {
    const categoryApps = buckets.get(category.id)
    if (categoryApps && categoryApps.length > 0) {
      groups.push({
        id: category.id,
        label: category.label,
        apps: categoryApps,
      })
    }
  }
  const moreApps = buckets.get("more")
  if (moreApps && moreApps.length > 0) {
    groups.push({
      id: MORE_APPS_CATEGORY.id,
      label: MORE_APPS_CATEGORY.label,
      apps: moreApps,
    })
  }
  return groups
}

/**
 * Ordering is presentation only: the current/recent Apps of THIS Room first,
 * then the rest of the catalog in its canonical order. No scoring, no ranking.
 */
function orderLauncherApps(
  apps: readonly RoomAppDefinition[],
  recentAppIds: readonly string[]
): RoomAppDefinition[] {
  const byId = new Map(apps.map((app) => [app.id, app]))
  const recent: RoomAppDefinition[] = []
  const placed = new Set<string>()
  for (const id of recentAppIds) {
    const app = byId.get(id)
    if (!app || placed.has(id)) continue
    placed.add(id)
    recent.push(app)
  }
  return [...recent, ...apps.filter((app) => !placed.has(app.id))]
}

function useLauncherGeometry(
  isDesktop: boolean,
  anchor: HTMLElement | null | undefined,
  launcher: HTMLElement | null
): { left: number; top: number; width: number; maxHeight: number } {
  const [geometry, setGeometry] = useState(() => ({
    left: VIEWPORT_MARGIN,
    top: VIEWPORT_MARGIN,
    width: DESKTOP_MIN_LAUNCHER_WIDTH,
    maxHeight: DESKTOP_MAX_LAUNCHER_HEIGHT,
  }))

  useLayoutEffect(() => {
    const measure = () => {
      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      const available = {
        left: VIEWPORT_MARGIN,
        right: viewportWidth - VIEWPORT_MARGIN,
      }
      if (!isDesktop) {
        // Phone: one centered, viewport-fitted surface instead of the desktop
        // anchored popover. The full catalog lives here, so the narrow Room
        // chrome never has to scroll sideways through 18+ Apps.
        const width = Math.min(viewportWidth - VIEWPORT_MARGIN * 2, 480)
        const anchorRect = anchor?.getBoundingClientRect()
        const top = Math.max(
          VIEWPORT_MARGIN,
          Math.min(
            anchorRect ? anchorRect.bottom + 4 : viewportHeight * 0.12,
            viewportHeight - VIEWPORT_MARGIN - 160
          )
        )
        setGeometry({
          left: Math.max(VIEWPORT_MARGIN, (viewportWidth - width) / 2),
          top,
          width,
          maxHeight: viewportHeight - top - VIEWPORT_MARGIN,
        })
        return
      }
      const anchorRect = anchor?.getBoundingClientRect()
      const launcherRect = launcher?.getBoundingClientRect()
      const preferredWidth =
        launcherRect?.width && launcherRect.width > 0
          ? launcherRect.width
          : DESKTOP_MAX_LAUNCHER_WIDTH
      const width = Math.min(
        Math.max(preferredWidth, DESKTOP_MIN_LAUNCHER_WIDTH),
        DESKTOP_MAX_LAUNCHER_WIDTH,
        available.right - available.left
      )
      const anchorRight = anchorRect
        ? anchorRect.right
        : available.right - VIEWPORT_MARGIN
      const left = Math.max(
        available.left,
        Math.min(anchorRight - width, available.right - width)
      )
      const top = anchorRect ? anchorRect.bottom + 4 : VIEWPORT_MARGIN + 32
      setGeometry({
        left,
        top,
        width,
        maxHeight: Math.min(
          DESKTOP_MAX_LAUNCHER_HEIGHT,
          Math.max(160, viewportHeight - top - VIEWPORT_MARGIN)
        ),
      })
    }
    measure()
    window.addEventListener("resize", measure)
    window.addEventListener("scroll", measure, true)
    return () => {
      window.removeEventListener("resize", measure)
      window.removeEventListener("scroll", measure, true)
    }
  }, [anchor, isDesktop, launcher])

  return geometry
}

export default function RoomAppLauncher({
  apps,
  recentAppIds,
  activeAppId,
  onSelect,
  onClose,
  isDesktop,
  anchorRef,
}: RoomAppLauncherProps) {
  const launcherRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const [query, setQuery] = useState("")
  const [activeIndex, setActiveIndex] = useState(0)
  const showSearch = apps.length > SEARCH_THRESHOLD
  const effectiveQuery = showSearch ? query : ""
  const hasSearchQuery = effectiveQuery.trim().length > 0

  const recentSet = useMemo(() => new Set(recentAppIds), [recentAppIds])
  const available = useMemo(
    () => orderLauncherApps(apps, recentAppIds),
    [apps, recentAppIds]
  )
  const results = useMemo(
    () => available.filter((app) => matchesQuery(app, effectiveQuery)),
    [available, effectiveQuery]
  )
  const recentResults = useMemo(
    () => results.filter((app) => recentSet.has(app.id)),
    [results, recentSet]
  )
  const allResults = useMemo(
    () => results.filter((app) => !recentSet.has(app.id)),
    [results, recentSet]
  )
  const categoryGroups = useMemo(
    () => groupAppsByCategory(allResults),
    [allResults]
  )
  // Keyboard navigation follows the rendered order, including while filtering.
  const displayResults = useMemo(
    () => [...recentResults, ...categoryGroups.flatMap((group) => group.apps)],
    [categoryGroups, recentResults]
  )
  const activeOptionIndex =
    displayResults.length > 0
      ? Math.min(activeIndex, displayResults.length - 1)
      : -1
  const activeOptionId =
    activeOptionIndex >= 0
      ? `room-app-option-${displayResults[activeOptionIndex].id}`
      : undefined

  const anchorElement = anchorRef.current
  const geometry = useLauncherGeometry(
    isDesktop,
    anchorElement,
    launcherRef.current
  )

  useEffect(() => {
    const initialFocus = searchRef.current ?? closeRef.current
    initialFocus?.focus()
    // Keyboard users must land back on the control that opened the launcher
    // instead of on a detached node after it closes. The element is captured
    // once at mount: re-focusing on every anchor change would steal focus from
    // the search box.
    const returnFocusTo = anchorRef.current
    return () => returnFocusTo?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node
      // The `Apps…` control owns its own toggle, so a click there must not be
      // handled a second time as an outside click.
      if (anchorElement?.contains(target)) return
      if (launcherRef.current?.contains(target)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      // A focused picker owns Escape; do not also dismiss the Stage underneath.
      if (launcherRef.current?.contains(event.target as Node)) {
        event.preventDefault()
        event.stopPropagation()
      }
      onClose()
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [anchorElement, onClose])

  useEffect(() => {
    if (activeIndex > displayResults.length - 1) setActiveIndex(0)
  }, [activeIndex, displayResults.length])

  const clearSearch = () => {
    setQuery("")
    setActiveIndex(0)
    searchRef.current?.focus()
  }

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      if (query.length > 0) clearSearch()
      else onClose()
      return
    }
    if (displayResults.length === 0) return
    const last = displayResults.length - 1
    if (event.key === "ArrowDown") {
      event.preventDefault()
      setActiveIndex((current) => Math.min(current + 1, last))
      return
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      setActiveIndex((current) => Math.max(current - 1, 0))
      return
    }
    if (event.key === "Home") {
      event.preventDefault()
      setActiveIndex(0)
      return
    }
    if (event.key === "End") {
      event.preventDefault()
      setActiveIndex(last)
      return
    }
    if (event.key === "Enter") {
      event.preventDefault()
      const selected = displayResults[Math.min(activeIndex, last)]
      onSelect(
        selected.id,
        hasSearchQuery
          ? "search"
          : recentSet.has(selected.id)
          ? "recent"
          : "category"
      )
    }
  }

  const renderOption = (
    app: RoomAppDefinition,
    section: "recent" | "category"
  ) => {
    const isActive = app.id === activeAppId
    const isHighlighted = displayResults[activeOptionIndex]?.id === app.id
    return (
      <li key={app.id} role="presentation">
        <button
          type="button"
          id={`room-app-option-${app.id}`}
          role="menuitem"
          // `aria-selected` is reserved for a *selection* concept, which this
          // launcher deliberately does not have; the current Stage App is a
          // location, so it is exposed as `aria-current`.
          aria-current={isActive ? "true" : undefined}
          // Without a search field, rows remain directly keyboard reachable.
          tabIndex={showSearch ? -1 : 0}
          data-testid={`launcher-app-${app.id}`}
          data-active-app={isActive ? "true" : undefined}
          onMouseEnter={() => setActiveIndex(displayResults.indexOf(app))}
          onClick={() => onSelect(app.id, hasSearchQuery ? "search" : section)}
          className={`flex w-full items-start gap-2 rounded px-2 py-1.5 text-left text-xs ${
            isHighlighted ? "bg-gray-700/60" : ""
          } ${isActive ? "text-white" : "text-gray-200"} hover:bg-gray-700`}
        >
          <span className="min-w-0 flex-1 break-words">{app.label}</span>
          {isActive && (
            <span className="flex-none text-[10px] uppercase tracking-wide text-blue-300">
              Current
            </span>
          )}
        </button>
      </li>
    )
  }

  return (
    <>
      <div
        className="fixed inset-0 z-30 bg-black/40"
        data-testid="room-app-launcher-backdrop"
        aria-hidden="true"
        onMouseDown={onClose}
      />
      <div
        ref={launcherRef}
        role="dialog"
        aria-modal="false"
        aria-label="Apps"
        data-testid="room-app-launcher"
        style={{
          left: `${geometry.left}px`,
          top: `${geometry.top}px`,
          width: `${geometry.width}px`,
          maxHeight: `${geometry.maxHeight}px`,
          paddingBottom: isDesktop ? undefined : "env(safe-area-inset-bottom)",
        }}
        className="fixed z-40 flex flex-col overflow-hidden rounded-lg border border-gray-700 bg-gray-800 p-2 text-xs text-gray-200 shadow-2xl"
      >
        <div className="flex flex-none items-center justify-between gap-2 px-1">
          <p className="font-medium text-gray-100">Apps</p>
          <button
            type="button"
            ref={closeRef}
            data-testid="room-app-launcher-close"
            onClick={onClose}
            className="rounded px-2 py-1 text-gray-400 hover:bg-gray-700 hover:text-white"
          >
            Close
          </button>
        </div>
        {showSearch && (
          <>
            <label htmlFor="room-app-search" className="sr-only">
              Search Apps
            </label>
            <input
              id="room-app-search"
              ref={searchRef}
              type="search"
              role="combobox"
              aria-expanded="true"
              aria-controls="room-app-search-results"
              aria-autocomplete="list"
              aria-activedescendant={activeOptionId}
              autoComplete="off"
              spellCheck={false}
              value={query}
              placeholder="Search apps…"
              data-testid="room-app-launcher-search"
              onChange={(event) => {
                setQuery(event.target.value)
                setActiveIndex(0)
              }}
              onKeyDown={handleSearchKeyDown}
              className="mt-2 w-full flex-none rounded border-gray-600 bg-gray-900 px-2 py-1.5 text-xs text-gray-100 placeholder-gray-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </>
        )}
        <div
          id="room-app-search-results"
          role="menu"
          aria-label="Apps"
          data-testid="room-app-search-results"
          className="scrollbar-thin mt-2 min-h-0 flex-1 overflow-y-auto"
        >
          {displayResults.length === 0 ? (
            <div className="px-1 py-2 text-gray-400">
              <p role="status" data-testid="room-app-search-empty">
                {effectiveQuery.trim()
                  ? "No matching apps"
                  : "No apps available"}
              </p>
              {effectiveQuery && (
                <button
                  type="button"
                  onClick={clearSearch}
                  className="mt-1 rounded px-2 py-1 text-blue-300 hover:bg-gray-700"
                >
                  Clear search
                </button>
              )}
            </div>
          ) : (
            <>
              {recentResults.length > 0 && (
                <div data-testid="room-app-launcher-recent">
                  <p className="px-1 pb-1 pt-0.5 text-[10px] uppercase tracking-wide text-gray-500">
                    Recent in this Room
                  </p>
                  <ul>
                    {recentResults.map((app) => renderOption(app, "recent"))}
                  </ul>
                </div>
              )}
              {categoryGroups.length > 0 && (
                <div data-testid="room-app-launcher-all">
                  {categoryGroups.map((group) => (
                    <div
                      key={group.id}
                      data-testid={`room-app-launcher-category-${group.id}`}
                    >
                      <p className="px-1 pb-1 pt-2 text-[10px] uppercase tracking-wide text-gray-500">
                        {group.label}
                      </p>
                      <ul>
                        {group.apps.map((app) => renderOption(app, "category"))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
        <div className="mt-2 flex-none border-t border-gray-700 px-1 pt-1.5">
          <a
            href={ROOM_APP_DISCOVERY_URL}
            target="_blank"
            rel="noreferrer"
            className="text-[11px] text-gray-400 underline hover:text-gray-200"
          >
            Explore all apps →
          </a>
        </div>
      </div>
    </>
  )
}
