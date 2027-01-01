import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  EMPTY_ROOM_APP_CATALOG,
  setProductionRoomAppCatalog,
} from "@common/roomApp"

import { useSfuChatRoom } from "./useSfuChatRoom"
import { buildRoomTimeline } from "../components/TextChatCard"
import type { SfuRoomState, SfuTrack } from "../sfu/types"

class TestTrack {
  contentHint = ""
  enabled = true
  readyState = "live"
  stop = vi.fn()

  constructor(public kind: "audio" | "video") {}
}

class TestMediaStream {
  constructor(private readonly tracks: TestTrack[] = []) {}

  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === "audio")
  }

  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === "video")
  }

  getTracks() {
    return this.tracks
  }
}

type DataChannelHandler = (event: unknown) => void

class TestDataChannel {
  binaryType = ""
  bufferedAmountLowThreshold = 0
  bufferedAmount = 0
  readyState: "connecting" | "open" | "closing" | "closed" = "open"
  listeners = new Map<string, Set<DataChannelHandler>>()
  send = vi.fn((data: string) => {
    if (this.readyState !== "open") throw new Error("channel is not open")
    return data
  })
  close = vi.fn(() => {
    if (this.readyState === "closed") return
    this.readyState = "closed"
    this.emit("close")
  })

  constructor(public readonly name: string) {}

  addEventListener(type: string, handler: DataChannelHandler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(handler)
  }

  removeEventListener(type: string, handler: DataChannelHandler) {
    this.listeners.get(type)?.delete(handler)
  }

  emit(type: string, event: unknown = {}) {
    for (const handler of this.listeners.get(type) ?? []) handler(event)
  }
}

class TestPeerConnection {
  static instances: TestPeerConnection[] = []
  iceConnectionState = "new"
  oniceconnectionstatechange?: () => void
  setParameters = vi.fn().mockResolvedValue(undefined)
  static remoteDescriptionFailures = 0
  connectionState = "connected"
  ontrack: ((event: unknown) => void) | null = null
  onconnectionstatechange: (() => void) | null = null
  createdChannels: TestDataChannel[] = []
  private mids = 0
  private readonly transceivers: Array<{
    sender: { track: TestTrack | null }
    mid: string
    direction: "sendonly" | "recvonly" | "sendrecv"
  }> = []

  constructor() {
    TestPeerConnection.instances.push(this)
  }

  addTrack(track: TestTrack) {
    const reusable = this.transceivers.find(
      (transceiver) =>
        transceiver.direction === "recvonly" &&
        transceiver.sender.track === null
    )
    if (reusable) {
      reusable.sender.track = track
      reusable.direction = "sendrecv"
      return reusable.sender
    }
    const mid = String(this.mids++)
    this.transceivers.push({ sender: { track }, mid, direction: "sendonly" })
    return { track }
  }

  addTransceiver(
    track: TestTrack | null,
    init: { direction?: "sendonly" | "recvonly" } = {}
  ) {
    const transceiver = {
      sender: {
        track,
        getParameters: () => ({ encodings: [{ active: true }] }),
        setParameters: this.setParameters,
      },
      mid: String(this.mids++),
      direction: init.direction ?? "sendonly",
    }
    this.transceivers.push(transceiver)
    return transceiver
  }

  getTransceivers() {
    return this.transceivers
  }

  createOffer() {
    return Promise.resolve({ type: "offer", sdp: "test-offer" })
  }

  createAnswer() {
    return Promise.resolve({ type: "answer", sdp: "test-answer" })
  }

  setLocalDescription() {
    return Promise.resolve()
  }

  setRemoteDescription() {
    if (TestPeerConnection.remoteDescriptionFailures > 0) {
      TestPeerConnection.remoteDescriptionFailures -= 1
      return Promise.reject(new Error("remote description failed"))
    }
    return Promise.resolve()
  }

  createDataChannel(name: string) {
    const channel = new TestDataChannel(name)
    TestPeerConnection.channelFactory?.(channel)
    this.createdChannels.push(channel)
    return channel
  }

  removeTrack() {}

  close() {
    this.connectionState = "closed"
  }

  static channelFactory: ((channel: TestDataChannel) => void) | null = null
}

class TestWebSocket {
  static OPEN = 1
  static instances: TestWebSocket[] = []
  readyState = TestWebSocket.OPEN
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  sent: string[] = []

  constructor(public readonly url: string) {
    TestWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {}
}

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response)
}

type Participant = SfuRoomState["participants"][number]

function participant(
  id: string,
  tracks: SfuTrack[],
  sessionId = `publisher-${id}`,
  fileChannelReady = false
): Participant {
  return {
    id,
    name: id,
    kind: "human",
    connected: true,
    joinedAt: 0,
    lastSeenAt: 0,
    media: {
      sessionId,
      muted: false,
      fileChannelReady,
      tracks,
    },
  }
}

// #346: Room-authoritative generation correlation id.
const TEST_ANALYTICS_ROOM_ID = "3f7c1c2e-9a4b-4d5e-8f01-2b6c7d8e9f10"

function roomState(participants: Participant[]): SfuRoomState {
  return {
    createdAt: 0,
    expiresAt: Date.now() + 60 * 60 * 1000,
    analyticsRoomId: TEST_ANALYTICS_ROOM_ID,
    participants,
    messages: [],
    meetingNotes: { active: false },
    meetingNotesMediaAvailable: false,
    agentVoice: {},
    agentVoiceMediaAvailable: false,
  }
}

function sendState(socket: TestWebSocket, state: SfuRoomState) {
  act(() =>
    socket.onmessage?.({
      data: JSON.stringify({ type: "state", state }),
    })
  )
}

function sendTrackPublished(
  socket: TestWebSocket,
  id: string,
  sessionId: string,
  track: SfuTrack
) {
  act(() =>
    socket.onmessage?.({
      data: JSON.stringify({
        type: "trackPublished",
        participant: {
          id,
          name: id,
          kind: "human",
          sessionId,
          track,
        },
      }),
    })
  )
}

function deliverTrack(
  pc: TestPeerConnection,
  mid: string,
  kind: "audio" | "video",
  stream = new TestMediaStream([new TestTrack(kind)])
) {
  act(() =>
    pc.ontrack?.({
      track: stream.getTracks()[0],
      streams: [stream],
      transceiver: { mid },
    })
  )
  return stream
}

describe("useSfuChatRoom remote SFU subscriber reliability", () => {
  let fetchMock: ReturnType<typeof vi.fn>
  let sessionNumber: number
  let trackRequestNumber: number
  let remoteChannelNumber: number
  let transientRemoteTrackResponses: number
  let admittedRemoteTrackResponsesWithoutDescription: number
  let getDisplayMedia: ReturnType<typeof vi.fn>
  let localTrackResponseWithDescription: boolean

  beforeEach(() => {
    TestPeerConnection.instances.length = 0
    TestPeerConnection.channelFactory = null
    TestPeerConnection.remoteDescriptionFailures = 0
    TestWebSocket.instances.length = 0
    sessionNumber = 0
    trackRequestNumber = 0
    remoteChannelNumber = 100
    transientRemoteTrackResponses = 0
    admittedRemoteTrackResponsesWithoutDescription = 0
    // Human local publication responses must include the answer and assigned
    // mid that production /api/sfu/tracks now requires before confirmation.
    localTrackResponseWithDescription = true
    ;(global as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection =
      TestPeerConnection
    ;(global as unknown as { MediaStream: unknown }).MediaStream =
      TestMediaStream
    ;(global as unknown as { WebSocket: unknown }).WebSocket = TestWebSocket
    Object.defineProperty(global.navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getAudioTracks: () => [new TestTrack("audio")],
        }),
        getDisplayMedia: (getDisplayMedia = vi.fn()),
      },
      configurable: true,
    })
    fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith("/api/sfu/session")) {
        sessionNumber += 1
        return jsonResponse({
          participantId: "human-local",
          participantToken: "participant-token",
          sessionId: `subscriber-session-${sessionNumber}`,
          expiresAt: Date.now() + 60 * 60 * 1000,
        })
      }
      if (url.endsWith("/api/sfu/datachannels/establish"))
        return jsonResponse({})
      if (url.endsWith("/api/sfu/datachannels/new")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          dataChannels?: Array<{ location?: string }>
        }
        const isLocal = body.dataChannels?.[0]?.location === "local"
        return jsonResponse({
          dataChannels: [{ id: isLocal ? 1 : remoteChannelNumber++ }],
        })
      }
      if (url.endsWith("/api/sfu/tracks")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          tracks: Array<{ location?: string; trackName: string; mid?: string }>
        }
        if (body.tracks[0].location !== "remote") {
          if (!localTrackResponseWithDescription) return jsonResponse({})
          return jsonResponse({
            sessionDescription: { type: "answer", sdp: "local-answer" },
            tracks: [
              {
                mid: body.tracks[0].mid ?? "local-mid",
                trackName: body.tracks[0].trackName,
              },
            ],
          })
        }
        trackRequestNumber += 1
        if (transientRemoteTrackResponses > 0) {
          transientRemoteTrackResponses -= 1
          return jsonResponse({
            tracks: [{ errorCode: "empty_track_error" }],
          })
        }
        if (admittedRemoteTrackResponsesWithoutDescription > 0) {
          admittedRemoteTrackResponsesWithoutDescription -= 1
          return jsonResponse({
            tracks: [
              {
                mid: `remote-mid-${trackRequestNumber}`,
                trackName: body.tracks[0].trackName,
              },
            ],
          })
        }
        return jsonResponse({
          sessionDescription: { type: "offer", sdp: "remote-offer" },
          tracks: [
            {
              mid: `remote-mid-${trackRequestNumber}`,
              trackName: body.tracks[0].trackName,
            },
          ],
        })
      }
      return jsonResponse({})
    })
    global.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function connect(options?: { mountedAppId?: string }) {
    const hook = renderHook(() =>
      useSfuChatRoom("reliability-room", "Alice", "audio", options)
    )
    await waitFor(() => expect(TestWebSocket.instances).toHaveLength(1))
    const socket = TestWebSocket.instances[0]
    act(() => socket.onopen?.())
    return { ...hook, socket, pc: TestPeerConnection.instances[0] }
  }

  async function waitForRemoteTrackRequests(count: number) {
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([input, init]) => {
          if (!String(input).endsWith("/api/sfu/tracks")) return false
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            tracks?: Array<{ location?: string }>
          }
          return body.tracks?.[0]?.location === "remote"
        })
      ).toHaveLength(count)
    )
  }

  async function flushAsync() {
    for (let index = 0; index < 20; index += 1) await Promise.resolve()
  }

  async function exhaustRoomWebSocketRetryBudget() {
    vi.useFakeTimers()
    for (const delay of [1000, 2000, 4000, 8000, 8000]) {
      const socket = TestWebSocket.instances.at(-1)!
      act(() => socket.onclose?.())
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay)
        await flushAsync()
      })
    }
    act(() => TestWebSocket.instances.at(-1)!.onclose?.())
  }

  it("reuses canonical message objects across a muted full Room state refresh", async () => {
    const { result, socket, unmount } = await connect()
    const initialState = roomState([participant("publisher-a", [])])
    initialState.messages = Array.from({ length: 120 }, (_, index) => ({
      id: `message-${index + 1}`,
      peerId: "publisher-a",
      name: "publisher-a",
      kind: "human" as const,
      type: "text" as const,
      text: `message ${index + 1}`,
      createdAt: index + 1,
      sequence: index + 1,
    }))
    sendState(socket, initialState)
    await waitFor(() => expect(result.current.messages).toHaveLength(120))
    const initialMessages = result.current.messages

    const refreshedParticipant = participant("publisher-a", [])
    refreshedParticipant.media!.muted = true
    const refreshedState = roomState([refreshedParticipant])
    refreshedState.messages = initialState.messages.map((message) => ({
      ...message,
    }))
    sendState(socket, refreshedState)
    await waitFor(() =>
      expect(
        result.current.participants.find(
          (entry) => entry.peerId === "publisher-a"
        )?.muteState
      ).toBe(true)
    )

    expect(result.current.messages).toHaveLength(initialMessages.length)
    expect(
      result.current.messages.every(
        (message, index) => message === initialMessages[index]
      )
    ).toBe(true)
    unmount()
  })

  it("correlates two video publishers by MID even when ontrack order is reversed", async () => {
    const { result, socket, pc, unmount } = await connect()
    sendState(
      socket,
      roomState([
        participant("publisher-a", [{ trackName: "screen-a", kind: "video" }]),
        participant("publisher-b", [{ trackName: "screen-b", kind: "video" }]),
      ])
    )
    await waitForRemoteTrackRequests(2)

    const streamB = deliverTrack(pc, "remote-mid-2", "video")
    const streamA = deliverTrack(pc, "remote-mid-1", "video")
    await waitFor(() => {
      expect(
        result.current.participants.find(
          (entry) => entry.peerId === "publisher-a"
        )?.screenShareStream
      ).toBe(streamA)
      expect(
        result.current.participants.find(
          (entry) => entry.peerId === "publisher-b"
        )?.screenShareStream
      ).toBe(streamB)
    })
    unmount()
  })

  it("caps a replacement screen even when the first sender rejected parameters", async () => {
    const { result, pc, unmount } = await connect()
    pc.setParameters.mockRejectedValueOnce(new Error("unsupported"))
    getDisplayMedia.mockImplementation(
      async () => new TestMediaStream([new TestTrack("video")])
    )
    await act(async () => {
      result.current.toggleMicrophone()
      await flushAsync()
    })
    expect(pc.setParameters).not.toHaveBeenCalled()
    for (let i = 0; i < 3; i++)
      await act(async () => {
        await result.current.toggleScreenShare()
      })
    expect(getDisplayMedia).toHaveBeenCalledTimes(2)
    expect(pc.setParameters).toHaveBeenCalledTimes(2)
    expect(result.current.error).toBe("")
    unmount()
  })

  it.each(["media", "socket"])(
    "starts solo idle on hide without another roster update and resumes %s once",
    async (kind) => {
      const { socket, pc, result, unmount } = await connect()
      await waitFor(() =>
        expect(result.current.connectionStatus).toBe("connected")
      )
      vi.useFakeTimers()
      const visibility = vi
        .spyOn(document, "visibilityState", "get")
        .mockReturnValue("visible")
      sendState(socket, roomState([participant("human-local", [])]))
      visibility.mockReturnValue("hidden")
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        // No Room traffic or participant changes while backgrounded.
        await vi.advanceTimersByTimeAsync(15 * 60_000)
      })
      await act(async () => {
        if (kind === "media") {
          pc.connectionState = "failed"
          pc.onconnectionstatechange?.()
        } else socket.onclose?.()
        await vi.advanceTimersByTimeAsync(2000)
      })
      expect(TestWebSocket.instances).toHaveLength(1)
      expect(TestPeerConnection.instances).toHaveLength(1)
      visibility.mockReturnValue("visible")
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        await flushAsync()
        expect(TestWebSocket.instances).toHaveLength(2)
        document.dispatchEvent(new Event("visibilitychange"))
        await vi.advanceTimersByTimeAsync(10_000)
      })
      expect(TestWebSocket.instances).toHaveLength(2)
      expect(TestPeerConnection.instances).toHaveLength(
        kind === "media" ? 2 : 1
      )
      unmount()
    }
  )

  it.each(["mic", "screen", "peer", "recently solo"])(
    "keeps hidden retries active with %s",
    async (activity) => {
      const { socket, pc, unmount, result } = await connect()
      vi.useFakeTimers()
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
      const local = participant("human-local", [])
      const peer = participant("peer", [])
      sendState(
        socket,
        roomState(
          activity === "peer" || activity === "recently solo"
            ? [local, peer]
            : [local]
        )
      )
      await act(async () => {
        if (activity === "mic") result.current.toggleMicrophone()
        if (activity === "screen") {
          getDisplayMedia.mockResolvedValue(
            new TestMediaStream([new TestTrack("video")])
          )
          await result.current.toggleScreenShare()
        }
        await vi.advanceTimersByTimeAsync(16 * 60_000)
      })
      if (activity === "recently solo") sendState(socket, roomState([local]))
      await act(async () => {
        pc.connectionState = "failed"
        pc.onconnectionstatechange?.()
        await flushAsync()
      })
      expect(TestPeerConnection.instances).toHaveLength(2)
      unmount()
    }
  )

  it("reports terminal ICE failure only once per connection with participant bucket and allowlisted app", async () => {
    setProductionRoomAppCatalog([
      {
        id: "bingo",
        label: "Bingo",
        origin: "https://room-apps.free4.chat",
        url: "https://room-apps.free4.chat/bingo",
      },
    ])
    const { pc, unmount } = await connect({ mountedAppId: "bingo" })
    const track = vi.fn()
    vi.stubGlobal("umami", { track })
    for (const state of ["disconnected", "failed", "failed"]) {
      pc.iceConnectionState = state
      pc.oniceconnectionstatechange?.()
    }
    expect(track).toHaveBeenCalledExactlyOnceWith("RoomClientError", {
      code: "sfu_ice_failed",
      participantsBucket: "1",
      app: "bingo",
    })
    setProductionRoomAppCatalog(EMPTY_ROOM_APP_CATALOG)
    vi.unstubAllGlobals()
    unmount()
  })

  it("omits app on terminal ICE failure when no allowlisted app is mounted", async () => {
    const { pc, socket, unmount } = await connect({
      mountedAppId: "unknown-app",
    })
    sendState(
      socket,
      roomState([
        participant("human-local", []),
        participant("human-remote", []),
      ])
    )
    const track = vi.fn()
    vi.stubGlobal("umami", { track })
    pc.iceConnectionState = "failed"
    pc.oniceconnectionstatechange?.()
    expect(track).toHaveBeenCalledExactlyOnceWith("RoomClientError", {
      code: "sfu_ice_failed",
      participantsBucket: "2-3",
    })
    expect(track.mock.calls[0]?.[1]).not.toHaveProperty("app")
    vi.unstubAllGlobals()
    unmount()
  })

  it("uses a fresh sendonly transceiver for a local screen share beside remote video", async () => {
    const { result, pc, unmount } = await connect()
    // A remote recvonly transceiver has no local sender track. The browser's
    // addTrack() would reuse this m-line; the production code must allocate a
    // separate sendonly transceiver for the local screen publication.
    const remoteTransceiver = pc.addTransceiver(null, {
      direction: "recvonly",
    })
    const screenTrack = new TestTrack("video")
    getDisplayMedia.mockResolvedValue(new TestMediaStream([screenTrack]))

    await act(async () => {
      await result.current.toggleScreenShare()
    })

    const localTransceiver = pc
      .getTransceivers()
      .find((transceiver) => transceiver.sender.track === screenTrack)
    expect(getDisplayMedia).toHaveBeenCalledWith({
      audio: false,
      video: {
        width: { ideal: 1280, max: 1280 },
        height: { ideal: 720, max: 720 },
        frameRate: { ideal: 15, max: 15 },
      },
    })
    expect(screenTrack.contentHint).toBe("detail")
    expect(pc.setParameters).toHaveBeenCalledExactlyOnceWith({
      encodings: [{ active: true, maxBitrate: 600_000 }],
    })
    expect(localTransceiver).toBeDefined()
    expect(localTransceiver).not.toBe(remoteTransceiver)
    expect(localTransceiver?.direction).toBe("sendonly")
    expect(remoteTransceiver.direction).toBe("recvonly")

    const localTrackRequest = fetchMock.mock.calls
      .filter(([input, init]) => {
        if (!String(input).endsWith("/api/sfu/tracks")) return false
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          tracks?: Array<{ location?: string }>
        }
        return body.tracks?.[0]?.location === "local"
      })
      .at(-1)
    expect(
      JSON.parse(String(localTrackRequest?.[1]?.body ?? "{}")).tracks[0].mid
    ).toBe(localTransceiver?.mid)
    unmount()
  })

  it("rebuilds the media session after a local screen-share answer failure", async () => {
    const { result, pc, unmount } = await connect()
    localTrackResponseWithDescription = true
    const screenTrack = new TestTrack("video")
    getDisplayMedia.mockResolvedValue(new TestMediaStream([screenTrack]))
    TestPeerConnection.remoteDescriptionFailures = 1

    await act(async () => {
      await result.current.toggleScreenShare()
    })

    await waitFor(() => expect(TestPeerConnection.instances).toHaveLength(2))
    expect(
      TestPeerConnection.instances[1].setParameters
    ).toHaveBeenCalledExactlyOnceWith({
      encodings: [{ active: true, maxBitrate: 600_000 }],
    })
    expect(getDisplayMedia).toHaveBeenCalledTimes(1)
    expect(pc.connectionState).toBe("closed")
    expect(
      TestPeerConnection.instances[1]
        .getTransceivers()
        .some((transceiver) => transceiver.sender.track === screenTrack)
    ).toBe(true)
    unmount()
  })

  it("publishes an explicitly enabled microphone through a dedicated sendonly transceiver", async () => {
    // The microphone is the other dynamic Human publication, and it must use
    // the same dedicated-transceiver path as screen share: addTrack() may
    // reuse an eligible remote recvonly m-line, which can make the next
    // multi-publication SDP answer invalid.
    const addTransceiver = vi.spyOn(
      TestPeerConnection.prototype,
      "addTransceiver"
    )
    const addTrack = vi.spyOn(TestPeerConnection.prototype, "addTrack")

    const { result, pc, unmount } = await connect()

    // #402: joining a Room publishes no Human audio at all.
    const getUserMedia = navigator.mediaDevices
      .getUserMedia as unknown as ReturnType<typeof vi.fn>
    expect(getUserMedia).not.toHaveBeenCalled()
    expect(
      addTransceiver.mock.calls.some(
        ([track]) => (track as TestTrack | null)?.kind === "audio"
      )
    ).toBe(false)

    await act(async () => {
      result.current.toggleMicrophone()
    })
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1))

    const micTrack = addTransceiver.mock.calls
      .map(([track]) => track)
      .find((track) => (track as TestTrack | null)?.kind === "audio")
    expect(micTrack).toBeDefined()
    expect(addTransceiver).toHaveBeenCalledWith(
      micTrack,
      expect.objectContaining({ direction: "sendonly" })
    )
    // Regression fence: publishing through addTrack() would allow m-line reuse.
    expect(addTrack).not.toHaveBeenCalled()
    expect(
      pc
        .getTransceivers()
        .find((transceiver) => transceiver.sender.track === micTrack)?.direction
    ).toBe("sendonly")
    expect(result.current.localMicState).toBe("live")
    unmount()
  })

  it("keeps mixed audio and video subscriptions independent across publishers", async () => {
    const { result, socket, pc, unmount } = await connect()
    sendState(
      socket,
      roomState([
        participant("publisher-a", [
          { trackName: "audio-a", kind: "audio" },
          { trackName: "screen-a", kind: "video" },
        ]),
        participant("publisher-b", [
          { trackName: "audio-b", kind: "audio" },
          { trackName: "screen-b", kind: "video" },
        ]),
      ])
    )
    await waitForRemoteTrackRequests(4)

    const stream4 = deliverTrack(pc, "remote-mid-4", "video")
    const stream1 = deliverTrack(pc, "remote-mid-1", "audio")
    const stream3 = deliverTrack(pc, "remote-mid-3", "audio")
    const stream2 = deliverTrack(pc, "remote-mid-2", "video")
    await waitFor(() => {
      const publisherA = result.current.participants.find(
        (entry) => entry.peerId === "publisher-a"
      )
      const publisherB = result.current.participants.find(
        (entry) => entry.peerId === "publisher-b"
      )
      expect(publisherA?.audioStream).toBe(stream1)
      expect(publisherA?.screenShareStream).toBe(stream2)
      expect(publisherB?.audioStream).toBe(stream3)
      expect(publisherB?.screenShareStream).toBe(stream4)
    })
    unmount()
  })

  it("waits for a connected PeerConnection before replaying initial remote media", async () => {
    const { socket, pc, unmount } = await connect()
    pc.connectionState = "new"
    const state = roomState([
      participant(
        "publisher-a",
        [{ trackName: "screen-a", kind: "video" }],
        "session-a",
        true
      ),
    ])

    sendState(socket, state)
    await flushAsync()
    expect(trackRequestNumber).toBe(0)
    expect(
      fetchMock.mock.calls.filter(([input, init]) => {
        if (!String(input).endsWith("/api/sfu/datachannels/new")) return false
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          dataChannels?: Array<{ location?: string }>
        }
        return body.dataChannels?.[0]?.location === "remote"
      })
    ).toHaveLength(0)

    act(() => {
      pc.connectionState = "connected"
      pc.onconnectionstatechange?.()
    })
    await waitForRemoteTrackRequests(1)
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([input, init]) => {
          if (!String(input).endsWith("/api/sfu/datachannels/new")) return false
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            dataChannels?: Array<{ location?: string }>
          }
          return body.dataChannels?.[0]?.location === "remote"
        })
      ).toHaveLength(1)
    )
    unmount()
  })

  it("retries a Human video subscription after a transient track admission failure", async () => {
    const { result, socket, pc, unmount } = await connect()
    transientRemoteTrackResponses = 1
    vi.useFakeTimers()
    sendState(
      socket,
      roomState([
        participant("publisher-a", [{ trackName: "screen-a", kind: "video" }]),
      ])
    )
    await flushAsync()
    expect(trackRequestNumber).toBe(1)
    expect(
      result.current.participants.find(
        (entry) => entry.peerId === "publisher-a"
      )?.screenShareStream
    ).toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
      await flushAsync()
    })
    expect(trackRequestNumber).toBe(2)

    const stream = deliverTrack(pc, "remote-mid-2", "video")
    await flushAsync()
    expect(
      result.current.participants.find(
        (entry) => entry.peerId === "publisher-a"
      )?.screenShareStream
    ).toBe(stream)
    unmount()
  })

  it("does not retry a Human track after a mid has been admitted", async () => {
    const { socket, unmount } = await connect()
    TestPeerConnection.remoteDescriptionFailures = 1
    sendState(
      socket,
      roomState([
        participant("publisher-a", [{ trackName: "screen-a", kind: "video" }]),
      ])
    )
    await waitForRemoteTrackRequests(1)
    await flushAsync()
    vi.useFakeTimers()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000)
      await flushAsync()
    })
    sendState(
      socket,
      roomState([
        participant("publisher-a", [{ trackName: "screen-a", kind: "video" }]),
      ])
    )
    await flushAsync()
    expect(trackRequestNumber).toBe(1)
    unmount()
  })

  it("reconnects when a Human track is admitted without a session description", async () => {
    const { result, socket, unmount } = await connect()
    admittedRemoteTrackResponsesWithoutDescription = 1
    const state = roomState([
      participant("publisher-a", [{ trackName: "screen-a", kind: "video" }]),
    ])
    sendState(socket, state)
    await waitForRemoteTrackRequests(1)
    await waitFor(() => expect(TestPeerConnection.instances).toHaveLength(2))

    expect(trackRequestNumber).toBe(1)
    const newPc = TestPeerConnection.instances[1]
    const newSocket = TestWebSocket.instances[1]
    sendState(newSocket, state)
    await waitForRemoteTrackRequests(2)
    expect(trackRequestNumber).toBe(2)

    const requests = fetchMock.mock.calls
      .filter(([input, init]) => {
        if (!String(input).endsWith("/api/sfu/tracks")) return false
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          tracks?: Array<{ location?: string }>
        }
        return body.tracks?.[0]?.location === "remote"
      })
      .map(
        ([, init]) =>
          JSON.parse(String(init?.body ?? "{}")) as {
            sessionId: string
          }
      )
    expect(requests.map((request) => request.sessionId)).toEqual([
      "subscriber-session-1",
      "subscriber-session-2",
    ])

    const stream = deliverTrack(newPc, "remote-mid-2", "video")
    await waitFor(() =>
      expect(
        result.current.participants.find(
          (entry) => entry.peerId === "publisher-a"
        )?.screenShareStream
      ).toBe(stream)
    )
    unmount()
  })

  it("ignores a delayed event from a rotated publisher session", async () => {
    const { result, socket, pc, unmount } = await connect()
    const oldTrack = { trackName: "screen", kind: "video" } as const
    sendState(
      socket,
      roomState([participant("publisher-a", [oldTrack], "session-old")])
    )
    await waitForRemoteTrackRequests(1)

    sendState(
      socket,
      roomState([participant("publisher-a", [oldTrack], "session-new")])
    )
    await waitForRemoteTrackRequests(2)

    deliverTrack(pc, "remote-mid-1", "video")
    await waitFor(() =>
      expect(
        result.current.participants.find(
          (entry) => entry.peerId === "publisher-a"
        )?.screenShareStream
      ).toBeNull()
    )
    const newStream = deliverTrack(pc, "remote-mid-2", "video")
    await waitFor(() =>
      expect(
        result.current.participants.find(
          (entry) => entry.peerId === "publisher-a"
        )?.screenShareStream
      ).toBe(newStream)
    )
    unmount()
  })

  it("reconnects after a Human track admission times out before allowing retry", async () => {
    const { socket, pc, unmount } = await connect()
    vi.useFakeTimers()
    const state = roomState([
      participant("publisher-a", [{ trackName: "screen-a", kind: "video" }]),
    ])
    sendState(socket, state)
    await flushAsync()
    expect(trackRequestNumber).toBe(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
      await flushAsync()
    })

    expect(pc.connectionState).toBe("closed")
    vi.useRealTimers()
    await waitFor(() => {
      expect(TestPeerConnection.instances).toHaveLength(2)
      expect(TestWebSocket.instances).toHaveLength(2)
    })
    const newPc = TestPeerConnection.instances[1]
    const newSocket = TestWebSocket.instances[1]
    sendState(newSocket, state)
    await flushAsync()
    expect(trackRequestNumber).toBe(2)
    expect(newPc.ontrack).not.toBeNull()
    unmount()
  })

  it("stops after the Room WebSocket retry budget and passively waits for a trigger", async () => {
    const { result, unmount } = await connect()
    await exhaustRoomWebSocketRetryBudget()

    expect(TestWebSocket.instances).toHaveLength(6)
    expect(result.current.connectionStatus).toBe("disconnected")
    expect(result.current.error).toBe("")
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
      await flushAsync()
    })
    expect(TestWebSocket.instances).toHaveLength(6)
    expect(result.current.connectionStatus).toBe("disconnected")
    unmount()
  })

  it("starts one bounded recovery for online and ignores duplicate active triggers", async () => {
    const { result, unmount } = await connect()
    await exhaustRoomWebSocketRetryBudget()

    act(() => {
      window.dispatchEvent(new Event("online"))
      window.dispatchEvent(new Event("online"))
      result.current.retryRoomConnection()
    })
    expect(TestWebSocket.instances).toHaveLength(7)
    expect(result.current.connectionStatus).toBe("reconnecting")

    const recoverySocket = TestWebSocket.instances[6]
    act(() => recoverySocket.onopen?.())
    expect(result.current.connectionStatus).toBe("connected")
    expect(JSON.parse(recoverySocket.sent[0])).toEqual({ type: "resync" })
    act(() => recoverySocket.onclose?.())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(999)
      await flushAsync()
    })
    expect(TestWebSocket.instances).toHaveLength(7)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
      await flushAsync()
    })
    expect(TestWebSocket.instances).toHaveLength(8)
    unmount()
  })

  it("lets an explicit Human retry start one sequence and removes online recovery on unmount", async () => {
    const { result, unmount } = await connect()
    await exhaustRoomWebSocketRetryBudget()

    act(() => result.current.retryRoomConnection())
    act(() => result.current.retryRoomConnection())
    expect(TestWebSocket.instances).toHaveLength(7)
    expect(result.current.connectionStatus).toBe("reconnecting")

    unmount()
    act(() => window.dispatchEvent(new Event("online")))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
      await flushAsync()
    })
    expect(TestWebSocket.instances).toHaveLength(7)
  })

  it("keeps an authoritative Room-expired message terminal", async () => {
    const { result, socket, unmount } = await connect()
    act(() =>
      socket.onmessage?.({
        data: JSON.stringify({ type: "expired" }),
      })
    )
    act(() => socket.onclose?.())

    expect(result.current.connectionStatus).toBe("failed")
    expect(result.current.error).toContain("This room has closed")
    act(() => {
      window.dispatchEvent(new Event("online"))
      result.current.retryRoomConnection()
    })
    expect(TestWebSocket.instances).toHaveLength(1)
    unmount()
  })

  it("clears old bindings on PeerConnection replacement before accepting the new session", async () => {
    const { result, socket, pc: oldPc, unmount } = await connect()
    const state = roomState([
      participant("publisher-a", [{ trackName: "screen-a", kind: "video" }]),
    ])
    sendState(socket, state)
    await waitForRemoteTrackRequests(1)

    oldPc.connectionState = "disconnected"
    act(() => oldPc.onconnectionstatechange?.())
    await waitFor(() => expect(TestPeerConnection.instances).toHaveLength(2))
    const newPc = TestPeerConnection.instances[1]
    const newSocket = TestWebSocket.instances[1]
    deliverTrack(oldPc, "remote-mid-1", "video")
    expect(
      result.current.participants.find(
        (entry) => entry.peerId === "publisher-a"
      )?.screenShareStream
    ).toBeNull()

    sendState(newSocket, state)
    await waitForRemoteTrackRequests(2)
    const newStream = deliverTrack(newPc, "remote-mid-2", "video")
    await waitFor(() =>
      expect(
        result.current.participants.find(
          (entry) => entry.peerId === "publisher-a"
        )?.screenShareStream
      ).toBe(newStream)
    )
    unmount()
  })

  it("treats a newly published file channel as an independent retryable attempt", async () => {
    const { socket, unmount } = await connect()
    const state = roomState([
      participant("publisher-a", [], "session-a", true),
      participant("publisher-b", [], "session-b", true),
    ])
    sendState(socket, state)
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([input]) =>
          String(input).endsWith("/api/sfu/datachannels/new")
        )
      ).toHaveLength(3)
    )
    const channels = TestPeerConnection.instances[0].createdChannels
    const remoteA = channels.find((channel) =>
      channel.name.includes("files-publisher-a-subscriber")
    )
    const remoteB = channels.find((channel) =>
      channel.name.includes("files-publisher-b-subscriber")
    )
    expect(remoteA?.send).toHaveBeenCalledWith("ack")
    expect(remoteB?.send).toHaveBeenCalledWith("ack")
    remoteA?.emit("close")

    sendState(socket, state)
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([input]) =>
          String(input).endsWith("/api/sfu/datachannels/new")
        )
      ).toHaveLength(4)
    )
    expect(remoteB?.send).toHaveBeenCalledTimes(1)
    unmount()
  })

  it("cleans up a file channel that never opens and allows a later retry", async () => {
    let channelNumber = 0
    TestPeerConnection.channelFactory = (channel) => {
      if (channel.name.includes("subscriber")) {
        channelNumber += 1
        if (channelNumber === 1) channel.readyState = "connecting"
      }
    }
    const { socket, unmount } = await connect()
    vi.useFakeTimers()
    const state = roomState([participant("publisher-a", [], "session-a", true)])
    sendState(socket, state)
    await flushAsync()
    expect(
      fetchMock.mock.calls.filter(([input]) =>
        String(input).endsWith("/api/sfu/datachannels/new")
      )
    ).toHaveLength(2)
    const firstAttempt = TestPeerConnection.instances[0].createdChannels.find(
      (channel) => channel.name.includes("subscriber")
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(firstAttempt?.close).toHaveBeenCalled()
    sendState(socket, state)
    await flushAsync()
    expect(
      fetchMock.mock.calls.filter(([input]) =>
        String(input).endsWith("/api/sfu/datachannels/new")
      )
    ).toHaveLength(3)
    unmount()
  })

  it("cleans up a pre-ready file channel error and retries without affecting another subscriber", async () => {
    let channelNumber = 0
    TestPeerConnection.channelFactory = (channel) => {
      if (channel.name.includes("subscriber")) {
        channelNumber += 1
        if (channelNumber === 1) channel.readyState = "connecting"
      }
    }
    const { socket, unmount } = await connect()
    const state = roomState([
      participant("publisher-a", [], "session-a", true),
      participant("publisher-b", [], "session-b", true),
    ])
    sendState(socket, state)
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([input]) =>
          String(input).endsWith("/api/sfu/datachannels/new")
        )
      ).toHaveLength(3)
    )
    const channels = TestPeerConnection.instances[0].createdChannels.filter(
      (channel) => channel.name.includes("subscriber")
    )
    channels[0].emit("error")
    expect(channels[0].close).toHaveBeenCalled()
    expect(channels[1].send).toHaveBeenCalledWith("ack")

    sendState(socket, state)
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([input]) =>
          String(input).endsWith("/api/sfu/datachannels/new")
        )
      ).toHaveLength(4)
    )
    unmount()
  })

  it("orders a received file by Room sequence anchor despite sender clock skew", async () => {
    const { result, socket, unmount } = await connect()
    const state = roomState([participant("publisher-a", [], "session-a", true)])
    sendState(socket, state)
    await waitFor(() =>
      expect(
        TestPeerConnection.instances[0].createdChannels.filter((channel) =>
          channel.name.includes("subscriber")
        )
      ).toHaveLength(1)
    )
    const channel = TestPeerConnection.instances[0].createdChannels.find(
      (candidate) => candidate.name.includes("subscriber")
    )!
    const createObjectUrl = vi.fn(() => "blob:file-1")
    const revokeObjectUrl = vi.fn()
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectUrl,
    })
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectUrl,
    })

    vi.useFakeTimers()
    vi.setSystemTime(30_000)
    act(() =>
      socket.onmessage?.({
        data: JSON.stringify({
          type: "message",
          message: {
            id: "text-1",
            peerId: "publisher-a",
            name: "publisher-a",
            kind: "human",
            type: "text",
            text: "later text",
            createdAt: 1,
            sequence: 1,
          },
        }),
      })
    )
    vi.setSystemTime(60_000)
    act(() =>
      channel.emit("message", {
        data: JSON.stringify({
          type: "file-start",
          id: "file-1",
          name: "first.txt",
          mime: "text/plain",
          size: 3,
          afterSequence: 0,
        }),
      })
    )
    act(() => {
      channel.emit("message", { data: new Uint8Array([1, 2, 3]).buffer })
      channel.emit("message", {
        data: JSON.stringify({ type: "file-end", id: "file-1" }),
      })
    })

    expect(result.current.messages.map((message) => message.messageId)).toEqual(
      ["file-1", "text-1"]
    )
    expect(createObjectUrl).toHaveBeenCalledTimes(1)
    unmount()
  })

  it("keeps a file after its sender anchor when the receiver Room socket is behind", async () => {
    const { result, socket, unmount } = await connect()
    const state = roomState([participant("publisher-a", [], "session-a", true)])
    state.messages = [1, 2, 3].map((sequence) => ({
      id: `text-${sequence}`,
      peerId: "publisher-a",
      name: "publisher-a",
      kind: "human" as const,
      type: "text" as const,
      text: `message ${sequence}`,
      createdAt: sequence,
      sequence,
    }))
    sendState(socket, state)
    await waitFor(() =>
      expect(
        TestPeerConnection.instances[0].createdChannels.filter((channel) =>
          channel.name.includes("subscriber")
        )
      ).toHaveLength(1)
    )
    const channel = TestPeerConnection.instances[0].createdChannels.find(
      (candidate) => candidate.name.includes("subscriber")
    )!
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:file-behind"),
    })

    act(() =>
      channel.emit("message", {
        data: JSON.stringify({
          type: "file-start",
          id: "file-behind",
          name: "behind.txt",
          mime: "text/plain",
          size: 3,
          afterSequence: 5,
        }),
      })
    )
    act(() => {
      channel.emit("message", { data: new Uint8Array([1, 2, 3]).buffer })
      channel.emit("message", {
        data: JSON.stringify({ type: "file-end", id: "file-behind" }),
      })
    })

    for (const sequence of [4, 5])
      act(() =>
        socket.onmessage?.({
          data: JSON.stringify({
            type: "message",
            message: {
              id: `text-${sequence}`,
              peerId: "publisher-a",
              name: "publisher-a",
              kind: "human",
              type: "text",
              text: `message ${sequence}`,
              createdAt: sequence,
              sequence,
            },
          }),
        })
      )

    expect(result.current.messages.map((message) => message.messageId)).toEqual(
      ["text-1", "text-2", "text-3", "text-4", "text-5", "file-behind"]
    )
    unmount()
  })

  it("anchors a human file after the latest Agent attachment sequence", async () => {
    const { result, socket, pc, unmount } = await connect()
    const state = roomState([participant("publisher-a", [], "session-a", true)])
    state.messages = [
      {
        id: "text-1",
        peerId: "publisher-a",
        name: "publisher-a",
        kind: "human",
        type: "text",
        text: "before attachment",
        createdAt: 1,
        sequence: 1,
      },
    ]
    state.attachments = [
      {
        id: "agent-attachment-2",
        senderId: "agent-1",
        senderName: "Agent",
        senderKind: "agent",
        fileName: "artifact.txt",
        mimeType: "text/plain",
        size: 1,
        sequence: 2,
        createdAt: 2,
      },
    ]
    sendState(socket, state)

    const localChannel = pc.createdChannels.find(
      (channel) => channel.name === "files-human-local"
    )!
    const file = {
      name: "human.txt",
      type: "text/plain",
      size: 1,
      slice: () => ({
        arrayBuffer: () => Promise.resolve(new Uint8Array([1]).buffer),
      }),
    } as unknown as File

    await act(async () => {
      await result.current.sendFileMessage(file)
    })

    const fileStart = localChannel.send.mock.calls
      .map(([data]) =>
        typeof data === "string" && data.includes('"type":"file-start"')
          ? JSON.parse(data)
          : undefined
      )
      .find((message) => message?.id)
    expect(fileStart).toMatchObject({
      type: "file-start",
      afterSequence: 2,
    })
    expect(
      buildRoomTimeline(
        result.current.messages,
        result.current.attachments
      ).map((item) => item.message?.messageId ?? item.attachment?.id)
    ).toEqual(["text-1", "agent-attachment-2", fileStart.id])
    expect(
      result.current.attachments.map((attachment) => attachment.id)
    ).toEqual(["agent-attachment-2"])
    unmount()
  })

  it("orders queued files by actual transfer start around an intervening Room text", async () => {
    const { result, socket, pc, unmount } = await connect()
    const localChannel = pc.createdChannels.find(
      (channel) => channel.name === "files-human-local"
    )!
    const createObjectUrl = vi.fn((file: File) => `blob:${file.name}`)
    const revokeObjectUrl = vi.fn()
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectUrl,
    })
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectUrl,
    })
    vi.spyOn(crypto, "randomUUID")
      .mockReturnValueOnce("file-a")
      .mockReturnValueOnce("file-b")
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    localChannel.bufferedAmount = 256 * 1024 + 1
    const fileA = {
      name: "a.txt",
      type: "text/plain",
      size: 1,
      slice: () => ({
        arrayBuffer: () => Promise.resolve(new Uint8Array([1]).buffer),
      }),
    } as unknown as File
    const fileB = {
      name: "b.txt",
      type: "text/plain",
      size: 1,
      slice: () => ({
        arrayBuffer: () => Promise.resolve(new Uint8Array([2]).buffer),
      }),
    } as unknown as File

    const firstSend = result.current.sendFileMessage(fileA)
    await flushAsync()
    expect(localChannel.send).toHaveBeenCalledWith(
      JSON.stringify({
        type: "file-start",
        id: "file-a",
        name: "a.txt",
        mime: "text/plain",
        size: 1,
        afterSequence: 0,
      })
    )

    const secondSend = result.current.sendFileMessage(fileB)
    vi.setSystemTime(2000)
    act(() =>
      socket.onmessage?.({
        data: JSON.stringify({
          type: "message",
          message: {
            id: "text-between",
            peerId: "human-other",
            name: "Other",
            kind: "human",
            type: "text",
            text: "between files",
            createdAt: 2000,
            sequence: 1,
          },
        }),
      })
    )

    vi.setSystemTime(3000)
    localChannel.bufferedAmount = 0
    await act(async () => {
      localChannel.emit("bufferedamountlow")
      await firstSend
      await secondSend
    })

    expect(
      localChannel.send.mock.calls
        .map(([data]) =>
          typeof data === "string" && data.includes('"type":"file-start"')
            ? JSON.parse(data)
            : undefined
        )
        .filter(Boolean)
        .map((message) => ({
          id: message.id,
          afterSequence: message.afterSequence,
        }))
    ).toEqual([
      { id: "file-a", afterSequence: 0 },
      { id: "file-b", afterSequence: 1 },
    ])
    expect(result.current.messages.map((message) => message.messageId)).toEqual(
      ["file-a", "text-between", "file-b"]
    )
    unmount()
  })
})
