import { useState, useEffect } from "react"

import Link from "next/link"
import { useRouter } from "next/router"

import {
  generateParticipantName,
  generateRoomName,
} from "../common/cosmicNames"
import {
  saveRoomToLocalStorage,
  umamiEvent,
  trackAnalyticsEvent,
  hashRoom,
} from "../common/utils"
import DiscoveryFooter from "../components/DiscoveryFooter"
import Header from "../components/Header"
import { buildJsonLd } from "../components/SeoHead"
import SignalCollapseText from "../components/SignalCollapseText"

const inputClasses =
  "w-full rounded-none border border-emerald-900/70 bg-black/70 p-3 font-mono text-sm text-emerald-100 placeholder-emerald-600 caret-emerald-400 transition focus:border-emerald-400 focus:outline-none focus:ring focus:ring-emerald-500/30"

const diceClasses =
  "text-emerald-600 transition hover:text-emerald-400 focus:outline-none focus:ring focus:ring-emerald-500/40"

const FEATURED_APPS = [
  {
    href: "/apps/random-wheel",
    name: "Random Wheel",
    description: "Spin to pick a winner or make a fair group choice.",
  },
  {
    href: "/apps/tier-list",
    name: "Tier List",
    description: "Rank anything together on a shared S–F board.",
  },
  {
    href: "/apps/imposter-game",
    name: "Imposter Game",
    description: "Run a quick social deduction round for the whole room.",
  },
  {
    href: "/apps/buzzer",
    name: "Quiz Buzzer",
    description: "Classroom or quiz-night buzzer with live first-in order.",
  },
  {
    href: "/apps/whiteboard",
    name: "Whiteboard",
    description: "Sketch ideas and diagrams together on one canvas.",
  },
  {
    href: "/apps/availability-scheduler",
    name: "Availability Scheduler",
    description: "Find a meeting time that works for everyone.",
  },
  {
    href: "/apps/expense-splitter",
    name: "Expense Splitter",
    description: "Split group costs cleanly without a spreadsheet.",
  },
  {
    href: "/apps/browser-games-with-friends",
    name: "Browser Games with Friends",
    description: "Pick a party game and play in the same room link.",
  },
]

const HOME_FAQ = [
  {
    question: "Do I need an account to start a room?",
    answer:
      "No. Free4Chat is zero-signup: open the page, pick a room name and nickname, and share the link. No downloads or Discord setup are required.",
  },
  {
    question: "How many people can join a room?",
    answer:
      "Free4Chat is built for small groups of 1–10+ people talking, sharing screens, dropping files, and using multiplayer Room Apps together in one link.",
  },
  {
    question: "Are rooms permanent?",
    answer:
      "No. Free4Chat keeps bounded temporary Room state and no permanent Room history on its servers. Empty Rooms expire automatically.",
  },
  {
    question: "Can I use Room Apps and AI agents in the same room?",
    answer:
      "Yes. The same room link includes voice, text, screen share, file drop, and 30+ Room Apps. Independently running Agents can also join through the free4chat-agent Runtime or the stateless MCP endpoint; see the Developers page for details.",
  },
]

const HOME_JSON_LD = buildJsonLd({
  name: "Free4Chat",
  description:
    "Instant zero-signup browser voice chat, screen sharing, and 30+ live multiplayer Room Apps in one shared link.",
  url: "https://www.free4.chat/",
  featureList: [
    "Instant voice chat in the browser",
    "Screen sharing",
    "Peer-to-peer file drop",
    "30+ multiplayer Room Apps",
    "Temporary rooms with no signup",
  ],
  faq: HOME_FAQ,
})

export default function Home() {
  const router = useRouter()
  const [roomName, setRoomName] = useState<string>("")
  const [nickName, setNickName] = useState<string>("")
  const [copied, setCopied] = useState<boolean>(false)
  const [screenShare, setScreenShare] = useState<boolean>(false)
  const [showAdvanced, setShowAdvanced] = useState<boolean>(false)
  const [isDesktop, setIsDesktop] = useState<boolean>(false)

  useEffect(() => {
    setRoomName(generateRoomName())
    setNickName(generateParticipantName())
    setIsDesktop(!/Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent))
  }, [])

  const go = () => {
    if (roomName !== "" && nickName != "") {
      if (typeof window !== "undefined") {
        saveRoomToLocalStorage(roomName, nickName)
      }
      const roomType = screenShare ? "screenshare" : "audio"
      trackAnalyticsEvent("RoomJoinAttempted", {
        roomType,
      })
      umamiEvent("RoomJoin", { type: roomType, roomHash: hashRoom(roomName) })
      const url =
        "/room?id=" +
        encodeURIComponent(roomName) +
        (screenShare ? "&type=screenshare" : "")
      router.push(url)
    }
  }

  const copyRoomLink = () => {
    if (typeof window !== "undefined" && roomName) {
      const url =
        window.location.origin + "/room?id=" + encodeURIComponent(roomName)
      navigator.clipboard.writeText(url)
      trackAnalyticsEvent("InviteLinkCopied", { surface: "landing" })
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }

  return (
    <div className="overflow-x-clip">
      <Header
        title="Free4Chat — Instant Voice Rooms & 30+ Multiplayer Browser Apps"
        description="Spin up an instant zero-signup voice room with screen share and 30+ live multiplayer Room Apps — no account, no downloads, no Discord setup."
        path="/"
        jsonLd={HOME_JSON_LD}
      />
      <main className="flex min-h-screen flex-col">
        <div className="mx-auto flex w-full max-w-screen-xl flex-1 flex-col px-4 py-12">
          <div className="slogan home-cosmic-hero mx-auto my-auto w-full max-w-5xl text-center">
            <p className="font-mono text-xs tracking-widest text-emerald-500">
              FREE4CHAT://RELAY — LINK READY
              <span className="cursor-blink" />
            </p>
            <h1
              aria-label="Talk, Play & Decide in One Link."
              className="mt-5 text-3xl font-extrabold uppercase tracking-tight sm:text-4xl"
            >
              <SignalCollapseText
                text={"Talk, Play & Decide\nin One Link."}
                className="psy-headline"
              />
            </h1>

            <p className="mx-auto mt-5 max-w-3xl font-mono text-sm text-emerald-300/80 sm:leading-relaxed">
              {
                "Spin up an instant zero-signup voice room with screen share and 30+ live multiplayer Room Apps — no account, no downloads, no Discord setup."
              }
            </p>
            <p className="mx-auto mt-2 font-mono text-xs text-emerald-600">
              No permanent Room history — empty Rooms expire automatically.
            </p>

            <div className="mx-auto mt-8 w-full max-w-xl lg:max-w-5xl">
              <div className="flex flex-col gap-4 sm:flex-row">
                <div className="relative min-w-0 flex-1 sm:flex-[1.35]">
                  <label htmlFor="room" className="sr-only">
                    Room
                  </label>

                  <input
                    type="text"
                    id="room"
                    placeholder="room_name"
                    value={roomName}
                    onChange={(e) => setRoomName(e.target.value)}
                    className={inputClasses}
                  />

                  <span className="absolute inset-y-0 right-0 grid w-10 place-content-center">
                    <button
                      onClick={() => setRoomName(generateRoomName())}
                      type="button"
                      className={diceClasses}
                      title="Randomize room name"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        viewBox="0 0 16 16"
                        fill="currentColor"
                        className="h-4 w-4"
                      >
                        <path d="M13 1a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2h10zM3 0a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3V3a3 3 0 0 0-3-3H3z" />{" "}
                        <path d="M5.5 4a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm8 0a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm0 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm-8 0a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm4-4a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z" />
                      </svg>
                    </button>
                  </span>
                </div>

                <div className="relative min-w-0 flex-1">
                  <label htmlFor="nickname" className="sr-only">
                    Nickname
                  </label>

                  <input
                    type="text"
                    id="nickname"
                    value={nickName}
                    placeholder="nickname"
                    onChange={(e) => setNickName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") go()
                    }}
                    className={inputClasses}
                  />

                  <span className="absolute inset-y-0 right-0 grid w-10 place-content-center">
                    <button
                      onClick={() => setNickName(generateParticipantName())}
                      type="button"
                      className={diceClasses}
                      title="Randomize nickname"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        viewBox="0 0 16 16"
                        fill="currentColor"
                        className="h-4 w-4"
                      >
                        <path d="M13 1a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2h10zM3 0a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3V3a3 3 0 0 0-3-3H3z" />{" "}
                        <path d="M5.5 4a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm8 0a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm0 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm-8 0a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm4-4a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z" />
                      </svg>
                    </button>
                  </span>
                </div>

                <button
                  type="button"
                  onClick={go}
                  aria-label="Start Room"
                  className="home-join-cta group flex w-full items-center justify-center rounded-none border border-emerald-300/60 bg-emerald-500 px-5 py-3 font-mono text-sm font-bold uppercase tracking-widest text-black transition hover:bg-emerald-400 focus:outline-none focus:ring focus:ring-emerald-300 sm:w-auto"
                >
                  <span className="relative z-10">
                    START ROOM{" "}
                    <span className="home-join-cta__arrow" aria-hidden="true">
                      →
                    </span>
                  </span>
                </button>
              </div>

              <div className="mt-3 flex flex-col items-center font-mono">
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="flex items-center gap-1 text-xs text-emerald-600 hover:text-emerald-400"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    className={`h-3 w-3 transition-transform ${
                      showAdvanced ? "rotate-90" : ""
                    }`}
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M9 5l7 7-7 7"
                    />
                  </svg>
                  [+] Advanced
                </button>
                {showAdvanced && (
                  <div className="mt-2 flex flex-col items-center gap-2">
                    <label
                      className={`flex select-none items-center gap-2 font-mono text-xs ${
                        isDesktop
                          ? "cursor-pointer text-emerald-600"
                          : "cursor-not-allowed text-emerald-900"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={screenShare}
                        disabled={!isDesktop}
                        onChange={(e) => setScreenShare(e.target.checked)}
                        className="h-3.5 w-3.5 rounded-none border-emerald-900 bg-black text-emerald-500 focus:ring-emerald-500/40 focus:ring-offset-0 disabled:opacity-40"
                      />
                      Enable screen sharing
                      {!isDesktop && (
                        <span className="text-emerald-900">(desktop only)</span>
                      )}
                    </label>
                  </div>
                )}
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-center gap-3 font-mono">
                <Link
                  href="/apps"
                  className="border border-emerald-800/80 bg-black/40 px-4 py-2 text-xs font-bold uppercase tracking-widest text-emerald-300 transition hover:border-emerald-500 hover:text-emerald-100 focus:outline-none focus:ring focus:ring-emerald-500/40"
                >
                  Browse 30+ Room Apps →
                </Link>
                {roomName && (
                  <button
                    type="button"
                    onClick={copyRoomLink}
                    className="flex items-center gap-1 rounded-none border border-emerald-900 bg-black/60 px-2 py-1.5 font-mono text-xs text-emerald-500 hover:border-emerald-600 hover:text-emerald-300"
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className="h-3.5 w-3.5"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth="2"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
                      />
                    </svg>
                    {copied ? "Copied!" : "Copy link"}
                  </button>
                )}
              </div>
            </div>

            <section
              aria-labelledby="featured-apps-heading"
              className="mt-20 w-full border-t border-emerald-900/60 py-16 text-left"
            >
              <p className="text-center font-mono text-xs font-bold uppercase tracking-widest text-emerald-600">
                {"// featured_room_apps"}
              </p>
              <h2
                id="featured-apps-heading"
                className="mt-3 text-center font-mono text-xl font-bold uppercase tracking-wide text-emerald-200 sm:text-2xl"
              >
                Open a shared activity in the same link.
              </h2>
              <div className="mt-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {FEATURED_APPS.map((app) => (
                  <Link
                    key={app.href}
                    href={app.href}
                    className="group border border-emerald-900/70 bg-black/30 p-4 transition hover:border-emerald-500/70 hover:bg-emerald-950/30 focus:outline-none focus:ring focus:ring-emerald-500/40"
                  >
                    <span className="block font-mono text-sm font-bold uppercase tracking-wide text-emerald-200 group-hover:text-emerald-100">
                      {app.name}
                    </span>
                    <span className="mt-2 block font-mono text-xs leading-relaxed text-emerald-600">
                      {app.description}
                    </span>
                  </Link>
                ))}
              </div>
              <p className="mt-6 text-center">
                <Link
                  href="/apps"
                  className="font-mono text-xs text-emerald-400 underline-offset-4 hover:text-emerald-200 hover:underline"
                >
                  Browse all 30+ Room Apps →
                </Link>
              </p>
            </section>

            <section
              aria-labelledby="value-pillars-heading"
              className="w-full border-t border-emerald-900/60 py-16 text-left"
            >
              <p className="text-center font-mono text-xs font-bold uppercase tracking-widest text-emerald-600">
                {"// why_free4chat"}
              </p>
              <h2
                id="value-pillars-heading"
                className="mt-3 text-center font-mono text-xl font-bold uppercase tracking-wide text-emerald-200 sm:text-2xl"
              >
                One link for the conversation and everything around it.
              </h2>
              <div className="mt-8 grid gap-4 md:grid-cols-3">
                <article className="border border-emerald-900/70 bg-black/30 p-5">
                  <h3 className="font-mono text-sm font-bold uppercase tracking-wide text-emerald-300">
                    Instant Voice &amp; Screen Share
                  </h3>
                  <p className="mt-3 font-mono text-xs leading-relaxed text-emerald-600">
                    Low-latency browser audio, screen sharing, and P2P file drop
                    work as soon as the link opens. No login, no plugin, and no
                    download.
                  </p>
                  <p className="mt-4 flex flex-wrap gap-3 font-mono text-xs">
                    <Link
                      href="/voice-chat"
                      className="text-emerald-400 underline-offset-4 hover:underline"
                    >
                      Voice Chat →
                    </Link>
                    <Link
                      href="/screen-share"
                      className="text-emerald-400 underline-offset-4 hover:underline"
                    >
                      Screen Share →
                    </Link>
                  </p>
                </article>
                <article className="border border-emerald-400/60 bg-emerald-950/30 p-5 shadow-[0_0_28px_rgba(16,185,129,0.08)]">
                  <h3 className="font-mono text-sm font-bold uppercase tracking-wide text-emerald-200">
                    30+ Multiplayer Room Apps
                  </h3>
                  <p className="mt-3 font-mono text-xs leading-relaxed text-emerald-400/80">
                    Party games, classroom buzzers, tier lists, polls, and group
                    tools stay synced in the same room — everyone sees the same
                    wheel, board, or buzzer.
                  </p>
                  <p className="mt-4 font-mono text-xs">
                    <Link
                      href="/apps"
                      className="text-emerald-300 underline-offset-4 hover:underline"
                    >
                      Browse Room Apps →
                    </Link>
                  </p>
                </article>
                <article className="border border-emerald-900/70 bg-black/30 p-5">
                  <h3 className="font-mono text-sm font-bold uppercase tracking-wide text-emerald-300">
                    Developer &amp; AI Agent Ready
                  </h3>
                  <p className="mt-3 font-mono text-xs leading-relaxed text-emerald-600">
                    Bring an independently running Agent into the same room. The
                    Agent Runtime runs on macOS and Linux, while Humans
                    supervise from any modern browser, including Windows and
                    mobile.
                  </p>
                  <p className="mt-4 flex flex-wrap gap-3 font-mono text-xs">
                    <Link
                      href="/developers"
                      className="text-emerald-400 underline-offset-4 hover:underline"
                    >
                      Developers →
                    </Link>
                    <Link
                      href="/docs"
                      className="text-emerald-400 underline-offset-4 hover:underline"
                    >
                      Documentation →
                    </Link>
                  </p>
                </article>
              </div>
            </section>

            <section
              aria-labelledby="home-faq-heading"
              className="w-full border-t border-emerald-900/60 py-16 text-left"
            >
              <p className="text-center font-mono text-xs font-bold uppercase tracking-widest text-emerald-600">
                {"// quick_answers"}
              </p>
              <h2
                id="home-faq-heading"
                className="mt-3 text-center font-mono text-xl font-bold uppercase tracking-wide text-emerald-200 sm:text-2xl"
              >
                Questions people ask before opening a room.
              </h2>
              <div className="mx-auto mt-8 max-w-3xl space-y-3">
                {HOME_FAQ.map((item) => (
                  <details
                    key={item.question}
                    className="border border-emerald-900/60 bg-black/25 p-4 font-mono text-xs"
                  >
                    <summary className="cursor-pointer font-bold text-emerald-200">
                      {item.question}
                    </summary>
                    <p className="mt-3 leading-relaxed text-emerald-600">
                      {item.answer}
                    </p>
                  </details>
                ))}
              </div>
            </section>

            <nav
              aria-label="Explore Free4Chat"
              className="w-full border-t border-emerald-900/60 py-10 text-left"
            >
              <p className="text-center font-mono text-xs font-bold uppercase tracking-widest text-emerald-600">
                {"// explore_free4chat"}
              </p>
              <div className="mt-5 grid gap-3 font-mono text-xs sm:grid-cols-2 lg:grid-cols-3">
                {[
                  ["Temporary Chat Room →", "/temporary-chat-room"],
                  ["Voice Chat Online →", "/voice-chat"],
                  ["Screen Share Online →", "/screen-share"],
                  ["Room Apps →", "/apps"],
                  ["Developer Guide →", "/developers"],
                  ["Full Documentation →", "/docs"],
                ].map(([label, href]) => (
                  <Link
                    key={href}
                    href={href}
                    className="border border-emerald-900/60 bg-black/20 p-4 text-emerald-400 hover:border-emerald-700 hover:text-emerald-200"
                  >
                    {label}
                  </Link>
                ))}
              </div>
            </nav>

            <p className="mt-6 text-center font-mono text-xs text-emerald-600">
              Free4Chat is ephemeral: no account is required, no permanent Room
              history is kept on our servers, and empty Rooms expire
              automatically.
            </p>
          </div>
        </div>
        <DiscoveryFooter />
      </main>
    </div>
  )
}
