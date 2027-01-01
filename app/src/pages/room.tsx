import React, { useRef, useState, useEffect } from "react"

import type { GetServerSideProps } from "next"
import dynamic from "next/dynamic"
import Head from "next/head"
import { useRouter } from "next/router"

import { generateParticipantName } from "../common/cosmicNames"
import { isValidRoomAppId } from "../common/roomApp"
import { readRoomAppAcquisition } from "../common/roomAppAcquisition"
import { saveRoomToLocalStorage, umamiEvent, hashRoom } from "../common/utils"

const RoomContent = dynamic(() => import("../components/RoomContent"), {
  ssr: false,
})

const SITE_ORIGIN = "https://www.free4.chat"
const DEFAULT_SOCIAL_IMAGE = `${SITE_ORIGIN}/og-card.png`
const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

interface RoomAppSocialMeta {
  label: string
  ogSlug: string
}

/**
 * Zero-network social metadata for the curated Room App catalog. Invite links
 * are rendered server-side without consulting the Lab catalog or a Durable
 * Object: an exact, bounded dictionary lookup is enough to give each shared
 * activity its own rich preview card.
 */
export const ROOM_APP_SOCIAL_META: Readonly<Record<string, RoomAppSocialMeta>> =
  Object.freeze({
    undercover: { label: "Undercover & Imposter", ogSlug: "undercover" },
    "draw-and-guess": { label: "Draw & Guess", ogSlug: "draw-and-guess" },
    charades: { label: "Charades", ogSlug: "charades-generator" },
    wavelength: {
      label: "Spectrum Dial (Wavelength)",
      ogSlug: "wavelength-game",
    },
    bingo: { label: "Bingo", ogSlug: "bingo" },
    "wiki-race": { label: "Wiki Race", ogSlug: "wiki-race" },
    chess: { label: "Chess", ogSlug: "chess-with-friends" },
    "random-wheel": { label: "Random Wheel", ogSlug: "random-wheel" },
    "random-teams": { label: "Random Teams", ogSlug: "random-teams" },
    bracket: { label: "Bracket", ogSlug: "bracket" },
    icebreakers: { label: "Icebreakers", ogSlug: "icebreakers" },
    squaretato: { label: "Squaretato", ogSlug: "squaretato" },
    "arena-shooter": { label: "Arena Shooter", ogSlug: "arena-shooter" },
    buzzer: { label: "Quiz Buzzer", ogSlug: "buzzer" },
    "typing-race": { label: "Typing Race", ogSlug: "typing-race" },
    "tier-list": { label: "Tier List", ogSlug: "tier-list" },
    "planning-poker": { label: "Planning Poker", ogSlug: "planning-poker" },
    availability: {
      label: "Availability Scheduler",
      ogSlug: "when2meet-alternative",
    },
    expense: { label: "Expense Splitter", ogSlug: "split-bill-calculator" },
    "live-qa": { label: "Live Q&A", ogSlug: "live-qa" },
    "live-poll": { label: "Live Poll", ogSlug: "live-poll" },
    "live-word-cloud": { label: "Live Word Cloud", ogSlug: "live-word-cloud" },
    "trip-planner": {
      label: "Group Trip Planner",
      ogSlug: "group-trip-planner",
    },
    whiteboard: { label: "Whiteboard", ogSlug: "whiteboard" },
    "shared-pad": { label: "Shared Pad", ogSlug: "shared-pad" },
    "shared-mermaid": {
      label: "Mermaid Diagram Editor",
      ogSlug: "mermaid-editor",
    },
    "temporary-kanban": { label: "Kanban Board", ogSlug: "kanban-board" },
    retro: { label: "Retrospective", ogSlug: "retro" },
    "beat-machine": {
      label: "Collaborative Beat Maker",
      ogSlug: "collaborative-beat-maker",
    },
    pomodoro: { label: "Pomodoro", ogSlug: "pomodoro" },
    "meeting-timer": { label: "Meeting Timer", ogSlug: "meeting-timer" },
    "code-workspace": { label: "Code Workspace", ogSlug: "code-workspace" },
    "dice-roller": { label: "Online Dice", ogSlug: "online-dice" },
    "online-clipboard": {
      label: "Online Clipboard",
      ogSlug: "online-clipboard",
    },
    "one-time-secret": {
      label: "One-Time Secret",
      ogSlug: "one-time-secret",
    },
    "initiative-tracker": {
      label: "Initiative Tracker",
      ogSlug: "initiative-tracker",
    },
    "diff-checker": { label: "Diff Checker", ogSlug: "diff-checker" },
    "word-chain": { label: "Word Chain", ogSlug: "word-chain-game" },
    fishbowl: { label: "Fishbowl", ogSlug: "fishbowl-game" },
    trivia: { label: "Trivia", ogSlug: "random-trivia-generator" },
    "synth-piano": { label: "Synth Piano", ogSlug: "online-synthesizer" },
    "chess-clock": { label: "Chess Clock", ogSlug: "chess-clock-online" },
    minesweeper: {
      label: "Minesweeper",
      ogSlug: "minesweeper-multiplayer",
    },
    reversi: { label: "Reversi", ogSlug: "reversi-online" },
    "twenty-questions": {
      label: "20 Questions",
      ogSlug: "20-questions-game",
    },
    hangman: { label: "Hangman", ogSlug: "custom-hangman" },
    "cps-race": { label: "CPS Click Race", ogSlug: "cps-test" },
    "vocal-range": { label: "Vocal Range Test", ogSlug: "vocal-range-test" },
    "stereo-audio-check": {
      label: "Stereo & Speaker Test",
      ogSlug: "left-right-audio-test",
    },
    "screen-pixel-check": {
      label: "Dead Pixel Check",
      ogSlug: "dead-pixel-test",
    },
    "live-soundboard": {
      label: "Live Soundboard",
      ogSlug: "soundboard-online",
    },
    "morse-telegraph": {
      label: "Morse Telegraph",
      ogSlug: "morse-code-audio",
    },
    "aspect-ratio-stage": {
      label: "Aspect Ratio Stage",
      ogSlug: "aspect-ratio-calculator",
    },
    "p2p-csv-table": {
      label: "Private CSV Table",
      ogSlug: "csv-viewer-online",
    },
    "football-squares": {
      label: "Football Squares",
      ogSlug: "football-squares-online",
    },
    "alignment-chart": {
      label: "Alignment Chart",
      ogSlug: "alignment-chart-maker",
    },
    "dnd-point-buy": {
      label: "5e Point Buy",
      ogSlug: "dnd-point-buy-calculator",
    },
    "encounter-builder-5e": {
      label: "5e Encounter Builder",
      ogSlug: "encounter-calculator-5e",
    },
    "farkle-dice": { label: "Farkle Dice", ogSlug: "farkle-online" },
  })

/** The query value that opened this Room, resolved only to a validated App id. */
export function launchedRoomAppId(value: unknown): string | undefined {
  return isValidRoomAppId(value) ? value : undefined
}

/** Accept only a bounded, URL-safe Room id for SSR metadata. */
export function sanitizeRoomId(value: unknown): string {
  return typeof value === "string" && ROOM_ID_PATTERN.test(value) ? value : ""
}

function humanizeRoomAppId(appId: string): string {
  return appId
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ")
}

/**
 * Resolve an App id to its social label and preview slug. Unknown but
 * syntactically valid future App ids still get a humanized label and the
 * default Free4Chat card instead of breaking the invite preview.
 */
export function roomAppSocialMeta(
  appId: string | undefined
): { label: string; ogSlug: string | null } | undefined {
  if (!appId || !isValidRoomAppId(appId)) return undefined
  if (Object.hasOwn(ROOM_APP_SOCIAL_META, appId)) {
    const known = ROOM_APP_SOCIAL_META[appId]
    return { label: known.label, ogSlug: known.ogSlug }
  }
  return { label: humanizeRoomAppId(appId), ogSlug: null }
}

export interface RoomPageProps {
  initialRoomId?: string | null
  initialAppId?: string | null
}

/**
 * Pure, zero-network SSR entry: only the bounded Room id and syntactic App id
 * from the query reach the page. No catalog fetch and no Durable Object call.
 */
export const getServerSideProps: GetServerSideProps<RoomPageProps> = async (
  context
) => {
  return {
    props: {
      initialRoomId: sanitizeRoomId(context.query.id),
      initialAppId: launchedRoomAppId(context.query.app) ?? null,
    },
  }
}

export default function Room({
  initialRoomId,
  initialAppId,
}: RoomPageProps = {}) {
  const router = useRouter()
  const queryRoomId =
    typeof router.query.id === "string" ? router.query.id : undefined
  const roomId = queryRoomId || initialRoomId || ""
  const roomTypeParam = router.query.type as string | undefined
  // Catalog membership is resolved after RoomContent loads the current Lab
  // catalog; this syntax-only gate preserves deep links during hydration.
  const initialRoomAppId =
    launchedRoomAppId(router.query.app) ?? initialAppId ?? undefined
  const [roomName, setRoomName] = useState<string>("")
  const [nickName, setNickName] = useState<string>("")
  const [roomType, setRoomType] = useState<"audio" | "screenshare">("audio")
  const [ready, setReady] = useState<boolean>(false)
  // Resolved once, when this Room page binds to its Room id, and then held in
  // page memory: later App switches in the same acquired Room keep reporting
  // the original acquisition intent alongside the current App id.
  const [acquisitionPage, setAcquisitionPage] = useState<string | undefined>()
  const joinedRoomIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (!router.isReady) return
    if (!roomId) {
      router.push("/")
      return
    }
    setRoomName(roomId)
    setRoomType(roomTypeParam === "screenshare" ? "screenshare" : "audio")
    // #134: only the handoff bound to this exact Room name is used. A direct
    // /room entry, an invite link opened in another browser, or a later
    // unrelated launch reads nothing here and invents no acquisition context.
    setAcquisitionPage(
      readRoomAppAcquisition(roomId)?.acquisitionPage ?? undefined
    )
    if (typeof window !== "undefined") {
      try {
        const rooms: { roomName: string; nickName: string }[] = JSON.parse(
          localStorage.getItem("rooms") || "[]"
        )
        const room = rooms.find((r) => r.roomName === roomId)
        if (room) {
          setNickName(room.nickName)
          setReady(true)
        } else {
          // Cold invite entry joins immediately with a generated cosmic name
          // and saves it for this browser; renaming stays available inline in
          // the Room header instead of blocking entry behind a modal.
          const generated = generateParticipantName()
          saveRoomToLocalStorage(roomId, generated)
          setNickName(generated)
          setReady(true)
        }
      } catch {
        setNickName(generateParticipantName())
        setReady(true)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router.isReady, roomId, roomTypeParam])

  useEffect(() => {
    if (!ready || !roomName || !nickName) return
    if (joinedRoomIdRef.current === roomName) return
    joinedRoomIdRef.current = roomName
    umamiEvent("Room", {
      type: "Join",
      roomHash: hashRoom(roomName),
      roomType,
    })
  }, [ready, roomName, nickName, roomType])

  const handleRenameParticipant = (nextName: string) => {
    const trimmed = nextName.trim()
    if (!trimmed || trimmed === nickName) return
    setNickName(trimmed)
    try {
      saveRoomToLocalStorage(roomName, trimmed)
    } catch {
      // Renaming stays usable even when browser storage is unavailable.
    }
  }

  const displayRoomId = sanitizeRoomId(roomName || roomId)
  const appMeta = roomAppSocialMeta(initialRoomAppId)
  const pageTitle = appMeta
    ? `${appMeta.label} in Room#${displayRoomId || "Free4Chat"} - Free4Chat`
    : displayRoomId
    ? `Room#${displayRoomId} - Free4Chat`
    : "Free4Chat Room"
  const pageDescription = appMeta
    ? `Join Room#${displayRoomId || "Free4Chat"} and play ${
        appMeta.label
      } with friends on Free4Chat. Instant voice, multiplayer, no sign-up.`
    : displayRoomId
    ? `Join Room#${displayRoomId} on Free4Chat. Instant voice chat, screen sharing, and multiplayer Room Apps with no sign-up.`
    : "Free4Chat. Instant voice rooms and multiplayer Room Apps with no sign-up."
  const socialImageUrl = appMeta?.ogSlug
    ? `${SITE_ORIGIN}/apps/og/${appMeta.ogSlug}.png`
    : DEFAULT_SOCIAL_IMAGE

  return (
    <div>
      <Head>
        <title>{pageTitle}</title>
        {/* Rooms are temporary and participant-specific; they must never be
            indexed or crawled as content. */}
        <meta name="robots" content="noindex, nofollow" />
        <meta name="description" content={pageDescription} />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content="Free4Chat" />
        <meta property="og:title" content={pageTitle} />
        <meta property="og:description" content={pageDescription} />
        <meta property="og:image" content={socialImageUrl} />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:title" content={pageTitle} />
        <meta name="twitter:description" content={pageDescription} />
        <meta name="twitter:image" content={socialImageUrl} />
      </Head>

      {ready && roomName && nickName && (
        <RoomContent
          roomName={roomName}
          nickName={nickName}
          roomType={roomType}
          initialRoomAppId={initialRoomAppId}
          acquisitionPage={acquisitionPage}
          onRenameParticipant={handleRenameParticipant}
        />
      )}
    </div>
  )
}
