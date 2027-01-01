import type { ComponentProps } from "react"

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import RoomAppHost from "./RoomAppHost"
import {
  EMPTY_ROOM_APP_CATALOG,
  parseRoomAppCatalog,
  setProductionRoomAppCatalog,
} from "../common/roomApp"
import type {
  RoomAppDefinition,
  RoomAppAgentRequestEnvelope,
  RoomAppParticipantProjection,
  RoomAppUnicastEnvelope,
  RoomAppUnicastResult,
  RoomAppTransportEnvelope,
} from "../common/roomApp"
import { RoomAppTransportDiagnosticTrace } from "../common/roomAppTransportDiagnostics"

class TestPort {
  onmessage: ((event: MessageEvent) => void) | null = null
  postMessage = vi.fn()
  start = vi.fn()
  close = vi.fn()

  emit(data: unknown) {
    this.onmessage?.({ data } as MessageEvent)
  }
}

let lastChannel: { port1: TestPort; port2: TestPort } | null = null

class TestMessageChannel {
  port1 = new TestPort()
  port2 = new TestPort()

  constructor() {
    lastChannel = this
  }
}

const app = {
  id: "test-app",
  label: "Test App",
  url: "https://room-apps.free4.chat/test-app",
  origin: "https://room-apps.free4.chat",
} as const

const self: RoomAppParticipantProjection = {
  participantId: "human-a",
  name: "Alice",
  kind: "human",
}

const participants = [
  self,
  { participantId: "human-b", name: "Bob", kind: "human" as const },
]

afterEach(() => {
  lastChannel = null
  setProductionRoomAppCatalog(EMPTY_ROOM_APP_CATALOG)
  vi.unstubAllGlobals()
})

describe("RoomAppHost", () => {
  beforeEach(() => setProductionRoomAppCatalog([app]))

  it("records a missing originating Agent while keeping the App error bounded", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const appInstanceId = "generated:123e4567-e89b-12d3-a456-426614174000"
    const trace = new RoomAppTransportDiagnosticTrace(() => "browser-one")
    trace.enable()
    const rendered = render(
      <RoomAppHost
        app={{
          ...app,
          source: "generated",
          srcDoc: "<main>generated app</main>",
        }}
        appInstanceId={appInstanceId}
        generatedAppBundleRevision={3}
        generatedAppTaskRequestId="task-a"
        self={self}
        participants={participants}
        subscribe={() => () => undefined}
        send={() => "sent"}
        subscribeUnicast={() => () => undefined}
        subscribeUnicastResults={() => () => undefined}
        sendUnicast={() => "sent"}
        recordTransportDiagnostic={(fields) => trace.record(fields)}
        onClose={() => undefined}
      />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    const port = lastChannel!.port1
    act(() => {
      port.emit({
        type: "ready",
        appInstanceId,
        handshakeToken: bootstrap.handshakeToken,
      })
      port.emit({
        type: "capabilityRequest",
        appInstanceId,
        bundleRevision: 3,
        requestId: "request-1",
        capabilityId: "printer_status",
        operation: "observe",
      })
    })

    expect(port.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "capability_result",
        result: expect.objectContaining({ ok: false, error: "unavailable" }),
      })
    )
    expect(trace.read().at(-1)).toMatchObject({
      component: "room_app_host",
      transition: "rejected",
      reason: "originating_agent_missing",
    })
    rendered.unmount()
  })

  it("reports the first ready App engagement once without sending into the Room", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const onMilestone = vi.fn()
    const onEngaged = vi.fn()
    const send = vi.fn(() => "sent" as const)
    const sendUnicast = vi.fn(() => "sent" as const)
    const rendered = render(
      <RoomAppHost
        app={app}
        appInstanceId="test-app:room"
        self={self}
        participants={participants}
        subscribe={() => () => undefined}
        send={send}
        subscribeUnicast={() => () => undefined}
        subscribeUnicastResults={() => () => undefined}
        sendUnicast={sendUnicast}
        onClose={() => undefined}
        onMilestone={onMilestone}
        onEngaged={onEngaged}
      />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    const port = lastChannel!.port1

    act(() => {
      port.emit({
        type: "milestone",
        appInstanceId: "test-app:room",
        milestone: "engaged",
      })
      port.emit({
        type: "ready",
        appInstanceId: "test-app:room",
        handshakeToken: bootstrap.handshakeToken,
      })
      port.emit({
        type: "milestone",
        appInstanceId: "test-app:room",
        milestone: "engaged",
      })
      port.emit({
        type: "milestone",
        appInstanceId: "test-app:room",
        milestone: "engaged",
      })
    })

    act(() => {
      port.emit({ type: "milestone" })
      for (const mode of ["solo", "solo", "duo", "team", "classic", "extra"])
        port.emit({ type: "milestone", milestone: "round_completed", mode })
    })
    expect(onMilestone).toHaveBeenCalledTimes(4)
    expect(onMilestone).toHaveBeenNthCalledWith(
      2,
      "test-app",
      "round_completed",
      "duo"
    )
    expect(onEngaged).toHaveBeenCalledTimes(1)
    expect(onEngaged).toHaveBeenCalledWith("test-app")
    expect(send).not.toHaveBeenCalled()
    expect(sendUnicast).not.toHaveBeenCalled()
    rendered.unmount()
  })

  it("copies an App invite in fullscreen without replacing its iframe or port", async () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const onInvite = vi.fn().mockResolvedValue(true)
    const props = {
      app,
      appInstanceId: "test-app:room",
      self,
      participants,
      subscribe: () => () => undefined,
      send: () => "sent" as const,
      subscribeUnicast: () => () => undefined,
      subscribeUnicastResults: () => () => undefined,
      sendUnicast: () => "sent" as const,
      onClose: () => undefined,
      onInvite,
    }
    const rendered = render(<RoomAppHost {...props} isFullscreen={false} />)
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const port = lastChannel!.port1

    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }))
    rendered.rerender(<RoomAppHost {...props} isFullscreen />)
    fireEvent.click(
      screen.getByRole("button", { name: "Invite to this activity" })
    )

    expect(await screen.findByText("Copied!")).toBeInTheDocument()
    expect(onInvite).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("room-app-host")).toHaveAttribute(
      "data-layout",
      "fullscreen"
    )
    expect(screen.getByTestId("room-app-iframe")).toBe(iframe)
    expect(lastChannel!.port1).toBe(port)
    expect(port.close).not.toHaveBeenCalled()
  })

  it("toggles generic host layout without replacing the iframe or MessagePort", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const onToggleFullscreen = vi.fn()
    const props = {
      app,
      appInstanceId: "test-app:room",
      self,
      participants,
      subscribe: () => () => undefined,
      send: () => "sent" as const,
      subscribeUnicast: () => () => undefined,
      subscribeUnicastResults: () => () => undefined,
      sendUnicast: () => "sent" as const,
      onClose: () => undefined,
      onToggleFullscreen,
    }
    const rendered = render(<RoomAppHost {...props} isFullscreen={false} />)
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const port = lastChannel!.port1

    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }))
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1)
    rendered.rerender(<RoomAppHost {...props} isFullscreen />)

    expect(screen.getByTestId("room-app-host")).toHaveAttribute(
      "data-layout",
      "fullscreen"
    )
    expect(
      screen.getByRole("button", { name: "Exit fullscreen" })
    ).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByTestId("room-app-iframe")).toBe(iframe)
    expect(lastChannel!.port1).toBe(port)
    expect(port.close).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "Exit fullscreen" }))
    rendered.rerender(<RoomAppHost {...props} isFullscreen={false} />)
    expect(screen.getByTestId("room-app-host")).toHaveAttribute(
      "data-layout",
      "stage"
    )
    expect(screen.getByTestId("room-app-iframe")).toBe(iframe)
    expect(lastChannel!.port1).toBe(port)
    expect(port.close).not.toHaveBeenCalled()
  })

  it("sandboxes an allowlisted App and establishes an owned MessagePort", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const onReady = vi.fn()
    const onClose = vi.fn()
    const subscribe = vi.fn(() => () => undefined)
    const send = vi.fn(() => "sent" as const)
    const sendUnicast = vi.fn(
      (
        _requestId: string,
        _targetParticipantId: string,
        _appInstanceId: string,
        _payload: Record<string, unknown>
      ) => "sent" as const
    )
    const rendered = render(
      <RoomAppHost
        app={app}
        appInstanceId="test-app:room"
        self={self}
        participants={participants}
        subscribe={subscribe}
        send={send}
        onReady={onReady}
        subscribeUnicast={() => () => undefined}
        subscribeUnicastResults={() => () => undefined}
        sendUnicast={sendUnicast}
        onClose={onClose}
      />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-downloads")
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin")
    expect(iframe.getAttribute("allow")).toBe("")
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer")
    expect(iframe.src).toContain(app.url)

    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    expect(frameWindow.postMessage).toHaveBeenCalledTimes(1)
    const [bootstrap, targetOrigin, ports] =
      frameWindow.postMessage.mock.calls[0]
    expect(targetOrigin).toBe("*")
    expect(bootstrap).toMatchObject({
      type: "room-app-bootstrap",
      appInstanceId: "test-app:room",
    })
    expect(bootstrap).not.toHaveProperty("token")
    expect(bootstrap).not.toHaveProperty("participantToken")
    expect(ports).toHaveLength(1)
    expect(lastChannel).not.toBeNull()

    act(() => {
      lastChannel!.port1.emit({
        type: "ready",
        appInstanceId: "test-app:room",
        handshakeToken: bootstrap.handshakeToken,
      })
    })
    expect(lastChannel!.port1.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "ready",
        appInstanceId: "test-app:room",
        self,
        participants,
      })
    )
    expect(onReady).toHaveBeenCalledTimes(1)
    expect(onReady).toHaveBeenCalledWith("test-app")
    act(() => {
      lastChannel!.port1.emit({
        type: "ready",
        appInstanceId: "test-app:room",
        handshakeToken: bootstrap.handshakeToken,
      })
    })
    expect(onReady).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    expect(onClose).toHaveBeenCalledTimes(1)
    rendered.unmount()
    expect(lastChannel!.port1.close).toHaveBeenCalled()
    expect(subscribe).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
  })

  it("delegates only clipboard-write to an opted-in curated App", () => {
    const optedIn = { ...app, clipboardWrite: true } as const
    setProductionRoomAppCatalog([optedIn])
    render(
      <RoomAppHost
        app={optedIn}
        appInstanceId="test-app:room"
        self={self}
        participants={participants}
        subscribe={() => () => undefined}
        send={() => "sent"}
        subscribeUnicast={() => () => undefined}
        subscribeUnicastResults={() => () => undefined}
        sendUnicast={() => "sent"}
        onClose={() => undefined}
      />
    )

    const iframe = screen.getByTestId("room-app-iframe")
    expect(iframe).toHaveAttribute("sandbox", "allow-scripts allow-downloads")
    expect(iframe).toHaveAttribute("allow", "clipboard-write")
    expect(iframe.getAttribute("allow")).not.toContain("clipboard-read")
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin")
  })

  it("keeps clipboard-write disabled for generated Apps and rejects invented metadata", () => {
    const generated = {
      id: "generated:task-1",
      label: "Task App",
      url: "https://room-apps.free4.chat/generated",
      origin: "https://room-apps.free4.chat",
      source: "generated" as const,
      srcDoc: "<main>Task</main>",
    }
    const props = {
      app: generated,
      appInstanceId: generated.id,
      self,
      participants,
      subscribe: () => () => undefined,
      send: () => "sent" as const,
      subscribeUnicast: () => () => undefined,
      subscribeUnicastResults: () => () => undefined,
      sendUnicast: () => "sent" as const,
      onClose: () => undefined,
    }
    const rendered = render(<RoomAppHost {...props} />)
    const generatedIframe = screen.getByTestId("room-app-iframe")
    expect(generatedIframe).toHaveAttribute("sandbox", "allow-scripts")
    expect(generatedIframe.getAttribute("sandbox")).not.toContain(
      "allow-downloads"
    )
    expect(generatedIframe.getAttribute("sandbox")).not.toContain(
      "allow-same-origin"
    )
    expect(generatedIframe).toHaveAttribute("allow", "")
    rendered.unmount()

    const malformed = {
      ...generated,
      clipboardWrite: true,
    } as unknown as RoomAppDefinition
    render(<RoomAppHost {...props} app={malformed} />)
    expect(screen.queryByTestId("room-app-iframe")).not.toBeInTheDocument()
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This Room App is not allowlisted."
    )
  })

  it("does not grant a capability absent from the current curated allowlist", () => {
    const optedIn = { ...app, clipboardWrite: true } as const
    render(
      <RoomAppHost
        app={optedIn}
        appInstanceId="test-app:room"
        self={self}
        participants={participants}
        subscribe={() => () => undefined}
        send={() => "sent"}
        subscribeUnicast={() => () => undefined}
        subscribeUnicastResults={() => () => undefined}
        sendUnicast={() => "sent"}
        onClose={() => undefined}
      />
    )
    expect(screen.queryByTestId("room-app-iframe")).not.toBeInTheDocument()
  })

  it("counts only THIS Human's accepted generated-state update as engagement", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    let generatedStateListener:
      | ((message: {
          appInstanceId: string
          revision: number
          state: Record<string, unknown>
          sourceParticipantId?: string
        }) => void)
      | undefined
    const subscribeGeneratedState = vi.fn(
      (listener: typeof generatedStateListener) => {
        generatedStateListener = listener
        return () => undefined
      }
    )
    const onEngaged = vi.fn()
    render(
      <RoomAppHost
        app={app}
        appInstanceId="test-app:room"
        self={self}
        participants={participants}
        subscribe={() => () => undefined}
        send={() => "sent"}
        subscribeUnicast={() => () => undefined}
        subscribeUnicastResults={() => () => undefined}
        sendUnicast={() => "sent" as const}
        subscribeGeneratedState={subscribeGeneratedState}
        onReady={() => undefined}
        onEngaged={onEngaged}
        onClose={() => undefined}
      />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const port = lastChannel!.port1
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]

    // Mount, bootstrap, hydration and another Human's change are NOT this
    // browser's engagement.
    act(() => {
      port.emit({
        type: "ready",
        appInstanceId: "test-app:room",
        handshakeToken: bootstrap.handshakeToken,
      })
    })
    expect(onEngaged).not.toHaveBeenCalled()

    act(() => {
      generatedStateListener?.({
        appInstanceId: "test-app:room",
        revision: 1,
        state: { count: 1 },
        sourceParticipantId: "human-b",
      })
    })
    expect(onEngaged).not.toHaveBeenCalled()

    // A revision-less reconciliation (initial GET / reconnect) carries no
    // source participant at all and must stay silent.
    act(() => {
      generatedStateListener?.({
        appInstanceId: "test-app:room",
        revision: 2,
        state: { count: 2 },
      })
    })
    expect(onEngaged).not.toHaveBeenCalled()

    // This Human's own update reached the Room authority, was persisted, and
    // was broadcast back with this participant as its source.
    act(() => {
      generatedStateListener?.({
        appInstanceId: "test-app:room",
        revision: 3,
        state: { count: 3 },
        sourceParticipantId: "human-a",
      })
    })
    expect(onEngaged).toHaveBeenCalledTimes(1)
    expect(onEngaged).toHaveBeenCalledWith("test-app")

    // Further local interactions never re-report for this resident App.
    act(() => {
      generatedStateListener?.({
        appInstanceId: "test-app:room",
        revision: 4,
        state: { count: 4 },
        sourceParticipantId: "human-a",
      })
      generatedStateListener?.({
        appInstanceId: "test-app:room",
        revision: 5,
        state: { count: 5 },
        sourceParticipantId: "human-a",
      })
    })
    expect(onEngaged).toHaveBeenCalledTimes(1)
  })

  it("never counts another App instance's update, and never replaces its iframe", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    let generatedStateListener:
      | ((message: {
          appInstanceId: string
          revision: number
          state: Record<string, unknown>
          sourceParticipantId?: string
        }) => void)
      | undefined
    const subscribeGeneratedState = vi.fn(
      (listener: typeof generatedStateListener) => {
        generatedStateListener = listener
        return () => undefined
      }
    )
    const onEngaged = vi.fn()
    render(
      <RoomAppHost
        app={app}
        appInstanceId="test-app:room"
        self={self}
        participants={participants}
        subscribe={() => () => undefined}
        send={() => "sent"}
        subscribeUnicast={() => () => undefined}
        subscribeUnicastResults={() => () => undefined}
        sendUnicast={() => "sent" as const}
        subscribeGeneratedState={subscribeGeneratedState}
        onReady={() => undefined}
        onEngaged={onEngaged}
        onClose={() => undefined}
      />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const port = lastChannel!.port1
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    act(() => {
      port.emit({
        type: "ready",
        appInstanceId: "test-app:room",
        handshakeToken: bootstrap.handshakeToken,
      })
    })

    act(() => {
      generatedStateListener?.({
        appInstanceId: "other-app:room",
        revision: 9,
        state: { count: 9 },
        sourceParticipantId: "human-a",
      })
    })
    expect(onEngaged).not.toHaveBeenCalled()
    expect(screen.getByTestId("room-app-iframe")).toBe(iframe)
    expect(lastChannel!.port1).toBe(port)
  })

  it("reconciles a higher shared-state revision without replacing the iframe", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    let generatedStateListener:
      | ((message: {
          appInstanceId: string
          revision: number
          state: Record<string, unknown>
        }) => void)
      | undefined
    const subscribeGeneratedState = vi.fn(
      (listener: typeof generatedStateListener) => {
        generatedStateListener = listener
        return () => undefined
      }
    )
    const props = {
      app,
      appInstanceId: "test-app:room",
      self,
      participants,
      subscribe: () => () => undefined,
      send: () => "sent" as const,
      subscribeUnicast: () => () => undefined,
      subscribeUnicastResults: () => () => undefined,
      sendUnicast: () => "sent" as const,
      subscribeGeneratedState,
      onClose: () => undefined,
    }
    const rendered = render(
      <RoomAppHost
        {...props}
        sharedState={{ revision: 5, state: { items: ["old"] } }}
      />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const port = lastChannel!.port1
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    act(() => {
      port.emit({
        type: "ready",
        appInstanceId: "test-app:room",
        handshakeToken: bootstrap.handshakeToken,
      })
    })
    const initialPostCount = port.postMessage.mock.calls.length

    act(() => {
      rendered.rerender(
        <RoomAppHost
          {...props}
          sharedState={{ revision: 6, state: { items: ["new"] } }}
        />
      )
    })
    expect(screen.getByTestId("room-app-iframe")).toBe(iframe)
    expect(lastChannel!.port1).toBe(port)
    expect(port.postMessage.mock.calls.length).toBeGreaterThan(initialPostCount)
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: "shared_state",
      appInstanceId: "test-app:room",
      revision: 6,
      state: { items: ["new"] },
    })

    act(() => {
      generatedStateListener?.({
        appInstanceId: "test-app:room",
        revision: 7,
        state: { items: ["latest"] },
      })
    })
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: "shared_state",
      appInstanceId: "test-app:room",
      revision: 7,
      state: { items: ["latest"] },
    })
  })

  it("forwards a generated App shared-state write with its current canonical revision", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const sendGeneratedState = vi.fn(() => true)
    render(
      <RoomAppHost
        app={{
          ...app,
          source: "generated",
          srcDoc: "<main>generated app</main>",
        }}
        appInstanceId="generated:123e4567-e89b-12d3-a456-426614174000"
        self={self}
        participants={participants}
        subscribe={() => () => undefined}
        send={() => "sent"}
        subscribeUnicast={() => () => undefined}
        subscribeUnicastResults={() => () => undefined}
        sendUnicast={() => "sent"}
        sharedState={{ revision: 3, state: { status: "old" } }}
        sendGeneratedState={sendGeneratedState}
        onClose={() => undefined}
      />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    const port = lastChannel!.port1
    act(() => {
      port.emit({
        type: "ready",
        appInstanceId: "generated:123e4567-e89b-12d3-a456-426614174000",
        handshakeToken: bootstrap.handshakeToken,
      })
      port.emit({
        type: "sendGeneratedState",
        appInstanceId: "generated:123e4567-e89b-12d3-a456-426614174000",
        expectedRevision: 3,
        state: { status: "Human A changed it" },
      })
    })
    expect(sendGeneratedState).toHaveBeenCalledWith(
      "generated:123e4567-e89b-12d3-a456-426614174000",
      3,
      { status: "Human A changed it" }
    )
  })

  it("rejects malformed or wrong-instance messages and forwards bounded lanes", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const send = vi.fn(() => "sent" as const)
    const sendUnicast = vi.fn(() => "sent" as const)
    render(
      <RoomAppHost
        app={app}
        appInstanceId="test-app:room"
        self={self}
        participants={participants}
        subscribe={() => () => undefined}
        send={send}
        subscribeUnicast={() => () => undefined}
        subscribeUnicastResults={() => () => undefined}
        sendUnicast={sendUnicast}
        onClose={() => undefined}
      />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    const port = lastChannel!.port1
    act(() => {
      port.emit({ type: "bogus", appInstanceId: "test-app:room" })
    })
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", error: "unsupported_message" })
    )
    act(() => {
      port.emit({
        type: "ready",
        appInstanceId: "other:room",
        handshakeToken: bootstrap.handshakeToken,
      })
    })
    expect(send).not.toHaveBeenCalled()
    act(() => {
      port.emit({
        type: "ready",
        appInstanceId: "test-app:room",
        handshakeToken: bootstrap.handshakeToken,
      })
      port.emit({
        type: "sendReliable",
        appInstanceId: "test-app:room",
        payload: { type: "update", points: [[1, 2]] },
      })
    })
    expect(send).toHaveBeenCalledWith("reliable", "test-app:room", {
      type: "update",
      points: [[1, 2]],
    })
    act(() => {
      port.emit({
        type: "sendReliableTo",
        appInstanceId: "test-app:room",
        requestId: "private_request_1",
        targetParticipantId: "human-b",
        payload: { type: "private", word: "otter" },
      })
      port.emit({
        type: "sendReliableTo",
        appInstanceId: "test-app:room",
        requestId: "private_request_1",
        targetParticipantId: "human-b",
        payload: { type: "private", word: "duplicate" },
      })
    })
    expect(sendUnicast).toHaveBeenCalledWith(
      "private_request_1",
      "human-b",
      "test-app:room",
      { type: "private", word: "otter" }
    )
    expect(sendUnicast).toHaveBeenCalledTimes(1)
    expect(port.postMessage).toHaveBeenCalledWith({
      type: "error",
      appInstanceId: "test-app:room",
      requestId: "private_request_1",
      error: "duplicate_request_id",
    })
  })

  it("keeps unavailable broadcast errors distinct from an actual unicast rate limit", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    let resultListener: ((result: RoomAppUnicastResult) => void) | undefined
    const subscribeUnicastResults = vi.fn((next: typeof resultListener) => {
      resultListener = next
      return () => undefined
    })
    const send = vi.fn(() => "delivery_unavailable" as const)
    const sendUnicast = vi
      .fn()
      .mockReturnValueOnce("sent" as const)
      .mockReturnValueOnce("rate_limited" as const)
    render(
      <RoomAppHost
        app={app}
        appInstanceId="test-app:room"
        self={self}
        participants={participants}
        subscribe={() => () => undefined}
        send={send}
        subscribeUnicast={() => () => undefined}
        subscribeUnicastResults={subscribeUnicastResults}
        sendUnicast={sendUnicast}
        onClose={() => undefined}
      />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    const port = lastChannel!.port1
    act(() => {
      port.emit({
        type: "ready",
        appInstanceId: "test-app:room",
        handshakeToken: bootstrap.handshakeToken,
      })
      port.emit({
        type: "sendReliableTo",
        appInstanceId: "test-app:room",
        requestId: "req-A",
        targetParticipantId: "human-b",
        payload: { type: "secret", word: "otter" },
      })
      port.emit({
        type: "sendReliableTo",
        appInstanceId: "test-app:room",
        requestId: "req-B",
        targetParticipantId: "human-c",
        payload: { type: "secret", word: "fox" },
      })
      port.emit({
        type: "sendReliable",
        appInstanceId: "test-app:room",
        payload: { type: "update" },
      })
    })

    expect(port.postMessage).toHaveBeenCalledWith({
      type: "error",
      appInstanceId: "test-app:room",
      requestId: "req-B",
      error: "rate_limited",
    })
    expect(port.postMessage).toHaveBeenCalledWith({
      type: "error",
      appInstanceId: "test-app:room",
      error: "delivery_unavailable",
    })
    expect(sendUnicast).toHaveBeenCalledTimes(2)

    act(() => {
      resultListener?.({
        requestId: "req-A",
        appInstanceId: "test-app:room",
        ok: true,
      })
    })
    expect(port.postMessage).toHaveBeenCalledWith({
      type: "unicast_result",
      requestId: "req-A",
      appInstanceId: "test-app:room",
      ok: true,
    })
  })

  it("forwards remote lanes and emits participant lifecycle changes", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    let listener: ((message: RoomAppTransportEnvelope) => void) | undefined
    let unicastListener: ((message: RoomAppUnicastEnvelope) => void) | undefined
    let resultListener: ((result: RoomAppUnicastResult) => void) | undefined
    const subscribe = vi.fn((next: typeof listener) => {
      listener = next
      return () => undefined
    })
    const subscribeUnicast = vi.fn((next: typeof unicastListener) => {
      unicastListener = next
      return () => undefined
    })
    const subscribeUnicastResults = vi.fn((next: typeof resultListener) => {
      resultListener = next
      return () => undefined
    })
    const sendUnicast = vi.fn(
      (
        _requestId: string,
        _targetParticipantId: string,
        _appInstanceId: string,
        _payload: Record<string, unknown>
      ) => "sent" as const
    )
    const { rerender } = render(
      <RoomAppHost
        app={app}
        appInstanceId="test-app:room"
        self={self}
        participants={participants}
        subscribe={subscribe}
        send={() => "sent"}
        subscribeUnicast={subscribeUnicast}
        subscribeUnicastResults={subscribeUnicastResults}
        sendUnicast={sendUnicast}
        onClose={() => undefined}
      />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    act(() => {
      lastChannel!.port1.emit({
        type: "ready",
        appInstanceId: "test-app:room",
        handshakeToken: bootstrap.handshakeToken,
      })
      lastChannel!.port1.emit({
        type: "sendReliableTo",
        appInstanceId: "test-app:room",
        requestId: "secret_for_bob",
        targetParticipantId: "human-b",
        payload: { type: "secret", word: "otter" },
      })
      lastChannel!.port1.emit({
        type: "sendReliableTo",
        appInstanceId: "test-app:room",
        requestId: "secret_for_carol",
        targetParticipantId: "human-c",
        payload: { type: "secret", word: "fox" },
      })
      listener?.({
        protocolVersion: 1,
        appInstanceId: "test-app:room",
        lane: "realtime",
        sourceParticipantId: "human-b",
        payload: { type: "cursor", x: 2 },
      })
      unicastListener?.({
        protocolVersion: 1,
        appInstanceId: "test-app:room",
        sourceParticipantId: "human-b",
        payload: { type: "secret", word: "otter" },
      })
    })
    expect(sendUnicast).toHaveBeenNthCalledWith(
      1,
      "secret_for_bob",
      "human-b",
      "test-app:room",
      { type: "secret", word: "otter" }
    )
    expect(sendUnicast).toHaveBeenNthCalledWith(
      2,
      "secret_for_carol",
      "human-c",
      "test-app:room",
      { type: "secret", word: "fox" }
    )
    act(() => {
      resultListener?.({
        requestId: "another-request",
        appInstanceId: "test-app:room",
        ok: true,
      })
    })
    expect(lastChannel!.port1.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "unicast_result" })
    )
    act(() => {
      resultListener?.({
        requestId: "secret_for_carol",
        appInstanceId: "test-app:room",
        ok: false,
        error: "target_unavailable",
      })
      resultListener?.({
        requestId: "secret_for_bob",
        appInstanceId: "test-app:room",
        ok: true,
      })
    })
    expect(lastChannel!.port1.postMessage).toHaveBeenCalledWith({
      type: "realtime",
      appInstanceId: "test-app:room",
      sourceParticipantId: "human-b",
      payload: { type: "cursor", x: 2 },
    })
    expect(lastChannel!.port1.postMessage).toHaveBeenCalledWith({
      type: "unicast",
      appInstanceId: "test-app:room",
      sourceParticipantId: "human-b",
      payload: { type: "secret", word: "otter" },
    })
    expect(lastChannel!.port1.postMessage).toHaveBeenCalledWith({
      type: "unicast_result",
      requestId: "secret_for_carol",
      appInstanceId: "test-app:room",
      ok: false,
      error: "target_unavailable",
    })
    expect(lastChannel!.port1.postMessage).toHaveBeenCalledWith({
      type: "unicast_result",
      requestId: "secret_for_bob",
      appInstanceId: "test-app:room",
      ok: true,
    })
    rerender(
      <RoomAppHost
        app={app}
        appInstanceId="test-app:room"
        self={self}
        participants={[self]}
        subscribe={subscribe}
        send={() => "sent"}
        subscribeUnicast={subscribeUnicast}
        subscribeUnicastResults={subscribeUnicastResults}
        sendUnicast={sendUnicast}
        onClose={() => undefined}
      />
    )
    expect(lastChannel!.port1.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "participant_leave",
        participant: participants[1],
      })
    )
  })
})

/**
 * #393 taught the browser Room to re-read the Lab catalog every
 * ROOM_APP_CATALOG_REFRESH_INTERVAL_MS. The browser loader parses that JSON
 * again on every refresh, so even a catalog that did not change hands every
 * mounted host brand-new `RoomAppDefinition` objects. The host bridge must
 * follow the mounted App instance, not the metadata object that describes it.
 */
describe("RoomAppHost App-instance transport lifetime", () => {
  const appInstanceId = "test-app:room"
  let deliverRemote: ((message: RoomAppTransportEnvelope) => void) | undefined
  let deliverAgentRequest:
    | ((request: RoomAppAgentRequestEnvelope) => void)
    | undefined

  beforeEach(() => {
    deliverRemote = undefined
    deliverAgentRequest = undefined
  })

  /**
   * Parse one Lab catalog revision exactly like the browser loader does, and
   * install it like the refresh path does before React sees the new objects.
   */
  function catalogRevision(label: string = app.label): RoomAppDefinition {
    const catalog = parseRoomAppCatalog({
      version: 1,
      apps: [{ id: app.id, label, path: `/${app.id}`, status: "active" }],
    })
    if (!catalog) throw new Error("the fixture catalog must parse")
    setProductionRoomAppCatalog(catalog)
    return catalog[0]
  }

  const baseProps = {
    appInstanceId,
    self,
    participants,
    subscribe: (listener: (message: RoomAppTransportEnvelope) => void) => {
      deliverRemote = listener
      return () => undefined
    },
    send: () => "sent" as const,
    subscribeUnicast: () => () => undefined,
    subscribeUnicastResults: () => () => undefined,
    sendUnicast: () => "sent" as const,
    subscribeAgentRequests: (
      listener: (request: RoomAppAgentRequestEnvelope) => void
    ) => {
      deliverAgentRequest = listener
      return () => undefined
    },
    setAgentHostReady: () => undefined,
    respondAgentRequest: () => true,
    onClose: () => undefined,
  }

  /** Completes the iframe handshake and returns the live host-owned port. */
  function handshake(
    iframe: HTMLIFrameElement,
    frameWindow: { postMessage: ReturnType<typeof vi.fn> },
    instanceId: string = appInstanceId
  ) {
    fireEvent.load(iframe)
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    act(() => {
      lastChannel!.port1.emit({
        type: "ready",
        appInstanceId: instanceId,
        handshakeToken: bootstrap.handshakeToken,
      })
    })
    return { port: lastChannel!.port1, bootstrap }
  }

  function mountApp(
    definition: RoomAppDefinition,
    overrides: Partial<ComponentProps<typeof RoomAppHost>> = {}
  ) {
    const rendered = render(
      <RoomAppHost {...baseProps} app={definition} {...overrides} />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    return { rendered, iframe, frameWindow }
  }

  it("keeps the bridge while compact controls move into fullscreen", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const definition = catalogRevision()
    const props = {
      compactMobileChrome: true,
      participants: [self],
      onInvite: async () => true,
    }
    const { rendered, iframe, frameWindow } = mountApp(definition, props)
    expect(screen.getByText("connecting…")).toBeInTheDocument()
    const { port } = handshake(iframe, frameWindow)
    expect(screen.queryByText("ready")).toBeNull()
    expect(screen.queryByText(definition.label)).toBeNull()
    expect(screen.queryByTestId("room-app-solo-invite")).toBeNull()
    expect(
      screen.queryByRole("button", { name: /Fullscreen|Close/ })
    ).toBeNull()
    rendered.rerender(
      <RoomAppHost {...baseProps} {...props} app={definition} isFullscreen />
    )
    expect(
      screen.getByRole("button", { name: "Exit fullscreen" })
    ).toBeVisible()
    expect(screen.getByTestId("room-app-iframe")).toBe(iframe)
    expect(port.close).not.toHaveBeenCalled()
  })

  it("keeps the handshaken bridge when a catalog refresh returns an equal new definition", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const send = vi.fn(() => "sent" as const)
    const first = catalogRevision()
    const { rendered, iframe, frameWindow } = mountApp(first, { send })
    const { port } = handshake(iframe, frameWindow)
    expect(screen.getByText("ready")).toBeInTheDocument()

    // The refresh: same logical catalog, brand-new object identity.
    const refreshed = catalogRevision()
    expect(refreshed).not.toBe(first)
    expect(refreshed).toEqual(first)
    rendered.rerender(
      <RoomAppHost {...baseProps} app={refreshed} send={send} />
    )

    // The resident iframe and its port survive the refresh, and the host did
    // not secretly bootstrap a replacement bridge.
    expect(screen.getByTestId("room-app-iframe")).toBe(iframe)
    expect(frameWindow.postMessage).toHaveBeenCalledTimes(1)
    expect(lastChannel!.port1).toBe(port)
    expect(port.close).not.toHaveBeenCalled()
    expect(screen.getByText("ready")).toBeInTheDocument()

    // App → host still reaches the Room transport.
    act(() => {
      port.emit({
        type: "sendReliable",
        appInstanceId,
        payload: { type: "tick", at: 1 },
      })
    })
    expect(send).toHaveBeenCalledWith("reliable", appInstanceId, {
      type: "tick",
      at: 1,
    })

    // host → App still delivers a remote reliable message into the iframe.
    act(() => {
      deliverRemote?.({
        protocolVersion: 1,
        appInstanceId,
        lane: "reliable",
        sourceParticipantId: "human-b",
        payload: { type: "tick", at: 2 },
      })
    })
    expect(port.postMessage).toHaveBeenCalledWith({
      type: "reliable",
      appInstanceId,
      sourceParticipantId: "human-b",
      payload: { type: "tick", at: 2 },
    })
    rendered.unmount()
  })

  it("forwards opaque Agent requests over MessagePort and returns one correlated response", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const setAgentHostReady = vi.fn()
    const respondAgentRequest = vi.fn(() => true)
    const { rendered, iframe, frameWindow } = mountApp(catalogRevision(), {
      setAgentHostReady,
      respondAgentRequest,
    })
    const { port } = handshake(iframe, frameWindow)
    expect(setAgentHostReady).toHaveBeenCalledWith(appInstanceId, true)
    const payload = { arbitrary: [1, "two"], nested: { value: true } }
    act(() =>
      deliverAgentRequest?.({ requestId: "req_1", appInstanceId, payload })
    )
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: "agent_request",
      requestId: "req_1",
      appInstanceId,
      payload,
    })
    act(() =>
      port.emit({
        type: "agentResponse",
        appInstanceId,
        requestId: "req_1",
        ok: true,
        result: { echoed: payload },
      })
    )
    expect(respondAgentRequest).toHaveBeenCalledWith({
      requestId: "req_1",
      appInstanceId,
      ok: true,
      result: { echoed: payload },
    })
    act(() =>
      port.emit({
        type: "agentResponse",
        appInstanceId,
        requestId: "req_1",
        ok: true,
        result: { duplicate: true },
      })
    )
    expect(respondAgentRequest).toHaveBeenCalledTimes(1)
    rendered.unmount()
    expect(setAgentHostReady).toHaveBeenLastCalledWith(appInstanceId, false)
  })

  it("withdraws host readiness across an iframe re-bootstrap gap", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const setAgentHostReady = vi.fn()
    const { rendered, iframe, frameWindow } = mountApp(catalogRevision(), {
      setAgentHostReady,
    })
    const { port: oldPort } = handshake(iframe, frameWindow)
    expect(setAgentHostReady.mock.calls.map(([, ready]) => ready)).toEqual([
      false,
      true,
    ])

    fireEvent.load(iframe)
    expect(setAgentHostReady.mock.calls.map(([, ready]) => ready)).toEqual([
      false,
      true,
      false,
    ])
    expect(oldPort.close).toHaveBeenCalled()
    const bootstrap = frameWindow.postMessage.mock.calls[1]![0]
    const newPort = lastChannel!.port1
    act(() =>
      deliverAgentRequest?.({
        requestId: "req_during_bootstrap",
        appInstanceId,
        payload: { opaque: true },
      })
    )
    expect(newPort.postMessage).not.toHaveBeenCalled()

    act(() =>
      newPort.emit({
        type: "ready",
        appInstanceId,
        handshakeToken: bootstrap.handshakeToken,
      })
    )
    expect(setAgentHostReady.mock.calls.map(([, ready]) => ready)).toEqual([
      false,
      true,
      false,
      true,
    ])
    rendered.unmount()
  })

  it("keeps the handshaken bridge when only App metadata changes", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const send = vi.fn(() => "sent" as const)
    const first = catalogRevision()
    const { rendered, iframe, frameWindow } = mountApp(first, { send })
    const { port } = handshake(iframe, frameWindow)

    const renamed = catalogRevision("Test App (renamed)")
    expect(renamed.label).toBe("Test App (renamed)")
    rendered.rerender(<RoomAppHost {...baseProps} app={renamed} send={send} />)

    // Metadata is allowed to reach the UI...
    expect(screen.getByText("Test App (renamed)")).toBeInTheDocument()
    expect(screen.getByTestId("room-app-host")).toHaveAttribute(
      "aria-label",
      "Test App (renamed)"
    )
    // ...but it never resets the resident transport.
    expect(screen.getByTestId("room-app-iframe")).toBe(iframe)
    expect(lastChannel!.port1).toBe(port)
    expect(port.close).not.toHaveBeenCalled()

    act(() => {
      port.emit({
        type: "sendReliable",
        appInstanceId,
        payload: { type: "renamed", at: 3 },
      })
    })
    expect(send).toHaveBeenCalledWith("reliable", appInstanceId, {
      type: "renamed",
      at: 3,
    })
    rendered.unmount()
  })

  it("re-bootstraps the resident iframe after a real navigation", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const send = vi.fn(() => "sent" as const)
    const { rendered, iframe, frameWindow } = mountApp(catalogRevision(), {
      send,
    })
    const { port, bootstrap } = handshake(iframe, frameWindow)

    // A real iframe navigation fires onLoad again without remounting the host.
    fireEvent.load(iframe)

    expect(screen.getByTestId("room-app-iframe")).toBe(iframe)
    expect(port.close).toHaveBeenCalledTimes(1)
    expect(lastChannel!.port1).not.toBe(port)
    const nextBootstrap = frameWindow.postMessage.mock.calls[1][0]
    expect(nextBootstrap.type).toBe("room-app-bootstrap")
    expect(nextBootstrap.handshakeToken).not.toBe(bootstrap.handshakeToken)
    // Truthful status: the old bridge is gone until the new one handshakes.
    expect(screen.getByText("connecting…")).toBeInTheDocument()

    act(() => {
      lastChannel!.port1.emit({
        type: "ready",
        appInstanceId,
        handshakeToken: nextBootstrap.handshakeToken,
      })
    })
    expect(screen.getByText("ready")).toBeInTheDocument()
    act(() => {
      lastChannel!.port1.emit({
        type: "sendRealtime",
        appInstanceId,
        payload: { type: "cursor", x: 1 },
      })
    })
    expect(send).toHaveBeenCalledWith("realtime", appInstanceId, {
      type: "cursor",
      x: 1,
    })
    rendered.unmount()
  })

  it("retires the bridge exactly once when the resident App is removed", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const { rendered, iframe, frameWindow } = mountApp(catalogRevision())
    const { port } = handshake(iframe, frameWindow)

    rendered.unmount()

    expect(screen.queryByTestId("room-app-iframe")).toBeNull()
    expect(port.close).toHaveBeenCalledTimes(1)
  })

  it("never leaves a ready UI on a retired bridge when a definition becomes unusable", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const definition = catalogRevision()
    const { rendered, iframe, frameWindow } = mountApp(definition)
    const { port } = handshake(iframe, frameWindow)
    expect(screen.getByText("ready")).toBeInTheDocument()

    // A hostile or stale definition can no longer be allowlisted; the iframe
    // is replaced by the unavailable state and its bridge must retire with it.
    setProductionRoomAppCatalog(EMPTY_ROOM_APP_CATALOG)
    rendered.rerender(<RoomAppHost {...baseProps} app={definition} />)

    expect(screen.queryByTestId("room-app-iframe")).toBeNull()
    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(screen.queryByText("ready")).toBeNull()
    expect(port.close).toHaveBeenCalledTimes(1)
  })

  it("restores and replaces an opaque snapshot through only the curated local bridge", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const key = `free4chat:room-app-recovery:v1:${appInstanceId}`
    const initialSnapshot = '{"opaque":"saved"}'
    const nextSnapshot = '{"opaque":"latest"}'
    window.sessionStorage.removeItem(key)
    window.sessionStorage.setItem(key, initialSnapshot)
    const send = vi.fn(() => "sent" as const)
    const sendUnicast = vi.fn(() => "sent" as const)
    const respondAgentRequest = vi.fn(() => true)
    const definition = catalogRevision()
    const { rendered, iframe, frameWindow } = mountApp(definition, {
      send,
      sendUnicast,
      respondAgentRequest,
    })
    const { port } = handshake(iframe, frameWindow)

    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: "ready",
      protocolVersion: 1,
      appInstanceId,
      self,
      participants,
      localRecovery: initialSnapshot,
    })

    act(() => {
      port.emit({
        type: "setLocalRecovery",
        appInstanceId,
        snapshot: nextSnapshot,
      })
    })
    expect(window.sessionStorage.getItem(key)).toBe(nextSnapshot)
    expect(send).not.toHaveBeenCalled()
    expect(sendUnicast).not.toHaveBeenCalled()
    expect(respondAgentRequest).not.toHaveBeenCalled()
    rendered.unmount()
    window.sessionStorage.removeItem(key)
  })

  it("isolates snapshots by App instance and leaves a missing snapshot null", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const instanceA = appInstanceId
    const instanceB = "test-app:other-room"
    const keyA = `free4chat:room-app-recovery:v1:${instanceA}`
    const keyB = `free4chat:room-app-recovery:v1:${instanceB}`
    window.sessionStorage.removeItem(keyA)
    window.sessionStorage.removeItem(keyB)
    window.sessionStorage.setItem(keyA, "only-a")
    const definition = catalogRevision()
    const first = mountApp(definition)
    const firstPort = handshake(first.iframe, first.frameWindow).port
    expect(firstPort.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ localRecovery: "only-a" })
    )
    first.rendered.unmount()

    const second = mountApp(definition, { appInstanceId: instanceB })
    const secondPort = handshake(
      second.iframe,
      second.frameWindow,
      instanceB
    ).port
    expect(secondPort.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ localRecovery: null })
    )
    act(() => {
      secondPort.emit({
        type: "setLocalRecovery",
        appInstanceId: instanceA,
        snapshot: "cannot-write-a",
      })
    })
    expect(window.sessionStorage.getItem(keyA)).toBe("only-a")
    expect(window.sessionStorage.getItem(keyB)).toBeNull()
    second.rendered.unmount()
    window.sessionStorage.removeItem(keyA)
    window.sessionStorage.removeItem(keyB)
  })

  it("keeps Generated Apps outside local recovery and tolerates storage errors", () => {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const generated = {
      id: "generated:task-1",
      label: "Task App",
      url: "https://room-apps.free4.chat/generated",
      origin: "https://room-apps.free4.chat",
      source: "generated" as const,
      srcDoc: "<main>Task</main>",
    }
    const generatedKey = `free4chat:room-app-recovery:v1:${generated.id}`
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("storage unavailable")
      })
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota exceeded")
      })
    const { rendered, iframe, frameWindow } = mountApp(generated, {
      appInstanceId: generated.id,
    })
    const { port } = handshake(iframe, frameWindow, generated.id)
    const generatedReadyMessage = port.postMessage.mock.lastCall?.[0]
    expect(generatedReadyMessage?.type).toBe("ready")
    expect("localRecovery" in generatedReadyMessage).toBe(false)
    act(() => {
      port.emit({
        type: "setLocalRecovery",
        appInstanceId: generated.id,
        snapshot: "generated-must-not-store",
      })
    })
    expect(getItem).not.toHaveBeenCalled()
    expect(setItem).not.toHaveBeenCalled()
    expect(screen.getByText("ready")).toBeInTheDocument()
    rendered.unmount()
    getItem.mockRestore()
    setItem.mockRestore()
    expect(window.sessionStorage.getItem(generatedKey)).toBeNull()

    const failingRead = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("storage disabled")
      })
    const failure = mountApp(catalogRevision())
    const failurePort = handshake(failure.iframe, failure.frameWindow).port
    expect(failurePort.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ localRecovery: null })
    )
    const failingWrite = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("storage quota")
      })
    act(() => {
      failurePort.emit({
        type: "setLocalRecovery",
        appInstanceId,
        snapshot: "best-effort",
      })
    })
    expect(screen.getByText("ready")).toBeInTheDocument()
    failure.rendered.unmount()
    failingRead.mockRestore()
    failingWrite.mockRestore()
  })

  it("shows the solo-human invite strip for 1 Human (even with an Agent) and hides it on 2 Humans without replacing the iframe or port", async () => {
    setProductionRoomAppCatalog([app])
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const onInvite = vi.fn().mockResolvedValue(true)
    const agent: RoomAppParticipantProjection = {
      participantId: "agent-a",
      name: "Pi",
      kind: "agent",
    }
    const baseProps = {
      app,
      appInstanceId: "test-app:room",
      self,
      subscribe: () => () => undefined,
      send: () => "sent" as const,
      subscribeUnicast: () => () => undefined,
      subscribeUnicastResults: () => () => undefined,
      sendUnicast: () => "sent" as const,
      onClose: () => undefined,
      onInvite,
    }

    const rendered = render(
      <RoomAppHost {...baseProps} participants={[self]} isFullscreen={false} />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    const port = lastChannel!.port1
    act(() => {
      port.emit({
        type: "ready",
        appInstanceId: "test-app:room",
        handshakeToken: bootstrap.handshakeToken,
      })
    })

    const strip = screen.getByTestId("room-app-solo-invite")
    expect(strip).toHaveTextContent(
      "Only you are in this Room — share the link to invite others"
    )
    const copyButton = screen.getByRole("button", { name: "Copy Link" })
    fireEvent.click(copyButton)
    expect(await screen.findByText("Copied!")).toBeInTheDocument()
    expect(onInvite).toHaveBeenCalledTimes(1)
    expect(
      screen.queryByRole("button", { name: "Invite to this activity" })
    ).not.toBeInTheDocument()

    // Presence of an Agent participant must NOT suppress the solo-Human cue.
    rendered.rerender(
      <RoomAppHost
        {...baseProps}
        participants={[self, agent]}
        isFullscreen={true}
      />
    )
    expect(screen.getByTestId("room-app-solo-invite")).toBeInTheDocument()
    expect(screen.getByTestId("room-app-iframe")).toBe(iframe)

    // Joining a second Human hides the solo strip while preserving iframe & port.
    rendered.rerender(
      <RoomAppHost
        {...baseProps}
        participants={[...participants, agent]}
        isFullscreen={false}
      />
    )
    expect(screen.queryByTestId("room-app-solo-invite")).toBeNull()
    expect(screen.getByTestId("room-app-iframe")).toBe(iframe)
    expect(lastChannel!.port1).toBe(port)
    expect(port.close).not.toHaveBeenCalled()
    rendered.unmount()
  })

  it("shares the invite with navigator.share, ignores AbortError, and falls back on other share failures", async () => {
    setProductionRoomAppCatalog([app])
    const onInvite = vi.fn().mockResolvedValue(true)
    const onInviteShared = vi.fn()
    const share = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { share })
    const inviteUrl = "https://www.free4.chat/room?id=test-room&app=test-app"
    const baseProps = {
      app,
      appInstanceId: "test-app:room",
      self,
      subscribe: () => () => undefined,
      send: () => "sent" as const,
      subscribeUnicast: () => () => undefined,
      subscribeUnicastResults: () => () => undefined,
      sendUnicast: () => "sent" as const,
      onClose: () => undefined,
      onInvite,
      onInviteShared,
      inviteUrl,
    }
    try {
      const rendered = render(
        <RoomAppHost
          {...baseProps}
          participants={[self]}
          isFullscreen={false}
        />
      )
      const strip = screen.getByTestId("room-app-solo-invite")
      fireEvent.click(
        within(strip).getByRole("button", { name: "Share Invite" })
      )
      await waitFor(() =>
        expect(share).toHaveBeenCalledWith({
          title: app.label,
          text: `Join me in ${app.label} on Free4Chat`,
          url: inviteUrl,
        })
      )
      expect(onInviteShared).toHaveBeenCalledTimes(1)
      expect(onInvite).not.toHaveBeenCalled()
      expect(await within(strip).findByText("Shared!")).toBeInTheDocument()

      share.mockRejectedValueOnce(
        Object.assign(new Error("cancelled"), { name: "AbortError" })
      )
      fireEvent.click(
        within(strip).getByRole("button", { name: "Share Invite" })
      )
      await waitFor(() => expect(share).toHaveBeenCalledTimes(2))
      expect(onInvite).not.toHaveBeenCalled()
      expect(onInviteShared).toHaveBeenCalledTimes(1)

      share.mockRejectedValueOnce(new Error("share target unavailable"))
      fireEvent.click(
        within(strip).getByRole("button", { name: "Share Invite" })
      )
      await waitFor(() => expect(onInvite).toHaveBeenCalledTimes(1))
      expect(await within(strip).findByText("Copied!")).toBeInTheDocument()
      rendered.unmount()
    } finally {
      delete (navigator as { share?: unknown }).share
    }
  })

  it("re-posts ready on the existing port when self upgrades without reloading the iframe", async () => {
    setProductionRoomAppCatalog([app])
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const onReady = vi.fn()
    const baseProps = {
      app,
      appInstanceId: "test-app:room",
      self,
      subscribe: () => () => undefined,
      send: () => "sent" as const,
      subscribeUnicast: () => () => undefined,
      subscribeUnicastResults: () => () => undefined,
      sendUnicast: () => "sent" as const,
      onClose: () => undefined,
      onReady,
    }
    const rendered = render(
      <RoomAppHost {...baseProps} participants={[self]} isFullscreen={false} />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    const port = lastChannel!.port1
    act(() => {
      port.emit({
        type: "ready",
        appInstanceId: "test-app:room",
        handshakeToken: bootstrap.handshakeToken,
      })
    })
    expect(onReady).toHaveBeenCalledTimes(1)

    const upgradedSelf: RoomAppParticipantProjection = {
      participantId: "p_real",
      name: "Alice",
      kind: "human",
    }
    rendered.rerender(
      <RoomAppHost
        {...baseProps}
        self={upgradedSelf}
        participants={[upgradedSelf]}
        isFullscreen={false}
      />
    )
    await waitFor(() =>
      expect(port.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "ready",
          protocolVersion: 1,
          appInstanceId: "test-app:room",
          self: upgradedSelf,
          participants: [upgradedSelf],
        })
      )
    )
    expect(screen.getByTestId("room-app-iframe")).toBe(iframe)
    expect(lastChannel!.port1).toBe(port)
    expect(port.close).not.toHaveBeenCalled()
    expect(onReady).toHaveBeenCalledTimes(1)
    rendered.unmount()
  })

  it("drops host-presence beacons before forwarding to the curated App iframe", () => {
    setProductionRoomAppCatalog([app])
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    let listener: ((message: RoomAppTransportEnvelope) => void) | undefined
    const rendered = render(
      <RoomAppHost
        app={app}
        appInstanceId="test-app:room"
        self={self}
        participants={[self]}
        subscribe={(next) => {
          listener = next
          return () => undefined
        }}
        send={() => "sent"}
        subscribeUnicast={() => () => undefined}
        subscribeUnicastResults={() => () => undefined}
        sendUnicast={() => "sent" as const}
        onClose={() => undefined}
      />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    const port = lastChannel!.port1
    act(() => {
      port.emit({
        type: "ready",
        appInstanceId: "test-app:room",
        handshakeToken: bootstrap.handshakeToken,
      })
    })
    port.postMessage.mockClear()

    act(() => {
      listener?.({
        protocolVersion: 1,
        appInstanceId: "test-app:room",
        lane: "reliable",
        sourceParticipantId: "human-b",
        payload: { __free4chatHostPresence: "open", appId: "test-app" },
      })
    })
    expect(port.postMessage).not.toHaveBeenCalled()

    act(() => {
      listener?.({
        protocolVersion: 1,
        appInstanceId: "test-app:room",
        lane: "reliable",
        sourceParticipantId: "human-b",
        payload: { type: "tick", at: 2 },
      })
    })
    expect(port.postMessage).toHaveBeenCalledWith({
      type: "reliable",
      appInstanceId: "test-app:room",
      sourceParticipantId: "human-b",
      payload: { type: "tick", at: 2 },
    })
    rendered.unmount()
  })

  it("keeps Share and QR invite controls in the header for 2+ Humans", () => {
    setProductionRoomAppCatalog([app])
    const onInvite = vi.fn().mockResolvedValue(true)
    const inviteUrl = "https://www.free4.chat/room?id=test-room&app=test-app"
    const originalWidth = window.innerWidth
    Object.assign(navigator, { share: vi.fn().mockResolvedValue(undefined) })
    try {
      window.innerWidth = 1024
      const rendered = render(
        <RoomAppHost
          app={app}
          appInstanceId="test-app:room"
          self={self}
          participants={participants}
          subscribe={() => () => undefined}
          send={() => "sent"}
          subscribeUnicast={() => () => undefined}
          subscribeUnicastResults={() => () => undefined}
          sendUnicast={() => "sent" as const}
          onClose={() => undefined}
          onInvite={onInvite}
          inviteUrl={inviteUrl}
          isFullscreen={false}
        />
      )
      expect(screen.queryByTestId("room-app-solo-invite")).toBeNull()
      expect(
        screen.getByRole("button", { name: "Invite to this activity" })
      ).toBeInTheDocument()
      expect(
        screen.getByRole("button", { name: "Share Invite" })
      ).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "QR" }))
      const popover = screen.getByTestId("room-app-invite-qr")
      expect(
        within(popover).getByTestId("room-app-invite-qr-svg")
      ).toBeInTheDocument()
      expect(popover).toHaveTextContent(inviteUrl)
      rendered.unmount()
    } finally {
      delete (navigator as { share?: unknown }).share
      window.innerWidth = originalWidth
    }
  })

  it("does not duplicate the header Share control when navigator.share is unavailable", () => {
    setProductionRoomAppCatalog([app])
    const onInvite = vi.fn().mockResolvedValue(true)
    const inviteUrl = "https://www.free4.chat/room?id=test-room&app=test-app"
    const originalWidth = window.innerWidth
    try {
      window.innerWidth = 1024
      const rendered = render(
        <RoomAppHost
          app={app}
          appInstanceId="test-app:room"
          self={self}
          participants={participants}
          subscribe={() => () => undefined}
          send={() => "sent"}
          subscribeUnicast={() => () => undefined}
          subscribeUnicastResults={() => () => undefined}
          sendUnicast={() => "sent" as const}
          onClose={() => undefined}
          onInvite={onInvite}
          inviteUrl={inviteUrl}
          isFullscreen={false}
        />
      )
      expect(
        screen.getByRole("button", { name: "Invite to this activity" })
      ).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Share Invite" })).toBeNull()
      expect(screen.getByRole("button", { name: "QR" })).toBeInTheDocument()
      rendered.unmount()
    } finally {
      window.innerWidth = originalWidth
    }
  })

  it("toggles a client-side QR popover on desktop and keeps QR off mobile", () => {
    setProductionRoomAppCatalog([app])
    const onInvite = vi.fn().mockResolvedValue(true)
    const inviteUrl = "https://www.free4.chat/room?id=test-room&app=test-app"
    const baseProps = {
      app,
      appInstanceId: "test-app:room",
      self,
      subscribe: () => () => undefined,
      send: () => "sent" as const,
      subscribeUnicast: () => () => undefined,
      subscribeUnicastResults: () => () => undefined,
      sendUnicast: () => "sent" as const,
      onClose: () => undefined,
      onInvite,
      inviteUrl,
    }
    const originalWidth = window.innerWidth
    try {
      window.innerWidth = 1024
      const desktop = render(
        <RoomAppHost
          {...baseProps}
          participants={[self]}
          isFullscreen={false}
        />
      )
      expect(screen.queryByTestId("room-app-invite-qr")).toBeNull()
      fireEvent.click(screen.getByRole("button", { name: "QR" }))
      const popover = screen.getByTestId("room-app-invite-qr")
      expect(
        within(popover).getByTestId("room-app-invite-qr-svg")
      ).toBeInTheDocument()
      const path = popover.querySelector("svg path")?.getAttribute("d") ?? ""
      expect(path.length).toBeGreaterThan(100)
      expect(popover.innerHTML).not.toMatch(/qrserver|googleapis|chart\./)
      desktop.unmount()

      window.innerWidth = 390
      const mobile = render(
        <RoomAppHost
          {...baseProps}
          participants={[self]}
          isFullscreen={false}
        />
      )
      expect(screen.queryByRole("button", { name: "QR" })).toBeNull()
      expect(
        screen.getByRole("button", { name: "Share Invite" })
      ).toBeInTheDocument()
      expect(
        screen.getByRole("button", { name: "Copy Link" })
      ).toBeInTheDocument()
      mobile.unmount()
    } finally {
      window.innerWidth = originalWidth
    }
  })
})

describe("RoomAppHost generated capability host boundary", () => {
  const appInstanceId = "generated:123e4567-e89b-12d3-a456-426614174000"
  const generatedApp = {
    ...app,
    id: appInstanceId,
    label: "Generated App",
    url: "https://room-apps.free4.chat/generated",
    origin: "https://room-apps.free4.chat",
    source: "generated" as const,
    srcDoc: "<main>generated app</main>",
  }

  beforeEach(() => setProductionRoomAppCatalog([app]))

  async function renderGenerated(
    initialOverrides: Partial<ComponentProps<typeof RoomAppHost>> = {}
  ) {
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    const requestGeneratedCapability = vi.fn(
      async (request: { requestId: string }) => ({
        type: "runtime-capability-result" as const,
        requestId: request.requestId,
        ok: true,
        result: { status: "ready" },
      })
    )
    const baseProps: ComponentProps<typeof RoomAppHost> = {
      app: generatedApp,
      appInstanceId,
      generatedAppBundleRevision: 1,
      generatedAppTaskRequestId: "task-a",
      generatedAppAgentParticipantId: "agent-a",
      requestGeneratedCapability,
      self,
      participants,
      subscribe: () => () => undefined,
      send: () => "sent" as const,
      subscribeUnicast: () => () => undefined,
      subscribeUnicastResults: () => () => undefined,
      sendUnicast: () => "sent" as const,
      onClose: () => undefined,
    }
    const view = render(<RoomAppHost {...baseProps} {...initialOverrides} />)
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    await waitFor(() =>
      expect(frameWindow.postMessage).toHaveBeenCalledTimes(1)
    )
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    const port = lastChannel!.port1
    act(() => {
      port.emit({
        type: "ready",
        appInstanceId,
        handshakeToken: bootstrap.handshakeToken,
      })
    })
    const rerender = (overrides: Partial<ComponentProps<typeof RoomAppHost>>) =>
      view.rerender(
        <RoomAppHost {...baseProps} {...initialOverrides} {...overrides} />
      )
    return {
      rendered: view,
      iframe,
      frameWindow,
      port,
      bootstrap,
      requestGeneratedCapability,
      rerender,
    }
  }

  it("pauses generated invoke and first observe behind host confirmation until the Human allows them", async () => {
    const { rendered, port, requestGeneratedCapability } =
      await renderGenerated()
    const longValue = "x".repeat(220)

    act(() => {
      port.emit({
        type: "capabilityRequest",
        appInstanceId,
        bundleRevision: 1,
        requestId: "request-invoke",
        capabilityId: "printer_status",
        operation: "invoke",
        action: "refresh",
        args: { long: longValue },
      })
    })

    expect(requestGeneratedCapability).not.toHaveBeenCalled()
    const confirm = screen.getByTestId("room-app-capability-confirm")
    expect(confirm).toHaveTextContent("printer_status")
    expect(confirm).toHaveTextContent("refresh")
    const label = confirm.querySelector("span")
    const title = label?.getAttribute("title") ?? ""
    const prefix = "Room App requests printer_status.refresh "
    expect(title.startsWith(prefix)).toBe(true)
    const preview = title.slice(prefix.length)
    expect(preview.length).toBeLessThanOrEqual(160)
    expect(preview.endsWith("...")).toBe(true)
    expect(screen.getByTestId("room-app-capability-allow")).toHaveTextContent(
      "Allow"
    )
    expect(screen.getByTestId("room-app-capability-deny")).toHaveTextContent(
      "Deny"
    )

    // A second request while one prompt is pending is rejected immediately.
    act(() => {
      port.emit({
        type: "capabilityRequest",
        appInstanceId,
        bundleRevision: 1,
        requestId: "request-spam",
        capabilityId: "printer_status",
        operation: "observe",
      })
    })
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "capability_result",
        requestId: "request-spam",
        result: expect.objectContaining({
          ok: false,
          error: "unauthorized",
        }),
      })
    )
    expect(requestGeneratedCapability).not.toHaveBeenCalled()

    // Deny fails closed without dispatching to the Runtime.
    fireEvent.click(screen.getByTestId("room-app-capability-deny"))
    expect(requestGeneratedCapability).not.toHaveBeenCalled()
    expect(
      screen.queryByTestId("room-app-capability-confirm")
    ).not.toBeInTheDocument()
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "capability_result",
        requestId: "request-invoke",
        result: expect.objectContaining({
          ok: false,
          error: "unauthorized",
        }),
      })
    )

    // Allow dispatches the exact request once.
    act(() => {
      port.emit({
        type: "capabilityRequest",
        appInstanceId,
        bundleRevision: 1,
        requestId: "request-invoke-allowed",
        capabilityId: "printer_status",
        operation: "invoke",
        action: "refresh",
        args: { long: longValue },
      })
    })
    fireEvent.click(screen.getByTestId("room-app-capability-allow"))
    expect(requestGeneratedCapability).toHaveBeenCalledTimes(1)
    expect(requestGeneratedCapability).toHaveBeenCalledWith(
      expect.objectContaining({
        appInstanceId,
        bundleRevision: 1,
        requestId: "request-invoke-allowed",
        capabilityId: "printer_status",
        operation: "invoke",
        action: "refresh",
        taskRequestId: "task-a",
        agentParticipantId: "agent-a",
      })
    )
    await waitFor(() =>
      expect(port.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "capability_result",
          requestId: "request-invoke-allowed",
          result: expect.objectContaining({ ok: true }),
        })
      )
    )

    // The first observe requires the same host approval.
    act(() => {
      port.emit({
        type: "capabilityRequest",
        appInstanceId,
        bundleRevision: 1,
        requestId: "request-observe-1",
        capabilityId: "printer_status",
        operation: "observe",
      })
    })
    expect(requestGeneratedCapability).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("room-app-capability-allow")).toHaveTextContent(
      "Allow status read"
    )
    fireEvent.click(screen.getByTestId("room-app-capability-allow"))
    expect(requestGeneratedCapability).toHaveBeenCalledTimes(2)

    // The same revision and capability now proceeds without re-prompting.
    act(() => {
      port.emit({
        type: "capabilityRequest",
        appInstanceId,
        bundleRevision: 1,
        requestId: "request-observe-2",
        capabilityId: "printer_status",
        operation: "observe",
      })
    })
    expect(
      screen.queryByTestId("room-app-capability-confirm")
    ).not.toBeInTheDocument()
    expect(requestGeneratedCapability).toHaveBeenCalledTimes(3)
    expect(requestGeneratedCapability).toHaveBeenLastCalledWith(
      expect.objectContaining({
        requestId: "request-observe-2",
        operation: "observe",
      })
    )
    rendered.unmount()
  })

  it("rejects hidden-slot capability requests and cancels pending prompts when hidden", async () => {
    const { rendered, port, requestGeneratedCapability, rerender } =
      await renderGenerated({
        visible: false,
      })

    act(() => {
      port.emit({
        type: "capabilityRequest",
        appInstanceId,
        bundleRevision: 1,
        requestId: "hidden-observe",
        capabilityId: "printer_status",
        operation: "observe",
      })
    })
    expect(
      screen.queryByTestId("room-app-capability-confirm")
    ).not.toBeInTheDocument()
    expect(requestGeneratedCapability).not.toHaveBeenCalled()
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "capability_result",
        requestId: "hidden-observe",
        result: expect.objectContaining({
          ok: false,
          error: "unauthorized",
        }),
      })
    )

    rerender({ visible: true })
    act(() => {
      port.emit({
        type: "capabilityRequest",
        appInstanceId,
        bundleRevision: 1,
        requestId: "visible-observe",
        capabilityId: "printer_status",
        operation: "observe",
      })
    })
    expect(
      screen.getByTestId("room-app-capability-confirm")
    ).toBeInTheDocument()

    rerender({ visible: false })
    expect(
      screen.queryByTestId("room-app-capability-confirm")
    ).not.toBeInTheDocument()
    expect(requestGeneratedCapability).not.toHaveBeenCalled()
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "capability_result",
        requestId: "visible-observe",
        result: expect.objectContaining({
          ok: false,
          error: "unauthorized",
        }),
      })
    )
    rendered.unmount()
  })

  it("invalidates cached observe approval and pending prompts when bundleRevision increments", async () => {
    const { rendered, port, requestGeneratedCapability, rerender } =
      await renderGenerated()

    act(() => {
      port.emit({
        type: "capabilityRequest",
        appInstanceId,
        bundleRevision: 1,
        requestId: "observe-v1",
        capabilityId: "printer_status",
        operation: "observe",
      })
    })
    fireEvent.click(screen.getByTestId("room-app-capability-allow"))
    expect(requestGeneratedCapability).toHaveBeenCalledTimes(1)

    act(() => {
      port.emit({
        type: "capabilityRequest",
        appInstanceId,
        bundleRevision: 1,
        requestId: "observe-v1-cached",
        capabilityId: "printer_status",
        operation: "observe",
      })
    })
    expect(requestGeneratedCapability).toHaveBeenCalledTimes(2)

    act(() => {
      port.emit({
        type: "capabilityRequest",
        appInstanceId,
        bundleRevision: 1,
        requestId: "invoke-pending",
        capabilityId: "printer_status",
        operation: "invoke",
        action: "refresh",
        args: {},
      })
    })
    expect(
      screen.getByTestId("room-app-capability-confirm")
    ).toBeInTheDocument()

    rerender({ generatedAppBundleRevision: 2 })
    expect(
      screen.queryByTestId("room-app-capability-confirm")
    ).not.toBeInTheDocument()
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "capability_result",
        requestId: "invoke-pending",
        result: expect.objectContaining({
          ok: false,
          error: "unauthorized",
        }),
      })
    )

    // The cached observe approval from revision 1 no longer applies.
    act(() => {
      port.emit({
        type: "capabilityRequest",
        appInstanceId,
        bundleRevision: 2,
        requestId: "observe-v2",
        capabilityId: "printer_status",
        operation: "observe",
      })
    })
    expect(requestGeneratedCapability).toHaveBeenCalledTimes(2)
    expect(
      screen.getByTestId("room-app-capability-confirm")
    ).toBeInTheDocument()
    rendered.unmount()
  })

  it("rejects curated transport messages from a generated App", async () => {
    const onEngaged = vi.fn()
    const send = vi.fn(() => "sent" as const)
    const sendUnicast = vi.fn(() => "sent" as const)
    const { rendered, port } = await renderGenerated({
      onEngaged,
      send,
      sendUnicast,
    })

    act(() => {
      port.emit({
        type: "milestone",
        appInstanceId,
        milestone: "engaged",
      })
      port.emit({
        type: "sendReliable",
        appInstanceId,
        payload: { type: "update" },
      })
      port.emit({
        type: "sendRealtime",
        appInstanceId,
        payload: { type: "cursor", x: 1 },
      })
      port.emit({
        type: "sendReliableTo",
        appInstanceId,
        requestId: "unicast-1",
        targetParticipantId: "human-b",
        payload: { type: "secret" },
      })
    })

    expect(onEngaged).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(sendUnicast).not.toHaveBeenCalled()
    expect(
      port.postMessage.mock.calls.filter(
        ([message]) =>
          message.type === "error" && message.error === "unsupported_message"
      )
    ).toHaveLength(4)
    rendered.unmount()
  })

  it("rejects generated-only messages from a curated App", () => {
    const sendGeneratedState = vi.fn(() => true)
    const requestGeneratedCapability = vi.fn(async () => ({
      type: "runtime-capability-result" as const,
      requestId: "curated",
      ok: false,
      error: "unauthorized" as const,
    }))
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    render(
      <RoomAppHost
        app={app}
        appInstanceId="test-app:room"
        self={self}
        participants={participants}
        subscribe={() => () => undefined}
        send={() => "sent"}
        subscribeUnicast={() => () => undefined}
        subscribeUnicastResults={() => () => undefined}
        sendUnicast={() => "sent"}
        requestGeneratedCapability={requestGeneratedCapability}
        sendGeneratedState={sendGeneratedState}
        onClose={() => undefined}
      />
    )
    const iframe = screen.getByTestId("room-app-iframe") as HTMLIFrameElement
    const frameWindow = { postMessage: vi.fn() }
    Object.defineProperty(iframe, "contentWindow", { value: frameWindow })
    fireEvent.load(iframe)
    const bootstrap = frameWindow.postMessage.mock.calls[0][0]
    const port = lastChannel!.port1
    act(() => {
      port.emit({
        type: "ready",
        appInstanceId: "test-app:room",
        handshakeToken: bootstrap.handshakeToken,
      })
      port.emit({
        type: "capabilityRequest",
        appInstanceId: "test-app:room",
        bundleRevision: 1,
        requestId: "curated-capability",
        capabilityId: "printer_status",
        operation: "observe",
      })
      port.emit({
        type: "sendGeneratedState",
        appInstanceId: "test-app:room",
        expectedRevision: 0,
        state: { count: 1 },
      })
    })
    expect(requestGeneratedCapability).not.toHaveBeenCalled()
    expect(sendGeneratedState).not.toHaveBeenCalled()
    expect(
      port.postMessage.mock.calls.filter(
        ([message]) =>
          message.type === "error" && message.error === "unsupported_message"
      )
    ).toHaveLength(2)
  })

  it("attaches app id on curated handshake timeout and appSource on generated handshake timeout", () => {
    vi.useFakeTimers()
    const track = vi.fn()
    vi.stubGlobal("umami", { track })
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    try {
      const curatedView = render(
        <RoomAppHost
          app={app}
          appInstanceId="test-app:room"
          self={self}
          participants={participants}
          subscribe={() => () => undefined}
          send={() => "sent"}
          subscribeUnicast={() => () => undefined}
          subscribeUnicastResults={() => () => undefined}
          sendUnicast={() => "sent"}
          onClose={() => undefined}
        />
      )
      const curatedIframe = screen.getByTestId(
        "room-app-iframe"
      ) as HTMLIFrameElement
      Object.defineProperty(curatedIframe, "contentWindow", {
        value: { postMessage: vi.fn() },
      })
      fireEvent.load(curatedIframe)
      act(() => vi.advanceTimersByTime(15_000))
      expect(track).toHaveBeenCalledWith("RoomClientError", {
        code: "app_handshake_timeout",
        app: "test-app",
      })
      curatedView.unmount()

      track.mockClear()
      render(
        <RoomAppHost
          app={{
            ...app,
            id: "generated:task-timeout",
            source: "generated",
            srcDoc: "<main>generated app</main>",
          }}
          appInstanceId="generated:task-timeout"
          generatedAppBundleRevision={1}
          generatedAppTaskRequestId="task-timeout"
          self={self}
          participants={participants}
          subscribe={() => () => undefined}
          send={() => "sent"}
          subscribeUnicast={() => () => undefined}
          subscribeUnicastResults={() => () => undefined}
          sendUnicast={() => "sent"}
          onClose={() => undefined}
        />
      )
      const generatedIframe = screen.getByTestId(
        "room-app-iframe"
      ) as HTMLIFrameElement
      Object.defineProperty(generatedIframe, "contentWindow", {
        value: { postMessage: vi.fn() },
      })
      fireEvent.load(generatedIframe)
      act(() => vi.advanceTimersByTime(15_000))
      expect(track).toHaveBeenCalledWith("RoomClientError", {
        code: "app_handshake_timeout",
        appSource: "generated",
      })
      expect(track.mock.calls[0]?.[1]).not.toHaveProperty("app")
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
})
