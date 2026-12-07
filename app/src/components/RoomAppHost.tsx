import { useCallback, useEffect, useRef, useState } from "react"

import {
  decodeRoomAppClientMessage,
  isBoundedRoomAppLocalRecovery,
  isRoomAppAllowlisted,
  projectRoomAppParticipants,
  serializedRoomAppBytes,
  validateRoomAppDefinition,
  type RoomAppDefinition,
  type RoomAppHostMessage,
  type RoomAppParticipantProjection,
  type RoomAppUnicastEnvelope,
  type RoomAppUnicastResult,
  type RoomAppTransportEnvelope,
  type RoomAppAgentRequestEnvelope,
} from "../common/roomApp"
import type { RoomAppDiagnosticInput } from "../common/roomAppTransportDiagnostics"
import type {
  RuntimeCapabilityOperation,
  RuntimeCapabilityResult,
} from "../common/runtimeCapability"

interface RoomAppHostProps {
  app: RoomAppDefinition
  appInstanceId: string
  self: RoomAppParticipantProjection
  participants: RoomAppParticipantProjection[]
  subscribe: (
    listener: (message: RoomAppTransportEnvelope) => void
  ) => () => void
  send: (
    lane: "reliable" | "realtime",
    appInstanceId: string,
    payload: Record<string, unknown>
  ) => boolean
  subscribeUnicast: (
    listener: (message: RoomAppUnicastEnvelope) => void
  ) => () => void
  subscribeUnicastResults: (
    listener: (result: RoomAppUnicastResult) => void
  ) => () => void
  sendUnicast: (
    requestId: string,
    targetParticipantId: string,
    appInstanceId: string,
    payload: Record<string, unknown>
  ) => "sent" | "rate_limited" | "payload_too_large" | "delivery_unavailable"
  subscribeAgentRequests?: (
    listener: (request: RoomAppAgentRequestEnvelope) => void
  ) => () => void
  setAgentHostReady?: (appInstanceId: string, ready: boolean) => void
  respondAgentRequest?: (response: {
    requestId: string
    appInstanceId: string
    ok: boolean
    result?: Record<string, unknown>
    error?: string
  }) => boolean
  sharedState?: { revision: number; state: Record<string, unknown> }
  generatedAppBundleRevision?: number
  generatedAppTaskRequestId?: string
  generatedAppAgentParticipantId?: string
  requestGeneratedCapability?: (request: {
    appInstanceId: string
    bundleRevision: number
    taskRequestId: string
    agentParticipantId: string
    requestId: string
    capabilityId: string
    operation: RuntimeCapabilityOperation
    action?: string
    args?: Record<string, unknown>
  }) => Promise<RuntimeCapabilityResult>
  recordTransportDiagnostic?: (fields: RoomAppDiagnosticInput) => void
  sendGeneratedState?: (
    appInstanceId: string,
    expectedRevision: number,
    state: Record<string, unknown>
  ) => boolean
  subscribeGeneratedState?: (
    listener: (message: {
      appInstanceId: string
      revision: number
      state: Record<string, unknown>
      sourceParticipantId?: string
    }) => void
  ) => () => void
  onClose: () => void
  onReady?: (appId: string) => void
  onEngaged?: (appId: string) => void
  isFullscreen?: boolean
  onToggleFullscreen?: () => void
  onInvite?: () => Promise<boolean>
  onUnavailable?: (appId: string) => void
  showReadyStatus?: boolean
}

function handshakeToken(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  }
}

const NO_ROOM_APP_AGENT_SUBSCRIBE = () => () => undefined
const NO_ROOM_APP_AGENT_HOST_STATE = () => undefined
const NO_ROOM_APP_AGENT_RESPONSE = () => false

function localRecoveryStorageKey(appInstanceId: string): string {
  return `free4chat:room-app-recovery:v1:${appInstanceId}`
}

function readLocalRecovery(appInstanceId: string): string | null {
  try {
    const snapshot = window.sessionStorage.getItem(
      localRecoveryStorageKey(appInstanceId)
    )
    if (snapshot === null || !isBoundedRoomAppLocalRecovery(snapshot))
      return null
    return snapshot
  } catch {
    return null
  }
}

function writeLocalRecovery(appInstanceId: string, snapshot: string): void {
  if (!isBoundedRoomAppLocalRecovery(snapshot)) return
  try {
    window.sessionStorage.setItem(
      localRecoveryStorageKey(appInstanceId),
      snapshot
    )
  } catch {
    // Session storage is a best-effort, tab-local recovery cache.
  }
}

export default function RoomAppHost({
  app,
  appInstanceId,
  self,
  participants,
  subscribe,
  send,
  subscribeUnicast,
  subscribeUnicastResults,
  sendUnicast,
  subscribeAgentRequests = NO_ROOM_APP_AGENT_SUBSCRIBE,
  setAgentHostReady = NO_ROOM_APP_AGENT_HOST_STATE,
  respondAgentRequest = NO_ROOM_APP_AGENT_RESPONSE,
  sharedState,
  generatedAppBundleRevision,
  generatedAppTaskRequestId,
  generatedAppAgentParticipantId,
  requestGeneratedCapability,
  recordTransportDiagnostic,
  sendGeneratedState,
  subscribeGeneratedState,
  onClose,
  onReady,
  onEngaged,
  isFullscreen = false,
  onToggleFullscreen,
  onInvite,
  onUnavailable,
  showReadyStatus = true,
}: RoomAppHostProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const portRef = useRef<MessagePort | null>(null)
  const tokenRef = useRef(handshakeToken())
  const readyRef = useRef(false)
  const sharedStateRevisionRef = useRef<number | null>(null)
  const readyNotifiedRef = useRef(false)
  const engagedNotifiedRef = useRef(false)
  const unavailableNotifiedRef = useRef(false)
  const previousParticipantsRef = useRef<RoomAppParticipantProjection[]>([])
  const sendRef = useRef(send)
  sendRef.current = send
  const sendUnicastRef = useRef(sendUnicast)
  sendUnicastRef.current = sendUnicast
  const generatedBundleRevision =
    app.source === "generated" ? generatedAppBundleRevision : undefined
  const pendingUnicastRequestsRef = useRef(new Map<string, number>())
  const pendingAgentRequestsRef = useRef(new Map<string, number>())
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  const [copiedSource, setCopiedSource] = useState<"header" | "solo" | null>(
    null
  )
  const inviteCopiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )

  useEffect(
    () => () => {
      if (inviteCopiedTimerRef.current)
        clearTimeout(inviteCopiedTimerRef.current)
    },
    []
  )

  const handleInvite = async (source: "header" | "solo") => {
    if (!onInvite) return
    let copied = false
    try {
      copied = await onInvite()
    } catch {
      return
    }
    if (!copied) return
    setCopiedSource(source)
    if (inviteCopiedTimerRef.current) clearTimeout(inviteCopiedTimerRef.current)
    inviteCopiedTimerRef.current = setTimeout(() => {
      inviteCopiedTimerRef.current = null
      setCopiedSource(null)
    }, 2000)
  }

  useEffect(() => {
    if (!failed || unavailableNotifiedRef.current) return
    unavailableNotifiedRef.current = true
    onUnavailable?.(app.id)
  }, [app.id, failed, onUnavailable])

  const post = useCallback((message: RoomAppHostMessage) => {
    try {
      portRef.current?.postMessage(message)
    } catch {
      setFailed(true)
    }
  }, [])

  useEffect(() => {
    if (app.source === "generated") return
    return subscribeAgentRequests((request) => {
      if (!readyRef.current || request.appInstanceId !== appInstanceId) return
      const now = Date.now()
      for (const [id, created] of pendingAgentRequestsRef.current)
        if (now - created > 15_000) pendingAgentRequestsRef.current.delete(id)
      if (
        pendingAgentRequestsRef.current.size >= 4 ||
        pendingAgentRequestsRef.current.has(request.requestId)
      )
        return
      pendingAgentRequestsRef.current.set(request.requestId, now)
      post({ type: "agent_request", ...request })
      setTimeout(
        () => pendingAgentRequestsRef.current.delete(request.requestId),
        15_000
      )
    })
  }, [app.source, appInstanceId, post, subscribeAgentRequests])

  useEffect(
    () => () => {
      if (app.source !== "generated") setAgentHostReady(appInstanceId, false)
      pendingAgentRequestsRef.current.clear()
    },
    [app.source, appInstanceId, setAgentHostReady]
  )

  const sendBootstrap = useCallback(() => {
    if (app.source !== "generated") setAgentHostReady(appInstanceId, false)
    readyRef.current = false
    setReady(false)
    pendingAgentRequestsRef.current.clear()
    const frame = iframeRef.current
    if (!frame?.contentWindow) return
    tokenRef.current = handshakeToken()
    const channel = new MessageChannel()
    const port = channel.port1
    portRef.current?.close()
    portRef.current = port
    port.start()
    port.onmessage = (event) => {
      const message = decodeRoomAppClientMessage(event.data, appInstanceId)
      if (!message) {
        post({
          type: "error",
          appInstanceId,
          error: "unsupported_message",
        })
        return
      }
      if (message.type === "ready") {
        if (message.handshakeToken !== tokenRef.current) {
          setFailed(true)
          return
        }
        readyRef.current = true
        setReady(true)
        if (app.source !== "generated") setAgentHostReady(appInstanceId, true)
        if (!readyNotifiedRef.current) {
          readyNotifiedRef.current = true
          onReady?.(app.id)
        }
        const projected = projectRoomAppParticipants(participants)
        previousParticipantsRef.current = projected
        sharedStateRevisionRef.current = sharedState?.revision ?? null
        post({
          type: "ready",
          protocolVersion: 1,
          appInstanceId,
          self,
          participants: projected,
          ...(app.source === "generated"
            ? {}
            : { localRecovery: readLocalRecovery(appInstanceId) }),
          ...(sharedState ? { shared: sharedState } : {}),
        })
        return
      }
      if (message.type === "setLocalRecovery") {
        if (readyRef.current && app.source !== "generated")
          writeLocalRecovery(appInstanceId, message.snapshot)
        return
      }
      if (message.type === "agentResponse") {
        if (
          !readyRef.current ||
          !pendingAgentRequestsRef.current.has(message.requestId)
        )
          return
        pendingAgentRequestsRef.current.delete(message.requestId)
        respondAgentRequest({
          requestId: message.requestId,
          appInstanceId,
          ok: message.ok,
          ...(message.ok
            ? { result: message.result }
            : { error: message.error }),
        })
        return
      }
      if (message.type === "sendGeneratedState") {
        if (
          !sendGeneratedState?.(
            appInstanceId,
            message.expectedRevision,
            message.state
          )
        )
          post({ type: "error", appInstanceId, error: "rate_limited" })
        return
      }
      if (message.type === "capabilityRequest") {
        if (
          app.source !== "generated" ||
          message.bundleRevision !== generatedBundleRevision ||
          !generatedAppTaskRequestId ||
          !generatedAppAgentParticipantId ||
          !requestGeneratedCapability
        ) {
          const reason = !generatedAppAgentParticipantId
            ? "originating_agent_missing"
            : "capability_not_routable"
          recordTransportDiagnostic?.({
            event: "lane_transition",
            component: "room_app_host",
            lane: "participant_direct_reliable",
            transition: "capability_request",
            recoveryOwner: "none",
          })
          recordTransportDiagnostic?.({
            event: "lane_transition",
            component: "room_app_host",
            lane: "participant_direct_reliable",
            transition: "route_check",
            reason,
          })
          recordTransportDiagnostic?.({
            event: "lane_transition",
            component: "room_app_host",
            lane: "participant_direct_reliable",
            transition: "rejected",
            reason,
            recoveryOwner:
              reason === "originating_agent_missing"
                ? "none"
                : "room_projection",
          })
          post({
            type: "capability_result",
            appInstanceId,
            requestId: message.requestId,
            result: {
              type: "runtime-capability-result",
              requestId: message.requestId,
              ok: false,
              error: "unavailable",
            },
          })
          return
        }
        void requestGeneratedCapability({
          ...message,
          taskRequestId: generatedAppTaskRequestId,
          agentParticipantId: generatedAppAgentParticipantId,
        }).then(
          (result) => {
            if (readyRef.current)
              post({
                type: "capability_result",
                appInstanceId,
                requestId: message.requestId,
                result,
              })
          },
          () => {
            if (readyRef.current)
              post({
                type: "capability_result",
                appInstanceId,
                requestId: message.requestId,
                result: {
                  type: "runtime-capability-result",
                  requestId: message.requestId,
                  ok: false,
                  error: "unavailable",
                },
              })
          }
        )
        return
      }
      if (message.type === "milestone") {
        if (!readyRef.current || engagedNotifiedRef.current) return
        engagedNotifiedRef.current = true
        onEngaged?.(app.id)
        return
      }
      if (message.type === "sendReliableTo") {
        const now = Date.now()
        for (const [requestId, createdAt] of pendingUnicastRequestsRef.current)
          if (now - createdAt > 60_000)
            pendingUnicastRequestsRef.current.delete(requestId)
        if (pendingUnicastRequestsRef.current.has(message.requestId)) {
          post({
            type: "error",
            appInstanceId,
            requestId: message.requestId,
            error: "duplicate_request_id",
          })
          return
        }
        if (pendingUnicastRequestsRef.current.size >= 32) {
          post({
            type: "error",
            appInstanceId,
            requestId: message.requestId,
            error: "too_many_pending",
          })
          return
        }
        const requestId = message.requestId
        pendingUnicastRequestsRef.current.set(requestId, now)
        const result = sendUnicastRef.current(
          requestId,
          message.targetParticipantId,
          appInstanceId,
          message.payload
        )
        if (result !== "sent") {
          pendingUnicastRequestsRef.current.delete(requestId)
          post({
            type: "error",
            appInstanceId,
            requestId,
            error:
              result === "rate_limited"
                ? "rate_limited"
                : result === "payload_too_large"
                ? "payload_too_large"
                : "delivery_unavailable",
          })
        }
        return
      }
      const serializedBytes = serializedRoomAppBytes(message.payload)
      if (serializedBytes === null) return
      const lane = message.type === "sendReliable" ? "reliable" : "realtime"
      if (!sendRef.current(lane, appInstanceId, message.payload))
        post({ type: "error", appInstanceId, error: "rate_limited" })
    }
    frame.contentWindow.postMessage(
      {
        type: "room-app-bootstrap",
        protocolVersion: 1,
        appInstanceId,
        ...(app.source === "generated"
          ? { bundleRevision: generatedBundleRevision }
          : {}),
        handshakeToken: tokenRef.current,
      },
      app.origin === window.location.origin ? app.origin : "*",
      [channel.port2]
    )
  }, [
    app.id,
    app.origin,
    app.source,
    appInstanceId,
    generatedBundleRevision,
    onEngaged,
    onReady,
    participants,
    post,
    recordTransportDiagnostic,
    requestGeneratedCapability,
    generatedAppTaskRequestId,
    generatedAppAgentParticipantId,
    respondAgentRequest,
    self,
    setAgentHostReady,
    sendGeneratedState,
    sharedState,
  ])

  // The bridge belongs to the mounted App instance, never to the catalog
  // metadata that happens to describe it. A catalog refresh re-parses the Lab
  // catalog and hands this host a brand-new `RoomAppDefinition` object for the
  // same resident iframe (and even a real metadata edit must not reset a live
  // transport), so `app` object identity is not a teardown trigger. The only
  // real triggers are this instance going away and the browser genuinely
  // navigating the iframe — the latter re-runs `sendBootstrap` from `onLoad`,
  // which is already what replaces an obsolete port.
  const retireTransport = useCallback(() => {
    readyRef.current = false
    setReady(false)
    if (app.source !== "generated") setAgentHostReady(appInstanceId, false)
    portRef.current?.close()
    portRef.current = null
    pendingUnicastRequestsRef.current.clear()
    pendingAgentRequestsRef.current.clear()
  }, [app.source, appInstanceId, setAgentHostReady])

  useEffect(() => retireTransport, [appInstanceId, retireTransport])

  // Validation stays a metadata-only reaction. A definition that stops being
  // valid or allowlisted replaces the iframe with the unavailable state, so
  // that transition must retire the bridge the iframe owned.
  const appUsable = validateRoomAppDefinition(app) && isRoomAppAllowlisted(app)
  const downloadsAllowed = appUsable && app.source !== "generated"
  const clipboardWriteAllowed =
    appUsable && app.source !== "generated" && app.clipboardWrite === true

  useEffect(() => {
    if (!appUsable) setFailed(true)
  }, [appUsable])

  useEffect(() => {
    if (failed) retireTransport()
  }, [failed, retireTransport])

  useEffect(() => {
    return subscribe((message) => {
      if (!readyRef.current || message.appInstanceId !== appInstanceId) return
      post({
        type: message.lane,
        appInstanceId,
        sourceParticipantId: message.sourceParticipantId,
        payload: message.payload,
      })
    })
  }, [appInstanceId, post, subscribe])

  useEffect(() => {
    return subscribeUnicast((message) => {
      if (!readyRef.current || message.appInstanceId !== appInstanceId) return
      post({
        type: "unicast",
        appInstanceId,
        sourceParticipantId: message.sourceParticipantId,
        payload: message.payload,
      })
    })
  }, [appInstanceId, post, subscribeUnicast])

  useEffect(() => {
    return subscribeUnicastResults((result) => {
      if (
        !readyRef.current ||
        result.appInstanceId !== appInstanceId ||
        !pendingUnicastRequestsRef.current.has(result.requestId)
      )
        return
      pendingUnicastRequestsRef.current.delete(result.requestId)
      post({ type: "unicast_result", ...result })
    })
  }, [appInstanceId, post, subscribeUnicastResults])

  useEffect(() => {
    if (!subscribeGeneratedState) return
    return subscribeGeneratedState((message) => {
      if (!readyRef.current || message.appInstanceId !== appInstanceId) return
      // Engagement for a generated Task App. The strongest available truth
      // boundary is the Room's own accepted transition: this frame is the
      // authoritative `generated-app-state` broadcast, and
      // `sourceParticipantId` names the Human whose mutation the Room
      // validated and persisted. Only THIS browser's own accepted interaction
      // is engagement — a mount, a ready handshake, an initial GET/hydration,
      // a passive remote update, or another Human's change all carry a
      // different (or absent) source and can never count.
      //
      // The rejection path (`generated-app-state-conflict`) never carries a
      // source participant, so a refused mutation can never be mistaken for
      // an accepted one. Dedup is the same per-resident-App latch the curated
      // `milestone` path uses, so one resident App reports at most once.
      if (
        !engagedNotifiedRef.current &&
        message.sourceParticipantId !== undefined &&
        message.sourceParticipantId === self.participantId
      ) {
        engagedNotifiedRef.current = true
        onEngaged?.(app.id)
      }
      if (
        sharedStateRevisionRef.current !== null &&
        message.revision <= sharedStateRevisionRef.current
      )
        return
      sharedStateRevisionRef.current = message.revision
      post({
        type: "shared_state",
        appInstanceId,
        revision: message.revision,
        state: message.state,
        ...(message.sourceParticipantId
          ? { sourceParticipantId: message.sourceParticipantId }
          : {}),
      })
    })
  }, [
    app.id,
    appInstanceId,
    onEngaged,
    post,
    self.participantId,
    subscribeGeneratedState,
  ])

  // A state-only Room reconciliation updates the host without replacing its
  // iframe. This covers a reconnect or an initial GET race where the resident
  // host missed the direct generated-app-state message.
  useEffect(() => {
    if (!sharedState || !readyRef.current) return
    if (
      sharedStateRevisionRef.current !== null &&
      sharedState.revision <= sharedStateRevisionRef.current
    )
      return
    sharedStateRevisionRef.current = sharedState.revision
    post({
      type: "shared_state",
      appInstanceId,
      revision: sharedState.revision,
      state: sharedState.state,
    })
  }, [appInstanceId, post, sharedState])

  useEffect(() => {
    const next = projectRoomAppParticipants(participants)
    const previous = previousParticipantsRef.current
    if (!readyRef.current) {
      previousParticipantsRef.current = next
      return
    }
    const previousById = new Map(
      previous.map((participant) => [participant.participantId, participant])
    )
    const nextById = new Map(
      next.map((participant) => [participant.participantId, participant])
    )
    for (const participant of next) {
      if (!previousById.has(participant.participantId))
        post({
          type: "participant_join",
          appInstanceId,
          participant,
        })
    }
    for (const participant of previous) {
      if (!nextById.has(participant.participantId))
        post({
          type: "participant_leave",
          appInstanceId,
          participant,
        })
    }
    previousParticipantsRef.current = next
  }, [appInstanceId, participants, post])

  if (!appUsable)
    return <div role="alert">This Room App is not allowlisted.</div>

  const humanParticipantCount = projectRoomAppParticipants(participants).filter(
    (participant) => participant.kind === "human"
  ).length
  const showSoloInvite =
    Boolean(onInvite) && !failed && humanParticipantCount === 1

  return (
    <section
      aria-label={app.label}
      className={`flex min-h-0 flex-1 flex-col overflow-hidden bg-gray-950 ${
        isFullscreen ? "room-app-host--fullscreen" : ""
      }`}
      data-layout={isFullscreen ? "fullscreen" : "stage"}
      data-testid="room-app-host"
    >
      <div className="flex flex-none items-center justify-between gap-2 border-b border-gray-800 px-3 py-2 text-xs text-gray-300">
        <span className="min-w-0 truncate">{app.label}</span>
        <div className="flex flex-none items-center gap-2">
          {showReadyStatus ? (
            <span aria-live="polite">
              {failed ? "unavailable" : ready ? "ready" : "connecting…"}
            </span>
          ) : (
            (failed || !ready) && (
              <span aria-live="polite">
                {failed ? "unavailable" : "connecting…"}
              </span>
            )
          )}
          {onInvite && (
            <button
              type="button"
              onClick={() => void handleInvite("header")}
              aria-label="Invite to this activity"
              title="Copy an invite link for this activity"
              className="rounded px-2 py-1 text-gray-400 hover:bg-gray-800 hover:text-white"
            >
              <span aria-live="polite">
                {copiedSource === "header" ? "Copied!" : "Invite"}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleFullscreen}
            aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
            aria-pressed={isFullscreen}
            title={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
            className="rounded px-2 py-1 text-gray-400 hover:bg-gray-800 hover:text-white"
          >
            {isFullscreen ? "Exit fullscreen" : "Fullscreen"}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded px-2 py-1 text-gray-400 hover:bg-gray-800 hover:text-white"
          >
            Close
          </button>
        </div>
      </div>
      {showSoloInvite && (
        <div
          data-testid="room-app-solo-invite"
          className="flex flex-none items-center justify-between gap-2 border-b border-gray-800 bg-gray-900/80 px-3 py-1.5 text-xs text-gray-300"
        >
          <span
            className="min-w-0 truncate text-gray-300"
            title="Only you are in this Room — share the link to invite others"
          >
            Only you are in this Room — share the link to invite others
          </span>
          <button
            type="button"
            onClick={() => void handleInvite("solo")}
            className="shrink-0 whitespace-nowrap rounded border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 font-medium text-emerald-200 hover:bg-emerald-500/25"
          >
            <span aria-live="polite">
              {copiedSource === "solo" ? "Copied!" : "Copy invite link"}
            </span>
          </button>
        </div>
      )}
      {failed ? (
        <div className="flex flex-1 items-center justify-center p-6 text-sm text-gray-400">
          This Room App is unavailable. The Room is still usable.
        </div>
      ) : (
        <iframe
          ref={iframeRef}
          title={app.label}
          src={app.srcDoc ? undefined : app.url}
          srcDoc={app.srcDoc}
          sandbox={
            downloadsAllowed ? "allow-scripts allow-downloads" : "allow-scripts"
          }
          referrerPolicy="no-referrer"
          allow={clipboardWriteAllowed ? "clipboard-write" : ""}
          onLoad={sendBootstrap}
          onError={() => setFailed(true)}
          className="min-h-0 w-full min-w-0 flex-1 border-0"
          data-testid="room-app-iframe"
        />
      )}
    </section>
  )
}
