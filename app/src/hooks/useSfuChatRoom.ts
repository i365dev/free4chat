import { useCallback, useEffect, useRef, useState } from "react"

import { isAgentActivityTurnSequence } from "@common/agentActivity"
import { LOCAL_PEER_ID } from "@common/consts"
import type { GeneratedRoomAppPublication } from "@common/generatedRoomApp"
import {
  mergeRoomAndEphemeralMessages,
  reconcileCanonicalRoomMessages,
} from "@common/messageReconciliation"
import { participantDirectReliableChannelName } from "@common/participantDataChannel"
import {
  decodeRoomAppUnicastEnvelope,
  decodeRoomAppUnicastResult,
  decodeRoomAppAgentRequest,
  resolveProductionRoomAppId,
  decodeRoomAppEnvelope,
  encodeRoomAppUnicastRequest,
  encodeRoomAppEnvelope,
  isRoomAppInstanceForRoom,
  roomAppRateGuard,
  roomAppUnicastRateGuard,
  serializedRoomAppBytes,
  type RoomAppLane,
  type RoomAppSendResult,
  type RoomAppUnicastEnvelope,
  type RoomAppUnicastResult,
  type RoomAppAgentRequestEnvelope,
  type RoomAppTransportEnvelope,
} from "@common/roomApp"
import {
  installRoomAppTransportDiagnostics,
  RoomAppTransportDiagnosticTrace,
  roomAppCapabilityRouteReason,
  roomAppRequestTag,
  whiteboardProtocolType,
  type RoomAppDiagnosticInput,
} from "@common/roomAppTransportDiagnostics"
import { validateRoomAttachmentRead } from "@common/roomAttachments"
import { roomLifecycleDiagnostics } from "@common/roomLifecycleDiagnostics"
import type {
  RuntimeCapabilityOperation,
  RuntimeCapabilityResult,
} from "@common/runtimeCapability"
import { isBoundedRuntimeCapabilityResult } from "@common/runtimeCapability"
import {
  createSfuEgressSampler,
  SFU_EGRESS_SAMPLE_INTERVAL_MS,
  type SfuEgressSampleReason,
} from "@common/sfuEgress"
import {
  encodeTaskAttachmentWake,
  TASK_ATTACHMENT_PENDING_HEADER,
  TASK_ATTACHMENT_WAKE_HEADER,
} from "@common/taskAttachmentWake"
import {
  isTaskControlNotice,
  taskControlNoticeMessage,
} from "@common/taskExecution"
import { ActionType, Message, UserInfo } from "@common/types"
import {
  hashRoom,
  participantsBucket,
  trackAnalyticsEvent,
} from "@common/utils"
import { MAX_COLLAB_SUMMARY_LENGTH } from "@do/collab"
import {
  isTaskSessionError,
  validateTaskSessionListResult,
  MAX_TASK_SESSION_TOKEN_LENGTH,
  type TaskSessionError,
  type RelayHarnessSessionControls,
} from "@do/taskSession"

import type {
  LiveTranscriptSegment,
  LiveTranscriptState,
  AgentActivityProjection,
  TaskExecutionProjection,
  RoomAttachmentProjection,
  RoomAttachmentRead,
  RuntimeHostProjection,
} from "../room/types"
import type {
  SfuAgentVoiceState,
  SfuMessage,
  SfuParticipant,
  SfuRoomState,
  SfuSessionResponse,
  SfuTrack,
} from "../sfu/types"

type ConnectionStatus =
  | "verifying"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "verification_failed"
  | "failed"

/**
 * Local Human microphone capability (#402).
 *
 * Entering a Room never captures audio: voice starts only when the Human
 * explicitly enables it from persistent Room chrome. This state is the single
 * source of truth for that control, so a missing track can never be reported as
 * "live" and a failed capture is distinguishable from "never enabled".
 */
export type RoomMicState =
  | "not_enabled"
  | "requesting"
  | "live"
  | "muted"
  | "unavailable"

class TurnstileVerificationError extends Error {
  constructor(message = "Verification failed") {
    super(message)
    this.name = "TurnstileVerificationError"
  }
}

class StaleReconnectCapabilityError extends Error {
  constructor(readonly session: SfuSessionResponse) {
    super("The previous Human session is no longer authorized")
    this.name = "StaleReconnectCapabilityError"
  }
}

const MAX_FILE_SIZE = 20 * 1024 * 1024
const FILE_CHUNK_SIZE = 32 * 1024
const FILE_BUFFER_HIGH_WATER_MARK = 256 * 1024
const FILE_BUFFER_LOW_WATER_MARK = 64 * 1024
// #409: the browser may only name an existing Task. The bound matches the
// Room's canonical collaboration request id bound.
const MAX_TASK_INTERRUPT_REQUEST_ID_LENGTH = 64
// The Room bounds a canonical Task instruction at 4000 characters; the browser
// applies the same bound before sending.
const MAX_TASK_TEXT_LENGTH = 4000
// #421 Fix G: how long a benign Task control outcome stays on screen. It is
// local, transient feedback — never a sticky Room-wide banner.
const TASK_CONTROL_NOTICE_MS = 6000
const MAX_AGENT_ATTACHMENT_BYTES = 768 * 1024
const AGENT_IMAGE_MAX_DIMENSION = 1600
const AGENT_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"])
const AGENT_TEXT_TYPES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "text/yaml",
])
const AGENT_TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".csv",
  ".json",
  ".log",
  ".yml",
  ".yaml",
])
// Cloudflare can briefly acknowledge a newly re-published Agent audio track
// before it has an SDP answer for an already-connected Human listener. Keep
// recovery prompt, bounded, and specific to that publication.
const AGENT_AUDIO_SUBSCRIPTION_RETRY_DELAYS_MS = [100, 300] as const
const MAX_AGENT_AUDIO_SUBSCRIPTION_ATTEMPTS =
  1 + AGENT_AUDIO_SUBSCRIPTION_RETRY_DELAYS_MS.length
// A newly published Human screen-share track can be visible in Room state
// before Cloudflare makes it available to tracks/new. Keep the retry bounded
// and shared by Human audio/video subscriptions so one transient admission
// response cannot permanently lose a remote screen share.
const REMOTE_TRACK_SUBSCRIPTION_RETRY_DELAYS_MS = [
  100, 300, 1000, 3000,
] as const
const REMOTE_TRACK_READY_TIMEOUT_MS = 5000
const REMOTE_FILE_CHANNEL_OPEN_TIMEOUT_MS = 5000
const ROOM_APP_CHANNEL_OPEN_TIMEOUT_MS = 5000
// Runtime capability handlers run for up to eight seconds. Keep four seconds
// of browser-side grace for the correlated result to cross the DataChannel.
const RUNTIME_CAPABILITY_REQUEST_TIMEOUT_MS = 12_000
const ROOM_APP_RETRY_DELAYS_MS = [100, 500, 2000] as const

function agentTextMime(file: File): string | undefined {
  if (AGENT_TEXT_TYPES.has(file.type)) return file.type
  const name = file.name.toLowerCase()
  const dot = name.lastIndexOf(".")
  const ext = dot >= 0 ? name.slice(dot) : ""
  if (!AGENT_TEXT_EXTENSIONS.has(ext)) return undefined
  return (
    {
      ".txt": "text/plain",
      ".md": "text/markdown",
      ".csv": "text/csv",
      ".json": "application/json",
      ".log": "text/plain",
      ".yml": "text/yaml",
      ".yaml": "text/yaml",
    }[ext] ?? "text/plain"
  )
}

interface IncomingFileTransfer {
  id: string
  name: string
  mime: string
  size: number
  afterSequence?: number
  received: number
  chunks: ArrayBuffer[]
}

interface SfuApiResponse {
  dataChannels?: Array<{ id?: number }>
  errorCode?: string
  requiresImmediateRenegotiation?: boolean
  sessionDescription?: RTCSessionDescriptionInit
  tracks?: Array<{
    errorCode?: string
    errorDescription?: string
    mid?: string
    trackName?: string
  }>
}

interface AgentAudioSubscriptionRetry {
  attempt: number
  timeout: ReturnType<typeof setTimeout>
  subscriberSessionId: string
  subscriberPeerConnection: RTCPeerConnection
}

interface RemoteTrackSubscriptionRetry {
  attempt: number
  timeout: ReturnType<typeof setTimeout>
  subscriberSessionId: string
  subscriberPeerConnection: RTCPeerConnection
}

interface RemoteTrackBinding {
  peerConnection: RTCPeerConnection
  subscriberSessionId: string
  mid: string
  participantId: string
  publisherSessionId: string
  trackName: string
  kind: "audio" | "video"
  subscriptionKey: string
  attempt: number
  timeout: number | null
  attached: boolean
}

interface RemoteFileChannelAttempt {
  peerConnection: RTCPeerConnection
  subscriberSessionId: string
  publisherSessionId: string
  participantKind: "human" | "agent"
  attempt: number
  channel: RTCDataChannel | null
  channelId: number | null
}

interface RemoteRoomAppChannelAttempt {
  peerConnection: RTCPeerConnection
  subscriberSessionId: string
  publisherSessionId: string
  participantKind: "human" | "agent"
  lane: RoomAppLane
  direct: boolean
  attempt: number
  channel: RTCDataChannel | null
  channelId: number | null
  ready?: boolean
}

interface RemoteRoomAppChannelRetry {
  participantId: string
  peerConnection: RTCPeerConnection
  subscriberSessionId: string
  publisherSessionId: string
  participantKind: "human" | "agent"
  lane: RoomAppLane
  direct: boolean
  retryAttempt: number
  timeout: ReturnType<typeof setTimeout>
}

export interface RoomAppTransportStats {
  reliableMessages: number
  realtimeMessages: number
  bytesSent: number
  bytesReceived: number
  droppedMessages: number
}

function hasUsableSessionDescription(response: SfuApiResponse): boolean {
  const description = response.sessionDescription
  return Boolean(
    description &&
      typeof description.type === "string" &&
      description.type.length > 0 &&
      typeof description.sdp === "string" &&
      description.sdp.length > 0
  )
}

function addLocalMediaTrack(
  pc: RTCPeerConnection,
  track: MediaStreamTrack,
  stream: MediaStream
): RTCRtpTransceiver {
  // A PeerConnection can already contain recvonly video transceivers created
  // by SFU subscriptions. addTrack() is allowed to reuse one of those
  // transceivers, which changes its direction and can make Cloudflare's next
  // answer invalid when a second participant starts sharing. Local
  // publications always get their own stable sendonly m-line.
  return pc.addTransceiver(track, {
    direction: "sendonly",
    streams: [stream],
  })
}

async function addScreenTrack(
  pc: RTCPeerConnection,
  track: MediaStreamTrack,
  stream: MediaStream
) {
  try {
    if ("contentHint" in track) track.contentHint = "detail"
  } catch {
    // Some browsers expose a read-only hint.
  }
  const { sender } = addLocalMediaTrack(pc, track, stream)
  try {
    const parameters = sender.getParameters()
    if (!parameters.encodings.length) parameters.encodings = [{}]
    for (const encoding of parameters.encodings) encoding.maxBitrate = 600_000
    await sender.setParameters(parameters)
  } catch {
    // Unsupported sender controls must not prevent publication.
  }
}

function hasRemoteTrackError(response: SfuApiResponse): boolean {
  return Boolean(
    response.errorCode ||
      response.tracks?.some(
        (track) =>
          typeof track.errorCode === "string" && track.errorCode.length > 0
      )
  )
}

const TRANSIENT_REMOTE_TRACK_ADMISSION_ERRORS = new Set([
  "empty_track_error",
  "not_found_track_error",
])

function isTransientRemoteTrackAdmissionError(
  response: SfuApiResponse
): boolean {
  const errorCodes = [
    response.errorCode,
    ...(response.tracks?.map((track) => track.errorCode) ?? []),
  ]
  return errorCodes.some(
    (code) =>
      typeof code === "string" &&
      TRANSIENT_REMOTE_TRACK_ADMISSION_ERRORS.has(code)
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function isRuntimeCapabilityResultError(
  value: unknown
): value is NonNullable<RuntimeCapabilityResult["error"]> {
  return (
    value === "unavailable" ||
    value === "timeout" ||
    value === "invalid_request" ||
    value === "controller_error" ||
    value === "unauthorized" ||
    value === "duplicate_request" ||
    value === "busy"
  )
}

function summarizeRemoteTrackResponse(response: SfuApiResponse) {
  const tracks = Array.isArray(response.tracks) ? response.tracks : []
  return {
    requiresImmediateRenegotiation:
      response.requiresImmediateRenegotiation === true,
    hasSessionDescription: hasUsableSessionDescription(response),
    sessionDescriptionType: response.sessionDescription?.type ?? null,
    trackResultCount: tracks.length,
    trackHasMid: tracks.some(
      (track) => typeof track.mid === "string" && track.mid.length > 0
    ),
    topLevelErrorCode:
      typeof response.errorCode === "string"
        ? response.errorCode.slice(0, 64)
        : undefined,
    trackErrorCodes: tracks
      .map((track) =>
        typeof track.errorCode === "string"
          ? track.errorCode.slice(0, 64)
          : undefined
      )
      .filter((code): code is string => Boolean(code))
      .slice(0, 4),
  }
}

type VoiceDownstreamDiagnosticValue = string | number | boolean | string[]

function voiceDownstreamDiagnostic(
  event: string,
  details: Record<string, VoiceDownstreamDiagnosticValue> = {}
) {
  // These bounded fields are intentionally emitted for production diagnosis.
  // eslint-disable-next-line no-console
  console.info(
    `free4chat_voice_downstream ${JSON.stringify({ event, ...details })}`
  )
}

function sfuClientDiagnostic(
  event: string,
  details: Record<string, VoiceDownstreamDiagnosticValue> = {}
) {
  // Keep browser diagnostics coarse and free of room, participant, session,
  // SDP, MID, SSRC, track, file, and message identifiers.
  // eslint-disable-next-line no-console
  console.info(
    `free4chat_sfu_downstream ${JSON.stringify({ event, ...details })}`
  )
}

function diagnosticParticipantKind(
  kind: unknown
): "agent" | "human" | "unknown" {
  return kind === "agent" || kind === "human" ? kind : "unknown"
}

function diagnosticTrackKind(kind: unknown): "audio" | "video" | "unknown" {
  return kind === "audio" || kind === "video" ? kind : "unknown"
}

function diagnosticErrorType(error: unknown): string {
  return error instanceof Error && error.name ? error.name : typeof error
}

/** #409: the bounded, presentation-only page a Human picker can render. */
export interface TaskSessionPage {
  sessions: TaskSessionRow[]
  projects: TaskSessionProjectRow[]
  nextPageToken?: string
  hasMore: boolean
  controls?: RelayHarnessSessionControls
}

export interface TaskSessionRow {
  token: string
  title: string
  projectToken: string
  projectLabel: string
  updatedAt?: string
}

export interface TaskSessionProjectRow {
  token: string
  label: string
}

export type TaskSessionListResult =
  | { ok: true; page: TaskSessionPage }
  | { ok: false; error: TaskSessionError }

export type TaskSessionStartResult =
  | { ok: true }
  | { ok: false; error: TaskSessionError }

/**
 * #409: browser-side backstop for one private session request. The Room's own
 * pending record expires first (TASK_SESSION_PENDING_TTL_MS), so a real answer
 * always wins this race; this only prevents an indefinitely pending promise.
 */
const TASK_SESSION_CLIENT_TIMEOUT_MS = 25_000

function userFacingRoomError(error: string | undefined): string {
  switch (error) {
    case "runtime_provider_claim_limit":
      return "A Runtime connection is already waiting. Try again after it finishes or expires."
    case "runtime_provider_claim_expired":
    case "runtime_provider_claim_not_found":
      return "Runtime connection expired. Try again."
    case "runtime_provider_claim_human_invalid":
    case "runtime_provider_proof_required":
    case "runtime_provider_handle_invalid":
      return "Runtime connection is no longer available. Try again."
    case "target_not_in_room":
      return "That Agent is no longer in this Room."
    case "target_not_agent":
      return "Choose a connected Agent to start a task."
    case "summary_required":
      return "Add a short instruction for the Agent."
    default:
      if (error?.startsWith("runtime_"))
        return "Runtime connection unavailable."
      return error || "SFU room error"
  }
}

function taskLocalErrorMessage(error: string | undefined): string {
  switch (error) {
    case "task_target_not_in_room":
      return "No connected Agent is available for this task. Choose one to continue."
    case "task_target_not_agent":
      return "Choose a connected Agent for this task."
    case "unknown_task_request":
      return "This task is no longer available."
    case "task_agent_not_reachable":
      return "This task's Agent is not reachable right now."
    case "instruction_queued_interrupt_unavailable":
      return "Your instruction was queued, but the current turn could not be interrupted."
    default:
      return "This task could not complete that action."
  }
}

function isAgentImage(file: File): boolean {
  return AGENT_IMAGE_TYPES.has(file.type)
}

/** #363 A2: Task attachments reuse the existing bounded Room attachment API,
 * whose bounded failure surface is mapped to Human-readable text. */
function taskAttachmentErrorMessage(error: unknown): string {
  switch (error) {
    case "attachment_too_large":
      return "Task attachments are limited to 768 KB"
    case "unsupported_image_type":
    case "unsupported_attachment_type":
      return "Only images and text files can be attached to a task"
    case "task_target_not_in_room":
    case "unknown_task_request":
      return "This task is no longer active"
    case "task_attachment_not_participant":
      return "This task is no longer available"
    case "room_expired":
      return "This Room has expired"
    default:
      return "Couldn't attach the file to this task"
  }
}

/** Text-like files are uploaded for read_attachment too; the MCP layer
 * returns them as decoded text instead of ImageContent. */
function isAgentTextFile(file: File): boolean {
  return (
    file.size > 0 &&
    file.size <= MAX_AGENT_ATTACHMENT_BYTES &&
    agentTextMime(file) !== undefined
  )
}

async function createAgentVisionCopy(file: File): Promise<Blob> {
  const sourceUrl = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = sourceUrl
    await image.decode()
    const sourceWidth = image.naturalWidth
    const sourceHeight = image.naturalHeight
    if (
      sourceWidth <= AGENT_IMAGE_MAX_DIMENSION &&
      sourceHeight <= AGENT_IMAGE_MAX_DIMENSION &&
      file.size <= MAX_AGENT_ATTACHMENT_BYTES
    )
      return file.slice(0, file.size, file.type)

    let scale = Math.min(
      1,
      AGENT_IMAGE_MAX_DIMENSION / Math.max(sourceWidth, sourceHeight)
    )
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const canvas = document.createElement("canvas")
      canvas.width = Math.max(1, Math.round(sourceWidth * scale))
      canvas.height = Math.max(1, Math.round(sourceHeight * scale))
      const context = canvas.getContext("2d")
      if (!context) throw new Error("Canvas is unavailable")
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
      for (const quality of [0.82, 0.68, 0.52, 0.38]) {
        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, "image/jpeg", quality)
        )
        if (blob && blob.size <= MAX_AGENT_ATTACHMENT_BYTES) return blob
      }
      scale *= 0.75
    }
    throw new Error("Image is too large for Agent vision")
  } finally {
    URL.revokeObjectURL(sourceUrl)
  }
}

/**
 * #363 review (point 1): the composer's release edge for one Room file
 * submission. `onReadiness` fires exactly once — after the Human DataChannel
 * transfer has genuinely begun and, when a bounded Agent-readable copy applies
 * to this file, after that bounded copy has been published. It receives an
 * error instead when an applicable bounded copy could not be published, so the
 * composer keeps its draft truthful rather than releasing text into an Agent
 * context that is missing the attachment. The full 20 MB transfer is
 * deliberately never awaited here.
 */
interface RoomFileSendHooks {
  onReadiness?: (error?: unknown) => void
}

interface SfuSession extends SfuSessionResponse {
  room: string
}

interface SfuServerMessage {
  type:
    | "state"
    | "trackPublished"
    | "participantUpdated"
    | "message"
    | "attachment"
    | "expired"
    | "error"
    | "agentActivity"
    | "room-app-unicast"
    | "room-app-unicast-result"
    | "room-app-agent-request"
    | "task-session-list-result"
    | "task-session-start-result"
    | "taskExecution"
    | "task-control-notice"
    | "generated-app-state"
    | "generated-app-state-conflict"
    | "generated-app-state-error"
  state?: SfuRoomState
  attachment?: RoomAttachmentProjection
  participant?: Partial<SfuParticipant> & {
    track?: SfuTrack
    sessionId?: string
    muted?: boolean
    fileChannelReady?: boolean
    appDataChannelReady?: boolean
  }
  message?: SfuMessage
  error?: string
  /** Present only for feedback caused by one canonical Task interaction. */
  taskRequestId?: string
  requestId?: string
  result?: Record<string, unknown>
  expiresAt?: number
  activity?: AgentActivityProjection | null
  /** #421 Fix C: one authoritative Task execution projection state change. */
  execution?: TaskExecutionProjection
  /** #421 Fix G: one benign Task control outcome, for transient local
   * feedback only — never the Room-wide error banner. */
  notice?: unknown
  agentParticipantId?: string
  scopeId?: string
  protocolVersion?: number
  appInstanceId?: string
  sourceParticipantId?: string
  payload?: Record<string, unknown>
  ok?: boolean
  // #409 Task Session Continuation private results. Presentation data only:
  // there is deliberately no field for a real ACP session id, cwd, or provider
  // cursor, because none ever leaves the Runtime.
  sessions?: unknown
  projects?: unknown
  controls?: unknown
  nextPageToken?: unknown
  hasMore?: unknown
  revision?: number
  generatedState?: Record<string, unknown>
}

const roomMessageToMessage = (
  message: SfuMessage,
  localParticipantId?: string
): Message => {
  return {
    peerId:
      message.peerId === localParticipantId ? LOCAL_PEER_ID : message.peerId,
    name: message.name,
    kind: message.kind,
    type: message.type === "action" ? "action" : "text",
    messageId: message.id,
    createdAt: message.createdAt,
    sequence: message.sequence,
    text: message.text,
    actionType: message.actionType as ActionType | undefined,
    actionPayload: message.actionPayload,
    collab: message.collab,
    permission: message.permission,
    taskRequestId: message.taskRequestId,
    targets: message.targets,
  }
}

export interface UseSfuChatRoomOptions {
  mountedAppId?: string
  enabled?: boolean
  /**
   * Called only when creating a brand-new Human SFU session (never on
   * reconnect). Must resolve with a fresh, single-use Turnstile token.
   */
  getTurnstileToken?: () => Promise<string>
}

export function useSfuChatRoom(
  roomName: string,
  nickName: string,
  roomType: "audio" | "screenshare",
  options: UseSfuChatRoomOptions = {}
) {
  const { enabled = true, getTurnstileToken } = options
  const nickNameRef = useRef(nickName)
  nickNameRef.current = nickName
  const previousNickNameRef = useRef(nickName)
  const [participants, setParticipants] = useState<UserInfo[]>([])
  const [messages, setMessages] = useState<Message[]>([])
  const [attachments, setAttachments] = useState<RoomAttachmentProjection[]>([])
  // #346: the canonical Room generation's analytics correlation id, exactly
  // as projected by RoomState. Undefined until the first authoritative Room
  // state arrives; the browser never invents one.
  const [analyticsRoomId, setAnalyticsRoomId] = useState<string | undefined>(
    undefined
  )
  const [taskLiveViews, setTaskLiveViews] = useState<
    SfuRoomState["taskLiveViews"]
  >({})
  const [generatedApps, setGeneratedApps] = useState<
    Record<string, GeneratedRoomAppPublication>
  >({})
  const [error, setError] = useState("")
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("verifying")
  const [roomAppsEnabled, setRoomAppsEnabled] = useState(false)
  const [resolvedRoomType] = useState<"audio" | "screenshare">(roomType)
  const [liveTranscript, setLiveTranscript] = useState<LiveTranscriptState>({
    active: false,
  })
  const [liveTranscriptSegments, setLiveTranscriptSegments] = useState<
    LiveTranscriptSegment[]
  >([])
  const [runtimeHosts, setRuntimeHosts] = useState<
    Record<string, RuntimeHostProjection> | undefined
  >()
  // The server's existing media-admission projection remains the final
  // environment-level availability signal. Start false so the Room UI never
  // offers a speculative transcript activation before authoritative state.
  const [liveTranscriptMediaAvailable, setLiveTranscriptMediaAvailable] =
    useState(false)
  const [agentVoice, setAgentVoiceState] = useState<SfuAgentVoiceState>({})
  const [agentVoiceMediaAvailable, setAgentVoiceMediaAvailable] =
    useState(false)
  const [agentActivities, setAgentActivities] = useState<
    AgentActivityProjection[]
  >([])
  // #409: the Room's transient Task execution projection. The browser only
  // renders it; it never derives or optimistically invents execution state.
  const [taskExecutions, setTaskExecutions] = useState<
    TaskExecutionProjection[]
  >([])
  // #421 Fix G: transient, LOCAL feedback for a benign Task control race (for
  // example "this turn has already finished"). It is deliberately separate
  // from `error`: a control race must never raise the Room-wide failure
  // banner, and it clears itself.
  const [taskControlNotice, setTaskControlNotice] = useState("")
  const [taskControlNoticeTaskRequestId, setTaskControlNoticeTaskRequestId] =
    useState<string | undefined>(undefined)
  const [taskLocalError, setTaskLocalError] = useState<
    { taskRequestId: string; message: string } | undefined
  >(undefined)
  const taskControlNoticeTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null)

  const sessionRef = useRef<SfuSession | null>(null)
  const roomStateRef = useRef<SfuRoomState | null>(null)
  const agentActivitiesRef = useRef<AgentActivityProjection[]>([])
  const websocketRef = useRef<WebSocket | null>(null)
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null)
  const localAudioTrackRef = useRef<MediaStreamTrack | null>(null)
  const localScreenTrackRef = useRef<MediaStreamTrack | null>(null)
  const localScreenTrackNameRef = useRef("")
  // #402: voice is opt-in. One in-flight explicit microphone request at a time,
  // plus an explicit local capability state so "never enabled" is never inferred
  // from a null track ref, which cannot distinguish it from "capture failed".
  const micRequestRef = useRef(false)
  const [localMicState, setLocalMicState] =
    useState<RoomMicState>("not_enabled")
  const remoteAudioStreamsRef = useRef(new Map<string, MediaStream>())
  const remoteScreenStreamsRef = useRef(new Map<string, MediaStream>())
  const participantMapRef = useRef(new Map<string, SfuParticipant>())
  const subscribedTracksRef = useRef(new Set<string>())
  // `subscribedTracksRef` is admission/in-flight state. Keep a separate set
  // for subscriptions whose full negotiation completed, so a Room readiness
  // reset (for example a control WebSocket reconnect) can re-assert the ACK
  // without issuing a second tracks/new request. In-flight or failed keys
  // never enter this set and therefore can never ACK early.
  const readySubscribedTracksRef = useRef(new Set<string>())
  const agentAudioSubscriptionRetriesRef = useRef(
    new Map<string, AgentAudioSubscriptionRetry>()
  )
  const remoteTrackSubscriptionRetriesRef = useRef(
    new Map<string, RemoteTrackSubscriptionRetry>()
  )
  const subscribeTrackRef = useRef<
    (
      participant: SfuParticipant,
      track: SfuTrack,
      attempt?: number
    ) => Promise<void>
  >(async () => undefined)
  // #409: one pending private session request per browser, correlated by the
  // requestId the Room echoes back. Bounded by construction: the picker keeps
  // at most one request in flight and every entry expires.
  const pendingTaskSessionRequestsRef = useRef(
    new Map<
      string,
      {
        kind: "list" | "start"
        settle: (result: TaskSessionListResult | TaskSessionStartResult) => void
        timeout: ReturnType<typeof setTimeout>
      }
    >()
  )

  const pendingRuntimeCapabilityRequestsRef = useRef(
    new Map<
      string,
      {
        settle: (result: RuntimeCapabilityResult) => void
        timeout: ReturnType<typeof setTimeout>
        appInstanceId: string
        bundleRevision: number
        agentParticipantId: string
      }
    >()
  )
  const remoteTrackBindingsRef = useRef(new Map<string, RemoteTrackBinding>())
  const negotiationQueueRef = useRef(Promise.resolve())
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reconnectAttemptsRef = useRef(0)
  const roomReconnectActiveRef = useRef(false)
  const roomConnectionWaitingRef = useRef(false)
  const roomTerminalRef = useRef(false)
  const mediaReconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )
  const mediaReconnectAttemptsRef = useRef(0)
  const mediaReconnectPromiseRef = useRef<Promise<void> | null>(null)
  const mediaReconnectRef = useRef<(() => Promise<void>) | null>(null)
  const initialConnectRef = useRef<(() => Promise<void>) | null>(null)
  const localFileChannelRef = useRef<RTCDataChannel | null>(null)
  const remoteFileChannelsRef = useRef(new Map<string, RTCDataChannel>())
  const remoteFileChannelAttemptsRef = useRef(
    new Map<string, RemoteFileChannelAttempt>()
  )
  const remoteFileChannelAttemptCountsRef = useRef(new Map<string, number>())
  const remoteFileChannelIdsRef = useRef(new Map<string, number>())
  const localRoomAppChannelsRef = useRef(new Map<RoomAppLane, RTCDataChannel>())
  const remoteRoomAppChannelsRef = useRef(new Map<string, RTCDataChannel>())
  const remoteRoomAppChannelIdsRef = useRef(new Map<string, number>())
  const remoteRoomAppChannelAttemptsRef = useRef(
    new Map<string, RemoteRoomAppChannelAttempt>()
  )
  const remoteRoomAppChannelAttemptCountsRef = useRef(new Map<string, number>())
  const remoteRoomAppChannelRetriesRef = useRef(
    new Map<string, RemoteRoomAppChannelRetry>()
  )
  const scheduleRemoteRoomAppChannelRetryRef = useRef<
    | ((
        key: string,
        participantId: string,
        attempt: RemoteRoomAppChannelAttempt,
        retryAttempt: number
      ) => void)
    | null
  >(null)
  const roomAppDiagnosticRef = useRef<RoomAppTransportDiagnosticTrace | null>(
    null
  )
  if (!roomAppDiagnosticRef.current)
    roomAppDiagnosticRef.current = new RoomAppTransportDiagnosticTrace()
  const roomAppDiagnostic = roomAppDiagnosticRef.current
  const recordRoomAppTransportDiagnostic = useCallback(
    (fields: RoomAppDiagnosticInput) => roomAppDiagnostic.record(fields),
    [roomAppDiagnostic]
  )
  roomAppDiagnostic.setSnapshotProvider(() => ({
    localReliableState:
      localRoomAppChannelsRef.current.get("reliable")?.readyState ?? "absent",
    remoteReliablePeers: Array.from(remoteRoomAppChannelsRef.current.entries())
      .filter(
        ([key, channel]) =>
          key.endsWith(":reliable") && channel.readyState === "open"
      )
      .map(([key]) => key.slice(0, -":reliable".length))
      .slice(0, 32),
  }))
  useEffect(
    () => installRoomAppTransportDiagnostics(roomAppDiagnostic),
    [roomAppDiagnostic]
  )
  const roomAppListenersRef = useRef(
    new Set<(message: RoomAppTransportEnvelope) => void>()
  )
  const roomAppUnicastListenersRef = useRef(
    new Set<(message: RoomAppUnicastEnvelope) => void>()
  )
  const roomAppUnicastResultListenersRef = useRef(
    new Set<(result: RoomAppUnicastResult) => void>()
  )
  const roomAppAgentRequestListenersRef = useRef(
    new Set<(request: RoomAppAgentRequestEnvelope) => void>()
  )
  const roomAppHostsRef = useRef(new Set<string>())
  const generatedAppStateListenersRef = useRef(
    new Set<
      (message: {
        appInstanceId: string
        revision: number
        state: Record<string, unknown>
        sourceParticipantId?: string
      }) => void
    >()
  )
  const roomAppOutboundRateRef = useRef(roomAppRateGuard())
  const roomAppInboundRateRef = useRef(roomAppRateGuard())
  const roomAppUnicastRateRef = useRef(roomAppUnicastRateGuard())
  const roomAppStatsRef = useRef<RoomAppTransportStats>({
    reliableMessages: 0,
    realtimeMessages: 0,
    bytesSent: 0,
    bytesReceived: 0,
    droppedMessages: 0,
  })
  const roomAppsServerEnabledRef = useRef(false)
  const dataChannelBootstrapReadyRef = useRef(false)
  const roomAppsEnabledRef = useRef(false)
  const roomAppChannelsReadyRef = useRef(false)
  const dataChannelsRef = useRef(new Set<RTCDataChannel>())
  const dataChannelIdsRef = useRef(new Set<number>())
  const localFileChannelIdRef = useRef<number | null>(null)
  const localTrackMidsRef = useRef(new Map<string, string>())
  const incomingFilesRef = useRef(new Map<string, IncomingFileTransfer>())
  const objectUrlsRef = useRef(new Set<string>())
  const roomMessagesRef = useRef<Message[]>([])
  const attachmentsRef = useRef<RoomAttachmentProjection[]>([])
  const ephemeralMessagesRef = useRef<Message[]>([])
  const fileSendQueueRef = useRef(Promise.resolve())
  const dataChannelReadyRef = useRef(false)
  const closingRef = useRef(false)
  const freshAdmissionVisibilityCancelRef = useRef<(() => void) | null>(null)
  const freshAdmissionGenerationRef = useRef(0)
  const freshAdmissionPageShowAbortRef = useRef<AbortController | null>(null)
  const sfuEgressSamplerRef = useRef<ReturnType<
    typeof createSfuEgressSampler
  > | null>(null)
  const sfuEgressTimerRef = useRef<number | null>(null)
  const sfuEgressContextRef = useRef(
    new WeakMap<
      object,
      {
        roomHash: string
        roomType: "audio" | "screenshare"
        participantBucket: ReturnType<typeof participantsBucket>
      }
    >()
  )
  const mountedAppRef = useRef(options.mountedAppId)
  mountedAppRef.current = options.mountedAppId
  const analyticsContextRef = useRef({ roomName, roomType: resolvedRoomType })
  analyticsContextRef.current = { roomName, roomType: resolvedRoomType }
  if (!sfuEgressSamplerRef.current) {
    sfuEgressSamplerRef.current = createSfuEgressSampler((sample, source) => {
      const sourceContext =
        typeof source === "object" && source !== null
          ? sfuEgressContextRef.current.get(source)
          : undefined
      const currentContext = analyticsContextRef.current
      const participantCount =
        participantMapRef.current.size || (sessionRef.current ? 1 : 0)
      const context = sourceContext ?? {
        roomHash: hashRoom(currentContext.roomName),
        roomType: currentContext.roomType,
        participantBucket: participantsBucket(participantCount),
      }
      trackAnalyticsEvent("SFUEgressSample", {
        roomHash: context.roomHash,
        roomType: context.roomType,
        participantBucket: context.participantBucket,
        ...sample,
      })
    })
  }

  const sampleSfuEgress = useCallback(
    (
      reason: SfuEgressSampleReason,
      peerConnection: RTCPeerConnection | null = peerConnectionRef.current
    ) => {
      if (!peerConnection || typeof peerConnection.getStats !== "function")
        return
      const participantCount =
        participantMapRef.current.size || (sessionRef.current ? 1 : 0)
      sfuEgressContextRef.current.set(peerConnection, {
        roomHash: hashRoom(analyticsContextRef.current.roomName),
        roomType: analyticsContextRef.current.roomType,
        participantBucket: participantsBucket(participantCount),
      })
      sfuEgressSamplerRef.current?.sample(
        peerConnection,
        () => peerConnection.getStats(),
        reason,
        resolveProductionRoomAppId(mountedAppRef.current) ?? undefined
      )
    },
    []
  )

  // Track continuous idle time, including changes while already hidden.
  // Gate retries only. Never close an established connection on a timer.
  const idleSince = useRef<number | null>(null)
  const deferredRetry = useRef<"socket" | "media" | null>(null)
  const updateIdleClock = useCallback(() => {
    const localId = sessionRef.current?.participantId
    if (
      document.visibilityState !== "hidden" ||
      !localId ||
      participantMapRef.current.size !== 1 ||
      !participantMapRef.current.has(localId) ||
      localAudioTrackRef.current?.readyState === "live" ||
      localScreenTrackRef.current?.readyState === "live"
    ) {
      idleSince.current = null
      return
    }
    idleSince.current ??= Date.now()
  }, [])

  const idleRetryPaused = useCallback(
    () =>
      document.visibilityState === "hidden" &&
      idleSince.current !== null &&
      Date.now() - idleSince.current >= 15 * 60_000,
    []
  )

  const rebuildParticipants = useCallback(() => {
    updateIdleClock()
    const state = roomStateRef.current
    const session = sessionRef.current
    const localId = session?.participantId
    const list: UserInfo[] = []
    if (localId && session) {
      const local = participantMapRef.current.get(localId)
      // #402: the local voice projection is only audible/active when a live
      // local track exists. With no track there is no local voice capability at
      // all, and the bounded public projection can only say "muted" — never
      // "live and unmuted".
      const localAudioTrack = localAudioTrackRef.current
      const localVoiceLive = Boolean(
        localAudioTrack && localAudioTrack.readyState === "live"
      )
      list.push({
        name: local?.name ?? nickNameRef.current,
        kind: local?.kind ?? "human",
        room: roomName,
        peerId: LOCAL_PEER_ID,
        connected: true,
        muteState: localVoiceLive
          ? local?.media?.muted ?? !localAudioTrack!.enabled
          : true,
        audioStream: localVoiceLive
          ? new MediaStream([localAudioTrack!])
          : null,
        screenShareEnabled: Boolean(localScreenTrackRef.current),
        screenShareStream: localScreenTrackRef.current
          ? new MediaStream([localScreenTrackRef.current])
          : null,
      })
    }
    for (const participant of state?.participants ?? []) {
      if (participant.id === localId) continue
      const hasScreenShare = (participant.media?.tracks ?? []).some(
        (track) => track.kind === "video"
      )
      list.push({
        name: participant.name,
        kind: participant.kind,
        room: roomName,
        peerId: participant.id,
        connected: participant.connected,
        muteState: participant.media?.muted,
        capabilities:
          participant.kind === "agent"
            ? participant.capabilities?.advertised
            : undefined,
        surface: participant.kind === "agent" ? participant.surface : undefined,
        runtimeHostId:
          participant.kind === "agent" ? participant.runtimeHostId : undefined,
        // #409: the Agent's own additive Runtime feature projection. Purely
        // additive — an older Runtime simply never sets it, so "Continue
        // session" is not offered there and the modal is unchanged.
        taskSessionContinuation:
          participant.kind === "agent" &&
          participant.runtimeFeatures?.taskSessionContinuation === true,
        voiceAvailable:
          participant.kind === "agent" &&
          state?.agentVoiceMediaAvailable === true &&
          participant.runtimeHostId !== undefined &&
          state.runtimeHosts?.[participant.runtimeHostId]?.speech.tts === true,
        voiceEnabled:
          participant.kind === "agent" &&
          state?.agentVoice?.[participant.id]?.enabled === true,
        activity:
          participant.kind === "agent"
            ? agentActivitiesRef.current.find(
                (activity) =>
                  activity.agentParticipantId === participant.id &&
                  activity.scopeId === "room"
              )?.state
            : undefined,
        audioStream: remoteAudioStreamsRef.current.get(participant.id) ?? null,
        screenShareEnabled: hasScreenShare,
        screenShareStream:
          remoteScreenStreamsRef.current.get(participant.id) ?? null,
      })
    }
    setParticipants(list)
  }, [roomName, updateIdleClock])

  const sendSocketMessage = useCallback((message: object): boolean => {
    const socket = websocketRef.current
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message))
      return true
    }
    return false
  }, [])

  // Renaming a participant updates the live Room identity in place instead of
  // rebuilding the WebSocket, PeerConnection, or participantId. The initial
  // join already carried the name; only a later change needs a rename frame.
  useEffect(() => {
    if (previousNickNameRef.current === nickName) return
    previousNickNameRef.current = nickName
    const trimmed = nickName.trim()
    if (!trimmed) return
    const localId = sessionRef.current?.participantId
    if (localId) {
      const localParticipant = participantMapRef.current.get(localId)
      if (localParticipant) localParticipant.name = trimmed
      const stateParticipant = roomStateRef.current?.participants.find(
        (participant) => participant.id === localId
      )
      if (stateParticipant) stateParticipant.name = trimmed
      rebuildParticipants()
    }
    sendSocketMessage({ type: "rename", name: trimmed })
  }, [nickName, rebuildParticipants, sendSocketMessage])

  const roomAppChannelKey = useCallback(
    (participantId: string, lane: RoomAppLane) => `${participantId}:${lane}`,
    []
  )

  const requestGeneratedAppCapability = useCallback(
    (request: {
      appInstanceId: string
      bundleRevision: number
      taskRequestId: string
      agentParticipantId: string
      requestId: string
      capabilityId: string
      operation: RuntimeCapabilityOperation
      action?: string
      args?: Record<string, unknown>
    }): Promise<RuntimeCapabilityResult> => {
      if (pendingRuntimeCapabilityRequestsRef.current.has(request.requestId))
        return Promise.resolve({
          type: "runtime-capability-result",
          requestId: request.requestId,
          ok: false,
          error: "duplicate_request",
        })
      if (pendingRuntimeCapabilityRequestsRef.current.size >= 4)
        return Promise.resolve({
          type: "runtime-capability-result",
          requestId: request.requestId,
          ok: false,
          error: "busy",
        })
      return new Promise((settle) => {
        const timeout = setTimeout(() => {
          pendingRuntimeCapabilityRequestsRef.current.delete(request.requestId)
          settle({
            type: "runtime-capability-result",
            requestId: request.requestId,
            ok: false,
            error: "timeout",
          })
        }, RUNTIME_CAPABILITY_REQUEST_TIMEOUT_MS)
        pendingRuntimeCapabilityRequestsRef.current.set(request.requestId, {
          settle,
          timeout,
          appInstanceId: request.appInstanceId,
          bundleRevision: request.bundleRevision,
          agentParticipantId: request.agentParticipantId,
        })
        const agent = participantMapRef.current.get(request.agentParticipantId)
        const agentChannel = remoteRoomAppChannelsRef.current.get(
          roomAppChannelKey(request.agentParticipantId, "reliable")
        )
        const pc = peerConnectionRef.current
        const subscriberSession = sessionRef.current
        const publisherSessionId =
          agent?.kind === "agent"
            ? agent.participantDataTransport?.sessionId
            : undefined
        const encoded = encodeRoomAppEnvelope({
          appInstanceId: request.appInstanceId,
          lane: "reliable",
          payload: {
            type: "runtime-capability-request",
            requestId: request.requestId,
            appInstanceId: request.appInstanceId,
            bundleRevision: request.bundleRevision,
            taskRequestId: request.taskRequestId,
            agentParticipantId: request.agentParticipantId,
            capabilityId: request.capabilityId,
            operation: request.operation,
            ...(request.action ? { action: request.action } : {}),
            ...(request.args ? { args: request.args } : {}),
          },
        })
        const laneState = agentChannel?.readyState ?? "absent"
        const directLaneKey = roomAppChannelKey(
          request.agentParticipantId,
          "reliable"
        )
        const routeReason = roomAppCapabilityRouteReason({
          agentFound: agent?.kind === "agent",
          publisherReady:
            agent?.kind === "agent" &&
            agent.participantDataTransport?.ready === true,
          peerConnectionState: pc?.connectionState ?? null,
          subscriberSessionPresent: Boolean(subscriberSession?.sessionId),
          publisherSessionPresent: Boolean(publisherSessionId),
          laneState,
          encoded: Boolean(encoded),
          retryExhausted:
            (remoteRoomAppChannelAttemptCountsRef.current.get(directLaneKey) ??
              0) > ROOM_APP_RETRY_DELAYS_MS.length,
        })
        const diagnosticFields = {
          lane: "participant_direct_reliable" as const,
          subscriberEpoch: roomAppDiagnostic.laneEpoch(
            "subscriber",
            subscriberSession?.participantId ?? "current"
          ),
          publisherEpoch: roomAppDiagnostic.laneEpoch(
            "publisher",
            request.agentParticipantId
          ),
          peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
            "peer_connection",
            "current"
          ),
        }
        roomAppDiagnostic.record({
          event: "lane_transition",
          ...diagnosticFields,
          transition: "capability_request",
          recoveryOwner: "none",
        })
        roomAppDiagnostic.record({
          event: "lane_transition",
          ...diagnosticFields,
          transition: "route_check",
          ...(routeReason ? { reason: routeReason } : {}),
        })
        if (routeReason) {
          roomAppDiagnostic.record({
            event: "lane_transition",
            ...diagnosticFields,
            transition: "rejected",
            reason: routeReason,
            recoveryOwner:
              routeReason === "agent_transport_not_ready"
                ? "room_projection"
                : routeReason === "peer_connection_not_connected"
                ? "media_reconnect"
                : routeReason.startsWith("direct_lane_")
                ? "browser"
                : "none",
          })
          clearTimeout(timeout)
          pendingRuntimeCapabilityRequestsRef.current.delete(request.requestId)
          settle({
            type: "runtime-capability-result",
            requestId: request.requestId,
            ok: false,
            error: "unavailable",
          })
        } else {
          try {
            agentChannel!.send(encoded!)
            roomAppDiagnostic.record({
              event: "lane_transition",
              ...diagnosticFields,
              transition: "sent",
              recoveryOwner: "none",
            })
          } catch {
            roomAppDiagnostic.record({
              event: "lane_transition",
              ...diagnosticFields,
              transition: "rejected",
              reason: "send_failed",
              recoveryOwner: "browser",
            })
            clearTimeout(timeout)
            pendingRuntimeCapabilityRequestsRef.current.delete(
              request.requestId
            )
            settle({
              type: "runtime-capability-result",
              requestId: request.requestId,
              ok: false,
              error: "unavailable",
            })
          }
        }
      })
    },
    [roomAppChannelKey, roomAppDiagnostic]
  )

  const isCurrentAgentAudioPublication = useCallback(
    (participantId: string, sessionId: string, trackName: string): boolean => {
      const participant = participantMapRef.current.get(participantId)
      return Boolean(
        participant?.kind === "agent" &&
          participant.media?.sessionId === sessionId &&
          participant.media.tracks.some(
            (track) => track.kind === "audio" && track.trackName === trackName
          )
      )
    },
    []
  )

  const isCurrentSubscriberSession = useCallback(
    (
      subscriberSessionId: string,
      subscriberPeerConnection: RTCPeerConnection
    ): boolean =>
      sessionRef.current?.sessionId === subscriberSessionId &&
      peerConnectionRef.current === subscriberPeerConnection,
    []
  )

  const removeRemoteTrackBinding = useCallback(
    (binding: RemoteTrackBinding) => {
      if (remoteTrackBindingsRef.current.get(binding.mid) !== binding)
        return false
      if (binding.timeout !== null) clearTimeout(binding.timeout)
      remoteTrackBindingsRef.current.delete(binding.mid)
      const hasReplacement = [...remoteTrackBindingsRef.current.values()].some(
        (candidate) =>
          candidate.peerConnection === binding.peerConnection &&
          candidate.subscriptionKey === binding.subscriptionKey
      )
      if (!hasReplacement) {
        subscribedTracksRef.current.delete(binding.subscriptionKey)
        readySubscribedTracksRef.current.delete(binding.subscriptionKey)
      }
      return true
    },
    []
  )

  const clearRemoteTrackBindings = useCallback(() => {
    for (const binding of remoteTrackBindingsRef.current.values()) {
      if (binding.timeout !== null) clearTimeout(binding.timeout)
      subscribedTracksRef.current.delete(binding.subscriptionKey)
      readySubscribedTracksRef.current.delete(binding.subscriptionKey)
    }
    remoteTrackBindingsRef.current.clear()
  }, [])

  const clearRemoteTrackBindingsForParticipant = useCallback(
    (participantId: string) => {
      for (const binding of remoteTrackBindingsRef.current.values()) {
        if (binding.participantId === participantId)
          removeRemoteTrackBinding(binding)
      }
    },
    [removeRemoteTrackBinding]
  )

  const clearRemoteTrackSubscriptionRetry = useCallback(
    (key: string, reason?: string) => {
      const retry = remoteTrackSubscriptionRetriesRef.current.get(key)
      if (!retry) return
      clearTimeout(retry.timeout)
      remoteTrackSubscriptionRetriesRef.current.delete(key)
      if (reason)
        sfuClientDiagnostic("remote_track_retry_cancelled", {
          attempt: retry.attempt,
          reason,
        })
    },
    []
  )

  const clearRemoteTrackSubscriptionRetriesForParticipant = useCallback(
    (participantId: string, reason: string) => {
      for (const key of remoteTrackSubscriptionRetriesRef.current.keys()) {
        if (key.startsWith(`${participantId}:`))
          clearRemoteTrackSubscriptionRetry(key, reason)
      }
    },
    [clearRemoteTrackSubscriptionRetry]
  )

  const clearAllRemoteTrackSubscriptionRetries = useCallback(
    (reason: string) => {
      for (const key of remoteTrackSubscriptionRetriesRef.current.keys())
        clearRemoteTrackSubscriptionRetry(key, reason)
    },
    [clearRemoteTrackSubscriptionRetry]
  )

  const resetRemoteTrackSubscription = useCallback(
    (
      participantId: string,
      publisherSessionId: string,
      trackName: string,
      kind: "audio" | "video"
    ) => {
      const subscriptionKey = `${participantId}:${publisherSessionId}:${trackName}`
      clearRemoteTrackSubscriptionRetry(subscriptionKey, "track_reset")
      for (const binding of remoteTrackBindingsRef.current.values()) {
        if (binding.subscriptionKey === subscriptionKey)
          removeRemoteTrackBinding(binding)
      }
      subscribedTracksRef.current.delete(subscriptionKey)
      readySubscribedTracksRef.current.delete(subscriptionKey)
      const streams =
        kind === "video"
          ? remoteScreenStreamsRef.current
          : remoteAudioStreamsRef.current
      const stream = streams.get(participantId)
      stream?.getTracks().forEach((track) => track.stop())
      streams.delete(participantId)
    },
    [clearRemoteTrackSubscriptionRetry, removeRemoteTrackBinding]
  )

  const registerRemoteTrackBinding = useCallback(
    (input: Omit<RemoteTrackBinding, "timeout" | "attached">) => {
      const existing = remoteTrackBindingsRef.current.get(input.mid)
      if (existing) removeRemoteTrackBinding(existing)
      const binding: RemoteTrackBinding = {
        ...input,
        timeout: null,
        attached: false,
      }
      binding.timeout = window.setTimeout(() => {
        if (remoteTrackBindingsRef.current.get(binding.mid) !== binding) return
        const participant = participantMapRef.current.get(binding.participantId)
        const isCurrentSubscriber =
          peerConnectionRef.current === binding.peerConnection &&
          sessionRef.current?.sessionId === binding.subscriberSessionId
        removeRemoteTrackBinding(binding)
        sfuClientDiagnostic("remote_track_wait_timeout", {
          participant_kind: diagnosticParticipantKind(participant?.kind),
          track_kind: binding.kind,
        })
        if (
          participant?.kind === "human" &&
          isCurrentSubscriber &&
          !closingRef.current
        ) {
          // Cloudflare already admitted this mid. Keep the dedup marker until
          // the existing media reconnect replaces the PeerConnection/session;
          // a Room resync on this connection must not create another mid.
          subscribedTracksRef.current.add(binding.subscriptionKey)
          readySubscribedTracksRef.current.delete(binding.subscriptionKey)
          sfuClientDiagnostic("remote_track_reconnect_requested", {
            track_kind: binding.kind,
            reason: "wait_timeout",
          })
          void mediaReconnectRef.current?.()
        }
      }, REMOTE_TRACK_READY_TIMEOUT_MS)
      remoteTrackBindingsRef.current.set(input.mid, binding)
      sfuClientDiagnostic("remote_track_mid_registered", {
        participant_kind: diagnosticParticipantKind(
          participantMapRef.current.get(input.participantId)?.kind
        ),
        track_kind: input.kind,
        attempt: input.attempt,
      })
      return binding
    },
    [removeRemoteTrackBinding]
  )

  const cleanupRemoteFileChannel = useCallback(
    (
      participantId: string,
      attempt: RemoteFileChannelAttempt,
      reason: string
    ) => {
      const activeAttempt =
        remoteFileChannelAttemptsRef.current.get(participantId)
      const readyChannel = remoteFileChannelsRef.current.get(participantId)
      const ownsAttempt = activeAttempt === attempt
      const ownsReadyChannel = readyChannel === attempt.channel
      if (!ownsAttempt && !ownsReadyChannel) return false
      if (ownsAttempt)
        remoteFileChannelAttemptsRef.current.delete(participantId)
      if (ownsReadyChannel) {
        remoteFileChannelsRef.current.delete(participantId)
        remoteFileChannelIdsRef.current.delete(participantId)
      }
      if (attempt.channel) {
        dataChannelsRef.current.delete(attempt.channel)
        attempt.channel.close()
      }
      if (attempt.channelId !== null)
        dataChannelIdsRef.current.delete(attempt.channelId)
      incomingFilesRef.current.delete(participantId)
      sfuClientDiagnostic("remote_file_channel_retry_allowed", {
        participant_kind: attempt.participantKind,
        reason,
      })
      return true
    },
    []
  )

  const clearAllRemoteFileChannels = useCallback(
    (reason: string) => {
      const participantIds = new Set([
        ...remoteFileChannelAttemptsRef.current.keys(),
        ...remoteFileChannelsRef.current.keys(),
      ])
      for (const participantId of participantIds) {
        const attempt =
          remoteFileChannelAttemptsRef.current.get(participantId) ??
          (() => {
            const channel = remoteFileChannelsRef.current.get(participantId)
            const channelId = remoteFileChannelIdsRef.current.get(participantId)
            if (!channel) return null
            return {
              peerConnection: peerConnectionRef.current!,
              subscriberSessionId: sessionRef.current?.sessionId ?? "",
              publisherSessionId: "",
              participantKind: "human" as const,
              attempt: 0,
              channel,
              channelId: channelId ?? null,
            }
          })()
        if (attempt) cleanupRemoteFileChannel(participantId, attempt, reason)
      }
    },
    [cleanupRemoteFileChannel]
  )

  const clearAgentAudioSubscriptionRetry = useCallback(
    (key: string, reason?: string) => {
      const retry = agentAudioSubscriptionRetriesRef.current.get(key)
      if (!retry) return
      clearTimeout(retry.timeout)
      agentAudioSubscriptionRetriesRef.current.delete(key)
      if (reason)
        voiceDownstreamDiagnostic("agent_audio_subscription_retry_cancelled", {
          attempt: retry.attempt,
          reason,
        })
    },
    []
  )

  const clearAgentAudioSubscriptionRetriesForParticipant = useCallback(
    (participantId: string, reason: string) => {
      for (const key of agentAudioSubscriptionRetriesRef.current.keys()) {
        if (key.startsWith(`${participantId}:`))
          clearAgentAudioSubscriptionRetry(key, reason)
      }
    },
    [clearAgentAudioSubscriptionRetry]
  )

  const clearAllAgentAudioSubscriptionRetries = useCallback(
    (reason: string) => {
      for (const key of agentAudioSubscriptionRetriesRef.current.keys())
        clearAgentAudioSubscriptionRetry(key, reason)
    },
    [clearAgentAudioSubscriptionRetry]
  )

  const enqueueNegotiation = useCallback(
    <T>(operation: () => Promise<T>): Promise<T> => {
      const next = negotiationQueueRef.current.then(operation, operation)
      negotiationQueueRef.current = next.then(
        () => undefined,
        () => undefined
      )
      return next
    },
    []
  )

  const apiRequest = useCallback(async (path: string, body: object) => {
    const method =
      path === "renegotiate" || path.endsWith("/close") ? "PUT" : "POST"
    const response = await fetch(`/api/sfu/${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as {
        error?: string
      }
      throw new Error(data.error || `SFU request failed (${response.status})`)
    }
    const raw = await response.text()
    return (raw ? JSON.parse(raw) : {}) as SfuApiResponse
  }, [])

  const closeDataChannels = useCallback(
    async (session: SfuSession | null = sessionRef.current) => {
      if (!session || dataChannelIdsRef.current.size === 0) {
        remoteRoomAppChannelIdsRef.current.clear()
        return
      }
      const dataChannels = [...dataChannelIdsRef.current].map((id) => ({ id }))
      try {
        await apiRequest("datachannels/close", {
          room: roomName,
          participantId: session.participantId,
          token: session.participantToken,
          sessionId: session.sessionId,
          dataChannels,
        })
      } catch {
        // The SFU session may already be gone during network recovery.
      } finally {
        dataChannelIdsRef.current.clear()
        localFileChannelIdRef.current = null
        remoteFileChannelIdsRef.current.clear()
        remoteRoomAppChannelIdsRef.current.clear()
        localRoomAppChannelsRef.current.clear()
        roomAppChannelsReadyRef.current = false
      }
    },
    [apiRequest, roomName]
  )

  const waitForDataChannelOpen = useCallback(
    (channel: RTCDataChannel, timeoutMs = 10000): Promise<void> => {
      if (channel.readyState === "open") return Promise.resolve()
      return new Promise((resolve, reject) => {
        const timeout = window.setTimeout(() => {
          cleanup()
          reject(new Error("SFU data channel timed out"))
        }, timeoutMs)
        const cleanup = () => {
          window.clearTimeout(timeout)
          channel.removeEventListener("open", onOpen)
          channel.removeEventListener("close", onClose)
          channel.removeEventListener("error", onError)
        }
        const onOpen = () => {
          cleanup()
          resolve()
        }
        const onClose = () => {
          cleanup()
          reject(new Error("SFU data channel closed"))
        }
        const onError = () => {
          cleanup()
          reject(new Error("SFU data channel failed"))
        }
        channel.addEventListener("open", onOpen)
        channel.addEventListener("close", onClose)
        channel.addEventListener("error", onError)
      })
    },
    []
  )

  const waitForSendCapacity = useCallback(
    (channel: RTCDataChannel): Promise<void> => {
      if (channel.bufferedAmount <= FILE_BUFFER_HIGH_WATER_MARK)
        return Promise.resolve()
      return new Promise((resolve, reject) => {
        const timeout = window.setTimeout(() => {
          cleanup()
          reject(new Error("SFU data channel backpressure timeout"))
        }, 10000)
        const cleanup = () => {
          window.clearTimeout(timeout)
          channel.removeEventListener("bufferedamountlow", onLow)
          channel.removeEventListener("close", onClose)
          channel.removeEventListener("error", onError)
        }
        const onLow = () => {
          cleanup()
          resolve()
        }
        const onClose = () => {
          cleanup()
          reject(new Error("SFU data channel closed"))
        }
        const onError = () => {
          cleanup()
          reject(new Error("SFU data channel failed"))
        }
        channel.bufferedAmountLowThreshold = FILE_BUFFER_LOW_WATER_MARK
        channel.addEventListener("bufferedamountlow", onLow)
        channel.addEventListener("close", onClose)
        channel.addEventListener("error", onError)
      })
    },
    []
  )

  const replaceRoomMessages = useCallback((nextMessages: Message[]) => {
    roomMessagesRef.current = reconcileCanonicalRoomMessages(
      roomMessagesRef.current,
      nextMessages
    )
    setMessages(
      mergeRoomAndEphemeralMessages(
        roomMessagesRef.current,
        ephemeralMessagesRef.current
      )
    )
  }, [])

  const appendRoomMessage = useCallback((message: Message) => {
    roomMessagesRef.current = [...roomMessagesRef.current, message]
    setMessages(
      mergeRoomAndEphemeralMessages(
        roomMessagesRef.current,
        ephemeralMessagesRef.current
      )
    )
  }, [])

  const appendEphemeralMessage = useCallback((message: Message) => {
    if (
      message.messageId &&
      ephemeralMessagesRef.current.some(
        (existing) => existing.messageId === message.messageId
      )
    )
      return
    ephemeralMessagesRef.current = [
      ...ephemeralMessagesRef.current,
      { ...message, ephemeral: true },
    ]
    setMessages(
      mergeRoomAndEphemeralMessages(
        roomMessagesRef.current,
        ephemeralMessagesRef.current
      )
    )
  }, [])

  const latestObservedRoomSequence = useCallback(() => {
    const latestMessageSequence = roomMessagesRef.current.reduce(
      (latest, message) =>
        typeof message.sequence === "number" &&
        Number.isSafeInteger(message.sequence) &&
        message.sequence >= 0
          ? Math.max(latest, message.sequence)
          : latest,
      0
    )

    return attachmentsRef.current.reduce(
      (latest, attachment) =>
        typeof attachment.sequence === "number" &&
        Number.isSafeInteger(attachment.sequence) &&
        attachment.sequence >= 0
          ? Math.max(latest, attachment.sequence)
          : latest,
      latestMessageSequence
    )
  }, [])

  const addReceivedFileMessage = useCallback(
    (
      peerId: string,
      name: string,
      file: Pick<
        IncomingFileTransfer,
        "id" | "name" | "mime" | "size" | "afterSequence"
      >,
      chunks: ArrayBuffer[]
    ) => {
      const blob = new Blob(chunks, { type: file.mime })
      const fileLink = URL.createObjectURL(blob)
      objectUrlsRef.current.add(fileLink)
      appendEphemeralMessage({
        peerId,
        name,
        type: file.mime.startsWith("image/") ? "image" : "file",
        messageId: file.id,
        afterSequence: file.afterSequence,
        fileLink,
        fileName: file.name,
        fileSize: file.size,
      })
    },
    [appendEphemeralMessage]
  )

  const resetRemoteParticipant = useCallback(
    (participantId: string) => {
      clearAgentAudioSubscriptionRetriesForParticipant(
        participantId,
        "participant_reset"
      )
      clearRemoteTrackSubscriptionRetriesForParticipant(
        participantId,
        "participant_reset"
      )
      for (const key of subscribedTracksRef.current) {
        if (key.startsWith(`${participantId}:`))
          subscribedTracksRef.current.delete(key)
      }
      for (const key of readySubscribedTracksRef.current) {
        if (key.startsWith(`${participantId}:`))
          readySubscribedTracksRef.current.delete(key)
      }

      clearRemoteTrackBindingsForParticipant(participantId)
      const fileAttempt =
        remoteFileChannelAttemptsRef.current.get(participantId) ??
        (() => {
          const channel = remoteFileChannelsRef.current.get(participantId)
          const channelId = remoteFileChannelIdsRef.current.get(participantId)
          if (!channel) return null
          return {
            peerConnection: peerConnectionRef.current!,
            subscriberSessionId: sessionRef.current?.sessionId ?? "",
            publisherSessionId: "",
            participantKind: "human" as const,
            attempt: 0,
            channel,
            channelId: channelId ?? null,
          }
        })()
      if (fileAttempt)
        cleanupRemoteFileChannel(
          participantId,
          fileAttempt,
          "participant_reset"
        )
      remoteFileChannelAttemptCountsRef.current.delete(participantId)

      remoteAudioStreamsRef.current
        .get(participantId)
        ?.getTracks()
        .forEach((track) => track.stop())
      remoteScreenStreamsRef.current
        .get(participantId)
        ?.getTracks()
        .forEach((track) => track.stop())
      remoteAudioStreamsRef.current.delete(participantId)
      remoteScreenStreamsRef.current.delete(participantId)
    },
    [
      clearAgentAudioSubscriptionRetriesForParticipant,
      clearRemoteTrackSubscriptionRetriesForParticipant,
      clearRemoteTrackBindingsForParticipant,
      cleanupRemoteFileChannel,
    ]
  )

  const handleFileChannelMessage = useCallback(
    (channelKey: string, peerId: string, name: string, event: MessageEvent) => {
      if (typeof event.data === "string") {
        let message: {
          type?: string
          id?: string
          name?: string
          mime?: string
          size?: number
          afterSequence?: number
        }
        try {
          message = JSON.parse(event.data) as typeof message
        } catch {
          return
        }
        if (
          message.type === "file-start" &&
          message.id &&
          typeof message.name === "string" &&
          typeof message.mime === "string" &&
          typeof message.size === "number" &&
          message.size >= 0 &&
          message.size <= MAX_FILE_SIZE
        ) {
          incomingFilesRef.current.set(channelKey, {
            id: message.id,
            name: message.name.slice(0, 256),
            mime: message.mime.slice(0, 128),
            size: message.size,
            // The sender reports the latest Room sequence it had observed at
            // transfer start. Preserve it even when this receiver's Room
            // socket is behind; later Room messages can still arrive and
            // complete the causal ordering.
            afterSequence:
              typeof message.afterSequence === "number" &&
              Number.isSafeInteger(message.afterSequence) &&
              message.afterSequence >= 0
                ? message.afterSequence
                : undefined,
            received: 0,
            chunks: [],
          })
          return
        }
        if (message.type === "file-end") {
          const transfer = incomingFilesRef.current.get(channelKey)
          if (!transfer || transfer.id !== message.id) return
          incomingFilesRef.current.delete(channelKey)
          if (transfer.received !== transfer.size) return
          addReceivedFileMessage(peerId, name, transfer, transfer.chunks)
        }
        return
      }

      const transfer = incomingFilesRef.current.get(channelKey)
      if (!transfer) return
      const consumeChunk = (chunk: ArrayBuffer) => {
        if (transfer.received + chunk.byteLength > transfer.size) {
          incomingFilesRef.current.delete(channelKey)
          return
        }
        transfer.chunks.push(chunk)
        transfer.received += chunk.byteLength
      }
      if (event.data instanceof ArrayBuffer) {
        consumeChunk(event.data)
      } else if (event.data instanceof Blob) {
        void event.data.arrayBuffer().then(consumeChunk)
      }
    },
    [addReceivedFileMessage]
  )

  const roomAppChannelName = useCallback(
    (participantId: string, lane: RoomAppLane) =>
      `room-app-${lane}-${participantId}`,
    []
  )

  const handleRoomAppChannelMessage = useCallback(
    (sourceParticipantId: string, lane: RoomAppLane, event: MessageEvent) => {
      const envelope = decodeRoomAppEnvelope(event.data)
      const capabilityRequestId =
        envelope?.payload.type === "runtime-capability-result" &&
        typeof envelope.payload.requestId === "string"
          ? envelope.payload.requestId
          : null
      const pendingCapability = capabilityRequestId
        ? pendingRuntimeCapabilityRequestsRef.current.get(capabilityRequestId)
        : undefined
      const isPendingGeneratedCapabilityResult = Boolean(
        lane === "reliable" &&
          envelope &&
          pendingCapability &&
          pendingCapability.agentParticipantId === sourceParticipantId &&
          pendingCapability.appInstanceId === envelope.appInstanceId &&
          pendingCapability.bundleRevision === envelope.payload.bundleRevision
      )
      if (
        !envelope ||
        envelope.lane !== lane ||
        (!isRoomAppInstanceForRoom(roomName, envelope.appInstanceId) &&
          !isPendingGeneratedCapabilityResult)
      ) {
        roomAppStatsRef.current.droppedMessages += 1
        if (lane === "reliable")
          roomAppDiagnostic.record({
            event: "reliable_receive_dropped",
            peerParticipantId: sourceParticipantId,
            reason: "invalid_envelope",
          })
        return
      }
      const bytes = new TextEncoder().encode(
        JSON.stringify(envelope)
      ).byteLength
      if (!roomAppInboundRateRef.current.allow(lane, bytes)) {
        roomAppStatsRef.current.droppedMessages += 1
        if (lane === "reliable")
          roomAppDiagnostic.record({
            event: "reliable_receive_dropped",
            peerParticipantId: sourceParticipantId,
            appInstanceId: envelope.appInstanceId,
            reason: "rate_limited",
          })
        return
      }
      roomAppStatsRef.current.bytesReceived += bytes
      if (lane === "reliable") roomAppStatsRef.current.reliableMessages += 1
      else roomAppStatsRef.current.realtimeMessages += 1
      if (lane === "reliable")
        roomAppDiagnostic.record({
          event: "reliable_received",
          peerParticipantId: sourceParticipantId,
          appInstanceId: envelope.appInstanceId,
          protocolType: whiteboardProtocolType(envelope.payload),
        })
      if (
        lane === "reliable" &&
        envelope.payload.type === "runtime-capability-result" &&
        typeof envelope.payload.requestId === "string"
      ) {
        const pending = pendingRuntimeCapabilityRequestsRef.current.get(
          envelope.payload.requestId
        )
        if (
          !pending ||
          pending.agentParticipantId !== sourceParticipantId ||
          pending.appInstanceId !== envelope.appInstanceId ||
          pending.bundleRevision !== envelope.payload.bundleRevision
        )
          return
        pendingRuntimeCapabilityRequestsRef.current.delete(
          envelope.payload.requestId
        )
        clearTimeout(pending.timeout)
        const resultValid =
          envelope.payload.ok !== true ||
          isBoundedRuntimeCapabilityResult(envelope.payload.result)
        const ok = envelope.payload.ok === true && resultValid
        pending.settle({
          type: "runtime-capability-result",
          requestId: envelope.payload.requestId,
          ok,
          ...(ok
            ? { result: envelope.payload.result as Record<string, unknown> }
            : {}),
          ...(ok
            ? {}
            : {
                error:
                  resultValid &&
                  isRuntimeCapabilityResultError(envelope.payload.error)
                    ? envelope.payload.error
                    : "controller_error",
              }),
        })
        return
      }
      const received = { ...envelope, sourceParticipantId }
      for (const listener of roomAppListenersRef.current) listener(received)
    },
    [roomName, roomAppDiagnostic]
  )

  const clearRemoteRoomAppChannelRetry = useCallback(
    (key: string, reason?: string) => {
      const retry = remoteRoomAppChannelRetriesRef.current.get(key)
      if (!retry) return false
      clearTimeout(retry.timeout)
      remoteRoomAppChannelRetriesRef.current.delete(key)
      const staleReason =
        reason === "participant_data_transport_changed"
          ? "stale_publisher_generation"
          : reason === "session_changed" ||
            reason === "media_reconnect" ||
            reason === "peer_connection_replaced"
          ? "stale_subscriber_generation"
          : null
      if (staleReason)
        roomAppDiagnostic.record({
          event: "lane_transition",
          lane: retry.direct
            ? "participant_direct_reliable"
            : retry.lane === "reliable"
            ? "room_app_reliable"
            : "room_app_realtime",
          transition: "stale_transition_dropped",
          reason: staleReason,
          subscriberEpoch: roomAppDiagnostic.laneEpoch(
            "subscriber",
            sessionRef.current?.participantId ?? "current"
          ),
          publisherEpoch: roomAppDiagnostic.laneEpoch(
            "publisher",
            retry.participantId
          ),
          peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
            "peer_connection",
            "current"
          ),
          retryAttempt: retry.retryAttempt - 1,
          retryBudget: ROOM_APP_RETRY_DELAYS_MS.length,
          recoveryOwner: "none",
        })
      return true
    },
    [roomAppDiagnostic]
  )

  const clearAllRemoteRoomAppChannelRetries = useCallback(
    (reason?: string) => {
      for (const retry of remoteRoomAppChannelRetriesRef.current.values()) {
        clearTimeout(retry.timeout)
        const staleReason =
          reason === "participant_data_transport_changed"
            ? "stale_publisher_generation"
            : reason === "media_reconnect" ||
              reason === "peer_connection_replaced"
            ? "stale_subscriber_generation"
            : null
        if (staleReason)
          roomAppDiagnostic.record({
            event: "lane_transition",
            lane: retry.direct
              ? "participant_direct_reliable"
              : retry.lane === "reliable"
              ? "room_app_reliable"
              : "room_app_realtime",
            transition: "stale_transition_dropped",
            reason: staleReason,
            subscriberEpoch: roomAppDiagnostic.laneEpoch(
              "subscriber",
              sessionRef.current?.participantId ?? "current"
            ),
            publisherEpoch: roomAppDiagnostic.laneEpoch(
              "publisher",
              retry.participantId
            ),
            peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
              "peer_connection",
              "current"
            ),
            retryAttempt: retry.retryAttempt - 1,
            retryBudget: ROOM_APP_RETRY_DELAYS_MS.length,
            recoveryOwner: "none",
          })
      }
      remoteRoomAppChannelRetriesRef.current.clear()
    },
    [roomAppDiagnostic]
  )

  const cleanupRemoteRoomAppChannel = useCallback(
    (key: string, attempt: RemoteRoomAppChannelAttempt, reason: string) => {
      const activeAttempt = remoteRoomAppChannelAttemptsRef.current.get(key)
      const readyChannel = remoteRoomAppChannelsRef.current.get(key)
      const ownsAttempt = activeAttempt === attempt
      const ownsReadyChannel = readyChannel === attempt.channel
      if (!ownsAttempt && !ownsReadyChannel) return false
      if (ownsAttempt) remoteRoomAppChannelAttemptsRef.current.delete(key)
      if (ownsReadyChannel) remoteRoomAppChannelsRef.current.delete(key)
      if (attempt.channel) {
        dataChannelsRef.current.delete(attempt.channel)
        attempt.channel.close()
      }
      const channelId =
        attempt.channelId ?? remoteRoomAppChannelIdsRef.current.get(key) ?? null
      if (channelId !== null) dataChannelIdsRef.current.delete(channelId)
      if (ownsReadyChannel || ownsAttempt)
        remoteRoomAppChannelIdsRef.current.delete(key)
      sfuClientDiagnostic("room_app_channel_cleanup", { reason })
      if (attempt.lane === "reliable")
        roomAppDiagnostic.record({
          event: "remote_reliable_closed",
          peerParticipantId: key.slice(0, -":reliable".length),
          reason:
            reason === "media_reconnect"
              ? "media_reconnect"
              : reason === "establishment_failed"
              ? "establishment_failed"
              : "closed",
        })
      roomAppDiagnostic.record({
        event: "lane_transition",
        lane: attempt.direct
          ? "participant_direct_reliable"
          : attempt.lane === "reliable"
          ? "room_app_reliable"
          : "room_app_realtime",
        transition: "closed",
        reason: attempt.direct
          ? reason === "media_reconnect"
            ? "peer_connection_not_connected"
            : "direct_lane_closed"
          : reason === "media_reconnect"
          ? "peer_connection_not_connected"
          : "closed",
        subscriberEpoch: roomAppDiagnostic.laneEpoch(
          "subscriber",
          sessionRef.current?.participantId ?? "current"
        ),
        publisherEpoch: roomAppDiagnostic.laneEpoch(
          "publisher",
          key.slice(0, key.lastIndexOf(":"))
        ),
        peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
          "peer_connection",
          "current"
        ),
        recoveryOwner:
          reason === "media_reconnect" ? "media_reconnect" : "browser",
      })
      const staleReason =
        reason === "participant_data_transport_changed"
          ? "stale_publisher_generation"
          : reason === "media_reconnect" ||
            reason === "session_changed" ||
            reason === "peer_connection_replaced"
          ? "stale_subscriber_generation"
          : null
      if (staleReason)
        roomAppDiagnostic.record({
          event: "lane_transition",
          lane: attempt.direct
            ? "participant_direct_reliable"
            : attempt.lane === "reliable"
            ? "room_app_reliable"
            : "room_app_realtime",
          transition: "stale_transition_dropped",
          reason: staleReason,
          subscriberEpoch: roomAppDiagnostic.laneEpoch(
            "subscriber",
            sessionRef.current?.participantId ?? "current"
          ),
          publisherEpoch: roomAppDiagnostic.laneEpoch(
            "publisher",
            key.slice(0, key.lastIndexOf(":"))
          ),
          peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
            "peer_connection",
            "current"
          ),
          recoveryOwner: "none",
        })
      return true
    },
    [roomAppDiagnostic]
  )

  const clearAllRemoteRoomAppChannels = useCallback(
    (reason: string) => {
      clearAllRemoteRoomAppChannelRetries(reason)
      const keys = new Set([
        ...remoteRoomAppChannelAttemptsRef.current.keys(),
        ...remoteRoomAppChannelsRef.current.keys(),
      ])
      for (const key of keys) {
        const attempt =
          remoteRoomAppChannelAttemptsRef.current.get(key) ??
          (() => {
            const channel = remoteRoomAppChannelsRef.current.get(key)
            if (!channel) return null
            const lane = key.split(":")[1] as RoomAppLane
            return {
              peerConnection: peerConnectionRef.current!,
              subscriberSessionId: sessionRef.current?.sessionId ?? "",
              publisherSessionId: "",
              participantKind: "human" as const,
              lane,
              direct: false,
              attempt: 0,
              channel,
              channelId: remoteRoomAppChannelIdsRef.current.get(key) ?? null,
            }
          })()
        if (attempt) cleanupRemoteRoomAppChannel(key, attempt, reason)
      }
      remoteRoomAppChannelAttemptCountsRef.current.clear()
    },
    [clearAllRemoteRoomAppChannelRetries, cleanupRemoteRoomAppChannel]
  )

  const resetRemoteRoomAppParticipant = useCallback(
    (participantId: string, reason: string) => {
      for (const lane of ["reliable", "realtime"] as const) {
        const key = roomAppChannelKey(participantId, lane)
        clearRemoteRoomAppChannelRetry(key, reason)
        const attempt =
          remoteRoomAppChannelAttemptsRef.current.get(key) ??
          (() => {
            const channel = remoteRoomAppChannelsRef.current.get(key)
            if (!channel) return null
            return {
              peerConnection: peerConnectionRef.current!,
              subscriberSessionId: sessionRef.current?.sessionId ?? "",
              publisherSessionId: "",
              participantKind: "human" as const,
              lane,
              direct: false,
              attempt: 0,
              channel,
              channelId: remoteRoomAppChannelIdsRef.current.get(key) ?? null,
            }
          })()
        if (attempt) cleanupRemoteRoomAppChannel(key, attempt, reason)
        remoteRoomAppChannelAttemptCountsRef.current.delete(key)
      }
    },
    [
      clearRemoteRoomAppChannelRetry,
      cleanupRemoteRoomAppChannel,
      roomAppChannelKey,
    ]
  )

  const subscribeRoomAppChannel = useCallback(
    async (participant: SfuParticipant, lane: RoomAppLane, attempt = 1) => {
      const pc = peerConnectionRef.current
      const session = sessionRef.current
      const media = participant.media
      const publisherSessionId =
        participant.kind === "agent"
          ? participant.participantDataTransport?.sessionId
          : media?.sessionId
      const publisherReady =
        participant.kind === "agent"
          ? participant.participantDataTransport?.ready === true
          : media?.appDataChannelReady === true
      const key = roomAppChannelKey(participant.id, lane)
      clearRemoteRoomAppChannelRetry(key)
      const ownedLane = remoteRoomAppChannelsRef.current.get(key)
      const ownedAttempt = remoteRoomAppChannelAttemptsRef.current.get(key)
      const gateReason = !roomAppsEnabledRef.current
        ? "capability_not_routable"
        : !pc || pc.connectionState !== "connected"
        ? "peer_connection_not_connected"
        : !session
        ? "subscriber_session_missing"
        : participant.id === session.participantId
        ? "capability_not_routable"
        : participant.kind !== "human" && participant.kind !== "agent"
        ? "capability_not_routable"
        : !publisherReady
        ? participant.kind === "agent"
          ? "agent_transport_not_ready"
          : "publisher_transport_not_ready"
        : !publisherSessionId
        ? "publisher_session_missing"
        : ownedLane || ownedAttempt
        ? "lane_already_owned"
        : null
      roomAppDiagnostic.record({
        event: "lane_transition",
        lane: lane === "reliable" ? "room_app_reliable" : "room_app_realtime",
        transition: gateReason ? "route_check" : "subscribe_attempt",
        ...(gateReason ? { reason: gateReason } : {}),
        subscriberEpoch: roomAppDiagnostic.laneEpoch(
          "subscriber",
          session?.participantId ?? "current"
        ),
        publisherEpoch: roomAppDiagnostic.laneEpoch(
          "publisher",
          participant.id
        ),
        peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
          "peer_connection",
          "current"
        ),
        ...(gateReason === "agent_transport_not_ready"
          ? { recoveryOwner: "room_projection" as const }
          : gateReason === "publisher_transport_not_ready"
          ? { recoveryOwner: "room_projection" as const }
          : gateReason === "peer_connection_not_connected"
          ? { recoveryOwner: "media_reconnect" as const }
          : gateReason === "lane_already_owned"
          ? { recoveryOwner: "none" as const }
          : {}),
      })
      if (
        !roomAppsEnabledRef.current ||
        !pc ||
        !session ||
        participant.id === session.participantId ||
        (participant.kind !== "human" && participant.kind !== "agent") ||
        !publisherReady ||
        !publisherSessionId ||
        remoteRoomAppChannelsRef.current.has(key) ||
        remoteRoomAppChannelAttemptsRef.current.has(key) ||
        pc.connectionState !== "connected"
      )
        return
      const attemptKey =
        (remoteRoomAppChannelAttemptCountsRef.current.get(key) ?? 0) + 1
      remoteRoomAppChannelAttemptCountsRef.current.set(key, attemptKey)
      const channelAttempt: RemoteRoomAppChannelAttempt = {
        peerConnection: pc,
        subscriberSessionId: session.sessionId,
        publisherSessionId,
        participantKind: participant.kind,
        lane,
        direct: false,
        attempt: attemptKey,
        channel: null,
        channelId: null,
      }
      remoteRoomAppChannelAttemptsRef.current.set(key, channelAttempt)
      if (lane === "reliable")
        roomAppDiagnostic.record({
          event: "remote_reliable_subscribe",
          peerParticipantId: participant.id,
        })
      roomAppDiagnostic.record({
        event: "lane_transition",
        lane: lane === "reliable" ? "room_app_reliable" : "room_app_realtime",
        transition: "subscribe_attempt",
        subscriberEpoch: roomAppDiagnostic.laneEpoch(
          "subscriber",
          session.participantId
        ),
        publisherEpoch: roomAppDiagnostic.laneEpoch(
          "publisher",
          participant.id
        ),
        peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
          "peer_connection",
          "current"
        ),
        retryAttempt: attempt,
        retryBudget: ROOM_APP_RETRY_DELAYS_MS.length,
        recoveryOwner: "browser",
      })
      try {
        const response = await apiRequest("datachannels/new", {
          room: roomName,
          participantId: session.participantId,
          token: session.participantToken,
          sessionId: session.sessionId,
          publisherSessionId,
          dataChannels: [
            {
              location: "remote",
              sessionId: publisherSessionId,
              dataChannelName: roomAppChannelName(participant.id, lane),
              ordered: lane === "reliable",
              ...(lane === "realtime" ? { maxRetransmits: 0 } : {}),
              waitForAck: true,
            },
          ],
        })
        const channelId = response.dataChannels?.[0]?.id
        if (typeof channelId !== "number")
          throw new Error("SFU Room App data channel was not created")
        if (
          remoteRoomAppChannelAttemptsRef.current.get(key) !== channelAttempt ||
          peerConnectionRef.current !== pc ||
          sessionRef.current?.sessionId !== session.sessionId ||
          (participantMapRef.current.get(participant.id)?.kind === "agent"
            ? participantMapRef.current.get(participant.id)
                ?.participantDataTransport?.sessionId
            : participantMapRef.current.get(participant.id)?.media
                ?.sessionId) !== publisherSessionId
        )
          throw new Error("SFU Room App data channel became stale")
        const channel = pc.createDataChannel(
          `${roomAppChannelName(participant.id, lane)}-subscriber`,
          {
            negotiated: true,
            id: channelId,
            ordered: lane === "reliable",
            ...(lane === "realtime" ? { maxRetransmits: 0 } : {}),
          }
        )
        channelAttempt.channel = channel
        channelAttempt.channelId = channelId
        remoteRoomAppChannelIdsRef.current.set(key, channelId)
        dataChannelsRef.current.add(channel)
        dataChannelIdsRef.current.add(channelId)
        channel.addEventListener("message", (event) =>
          handleRoomAppChannelMessage(participant.id, lane, event)
        )
        const cleanup = () => {
          const removed = cleanupRemoteRoomAppChannel(
            key,
            channelAttempt,
            "closed"
          )
          if (removed && channelAttempt.ready)
            scheduleRemoteRoomAppChannelRetryRef.current?.(
              key,
              participant.id,
              channelAttempt,
              2
            )
        }
        channel.addEventListener("close", cleanup)
        channel.addEventListener("error", cleanup)
        await waitForDataChannelOpen(channel, ROOM_APP_CHANNEL_OPEN_TIMEOUT_MS)
        if (
          remoteRoomAppChannelAttemptsRef.current.get(key) !== channelAttempt ||
          channel.readyState !== "open"
        )
          throw new Error("SFU Room App data channel became stale")
        channel.send("ack")
        channelAttempt.ready = true
        remoteRoomAppChannelAttemptsRef.current.delete(key)
        remoteRoomAppChannelsRef.current.set(key, channel)
        if (lane === "reliable")
          roomAppDiagnostic.record({
            event: "remote_reliable_ready",
            peerParticipantId: participant.id,
          })
        roomAppDiagnostic.record({
          event: "lane_transition",
          lane: lane === "reliable" ? "room_app_reliable" : "room_app_realtime",
          transition: "ready",
          subscriberEpoch: roomAppDiagnostic.laneEpoch(
            "subscriber",
            session.participantId
          ),
          publisherEpoch: roomAppDiagnostic.laneEpoch(
            "publisher",
            participant.id
          ),
          peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
            "peer_connection",
            "current"
          ),
          retryAttempt: attempt,
          retryBudget: ROOM_APP_RETRY_DELAYS_MS.length,
          recoveryOwner: "none",
        })
      } catch {
        const currentSession = sessionRef.current
        const currentParticipant = participantMapRef.current.get(participant.id)
        const currentPublisherSessionId =
          currentParticipant?.kind === "agent"
            ? currentParticipant.participantDataTransport?.sessionId
            : currentParticipant?.media?.sessionId
        const staleReason =
          peerConnectionRef.current !== pc ||
          currentSession?.sessionId !== session.sessionId
            ? "stale_subscriber_generation"
            : currentPublisherSessionId !== publisherSessionId
            ? "stale_publisher_generation"
            : null
        if (staleReason)
          roomAppDiagnostic.record({
            event: "lane_transition",
            lane:
              lane === "reliable" ? "room_app_reliable" : "room_app_realtime",
            transition: "stale_transition_dropped",
            reason: staleReason,
            subscriberEpoch: roomAppDiagnostic.laneEpoch(
              "subscriber",
              session.participantId
            ),
            publisherEpoch: roomAppDiagnostic.laneEpoch(
              "publisher",
              participant.id
            ),
            peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
              "peer_connection",
              "current"
            ),
            recoveryOwner: "none",
          })
        cleanupRemoteRoomAppChannel(key, channelAttempt, "establishment_failed")
        scheduleRemoteRoomAppChannelRetryRef.current?.(
          key,
          participant.id,
          channelAttempt,
          attempt + 1
        )
      }
    },
    [
      apiRequest,
      clearRemoteRoomAppChannelRetry,
      cleanupRemoteRoomAppChannel,
      handleRoomAppChannelMessage,
      roomAppChannelKey,
      roomAppChannelName,
      roomName,
      roomAppDiagnostic,
      waitForDataChannelOpen,
    ]
  )

  const subscribeParticipantDirectReliableChannel = useCallback(
    async (agent: SfuParticipant, attempt = 1) => {
      const pc = peerConnectionRef.current
      const session = sessionRef.current
      const publisherSessionId = agent.participantDataTransport?.sessionId
      const dataChannelName = participantDirectReliableChannelName(
        agent.id,
        session?.participantId ?? ""
      )
      const key = roomAppChannelKey(agent.id, "reliable")
      clearRemoteRoomAppChannelRetry(key)
      const ownedLane = remoteRoomAppChannelsRef.current.get(key)
      const ownedAttempt = remoteRoomAppChannelAttemptsRef.current.get(key)
      const gateReason = !roomAppsEnabledRef.current
        ? "capability_not_routable"
        : !pc || pc.connectionState !== "connected"
        ? "peer_connection_not_connected"
        : !session
        ? "subscriber_session_missing"
        : agent.kind !== "agent"
        ? "originating_agent_missing"
        : agent.participantDataTransport?.ready !== true
        ? "agent_transport_not_ready"
        : !publisherSessionId
        ? "publisher_session_missing"
        : ownedLane || ownedAttempt
        ? "lane_already_owned"
        : null
      roomAppDiagnostic.record({
        event: "lane_transition",
        lane: "participant_direct_reliable",
        transition: gateReason ? "route_check" : "subscribe_attempt",
        ...(gateReason ? { reason: gateReason } : {}),
        subscriberEpoch: roomAppDiagnostic.laneEpoch(
          "subscriber",
          session?.participantId ?? "current"
        ),
        publisherEpoch: roomAppDiagnostic.laneEpoch("publisher", agent.id),
        peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
          "peer_connection",
          "current"
        ),
        ...(gateReason === "agent_transport_not_ready"
          ? { recoveryOwner: "room_projection" as const }
          : gateReason === "peer_connection_not_connected"
          ? { recoveryOwner: "media_reconnect" as const }
          : gateReason === "lane_already_owned"
          ? { recoveryOwner: "none" as const }
          : {}),
      })
      if (
        !roomAppsEnabledRef.current ||
        !pc ||
        !session ||
        agent.kind !== "agent" ||
        agent.participantDataTransport?.ready !== true ||
        !publisherSessionId ||
        !dataChannelName ||
        remoteRoomAppChannelsRef.current.has(key) ||
        remoteRoomAppChannelAttemptsRef.current.has(key) ||
        pc.connectionState !== "connected"
      )
        return

      const attemptKey =
        (remoteRoomAppChannelAttemptCountsRef.current.get(key) ?? 0) + 1
      remoteRoomAppChannelAttemptCountsRef.current.set(key, attemptKey)
      const channelAttempt: RemoteRoomAppChannelAttempt = {
        peerConnection: pc,
        subscriberSessionId: session.sessionId,
        publisherSessionId,
        participantKind: "agent",
        lane: "reliable",
        direct: true,
        attempt: attemptKey,
        channel: null,
        channelId: null,
      }
      remoteRoomAppChannelAttemptsRef.current.set(key, channelAttempt)
      try {
        const response = await apiRequest("datachannels/new", {
          room: roomName,
          participantId: session.participantId,
          token: session.participantToken,
          sessionId: session.sessionId,
          transport: "participant-direct-reliable",
          dataChannels: [
            {
              location: "remote",
              sessionId: publisherSessionId,
              peerParticipantId: agent.id,
              dataChannelName,
              ordered: true,
              waitForAck: true,
              canReply: true,
            },
          ],
        })
        const channelId = response.dataChannels?.[0]?.id
        if (typeof channelId !== "number")
          throw new Error("SFU participant pair channel was not created")
        if (
          remoteRoomAppChannelAttemptsRef.current.get(key) !== channelAttempt ||
          peerConnectionRef.current !== pc ||
          sessionRef.current?.sessionId !== session.sessionId ||
          participantMapRef.current.get(agent.id)?.participantDataTransport
            ?.sessionId !== publisherSessionId
        )
          throw new Error("SFU participant pair channel became stale")
        const channel = pc.createDataChannel(`${dataChannelName}-subscriber`, {
          negotiated: true,
          id: channelId,
          ordered: true,
        })
        channelAttempt.channel = channel
        channelAttempt.channelId = channelId
        remoteRoomAppChannelIdsRef.current.set(key, channelId)
        dataChannelsRef.current.add(channel)
        dataChannelIdsRef.current.add(channelId)
        channel.addEventListener("message", (event) =>
          handleRoomAppChannelMessage(agent.id, "reliable", event)
        )
        const cleanup = () => {
          const removed = cleanupRemoteRoomAppChannel(
            key,
            channelAttempt,
            "closed"
          )
          if (removed && channelAttempt.ready)
            scheduleRemoteRoomAppChannelRetryRef.current?.(
              key,
              agent.id,
              channelAttempt,
              2
            )
        }
        channel.addEventListener("close", cleanup)
        channel.addEventListener("error", cleanup)
        await waitForDataChannelOpen(channel, ROOM_APP_CHANNEL_OPEN_TIMEOUT_MS)
        if (
          remoteRoomAppChannelAttemptsRef.current.get(key) !== channelAttempt ||
          channel.readyState !== "open"
        )
          throw new Error("SFU participant pair channel became stale")
        channel.send("ack")
        channelAttempt.ready = true
        remoteRoomAppChannelAttemptsRef.current.delete(key)
        remoteRoomAppChannelsRef.current.set(key, channel)
        roomAppDiagnostic.record({
          event: "lane_transition",
          lane: "participant_direct_reliable",
          transition: "ready",
          subscriberEpoch: roomAppDiagnostic.laneEpoch(
            "subscriber",
            session.participantId
          ),
          publisherEpoch: roomAppDiagnostic.laneEpoch("publisher", agent.id),
          peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
            "peer_connection",
            "current"
          ),
          retryAttempt: attempt,
          retryBudget: ROOM_APP_RETRY_DELAYS_MS.length,
          recoveryOwner: "none",
        })
      } catch {
        const currentSession = sessionRef.current
        const currentPublisher = participantMapRef.current.get(agent.id)
        const staleReason =
          peerConnectionRef.current !== pc ||
          currentSession?.sessionId !== session.sessionId
            ? "stale_subscriber_generation"
            : currentPublisher?.kind !== "agent" ||
              currentPublisher.participantDataTransport?.sessionId !==
                publisherSessionId
            ? "stale_publisher_generation"
            : null
        if (staleReason)
          roomAppDiagnostic.record({
            event: "lane_transition",
            lane: "participant_direct_reliable",
            transition: "stale_transition_dropped",
            reason: staleReason,
            subscriberEpoch: roomAppDiagnostic.laneEpoch(
              "subscriber",
              session.participantId
            ),
            publisherEpoch: roomAppDiagnostic.laneEpoch("publisher", agent.id),
            peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
              "peer_connection",
              "current"
            ),
            recoveryOwner: "none",
          })
        cleanupRemoteRoomAppChannel(key, channelAttempt, "establishment_failed")
        scheduleRemoteRoomAppChannelRetryRef.current?.(
          key,
          agent.id,
          channelAttempt,
          attempt + 1
        )
      }
    },
    [
      apiRequest,
      clearRemoteRoomAppChannelRetry,
      cleanupRemoteRoomAppChannel,
      handleRoomAppChannelMessage,
      roomAppChannelKey,
      roomName,
      roomAppDiagnostic,
      waitForDataChannelOpen,
    ]
  )

  const scheduleRemoteRoomAppChannelRetry = useCallback(
    (
      key: string,
      participantId: string,
      attempt: RemoteRoomAppChannelAttempt,
      retryAttempt: number
    ) => {
      const delay = ROOM_APP_RETRY_DELAYS_MS[retryAttempt - 2]
      const session = sessionRef.current
      const participant = participantMapRef.current.get(participantId)
      const publisherSessionId =
        participant?.kind === "agent"
          ? participant.participantDataTransport?.sessionId
          : participant?.media?.sessionId
      const publisherReady =
        participant?.kind === "agent"
          ? participant.participantDataTransport?.ready === true
          : participant?.media?.appDataChannelReady === true
      if (delay === undefined) {
        roomAppDiagnostic.record({
          event: "lane_transition",
          lane: attempt.direct
            ? "participant_direct_reliable"
            : attempt.lane === "reliable"
            ? "room_app_reliable"
            : "room_app_realtime",
          transition: "recovery_exhausted",
          reason: attempt.direct ? "direct_lane_retry_exhausted" : "closed",
          subscriberEpoch: roomAppDiagnostic.laneEpoch(
            "subscriber",
            session?.participantId ?? "current"
          ),
          publisherEpoch: roomAppDiagnostic.laneEpoch(
            "publisher",
            participantId
          ),
          peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
            "peer_connection",
            "current"
          ),
          retryAttempt: retryAttempt - 1,
          retryBudget: ROOM_APP_RETRY_DELAYS_MS.length,
          recoveryOwner: "none",
        })
        return
      }
      if (
        remoteRoomAppChannelRetriesRef.current.has(key) ||
        closingRef.current ||
        !roomAppsEnabledRef.current ||
        mediaReconnectPromiseRef.current ||
        peerConnectionRef.current !== attempt.peerConnection ||
        attempt.peerConnection.connectionState !== "connected" ||
        session?.sessionId !== attempt.subscriberSessionId ||
        participant?.id !== participantId ||
        participant.kind !== attempt.participantKind ||
        participant.connected !== true ||
        !publisherReady ||
        publisherSessionId !== attempt.publisherSessionId ||
        remoteRoomAppChannelsRef.current.has(key) ||
        remoteRoomAppChannelAttemptsRef.current.has(key)
      )
        return

      const retry = {
        participantId,
        peerConnection: attempt.peerConnection,
        subscriberSessionId: attempt.subscriberSessionId,
        publisherSessionId: attempt.publisherSessionId,
        participantKind: attempt.participantKind,
        lane: attempt.lane,
        direct: attempt.direct,
        retryAttempt,
        timeout: null as unknown as ReturnType<typeof setTimeout>,
      } satisfies RemoteRoomAppChannelRetry
      retry.timeout = setTimeout(() => {
        if (remoteRoomAppChannelRetriesRef.current.get(key) !== retry) return
        remoteRoomAppChannelRetriesRef.current.delete(key)
        const currentSession = sessionRef.current
        const currentParticipant = participantMapRef.current.get(participantId)
        const currentPublisherSessionId =
          currentParticipant?.kind === "agent"
            ? currentParticipant.participantDataTransport?.sessionId
            : currentParticipant?.media?.sessionId
        const currentPublisherReady =
          currentParticipant?.kind === "agent"
            ? currentParticipant.participantDataTransport?.ready === true
            : currentParticipant?.media?.appDataChannelReady === true
        if (
          closingRef.current ||
          !roomAppsEnabledRef.current ||
          mediaReconnectPromiseRef.current ||
          peerConnectionRef.current !== retry.peerConnection ||
          retry.peerConnection.connectionState !== "connected" ||
          currentSession?.sessionId !== retry.subscriberSessionId ||
          currentParticipant?.id !== retry.participantId ||
          currentParticipant.kind !== retry.participantKind ||
          currentParticipant.connected !== true ||
          !currentPublisherReady ||
          currentPublisherSessionId !== retry.publisherSessionId ||
          remoteRoomAppChannelsRef.current.has(key) ||
          remoteRoomAppChannelAttemptsRef.current.has(key)
        )
          return
        if (retry.direct)
          void subscribeParticipantDirectReliableChannel(
            currentParticipant,
            retry.retryAttempt
          )
        else
          void subscribeRoomAppChannel(
            currentParticipant,
            retry.lane,
            retry.retryAttempt
          )
      }, delay)
      remoteRoomAppChannelRetriesRef.current.set(key, retry)
      if (attempt.lane === "reliable")
        roomAppDiagnostic.record({
          event: "remote_reliable_recovery_scheduled",
        })
      roomAppDiagnostic.record({
        event: "lane_transition",
        lane: attempt.direct
          ? "participant_direct_reliable"
          : attempt.lane === "reliable"
          ? "room_app_reliable"
          : "room_app_realtime",
        transition: "recovery_scheduled",
        subscriberEpoch: roomAppDiagnostic.laneEpoch(
          "subscriber",
          session?.participantId ?? "current"
        ),
        publisherEpoch: roomAppDiagnostic.laneEpoch("publisher", participantId),
        peerConnectionEpoch: roomAppDiagnostic.laneEpoch(
          "peer_connection",
          "current"
        ),
        retryAttempt: retryAttempt - 1,
        retryBudget: ROOM_APP_RETRY_DELAYS_MS.length,
        recoveryOwner: "browser",
      })
    },
    [
      roomAppDiagnostic,
      subscribeParticipantDirectReliableChannel,
      subscribeRoomAppChannel,
    ]
  )
  scheduleRemoteRoomAppChannelRetryRef.current =
    scheduleRemoteRoomAppChannelRetry

  const establishDataChannelTransport = useCallback(async () => {
    const pc = peerConnectionRef.current
    const session = sessionRef.current
    if (!pc || !session) throw new Error("SFU session is not ready")

    const serverEvents = pc.createDataChannel("server-events")
    dataChannelsRef.current.add(serverEvents)
    serverEvents.addEventListener("message", () => undefined)
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    const response = await apiRequest("datachannels/establish", {
      room: roomName,
      participantId: session.participantId,
      token: session.participantToken,
      sessionId: session.sessionId,
      dataChannel: {
        location: "remote",
        dataChannelName: "server-events",
      },
      sessionDescription: { type: offer.type, sdp: offer.sdp },
    })
    if (
      response.requiresImmediateRenegotiation &&
      response.sessionDescription
    ) {
      await pc.setRemoteDescription(response.sessionDescription)
      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)
      await apiRequest("renegotiate", {
        room: roomName,
        participantId: session.participantId,
        token: session.participantToken,
        sessionId: session.sessionId,
        sessionDescription: { type: answer.type, sdp: answer.sdp },
      })
    } else if (response.sessionDescription) {
      await pc.setRemoteDescription(response.sessionDescription)
    }

    const fileChannelName = `files-${session.participantId}`
    const channelResponse = await apiRequest("datachannels/new", {
      room: roomName,
      participantId: session.participantId,
      token: session.participantToken,
      sessionId: session.sessionId,
      dataChannels: [
        {
          location: "local",
          dataChannelName: fileChannelName,
          ordered: true,
        },
      ],
    })
    const channelId = channelResponse.dataChannels?.[0]?.id
    if (typeof channelId !== "number")
      throw new Error("SFU file data channel was not created")
    const channel = pc.createDataChannel(fileChannelName, {
      negotiated: true,
      id: channelId,
      ordered: true,
    })
    dataChannelsRef.current.add(channel)
    dataChannelIdsRef.current.add(channelId)
    channel.binaryType = "arraybuffer"
    channel.bufferedAmountLowThreshold = FILE_BUFFER_LOW_WATER_MARK
    localFileChannelRef.current = channel
    localFileChannelIdRef.current = channelId
    dataChannelReadyRef.current = true
    if (roomAppsServerEnabledRef.current) {
      const appChannelNames = (["reliable", "realtime"] as const).map(
        (lane) => ({
          lane,
          dataChannelName: roomAppChannelName(session.participantId, lane),
        })
      )
      const appChannelIds: number[] = []
      try {
        const appResponse = await apiRequest("datachannels/new", {
          room: roomName,
          participantId: session.participantId,
          token: session.participantToken,
          sessionId: session.sessionId,
          dataChannels: appChannelNames.map(({ lane, dataChannelName }) => ({
            location: "local",
            dataChannelName,
            ordered: lane === "reliable",
            ...(lane === "realtime" ? { maxRetransmits: 0 } : {}),
          })),
        })
        const channelIds = appResponse.dataChannels ?? []
        appChannelIds.push(
          ...channelIds.flatMap((entry) =>
            typeof entry.id === "number" ? [entry.id] : []
          )
        )
        if (
          channelIds.length !== appChannelNames.length ||
          channelIds.some((entry) => typeof entry.id !== "number")
        )
          throw new Error("SFU Room App data channels were not created")
        for (const [
          index,
          { lane, dataChannelName },
        ] of appChannelNames.entries()) {
          const channelId = channelIds[index].id as number
          const channel = pc.createDataChannel(dataChannelName, {
            negotiated: true,
            id: channelId,
            ordered: lane === "reliable",
            ...(lane === "realtime" ? { maxRetransmits: 0 } : {}),
          })
          dataChannelsRef.current.add(channel)
          dataChannelIdsRef.current.add(channelId)
          localRoomAppChannelsRef.current.set(lane, channel)
          if (lane === "reliable") {
            roomAppDiagnostic.record({ event: "local_reliable_created" })
            channel.addEventListener("open", () =>
              roomAppDiagnostic.record({ event: "local_reliable_open" })
            )
            channel.addEventListener("close", () =>
              roomAppDiagnostic.record({
                event: "local_reliable_closed",
                reason: "closed",
              })
            )
            channel.addEventListener("error", () =>
              roomAppDiagnostic.record({
                event: "local_reliable_closed",
                reason: "closed",
              })
            )
          }
        }
        roomAppChannelsReadyRef.current = true
        roomAppsEnabledRef.current = roomAppsServerEnabledRef.current
        setRoomAppsEnabled(roomAppsEnabledRef.current)
      } catch {
        for (const channel of localRoomAppChannelsRef.current.values()) {
          dataChannelsRef.current.delete(channel)
          channel.close()
        }
        localRoomAppChannelsRef.current.clear()
        for (const appChannelId of appChannelIds)
          dataChannelIdsRef.current.delete(appChannelId)
        roomAppChannelsReadyRef.current = false
        roomAppsEnabledRef.current = false
        setRoomAppsEnabled(false)
      }
    }
  }, [apiRequest, roomAppChannelName, roomName, roomAppDiagnostic])

  const subscribeFileChannel = useCallback(
    async (participant: SfuParticipant) => {
      const pc = peerConnectionRef.current
      const session = sessionRef.current
      if (
        !pc ||
        !session ||
        participant.id === session.participantId ||
        !participant.media?.fileChannelReady ||
        remoteFileChannelsRef.current.has(participant.id) ||
        remoteFileChannelAttemptsRef.current.has(participant.id)
      )
        return
      // Cloudflare's SFU requires the subscriber PeerConnection to be
      // connected before session operations are accepted. Room state can
      // arrive earlier, so leave this attempt unclaimed and let the
      // connection-state resync below make the first real request.
      if (pc.connectionState !== "connected") {
        sfuClientDiagnostic("remote_file_channel_waiting_for_connection", {
          participant_kind: participant.kind,
        })
        return
      }
      const media = participant.media
      const channelKey = participant.id
      const fileChannelName = `files-${participant.id}`
      const attemptNumber =
        (remoteFileChannelAttemptCountsRef.current.get(channelKey) ?? 0) + 1
      remoteFileChannelAttemptCountsRef.current.set(channelKey, attemptNumber)
      const attempt: RemoteFileChannelAttempt = {
        peerConnection: pc,
        subscriberSessionId: session.sessionId,
        publisherSessionId: media.sessionId,
        participantKind: participant.kind,
        attempt: attemptNumber,
        channel: null,
        channelId: null,
      }
      remoteFileChannelAttemptsRef.current.set(channelKey, attempt)
      sfuClientDiagnostic("remote_file_channel_connecting", {
        participant_kind: participant.kind,
        attempt: attemptNumber,
      })
      try {
        const response = await apiRequest("datachannels/new", {
          room: roomName,
          participantId: session.participantId,
          token: session.participantToken,
          sessionId: session.sessionId,
          publisherSessionId: media.sessionId,
          dataChannels: [
            {
              location: "remote",
              sessionId: media.sessionId,
              dataChannelName: fileChannelName,
              ordered: true,
              waitForAck: true,
            },
          ],
        })
        const channelId = response.dataChannels?.[0]?.id
        if (typeof channelId !== "number")
          throw new Error("SFU remote file data channel was not created")
        if (
          remoteFileChannelAttemptsRef.current.get(channelKey) !== attempt ||
          !isCurrentSubscriberSession(attempt.subscriberSessionId, pc) ||
          participantMapRef.current.get(participant.id)?.media?.sessionId !==
            media.sessionId
        )
          throw new Error("SFU remote file data channel became stale")
        const channel = pc.createDataChannel(`${fileChannelName}-subscriber`, {
          negotiated: true,
          id: channelId,
          ordered: true,
        })
        attempt.channel = channel
        attempt.channelId = channelId
        dataChannelsRef.current.add(channel)
        dataChannelIdsRef.current.add(channelId)
        channel.binaryType = "arraybuffer"
        channel.addEventListener("message", (event) =>
          handleFileChannelMessage(
            channelKey,
            participant.id,
            participant.name,
            event
          )
        )
        const handleFailure = (reason: string) => {
          const activeAttempt =
            remoteFileChannelAttemptsRef.current.get(channelKey)
          const readyChannel = remoteFileChannelsRef.current.get(channelKey)
          if (activeAttempt !== attempt && readyChannel !== channel) return
          sfuClientDiagnostic("remote_file_channel_closed", {
            participant_kind: participant.kind,
            reason,
          })
          cleanupRemoteFileChannel(channelKey, attempt, reason)
        }
        channel.addEventListener("close", () => handleFailure("closed"))
        channel.addEventListener("error", () => handleFailure("error"))
        await waitForDataChannelOpen(
          channel,
          REMOTE_FILE_CHANNEL_OPEN_TIMEOUT_MS
        )
        if (
          remoteFileChannelAttemptsRef.current.get(channelKey) !== attempt ||
          channel.readyState !== "open"
        )
          throw new Error("SFU remote file data channel became stale")
        channel.send("ack")
        if (
          remoteFileChannelAttemptsRef.current.get(channelKey) !== attempt ||
          channel.readyState !== "open"
        )
          throw new Error("SFU remote file data channel closed before ready")
        remoteFileChannelAttemptsRef.current.delete(channelKey)
        remoteFileChannelsRef.current.set(channelKey, channel)
        remoteFileChannelIdsRef.current.set(channelKey, channelId)
        sfuClientDiagnostic("remote_file_channel_ready", {
          participant_kind: participant.kind,
          attempt: attemptNumber,
        })
      } catch (error) {
        const reason =
          error instanceof Error &&
          error.message === "SFU data channel timed out"
            ? "open_timeout"
            : "establishment_failed"
        if (reason === "open_timeout")
          sfuClientDiagnostic("remote_file_channel_open_timeout", {
            participant_kind: participant.kind,
            attempt: attemptNumber,
          })
        cleanupRemoteFileChannel(channelKey, attempt, reason)
      }
    },
    [
      apiRequest,
      cleanupRemoteFileChannel,
      handleFileChannelMessage,
      isCurrentSubscriberSession,
      roomName,
      waitForDataChannelOpen,
    ]
  )

  const publishTrack = useCallback(
    async (
      track: MediaStreamTrack,
      kind: "audio" | "video",
      trackName: string
    ) => {
      const pc = peerConnectionRef.current
      const session = sessionRef.current
      if (!pc || !session) return
      await enqueueNegotiation(async () => {
        const offer = await pc.createOffer()
        await pc.setLocalDescription(offer)
        const transceiver = pc
          .getTransceivers()
          .find((item) => item.sender.track === track)
        if (!transceiver?.mid) throw new Error("SFU track mid unavailable")
        const response = await apiRequest("tracks", {
          room: roomName,
          participantId: session.participantId,
          token: session.participantToken,
          sessionId: session.sessionId,
          tracks: [
            { location: "local", trackName, kind, mid: transceiver.mid },
          ],
          sessionDescription: {
            type: offer.type,
            sdp: offer.sdp,
          },
        })
        if (
          !hasUsableSessionDescription(response) ||
          !response.sessionDescription
        )
          throw new Error("SFU publication answer unavailable")
        await pc.setRemoteDescription(response.sessionDescription)
        // Cloudflare admission is not Room publication. Only advertise the
        // local track after this PeerConnection has accepted the answer; the
        // Worker re-checks the exact current session before committing it.
        await apiRequest("publish-confirm", {
          room: roomName,
          participantId: session.participantId,
          token: session.participantToken,
          sessionId: session.sessionId,
          trackName,
          kind,
        })
        localTrackMidsRef.current.set(trackName, transceiver.mid)
      })
    },
    [apiRequest, enqueueNegotiation, roomName]
  )

  const closePublishedTrack = useCallback(
    async (trackName: string) => {
      const pc = peerConnectionRef.current
      const session = sessionRef.current
      const mid = localTrackMidsRef.current.get(trackName)
      if (!pc || !session || !mid) return
      const transceiver = pc.getTransceivers().find((item) => item.mid === mid)
      if (transceiver) pc.removeTrack(transceiver.sender)
      try {
        await enqueueNegotiation(async () => {
          const offer = await pc.createOffer()
          await pc.setLocalDescription(offer)
          const response = await apiRequest("tracks/close", {
            room: roomName,
            participantId: session.participantId,
            token: session.participantToken,
            sessionId: session.sessionId,
            tracks: [{ mid, trackName }],
            sessionDescription: {
              type: offer.type,
              sdp: offer.sdp,
            },
            force: true,
          })
          if (response.sessionDescription)
            await pc.setRemoteDescription(response.sessionDescription)
        })
      } finally {
        localTrackMidsRef.current.delete(trackName)
      }
    },
    [apiRequest, enqueueNegotiation, roomName]
  )

  const scheduleAgentAudioSubscriptionRetry = useCallback(
    (
      key: string,
      participantId: string,
      sessionId: string,
      trackName: string,
      attempt: number,
      subscriberSessionId: string,
      subscriberPeerConnection: RTCPeerConnection
    ) => {
      const delay = AGENT_AUDIO_SUBSCRIPTION_RETRY_DELAYS_MS[attempt - 2]
      if (delay === undefined) return false
      if (agentAudioSubscriptionRetriesRef.current.has(key)) return true
      const timeout = setTimeout(() => {
        const pending = agentAudioSubscriptionRetriesRef.current.get(key)
        if (!pending || pending.attempt !== attempt) return
        agentAudioSubscriptionRetriesRef.current.delete(key)
        if (
          !isCurrentSubscriberSession(
            pending.subscriberSessionId,
            pending.subscriberPeerConnection
          )
        ) {
          voiceDownstreamDiagnostic(
            "agent_audio_subscription_retry_cancelled",
            { attempt, reason: "stale_subscriber_session" }
          )
          return
        }
        if (
          !isCurrentAgentAudioPublication(participantId, sessionId, trackName)
        ) {
          subscribedTracksRef.current.delete(key)
          readySubscribedTracksRef.current.delete(key)
          voiceDownstreamDiagnostic(
            "agent_audio_subscription_retry_cancelled",
            { attempt, reason: "stale_publication" }
          )
          return
        }
        const participant = participantMapRef.current.get(participantId)
        const track = participant?.media?.tracks.find(
          (candidate) =>
            candidate.kind === "audio" && candidate.trackName === trackName
        )
        if (!participant || !track) {
          subscribedTracksRef.current.delete(key)
          readySubscribedTracksRef.current.delete(key)
          voiceDownstreamDiagnostic(
            "agent_audio_subscription_retry_cancelled",
            { attempt, reason: "publication_missing" }
          )
          return
        }
        // Keep the dedup set occupied until this timer is the sole logical
        // retry chain. Clearing immediately before the synchronous retry lets
        // that retry claim it again without a parallel Room-state attempt.
        subscribedTracksRef.current.delete(key)
        readySubscribedTracksRef.current.delete(key)
        void subscribeTrackRef.current(participant, track, attempt)
      }, delay)
      agentAudioSubscriptionRetriesRef.current.set(key, {
        attempt,
        timeout,
        subscriberSessionId,
        subscriberPeerConnection,
      })
      voiceDownstreamDiagnostic("agent_audio_subscription_retry_scheduled", {
        attempt,
        delay_ms: delay,
      })
      return true
    },
    [isCurrentAgentAudioPublication, isCurrentSubscriberSession]
  )

  const scheduleRemoteTrackSubscriptionRetry = useCallback(
    (
      key: string,
      participantId: string,
      sessionId: string,
      trackName: string,
      kind: "audio" | "video",
      attempt: number,
      subscriberSessionId: string,
      subscriberPeerConnection: RTCPeerConnection
    ) => {
      const delay = REMOTE_TRACK_SUBSCRIPTION_RETRY_DELAYS_MS[attempt - 2]
      if (delay === undefined) return false
      if (remoteTrackSubscriptionRetriesRef.current.has(key)) return true
      const timeout = setTimeout(() => {
        const pending = remoteTrackSubscriptionRetriesRef.current.get(key)
        if (!pending || pending.attempt !== attempt) return
        remoteTrackSubscriptionRetriesRef.current.delete(key)
        if (
          !isCurrentSubscriberSession(
            pending.subscriberSessionId,
            pending.subscriberPeerConnection
          )
        ) {
          sfuClientDiagnostic("remote_track_retry_cancelled", {
            attempt,
            reason: "stale_subscriber_session",
          })
          return
        }
        const participant = participantMapRef.current.get(participantId)
        const track = participant?.media?.tracks.find(
          (candidate) =>
            candidate.kind === kind &&
            candidate.trackName === trackName &&
            participant.media?.sessionId === sessionId
        )
        if (!participant || !track) {
          subscribedTracksRef.current.delete(key)
          readySubscribedTracksRef.current.delete(key)
          sfuClientDiagnostic("remote_track_retry_cancelled", {
            attempt,
            reason: "publication_missing",
          })
          return
        }
        // Keep the dedup set occupied until this timer is the sole logical
        // retry chain. Clearing immediately before the synchronous retry lets
        // that retry claim it again without a parallel Room-state attempt.
        subscribedTracksRef.current.delete(key)
        readySubscribedTracksRef.current.delete(key)
        void subscribeTrackRef.current(participant, track, attempt)
      }, delay)
      remoteTrackSubscriptionRetriesRef.current.set(key, {
        attempt,
        timeout,
        subscriberSessionId,
        subscriberPeerConnection,
      })
      sfuClientDiagnostic("remote_track_retry_scheduled", {
        attempt,
        delay_ms: delay,
        track_kind: kind,
      })
      return true
    },
    [isCurrentSubscriberSession]
  )

  const subscribeTrack = useCallback(
    async (participant: SfuParticipant, track: SfuTrack, attempt = 1) => {
      const session = sessionRef.current
      const pc = peerConnectionRef.current
      const media = participant.media
      voiceDownstreamDiagnostic("subscribe_track_entered", {
        participant_kind: diagnosticParticipantKind(participant.kind),
        track_kind: diagnosticTrackKind(track.kind),
        media_present: media ? 1 : 0,
      })
      if (!session || !pc || !media) return
      // A Room state update often races ICE/DTLS establishment. Do not spend
      // the one logical subscription attempt while Cloudflare would reject
      // the PeerConnection for not being connected yet. The connected
      // handler replays the current participant map independently.
      if (pc.connectionState !== "connected") {
        sfuClientDiagnostic("remote_track_waiting_for_connection", {
          participant_kind: participant.kind,
          track_kind: diagnosticTrackKind(track.kind),
        })
        return
      }
      const key = `${participant.id}:${media.sessionId}:${track.trackName}`
      const isAgentAudioSubscription =
        participant.kind === "agent" && track.kind === "audio"
      const subscriberSessionId = session.sessionId
      const subscriberPeerConnection = pc
      let binding: RemoteTrackBinding | null = null
      const isCurrentRemoteSubscription = (): boolean =>
        isCurrentSubscriberSession(
          subscriberSessionId,
          subscriberPeerConnection
        ) &&
        participantMapRef.current.get(participant.id)?.media?.sessionId ===
          media.sessionId
      const cancelStaleAgentAudioSubscription = (stage: string): boolean => {
        if (!isAgentAudioSubscription) return false
        const currentSubscriberSession = isCurrentSubscriberSession(
          subscriberSessionId,
          subscriberPeerConnection
        )
        const currentPublication = isCurrentAgentAudioPublication(
          participant.id,
          media.sessionId,
          track.trackName
        )
        if (currentSubscriberSession && currentPublication) return false
        // A new Human SFU session can reuse this remote-publication key. Do
        // not let an old async operation clear that new session's admission.
        if (currentSubscriberSession) {
          subscribedTracksRef.current.delete(key)
          readySubscribedTracksRef.current.delete(key)
        }
        if (binding) removeRemoteTrackBinding(binding)
        voiceDownstreamDiagnostic("agent_audio_subscription_retry_cancelled", {
          attempt,
          reason: currentSubscriberSession
            ? "stale_publication"
            : "stale_subscriber_session",
          stage,
        })
        return true
      }
      if (subscribedTracksRef.current.has(key)) {
        const current = participantMapRef.current.get(participant.id)
        if (
          current?.media?.sessionId === media.sessionId &&
          readySubscribedTracksRef.current.has(key) &&
          participant.kind === "agent" &&
          track.kind === "audio"
        ) {
          // The media subscription is still alive, but Room readiness may
          // have been fail-closed by a control WebSocket close. Re-assert the
          // ACK on resync without repeating tracks/new or renegotiation.
          const sent = sendSocketMessage({
            type: "agent-voice-ready",
            agentParticipantId: participant.id,
            sessionId: media.sessionId,
            trackName: track.trackName,
          })
          voiceDownstreamDiagnostic("agent_voice_ready_reasserted", {
            agent_voice_ready_reasserted: sent ? 1 : 0,
          })
        }
        voiceDownstreamDiagnostic("subscribe_dedup_skipped", {})
        return
      }
      if (cancelStaleAgentAudioSubscription("subscribe_entered")) return
      if (!isCurrentRemoteSubscription()) return
      subscribedTracksRef.current.add(key)
      sfuClientDiagnostic("remote_track_subscription_requested", {
        participant_kind: participant.kind,
        track_kind: track.kind,
        attempt,
      })
      await enqueueNegotiation(async () => {
        if (cancelStaleAgentAudioSubscription("before_tracks_new")) return
        if (!isCurrentRemoteSubscription()) {
          subscribedTracksRef.current.delete(key)
          readySubscribedTracksRef.current.delete(key)
          return
        }
        let response: SfuApiResponse
        try {
          response = await apiRequest("tracks", {
            room: roomName,
            participantId: session.participantId,
            token: session.participantToken,
            sessionId: session.sessionId,
            tracks: [
              {
                location: "remote",
                sessionId: media.sessionId,
                trackName: track.trackName,
                kind: track.kind,
              },
            ],
          })
        } catch (error) {
          if (
            isAgentAudioSubscription &&
            !isCurrentSubscriberSession(
              subscriberSessionId,
              subscriberPeerConnection
            )
          ) {
            voiceDownstreamDiagnostic(
              "agent_audio_subscription_retry_cancelled",
              {
                attempt,
                reason: "stale_subscriber_session",
                stage: "tracks-new",
              }
            )
            return
          }
          voiceDownstreamDiagnostic("tracks_new_result", {
            tracks_new_ok: 0,
            stage: "tracks-new",
            error_type: diagnosticErrorType(error),
          })
          voiceDownstreamDiagnostic("negotiation_failed", {
            stage: "tracks-new",
            error_type: diagnosticErrorType(error),
          })
          throw error
        }
        const responseSummary = summarizeRemoteTrackResponse(response)
        voiceDownstreamDiagnostic("tracks_new_result", {
          tracks_new_ok: 1,
          has_session_description: responseSummary.hasSessionDescription
            ? 1
            : 0,
          session_description_type:
            responseSummary.sessionDescriptionType ?? "none",
          track_result_count: responseSummary.trackResultCount,
          track_has_mid: responseSummary.trackHasMid ? 1 : 0,
          ...(responseSummary.topLevelErrorCode
            ? { top_level_error_code: responseSummary.topLevelErrorCode }
            : {}),
          ...(responseSummary.trackErrorCodes.length > 0
            ? { track_error_codes: responseSummary.trackErrorCodes }
            : {}),
        })
        if (cancelStaleAgentAudioSubscription("tracks_new_response")) return
        if (!isCurrentRemoteSubscription()) return
        if (!hasUsableSessionDescription(response)) {
          const scheduled = isAgentAudioSubscription
            ? !hasRemoteTrackError(response) &&
              attempt < MAX_AGENT_AUDIO_SUBSCRIPTION_ATTEMPTS &&
              scheduleAgentAudioSubscriptionRetry(
                key,
                participant.id,
                media.sessionId,
                track.trackName,
                attempt + 1,
                subscriberSessionId,
                subscriberPeerConnection
              )
            : !responseSummary.trackHasMid &&
              isTransientRemoteTrackAdmissionError(response) &&
              scheduleRemoteTrackSubscriptionRetry(
                key,
                participant.id,
                media.sessionId,
                track.trackName,
                track.kind,
                attempt + 1,
                subscriberSessionId,
                subscriberPeerConnection
              )
          if (!scheduled) {
            if (
              responseSummary.trackHasMid &&
              participant.kind === "human" &&
              !closingRef.current
            ) {
              // A MID means Cloudflare admitted the subscription even though
              // it did not return an SDP offer. Keep this key occupied until
              // the existing media reconnect replaces the PC/session; a Room
              // resync must not create another upstream subscription here.
              subscribedTracksRef.current.add(key)
              readySubscribedTracksRef.current.delete(key)
              sfuClientDiagnostic("remote_track_reconnect_requested", {
                track_kind: track.kind,
                reason: "mid_admitted_no_description",
              })
              void mediaReconnectRef.current?.()
            } else {
              subscribedTracksRef.current.delete(key)
              readySubscribedTracksRef.current.delete(key)
            }
            if (isAgentAudioSubscription && !hasRemoteTrackError(response))
              voiceDownstreamDiagnostic(
                "agent_audio_subscription_retry_exhausted",
                { attempt }
              )
          }
          console.warn(
            "sfu_remote_subscribe_missing_description",
            summarizeRemoteTrackResponse(response)
          )
          return
        }
        const responseTrack =
          response.tracks?.find(
            (candidate) =>
              candidate.trackName === track.trackName &&
              typeof candidate.mid === "string" &&
              candidate.mid.length > 0
          ) ??
          response.tracks?.find(
            (candidate) =>
              typeof candidate.mid === "string" && candidate.mid.length > 0
          )
        if (!responseTrack?.mid) {
          subscribedTracksRef.current.delete(key)
          readySubscribedTracksRef.current.delete(key)
          sfuClientDiagnostic("remote_track_mid_missing", {
            participant_kind: participant.kind,
            track_kind: track.kind,
            attempt,
          })
          return
        }
        binding = registerRemoteTrackBinding({
          peerConnection: pc,
          subscriberSessionId,
          mid: responseTrack.mid,
          participantId: participant.id,
          publisherSessionId: media.sessionId,
          trackName: track.trackName,
          kind: track.kind,
          subscriptionKey: key,
          attempt,
        })
        try {
          if (
            cancelStaleAgentAudioSubscription("before_remote_description") ||
            !isCurrentRemoteSubscription()
          )
            return
          await pc.setRemoteDescription(response.sessionDescription)
          if (
            cancelStaleAgentAudioSubscription("remote_description_applied") ||
            !isCurrentRemoteSubscription()
          )
            return
          voiceDownstreamDiagnostic("remote_description_applied", {
            remote_description_applied: 1,
          })
        } catch (error) {
          voiceDownstreamDiagnostic("negotiation_failed", {
            stage: "remote-description",
            error_type: diagnosticErrorType(error),
          })
          throw error
        }
        let answer: RTCSessionDescriptionInit
        try {
          answer = await pc.createAnswer()
          if (
            cancelStaleAgentAudioSubscription("answer_created") ||
            !isCurrentRemoteSubscription()
          )
            return
          voiceDownstreamDiagnostic("answer_created", { answer_created: 1 })
        } catch (error) {
          voiceDownstreamDiagnostic("negotiation_failed", {
            stage: "create-answer",
            error_type: diagnosticErrorType(error),
          })
          throw error
        }
        try {
          await pc.setLocalDescription(answer)
          if (
            cancelStaleAgentAudioSubscription("local_description_applied") ||
            !isCurrentRemoteSubscription()
          )
            return
          voiceDownstreamDiagnostic("local_description_applied", {
            local_description_applied: 1,
          })
        } catch (error) {
          voiceDownstreamDiagnostic("negotiation_failed", {
            stage: "local-description",
            error_type: diagnosticErrorType(error),
          })
          throw error
        }
        try {
          if (
            cancelStaleAgentAudioSubscription("before_renegotiate") ||
            !isCurrentRemoteSubscription()
          )
            return
          await apiRequest("renegotiate", {
            room: roomName,
            participantId: session.participantId,
            token: session.participantToken,
            sessionId: session.sessionId,
            sessionDescription: { type: answer.type, sdp: answer.sdp },
          })
          if (
            cancelStaleAgentAudioSubscription("renegotiate_complete") ||
            !isCurrentRemoteSubscription()
          )
            return
          voiceDownstreamDiagnostic("renegotiate_ok", { renegotiate_ok: 1 })
          if (isAgentAudioSubscription) {
            if (
              !binding ||
              (!binding.attached &&
                remoteTrackBindingsRef.current.get(binding.mid) !== binding)
            )
              return
            // Negotiation completion is the ACK-safe boundary. Record it
            // even if the control WebSocket is briefly unavailable; a later
            // resync on the new socket will re-assert the same ACK.
            readySubscribedTracksRef.current.add(key)
            // The Runtime must not drain a first utterance merely because
            // Cloudflare booked its upstream publication. This ACK is sent
            // only after the Human browser has completed the full remote
            // tracks/new + answer + renegotiate path for that exact session
            // and track; the Room validates it against the private current
            // publication before making it visible to the Runtime.
            const sent = sendSocketMessage({
              type: "agent-voice-ready",
              agentParticipantId: participant.id,
              sessionId: media.sessionId,
              trackName: track.trackName,
            })
            voiceDownstreamDiagnostic("agent_voice_ready_ack_sent", {
              agent_voice_ready_ack_sent: sent ? 1 : 0,
            })
          }
        } catch (error) {
          voiceDownstreamDiagnostic("negotiation_failed", {
            stage: "renegotiate",
            error_type: diagnosticErrorType(error),
          })
          throw error
        }
      }).catch((error) => {
        const hadAdmittedBinding = binding !== null
        if (binding) removeRemoteTrackBinding(binding)
        const currentSubscriberSession = isCurrentSubscriberSession(
          subscriberSessionId,
          subscriberPeerConnection
        )
        if (isCurrentRemoteSubscription() || currentSubscriberSession) {
          // A Human binding means Cloudflare already admitted this mid. Keep
          // the dedup marker so a later Room resync cannot create a duplicate
          // upstream subscription without first replacing the PeerConnection.
          if (hadAdmittedBinding && !isAgentAudioSubscription) {
            subscribedTracksRef.current.add(key)
            readySubscribedTracksRef.current.delete(key)
          } else {
            subscribedTracksRef.current.delete(key)
            readySubscribedTracksRef.current.delete(key)
          }
        } else if (isAgentAudioSubscription) {
          voiceDownstreamDiagnostic(
            "agent_audio_subscription_retry_cancelled",
            { attempt, reason: "stale_subscriber_session", stage: "failed" }
          )
        }
        if (hadAdmittedBinding && participant.kind === "human")
          sfuClientDiagnostic("remote_track_retry_blocked", {
            track_kind: track.kind,
            reason: "mid_admitted",
          })
        console.warn("sfu_remote_subscribe_failed", {
          errorType: error instanceof Error ? error.name : typeof error,
        })
      })
    },
    [
      apiRequest,
      enqueueNegotiation,
      isCurrentAgentAudioPublication,
      isCurrentSubscriberSession,
      registerRemoteTrackBinding,
      removeRemoteTrackBinding,
      roomName,
      scheduleAgentAudioSubscriptionRetry,
      scheduleRemoteTrackSubscriptionRetry,
      sendSocketMessage,
    ]
  )

  useEffect(() => {
    subscribeTrackRef.current = subscribeTrack
  }, [subscribeTrack])

  const resubscribeRemoteMedia = useCallback(() => {
    const pc = peerConnectionRef.current
    const session = sessionRef.current
    if (!pc || !session || pc.connectionState !== "connected") return
    for (const participant of participantMapRef.current.values()) {
      if (participant.id === session.participantId) continue
      for (const track of participant.media?.tracks ?? [])
        void subscribeTrack(participant, track)
      if (participant.media?.fileChannelReady)
        void subscribeFileChannel(participant)
      const participantDataReady =
        participant.kind === "human" &&
        participant.media?.appDataChannelReady === true
      if (participantDataReady) {
        void subscribeRoomAppChannel(participant, "reliable")
        void subscribeRoomAppChannel(participant, "realtime")
      } else if (
        participant.kind === "agent" &&
        participant.participantDataTransport?.ready === true
      ) {
        void subscribeParticipantDirectReliableChannel(participant)
      }
    }
  }, [
    subscribeFileChannel,
    subscribeParticipantDirectReliableChannel,
    subscribeRoomAppChannel,
    subscribeTrack,
  ])

  const applyRoomState = useCallback(
    (state: SfuRoomState) => {
      roomStateRef.current = state
      const nextAttachments = state.attachments ?? []
      attachmentsRef.current = nextAttachments
      setAttachments(nextAttachments)
      setTaskLiveViews(state.taskLiveViews ?? {})
      setGeneratedApps(state.generatedApps ?? {})
      setAnalyticsRoomId(state.analyticsRoomId)
      const agentAudioTrackCount = state.participants.reduce(
        (count, participant) =>
          count +
          (participant.kind === "agent"
            ? (participant.media?.tracks ?? []).filter(
                (track) => track.kind === "audio"
              ).length
            : 0),
        0
      )
      voiceDownstreamDiagnostic("room_state_observed", {
        agent_audio_track_visible_in_state: agentAudioTrackCount > 0 ? 1 : 0,
        agent_audio_track_count: agentAudioTrackCount,
      })
      setLiveTranscript(state.liveTranscript ?? { active: false })
      setLiveTranscriptSegments(state.liveTranscriptSegments ?? [])
      setRuntimeHosts(state.runtimeHosts)
      setLiveTranscriptMediaAvailable(state.meetingNotesMediaAvailable)
      setAgentVoiceState(state.agentVoice)
      setAgentVoiceMediaAvailable(state.agentVoiceMediaAvailable)
      roomAppsServerEnabledRef.current = state.roomAppsEnabled === true
      roomAppsEnabledRef.current =
        roomAppsServerEnabledRef.current && roomAppChannelsReadyRef.current
      setRoomAppsEnabled(roomAppsEnabledRef.current)
      const nextActivities = state.agentActivities ?? []
      agentActivitiesRef.current = nextActivities
      setAgentActivities(nextActivities)
      setTaskExecutions(state.taskExecutions ?? [])
      const localParticipantId = sessionRef.current?.participantId
      const currentParticipantIds = new Set(
        state.participants.map((participant) => participant.id)
      )
      for (const previousParticipantId of participantMapRef.current.keys()) {
        if (
          previousParticipantId !== localParticipantId &&
          !currentParticipantIds.has(previousParticipantId)
        ) {
          resetRemoteParticipant(previousParticipantId)
          resetRemoteRoomAppParticipant(
            previousParticipantId,
            "participant_left"
          )
        }
      }
      for (const participant of state.participants) {
        const previous = participantMapRef.current.get(participant.id)
        const previousTracks = previous?.media?.tracks ?? []
        const currentTracks = participant.media?.tracks ?? []
        const agentAudioTrackRemoved =
          participant.kind === "agent" &&
          previousTracks.some(
            (previousTrack) =>
              previousTrack.kind === "audio" &&
              !currentTracks.some(
                (currentTrack) =>
                  currentTrack.trackName === previousTrack.trackName &&
                  currentTrack.kind === previousTrack.kind
              )
          )
        const mediaSessionChanged = Boolean(
          previous?.media &&
            participant.media &&
            previous.media.sessionId !== participant.media.sessionId
        )
        const participantDataTransportChanged =
          participant.kind === "agent" &&
          (previous?.participantDataTransport?.sessionId !==
            participant.participantDataTransport?.sessionId ||
            previous?.participantDataTransport?.ready !==
              participant.participantDataTransport?.ready)
        const humanAppProjectionChanged =
          participant.kind === "human" &&
          (previous?.media?.sessionId !== participant.media?.sessionId ||
            previous?.media?.appDataChannelReady !==
              participant.media?.appDataChannelReady)
        if (participantDataTransportChanged || humanAppProjectionChanged)
          roomAppDiagnostic.nextLaneEpoch("publisher", participant.id)
        if (mediaSessionChanged || agentAudioTrackRemoved) {
          resetRemoteParticipant(participant.id)
          resetRemoteRoomAppParticipant(participant.id, "session_changed")
        } else if (participantDataTransportChanged) {
          resetRemoteRoomAppParticipant(
            participant.id,
            "participant_data_transport_changed"
          )
        }
        if (
          previous?.media &&
          !mediaSessionChanged &&
          !agentAudioTrackRemoved
        ) {
          for (const previousTrack of previousTracks) {
            if (
              !currentTracks.some(
                (currentTrack) =>
                  currentTrack.trackName === previousTrack.trackName &&
                  currentTrack.kind === previousTrack.kind
              )
            )
              resetRemoteTrackSubscription(
                participant.id,
                previous.media.sessionId,
                previousTrack.trackName,
                previousTrack.kind
              )
          }
        }
      }
      participantMapRef.current = new Map(
        state.participants.map((participant) => [
          participant.id,
          { ...participant, token: "" } as SfuParticipant,
        ])
      )
      replaceRoomMessages(
        state.messages.map((message) =>
          roomMessageToMessage(message, localParticipantId)
        )
      )
      rebuildParticipants()
      resubscribeRemoteMedia()
    },
    [
      rebuildParticipants,
      resetRemoteParticipant,
      resetRemoteTrackSubscription,
      resetRemoteRoomAppParticipant,
      replaceRoomMessages,
      resubscribeRemoteMedia,
      roomAppDiagnostic,
    ]
  )

  const createPeerConnection = useCallback(() => {
    clearAllRemoteTrackSubscriptionRetries("peer_connection_replaced")
    clearRemoteTrackBindings()
    clearAllRemoteFileChannels("peer_connection_replaced")
    clearAllRemoteRoomAppChannels("peer_connection_replaced")
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
    })
    roomAppDiagnostic.nextLaneEpoch("peer_connection", "current")
    peerConnectionRef.current = pc
    pc.ontrack = (event) => {
      const mid =
        typeof event.transceiver?.mid === "string"
          ? event.transceiver.mid
          : null
      const binding = mid ? remoteTrackBindingsRef.current.get(mid) : undefined
      voiceDownstreamDiagnostic("ontrack_fired", {
        ontrack_fired: 1,
        received_track_kind: diagnosticTrackKind(event.track.kind),
        remote_track_binding_present: binding ? 1 : 0,
      })
      if (!binding) {
        sfuClientDiagnostic("remote_track_stale_event_ignored", {
          track_kind: diagnosticTrackKind(event.track.kind),
          reason: mid ? "binding_missing" : "mid_missing",
        })
        return
      }
      if (
        binding.peerConnection !== pc ||
        binding.subscriberSessionId !== sessionRef.current?.sessionId
      ) {
        sfuClientDiagnostic("remote_track_stale_event_ignored", {
          track_kind: diagnosticTrackKind(event.track.kind),
          reason:
            binding.peerConnection === pc
              ? "subscriber_session_stale"
              : "peer_connection_replaced",
        })
        return
      }
      const participant = participantMapRef.current.get(binding.participantId)
      if (participant?.media?.sessionId !== binding.publisherSessionId) {
        removeRemoteTrackBinding(binding)
        sfuClientDiagnostic("remote_track_stale_event_ignored", {
          track_kind: diagnosticTrackKind(event.track.kind),
          reason: "publisher_session_stale",
        })
        return
      }
      if (event.track.kind !== binding.kind) {
        removeRemoteTrackBinding(binding)
        sfuClientDiagnostic("remote_track_stale_event_ignored", {
          track_kind: diagnosticTrackKind(event.track.kind),
          reason: "track_kind_mismatch",
        })
        return
      }
      if (binding.timeout !== null) clearTimeout(binding.timeout)
      remoteTrackBindingsRef.current.delete(binding.mid)
      binding.attached = true
      const stream = event.streams?.[0] ?? new MediaStream([event.track])
      const streams =
        binding.kind === "video"
          ? remoteScreenStreamsRef.current
          : remoteAudioStreamsRef.current
      const previousStream = streams.get(binding.participantId)
      if (previousStream && previousStream !== stream)
        previousStream.getTracks().forEach((track) => track.stop())
      streams.set(binding.participantId, stream)
      sfuClientDiagnostic("remote_track_attached", {
        participant_kind: diagnosticParticipantKind(participant.kind),
        track_kind: binding.kind,
      })
      voiceDownstreamDiagnostic("stream_attached", {
        stream_attached: 1,
        attached_kind: binding.kind,
        remote_audio_stream_count: remoteAudioStreamsRef.current.size,
      })
      rebuildParticipants()
    }
    let reportedIceFailure = false
    pc.oniceconnectionstatechange = () => {
      if (
        pc === peerConnectionRef.current &&
        pc.iceConnectionState === "failed" &&
        !reportedIceFailure
      ) {
        reportedIceFailure = true
        const participantCount =
          participantMapRef.current.size || (sessionRef.current ? 1 : 0)
        const app = resolveProductionRoomAppId(mountedAppRef.current)
        trackAnalyticsEvent("RoomClientError", {
          code: "sfu_ice_failed",
          participantsBucket: participantsBucket(participantCount),
          ...(app ? { app } : {}),
        })
      }
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") {
        mediaReconnectAttemptsRef.current = 0
        if (dataChannelBootstrapReadyRef.current)
          setConnectionStatus("connected")
        sampleSfuEgress("interval", pc)
        // Room state and ICE/DTLS completion are independent events. Replay
        // all currently published remote media at this boundary so an early
        // state notification cannot permanently lose a subscription.
        resubscribeRemoteMedia()
      } else if (
        pc.connectionState === "failed" ||
        pc.connectionState === "disconnected"
      ) {
        sampleSfuEgress("disconnect", pc)
        void mediaReconnectRef.current?.()
      }
    }
    return pc
  }, [
    clearAllRemoteFileChannels,
    clearAllRemoteRoomAppChannels,
    clearAllRemoteTrackSubscriptionRetries,
    clearRemoteTrackBindings,
    rebuildParticipants,
    removeRemoteTrackBinding,
    resubscribeRemoteMedia,
    sampleSfuEgress,
    roomAppDiagnostic,
  ])

  const connectWebSocket = useCallback((): WebSocket | null => {
    const session = sessionRef.current
    if (!session || closingRef.current) return null
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
    const url = new URL(`${protocol}//${window.location.host}/api/sfu/ws`)
    url.searchParams.set("room", session.room)
    url.searchParams.set("participantId", session.participantId)
    url.searchParams.set("token", session.participantToken)
    const socket = new WebSocket(url)
    const roomSocketEpoch = roomAppDiagnostic.nextRoomSocketEpoch()
    websocketRef.current = socket
    socket.onopen = () => {
      reconnectAttemptsRef.current = 0
      roomReconnectActiveRef.current = false
      roomConnectionWaitingRef.current = false
      if (dataChannelBootstrapReadyRef.current) setConnectionStatus("connected")
      setError("")
      sendSocketMessage({ type: "resync" })
      for (const appInstanceId of roomAppHostsRef.current) {
        if (
          sendSocketMessage({
            type: "room-app-host-state",
            appInstanceId,
            ready: true,
          })
        )
          roomAppDiagnostic.record({
            event: "room_app_host_state_sent",
            appInstanceId,
            ready: true,
          })
      }
      // #402: keep the Room-visible voice projection truthful across a
      // reconnect. No live local track (never enabled, or the device went away)
      // means "muted"; a soft-muted live track stays muted.
      const micTrack = localAudioTrackRef.current
      sendSocketMessage({
        type: "mute",
        muted: !(
          micTrack &&
          micTrack.readyState === "live" &&
          micTrack.enabled
        ),
      })
      if (dataChannelBootstrapReadyRef.current)
        sendSocketMessage({
          type: "datachannel-ready",
          appDataChannelReady: roomAppChannelsReadyRef.current,
        })
    }
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data) as SfuServerMessage
      if (message.type === "state" && message.state) {
        applyRoomState(message.state)
      } else if (message.type === "room-app-unicast") {
        const envelope = decodeRoomAppUnicastEnvelope(message, roomName)
        if (!envelope) return
        for (const listener of roomAppUnicastListenersRef.current)
          listener(envelope)
      } else if (message.type === "room-app-unicast-result") {
        const result = decodeRoomAppUnicastResult(message, roomName)
        if (!result) return
        for (const listener of roomAppUnicastResultListenersRef.current)
          listener(result)
      } else if (message.type === "room-app-agent-request") {
        const request = decodeRoomAppAgentRequest(message, roomName)
        if (!request) return
        roomAppDiagnostic.recordForRoomSocket(
          {
            event: "broker_agent_request_received",
            appInstanceId: request.appInstanceId,
            requestTag: roomAppRequestTag(request.requestId),
          },
          roomSocketEpoch,
          session.participantId
        )
        for (const listener of roomAppAgentRequestListenersRef.current)
          listener(request)
      } else if (
        (message.type === "generated-app-state" ||
          message.type === "generated-app-state-conflict") &&
        typeof message.appInstanceId === "string" &&
        typeof message.revision === "number" &&
        message.generatedState &&
        typeof message.generatedState === "object" &&
        !Array.isArray(message.generatedState)
      ) {
        for (const listener of generatedAppStateListenersRef.current)
          listener({
            appInstanceId: message.appInstanceId,
            revision: message.revision,
            state: message.generatedState,
            ...(typeof message.sourceParticipantId === "string"
              ? { sourceParticipantId: message.sourceParticipantId }
              : {}),
          })
      } else if (message.type === "agentActivity") {
        if (message.activity) {
          const next = [
            ...agentActivitiesRef.current.filter(
              (activity) =>
                !(
                  activity.agentParticipantId ===
                    message.activity!.agentParticipantId &&
                  activity.scopeId === message.activity!.scopeId
                )
            ),
            message.activity,
          ]
          agentActivitiesRef.current = next
          setAgentActivities(next)
          rebuildParticipants()
        } else if (message.agentParticipantId && message.scopeId) {
          const next = agentActivitiesRef.current.filter(
            (activity) =>
              !(
                activity.agentParticipantId === message.agentParticipantId &&
                activity.scopeId === message.scopeId
              )
          )
          agentActivitiesRef.current = next
          setAgentActivities(next)
          rebuildParticipants()
        }
      } else if (message.type === "taskExecution" && message.execution) {
        // #421 Fix C: the AUTHORITATIVE Task execution projection is a live
        // signal, not a snapshot that only refreshes on a full Room state.
        // Without this the Browser could render a stale "Running" or offer an
        // interrupt for a turn the Room has already replaced, and a
        // reconnecting Human would never see the projection the resident
        // Runtime re-stated during reconciliation. Each Agent has an
        // independent lane inside the canonical Task, so replacement is by
        // (agentParticipantId, taskRequestId); control selection separately
        // requires exactly one active turn.
        const incoming = message.execution
        setTaskExecutions((previous) => [
          ...previous.filter(
            (execution) =>
              !(
                execution.agentParticipantId === incoming.agentParticipantId &&
                execution.taskRequestId === incoming.taskRequestId
              )
          ),
          incoming,
        ])
      } else if (
        message.type === "task-control-notice" &&
        isTaskControlNotice(message.notice)
      ) {
        // #421 Fix G: benign control races are transient LOCAL feedback. They
        // never go through the Room-wide error banner, and they never displace
        // a genuine error that is already showing.
        setTaskControlNotice(taskControlNoticeMessage(message.notice))
        setTaskControlNoticeTaskRequestId(
          typeof message.taskRequestId === "string"
            ? message.taskRequestId
            : undefined
        )
        if (taskControlNoticeTimerRef.current)
          clearTimeout(taskControlNoticeTimerRef.current)
        taskControlNoticeTimerRef.current = setTimeout(() => {
          taskControlNoticeTimerRef.current = null
          setTaskControlNotice("")
          setTaskControlNoticeTaskRequestId(undefined)
        }, TASK_CONTROL_NOTICE_MS)
      } else if (
        message.type === "trackPublished" &&
        message.participant?.track
      ) {
        const participantId = message.participant.id
        const incomingSessionId = message.participant.sessionId
        const current = participantId
          ? participantMapRef.current.get(participantId)
          : undefined
        voiceDownstreamDiagnostic("track_published_received", {
          track_published_received: 1,
          participant_kind: diagnosticParticipantKind(message.participant.kind),
          track_kind: diagnosticTrackKind(message.participant.track.kind),
          participant_found: current ? 1 : 0,
          publisher_session_present: incomingSessionId ? 1 : 0,
        })
        if (!participantId) return
        if (
          current &&
          incomingSessionId &&
          current.media?.sessionId !== incomingSessionId
        ) {
          resetRemoteParticipant(participantId)
          if (current.media) {
            current.media = {
              ...current.media,
              sessionId: incomingSessionId,
              fileChannelReady: false,
              tracks: [message.participant.track],
            }
          } else {
            // Human resync missed the agent-media-attach state broadcast;
            // bootstrap from the publication so subscribe can proceed.
            current.media = {
              sessionId: incomingSessionId,
              muted: false,
              fileChannelReady: false,
              tracks: [message.participant.track],
            }
          }
        } else if (current) {
          if (!current.media) {
            if (!incomingSessionId) return
            current.media = {
              sessionId: incomingSessionId,
              muted: false,
              fileChannelReady: false,
              tracks: [message.participant.track],
            }
          } else {
            const existingTrack = current.media.tracks.find(
              (track) =>
                track.trackName === message.participant!.track!.trackName &&
                track.kind === message.participant!.track!.kind
            )
            const subscriptionKey = incomingSessionId
              ? `${participantId}:${incomingSessionId}:${message.participant.track.trackName}`
              : null
            const hasActiveBinding = subscriptionKey
              ? [...remoteTrackBindingsRef.current.values()].some(
                  (binding) => binding.subscriptionKey === subscriptionKey
                )
              : false
            const hasExistingStream =
              message.participant.track.kind === "video"
                ? remoteScreenStreamsRef.current.has(participantId)
                : remoteAudioStreamsRef.current.has(participantId)
            if (
              existingTrack &&
              incomingSessionId &&
              (hasActiveBinding || hasExistingStream)
            )
              resetRemoteTrackSubscription(
                participantId,
                incomingSessionId,
                message.participant.track.trackName,
                message.participant.track.kind
              )
            current.media.tracks = [
              ...current.media.tracks.filter(
                (track) =>
                  track.trackName !== message.participant!.track!.trackName
              ),
              message.participant.track,
            ]
          }
        } else if (message.participant.name && incomingSessionId) {
          participantMapRef.current.set(participantId, {
            id: participantId,
            name: message.participant.name,
            kind: message.participant.kind ?? "human",
            connected: true,
            media: {
              sessionId: incomingSessionId,
              muted: false,
              fileChannelReady: false,
              tracks: [message.participant.track],
            },
            joinedAt: Date.now(),
            lastSeenAt: Date.now(),
            token: "",
          })
        }
        const participant = participantMapRef.current.get(participantId)
        rebuildParticipants()
        if (participant)
          void subscribeTrack(participant, message.participant.track)
      } else if (
        message.type === "participantUpdated" &&
        message.participant?.id
      ) {
        const participant = participantMapRef.current.get(
          message.participant.id
        )
        if (
          participant?.kind === "human" &&
          participant.media &&
          typeof message.participant.muted === "boolean"
        ) {
          participant.media.muted = message.participant.muted
          rebuildParticipants()
        }
        if (
          participant?.kind === "human" &&
          participant.media &&
          message.participant.fileChannelReady === true
        ) {
          participant.media.fileChannelReady = true
          void subscribeFileChannel(participant)
          rebuildParticipants()
        }
        if (
          participant?.kind === "human" &&
          participant.media &&
          message.participant.appDataChannelReady === true
        ) {
          participant.media.appDataChannelReady = true
          void subscribeRoomAppChannel(participant, "reliable")
          void subscribeRoomAppChannel(participant, "realtime")
          rebuildParticipants()
        }
      } else if (message.type === "message" && message.message) {
        const localParticipantId = sessionRef.current?.participantId
        appendRoomMessage(
          roomMessageToMessage(message.message, localParticipantId)
        )
      } else if (message.type === "attachment" && message.attachment) {
        const attachment = message.attachment
        const currentAttachments = attachmentsRef.current
        if (!currentAttachments.some((entry) => entry.id === attachment.id)) {
          const nextAttachments = [...currentAttachments, attachment]
          attachmentsRef.current = nextAttachments
          setAttachments(nextAttachments)
        }
      } else if (message.type === "expired") {
        roomTerminalRef.current = true
        roomReconnectActiveRef.current = false
        roomConnectionWaitingRef.current = false
        if (reconnectTimerRef.current) {
          clearTimeout(reconnectTimerRef.current)
          reconnectTimerRef.current = null
        }
        setError(
          "This room has closed after being empty for a while. Please open a new room."
        )
        setConnectionStatus("failed")
      } else if (message.type === "error") {
        if (typeof message.taskRequestId === "string") {
          setTaskLocalError({
            taskRequestId: message.taskRequestId,
            message: taskLocalErrorMessage(message.error),
          })
        } else {
          setError(userFacingRoomError(message.error))
        }
      } else if (
        message.type === "task-session-list-result" &&
        typeof message.requestId === "string"
      ) {
        // #409: a private, CORRELATED discovery result. It deliberately does
        // not go through setError: a failed discovery belongs to the picker,
        // not to the Room-wide error banner.
        const pending = pendingTaskSessionRequestsRef.current.get(
          message.requestId
        )
        if (!pending || pending.kind !== "list") return
        pendingTaskSessionRequestsRef.current.delete(message.requestId)
        clearTimeout(pending.timeout)
        const validated = validateTaskSessionListResult({
          ok: message.ok === true,
          error: message.error,
          sessions: message.sessions,
          projects: message.projects,
          controls: message.controls,
          nextPageToken: message.nextPageToken,
        })
        if (validated.ok === true) {
          pending.settle({
            ok: true,
            page: {
              sessions: validated.sessions,
              projects: validated.projects,
              hasMore: validated.hasMore,
              ...(validated.controls ? { controls: validated.controls } : {}),
              ...(validated.nextPageToken
                ? { nextPageToken: validated.nextPageToken }
                : {}),
            },
          })
        } else {
          pending.settle({ ok: false, error: validated.error })
        }
      } else if (
        message.type === "task-session-start-result" &&
        typeof message.requestId === "string"
      ) {
        const pending = pendingTaskSessionRequestsRef.current.get(
          message.requestId
        )
        if (!pending || pending.kind !== "start") return
        pendingTaskSessionRequestsRef.current.delete(message.requestId)
        clearTimeout(pending.timeout)
        pending.settle(
          message.ok === true
            ? { ok: true }
            : {
                ok: false,
                error: isTaskSessionError(message.error)
                  ? message.error
                  : "session_continuation_unavailable",
              }
        )
      }
    }
    socket.onerror = () => socket.close()
    socket.onclose = () => {
      for (const pending of pendingTaskSessionRequestsRef.current.values()) {
        clearTimeout(pending.timeout)
        pending.settle({
          ok: false,
          error: "session_continuation_unavailable",
        })
      }
      pendingTaskSessionRequestsRef.current.clear()
      for (const [
        requestId,
        pending,
      ] of pendingRuntimeCapabilityRequestsRef.current) {
        clearTimeout(pending.timeout)
        pending.settle({
          type: "runtime-capability-result",
          requestId,
          ok: false,
          error: "unavailable",
        })
      }
      pendingRuntimeCapabilityRequestsRef.current.clear()
      if (closingRef.current || roomTerminalRef.current) return
      if (socket !== websocketRef.current) return
      websocketRef.current = null
      setConnectionStatus("reconnecting")
      roomReconnectActiveRef.current = true
      const attempt = reconnectAttemptsRef.current++
      if (attempt >= 5) {
        roomReconnectActiveRef.current = false
        roomConnectionWaitingRef.current = true
        setError("")
        setConnectionStatus("disconnected")
        return
      }
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null
        if (
          closingRef.current ||
          roomTerminalRef.current ||
          !roomReconnectActiveRef.current
        )
          return
        if (idleRetryPaused()) {
          deferredRetry.current ??= "socket"
          return
        }
        connectWebSocket()
      }, Math.min(1000 * 2 ** attempt, 8000))
    }
    return socket
  }, [
    idleRetryPaused,
    appendRoomMessage,
    applyRoomState,
    rebuildParticipants,
    resetRemoteParticipant,
    resetRemoteTrackSubscription,
    roomName,
    roomAppDiagnostic,
    sendSocketMessage,
    subscribeFileChannel,
    subscribeRoomAppChannel,
    subscribeTrack,
  ])

  const retryRoomConnection = useCallback(() => {
    if (
      closingRef.current ||
      roomTerminalRef.current ||
      !roomConnectionWaitingRef.current ||
      roomReconnectActiveRef.current ||
      reconnectTimerRef.current ||
      !sessionRef.current
    )
      return
    roomConnectionWaitingRef.current = false
    roomReconnectActiveRef.current = true
    reconnectAttemptsRef.current = 0
    setError("")
    setConnectionStatus("reconnecting")
    if (!connectWebSocket()) {
      roomReconnectActiveRef.current = false
      roomConnectionWaitingRef.current = true
      setConnectionStatus("disconnected")
    }
  }, [connectWebSocket])

  const invalidateFreshAdmissionWaits = useCallback(() => {
    freshAdmissionGenerationRef.current += 1
    freshAdmissionPageShowAbortRef.current?.abort()
    freshAdmissionPageShowAbortRef.current = null
    freshAdmissionVisibilityCancelRef.current?.()
  }, [])

  const waitForForegroundFreshAdmission = useCallback(
    (
      expectedSession: SfuSession | null,
      isCurrentAdmission: () => boolean
    ): Promise<boolean> => {
      const isCurrent = () =>
        !closingRef.current &&
        sessionRef.current === expectedSession &&
        isCurrentAdmission()
      if (!isCurrent()) return Promise.resolve(false)
      if (
        typeof document === "undefined" ||
        document.visibilityState === "visible"
      )
        return Promise.resolve(true)

      return new Promise((resolve) => {
        let settled = false
        let cancelWait = () => undefined
        const finish = (foreground: boolean) => {
          if (settled) return
          settled = true
          document.removeEventListener(
            "visibilitychange",
            handleVisibilityChange
          )
          if (freshAdmissionVisibilityCancelRef.current === cancelWait)
            freshAdmissionVisibilityCancelRef.current = null
          resolve(foreground)
        }
        const handleVisibilityChange = () => {
          if (!isCurrent()) {
            finish(false)
          } else if (document.visibilityState === "visible") {
            finish(true)
          }
        }
        cancelWait = () => finish(false)
        freshAdmissionVisibilityCancelRef.current?.()
        freshAdmissionVisibilityCancelRef.current = cancelWait
        document.addEventListener("visibilitychange", handleVisibilityChange)
        // Recheck after installing the listener so a foreground transition
        // between the initial state read and registration cannot be missed.
        handleVisibilityChange()
      })
    },
    []
  )

  const connectMediaSession = useCallback(
    async (reconnecting: boolean): Promise<boolean> => {
      const previousSession = sessionRef.current
      if (reconnecting && !previousSession)
        throw new Error("SFU session is not ready")
      const freshAdmissionGeneration = reconnecting
        ? null
        : (() => {
            invalidateFreshAdmissionWaits()
            return freshAdmissionGenerationRef.current
          })()

      if (reconnecting) {
        if (reconnectTimerRef.current) {
          clearTimeout(reconnectTimerRef.current)
          reconnectTimerRef.current = null
        }
        const oldSocket = websocketRef.current
        if (oldSocket) {
          oldSocket.onclose = null
          oldSocket.onerror = null
          oldSocket.close()
          websocketRef.current = null
        }
        await closeDataChannels(previousSession)
        clearAllRemoteFileChannels("media_reconnect")
        clearAllRemoteRoomAppChannels("media_reconnect")
        clearRemoteTrackBindings()
        for (const channel of dataChannelsRef.current) channel.close()
        dataChannelsRef.current.clear()
        dataChannelIdsRef.current.clear()
        incomingFilesRef.current.clear()
        localFileChannelRef.current = null
        localFileChannelIdRef.current = null
        localRoomAppChannelsRef.current.clear()
        roomAppsServerEnabledRef.current = false
        roomAppChannelsReadyRef.current = false
        const oldPeerConnection = peerConnectionRef.current
        if (oldPeerConnection) {
          sampleSfuEgress("disconnect", oldPeerConnection)
          oldPeerConnection.close()
        }
        peerConnectionRef.current = null
        dataChannelReadyRef.current = false
        dataChannelBootstrapReadyRef.current = false
        roomAppsEnabledRef.current = false
        localTrackMidsRef.current.clear()
        clearAllAgentAudioSubscriptionRetries("media_reconnect")
        clearAllRemoteTrackSubscriptionRetries("media_reconnect")
        subscribedTracksRef.current.clear()
        readySubscribedTracksRef.current.clear()
        remoteAudioStreamsRef.current.clear()
        remoteScreenStreamsRef.current.clear()
      }

      // A fresh Human session must be Turnstile-verified; reconnects prove
      // authorization with the previous participant/session id instead and
      // never need — or trigger — a new challenge.
      let turnstileToken: string | undefined
      if (!reconnecting && getTurnstileToken) {
        setConnectionStatus("verifying")
        const isCurrentAdmission = () =>
          freshAdmissionGeneration !== null &&
          freshAdmissionGenerationRef.current === freshAdmissionGeneration
        let pageShowAbortController: AbortController | null = null
        try {
          if (
            roomLifecycleDiagnostics.navigationType() === "back_forward" &&
            !roomLifecycleDiagnostics.hasSeenPageShow()
          ) {
            pageShowAbortController = new AbortController()
            freshAdmissionPageShowAbortRef.current = pageShowAbortController
            const pageShown =
              await roomLifecycleDiagnostics.waitForFirstPageShow(
                pageShowAbortController.signal
              )
            if (!pageShown) return false
          }
          if (
            closingRef.current ||
            !isCurrentAdmission() ||
            sessionRef.current !== previousSession
          )
            return false
          const foreground = await waitForForegroundFreshAdmission(
            previousSession,
            isCurrentAdmission
          )
          if (
            !foreground ||
            closingRef.current ||
            !isCurrentAdmission() ||
            sessionRef.current !== previousSession
          )
            return false
          turnstileToken = await getTurnstileToken()
          if (
            closingRef.current ||
            !isCurrentAdmission() ||
            sessionRef.current !== previousSession
          )
            return false
        } catch (err) {
          throw new TurnstileVerificationError(
            err instanceof Error ? err.message : "Verification failed"
          )
        } finally {
          if (
            pageShowAbortController &&
            freshAdmissionPageShowAbortRef.current === pageShowAbortController
          )
            freshAdmissionPageShowAbortRef.current = null
        }
      }
      if (closingRef.current || sessionRef.current !== previousSession)
        return false
      setConnectionStatus(reconnecting ? "reconnecting" : "connecting")

      // #402: joining a Room never captures audio. A Human who never enabled
      // voice connects with zero local audio tracks; an explicitly enabled live
      // track is reused across a media reconnect without another prompt.
      let audioTrack = localAudioTrackRef.current
      if (audioTrack && audioTrack.readyState !== "live") {
        // The granted device went away while the Room was disconnected. Never
        // silently reacquire: drop ownership and require another explicit
        // Human action.
        audioTrack.onended = null
        localAudioTrackRef.current = null
        setLocalMicState("not_enabled")
        audioTrack = null
      }

      const pc = createPeerConnection()
      if (audioTrack)
        addLocalMediaTrack(pc, audioTrack, new MediaStream([audioTrack]))
      const screenTrack = localScreenTrackRef.current
      if (screenTrack && screenTrack.readyState === "live")
        await addScreenTrack(pc, screenTrack, new MediaStream([screenTrack]))
      rebuildParticipants()

      const body: Record<string, unknown> = {
        room: roomName,
        name: nickNameRef.current,
        kind: "human",
        turnstileToken,
      }
      if (reconnecting && previousSession) {
        body.reconnect = {
          participantId: previousSession.participantId,
          participantToken: previousSession.participantToken,
          sessionId: previousSession.sessionId,
        }
      }
      const response = await fetch("/api/sfu/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as {
          error?: string
        }
        if (
          reconnecting &&
          response.status === 401 &&
          data.error === "unauthorized" &&
          previousSession
        ) {
          if (peerConnectionRef.current === pc) {
            pc.close()
            peerConnectionRef.current = null
          }
          throw new StaleReconnectCapabilityError(previousSession)
        }
        if (!reconnecting && response.status === 403) {
          throw new TurnstileVerificationError(
            data.error || "Verification failed"
          )
        }
        throw new Error(data.error || "Unable to create SFU session")
      }
      const session = (await response.json()) as SfuSessionResponse
      if (
        closingRef.current ||
        peerConnectionRef.current !== pc ||
        sessionRef.current !== previousSession
      ) {
        pc.close()
        return false
      }
      invalidateFreshAdmissionWaits()
      sessionRef.current = { ...session, room: roomName }
      dataChannelBootstrapReadyRef.current = false
      roomAppDiagnostic.setParticipant(session.participantId)
      roomAppDiagnostic.nextLaneEpoch("subscriber", session.participantId)
      roomAppsServerEnabledRef.current = session.roomAppsEnabled === true
      roomAppsEnabledRef.current = false
      setRoomAppsEnabled(false)
      const roomSocket = connectWebSocket()
      try {
        await establishDataChannelTransport()
      } catch (error) {
        if (roomSocket && websocketRef.current === roomSocket) {
          roomSocket.onclose = null
          roomSocket.onerror = null
          roomSocket.close()
          if (websocketRef.current === roomSocket) websocketRef.current = null
        }
        throw error
      }
      dataChannelBootstrapReadyRef.current = true
      if (websocketRef.current?.readyState === WebSocket.OPEN) {
        sendSocketMessage({
          type: "datachannel-ready",
          appDataChannelReady: roomAppChannelsReadyRef.current,
        })
        setConnectionStatus("connected")
      }
      if (audioTrack)
        await publishTrack(
          audioTrack,
          "audio",
          `audio-${session.participantId}`
        )
      if (screenTrack && screenTrack.readyState === "live") {
        await publishTrack(
          screenTrack,
          "video",
          localScreenTrackNameRef.current
        )
      }
      if (reconnecting)
        roomAppDiagnostic.record({ event: "media_reconnect_complete" })
      return true
    },
    [
      closeDataChannels,
      clearAllAgentAudioSubscriptionRetries,
      clearAllRemoteTrackSubscriptionRetries,
      clearAllRemoteFileChannels,
      clearAllRemoteRoomAppChannels,
      clearRemoteTrackBindings,
      connectWebSocket,
      createPeerConnection,
      establishDataChannelTransport,
      getTurnstileToken,
      publishTrack,
      rebuildParticipants,
      roomName,
      roomAppDiagnostic,
      sendSocketMessage,
      sampleSfuEgress,
      waitForForegroundFreshAdmission,
      invalidateFreshAdmissionWaits,
    ]
  )

  const reconnectMedia = useCallback(async () => {
    if (closingRef.current || mediaReconnectPromiseRef.current) return
    if (idleRetryPaused()) {
      deferredRetry.current = "media"
      return
    }
    const attempt = mediaReconnectAttemptsRef.current++
    if (attempt >= 5) {
      roomAppDiagnostic.record({ event: "media_reconnect_failed" })
      setError("SFU media connection lost. Reload to start a new session.")
      setConnectionStatus("failed")
      return
    }
    const promise = (async () => {
      roomAppDiagnostic.record({ event: "media_reconnect_start" })
      setConnectionStatus("reconnecting")
      try {
        const reconnected = await connectMediaSession(true)
        if (!reconnected || closingRef.current) return
        mediaReconnectAttemptsRef.current = 0
        setError("")
      } catch (err) {
        if (err instanceof StaleReconnectCapabilityError) {
          // Another lifecycle may have installed a newer valid capability
          // while this request was in flight. Its result owns the hook now.
          if (sessionRef.current !== err.session || closingRef.current) return
          invalidateFreshAdmissionWaits()
          sessionRef.current = null
          try {
            // The old capability has been authoritatively rejected. Retire it
            // and enter the single, existing fresh Human admission path.
            const freshlyAdmitted = await connectMediaSession(false)
            if (!freshlyAdmitted || closingRef.current) return
            mediaReconnectAttemptsRef.current = 0
            setError("")
          } catch (freshAdmissionError) {
            setError(
              freshAdmissionError instanceof Error
                ? freshAdmissionError.message
                : "Unable to create SFU session"
            )
            setConnectionStatus(
              freshAdmissionError instanceof TurnstileVerificationError
                ? "verification_failed"
                : "failed"
            )
          }
          return
        }
        if (attempt >= 4) {
          roomAppDiagnostic.record({ event: "media_reconnect_failed" })
          setError(
            err instanceof Error
              ? err.message
              : "Unable to reconnect to SFU media"
          )
          setConnectionStatus("failed")
          return
        }
        mediaReconnectTimerRef.current = setTimeout(() => {
          void mediaReconnectRef.current?.()
        }, Math.min(1000 * 2 ** attempt, 8000))
      }
    })()
    mediaReconnectPromiseRef.current = promise
    try {
      await promise
    } finally {
      mediaReconnectPromiseRef.current = null
    }
  }, [
    connectMediaSession,
    invalidateFreshAdmissionWaits,
    roomAppDiagnostic,
    idleRetryPaused,
  ])

  const resumeDeferredRetry = useCallback(() => {
    if (
      idleSince.current !== null ||
      closingRef.current ||
      roomTerminalRef.current
    )
      return
    const pending = deferredRetry.current
    deferredRetry.current = null
    // A new media session also replaces the signaling socket.
    if (pending === "media") void reconnectMedia()
    else if (pending === "socket" && roomReconnectActiveRef.current)
      connectWebSocket()
  }, [connectWebSocket, reconnectMedia])

  useEffect(() => {
    const handleVisibilityChange = () => {
      // A quiet solo Room may receive no roster updates after the tab hides.
      updateIdleClock()
      resumeDeferredRetry()
    }
    document.addEventListener("visibilitychange", handleVisibilityChange)
    return () =>
      document.removeEventListener("visibilitychange", handleVisibilityChange)
  }, [updateIdleClock, resumeDeferredRetry])

  // A peer joining or local capture starting also ends idle while hidden.
  useEffect(resumeDeferredRetry, [participants, resumeDeferredRetry])

  useEffect(() => {
    if (!enabled || !roomName || !nickNameRef.current) return
    idleSince.current = null
    deferredRetry.current = null
    closingRef.current = false
    roomTerminalRef.current = false
    roomReconnectActiveRef.current = false
    roomConnectionWaitingRef.current = false
    reconnectAttemptsRef.current = 0
    const start = async () => {
      try {
        await connectMediaSession(false)
      } catch (err) {
        if (err instanceof TurnstileVerificationError) {
          setError(err.message)
          setConnectionStatus("verification_failed")
          return
        }
        setError(
          err instanceof Error ? err.message : "Unable to connect to SFU"
        )
        setConnectionStatus("failed")
      }
    }
    mediaReconnectRef.current = reconnectMedia
    initialConnectRef.current = start
    sfuEgressTimerRef.current = window.setInterval(() => {
      const peerConnection = peerConnectionRef.current
      if (peerConnection?.connectionState === "connected")
        sampleSfuEgress("interval", peerConnection)
    }, SFU_EGRESS_SAMPLE_INTERVAL_MS)
    const handlePageHide = () => {
      sampleSfuEgress("pagehide", peerConnectionRef.current)
    }
    const handleOnline = () => retryRoomConnection()
    window.addEventListener("pagehide", handlePageHide)
    window.addEventListener("online", handleOnline)
    void start()

    const remoteFileChannels = remoteFileChannelsRef.current
    const remoteFileChannelIds = remoteFileChannelIdsRef.current
    const incomingFiles = incomingFilesRef.current
    const objectUrls = objectUrlsRef.current
    const dataChannels = dataChannelsRef.current
    const localTrackMids = localTrackMidsRef.current
    const localRoomAppChannels = localRoomAppChannelsRef.current

    return () => {
      closingRef.current = true
      invalidateFreshAdmissionWaits()
      dataChannelBootstrapReadyRef.current = false
      sampleSfuEgress("disconnect", peerConnectionRef.current)
      clearAllAgentAudioSubscriptionRetries("unmount")
      clearAllRemoteTrackSubscriptionRetries("unmount")
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current)
      if (mediaReconnectTimerRef.current)
        clearTimeout(mediaReconnectTimerRef.current)
      if (taskControlNoticeTimerRef.current) {
        clearTimeout(taskControlNoticeTimerRef.current)
        taskControlNoticeTimerRef.current = null
      }
      if (sfuEgressTimerRef.current) {
        clearInterval(sfuEgressTimerRef.current)
        sfuEgressTimerRef.current = null
      }
      window.removeEventListener("pagehide", handlePageHide)
      window.removeEventListener("online", handleOnline)
      void closeDataChannels(sessionRef.current)
      clearAllRemoteFileChannels("unmount")
      clearAllRemoteRoomAppChannels("unmount")
      clearRemoteTrackBindings()
      websocketRef.current?.close()
      if (localAudioTrackRef.current) localAudioTrackRef.current.onended = null
      localAudioTrackRef.current?.stop()
      localScreenTrackRef.current?.stop()
      localFileChannelRef.current?.close()
      localFileChannelRef.current = null
      for (const channel of localRoomAppChannels.values()) channel.close()
      localRoomAppChannels.clear()
      roomAppsServerEnabledRef.current = false
      roomAppChannelsReadyRef.current = false
      roomAppsEnabledRef.current = false
      for (const channel of dataChannels) channel.close()
      dataChannels.clear()
      for (const channel of remoteFileChannels.values()) channel.close()
      remoteFileChannels.clear()
      remoteFileChannelIds.clear()
      localFileChannelIdRef.current = null
      incomingFiles.clear()
      for (const url of objectUrls) URL.revokeObjectURL(url)
      objectUrls.clear()
      roomMessagesRef.current = []
      attachmentsRef.current = []
      ephemeralMessagesRef.current = []
      dataChannelReadyRef.current = false
      localTrackMids.clear()
      mediaReconnectRef.current = null
      initialConnectRef.current = null
      peerConnectionRef.current?.close()
      peerConnectionRef.current = null
    }
  }, [
    closeDataChannels,
    clearAllAgentAudioSubscriptionRetries,
    clearAllRemoteTrackSubscriptionRetries,
    clearAllRemoteFileChannels,
    clearAllRemoteRoomAppChannels,
    connectMediaSession,
    clearRemoteTrackBindings,
    enabled,
    invalidateFreshAdmissionWaits,
    reconnectMedia,
    roomName,
    retryRoomConnection,
    sampleSfuEgress,
    sendSocketMessage,
  ])

  /**
   * Install a freshly granted local microphone track as the Room's audio
   * capture, and retire it truthfully when the device goes away.
   */
  const attachLocalMicrophoneTrack = useCallback(
    (track: MediaStreamTrack) => {
      localAudioTrackRef.current = track
      setLocalMicState(track.enabled ? "live" : "muted")
      track.onended = () => {
        if (localAudioTrackRef.current !== track) return
        // Device removal / revoked permission / browser media lifecycle. Never
        // silently reacquire: drop ownership, tell the Room, keep it usable.
        localAudioTrackRef.current = null
        setLocalMicState("not_enabled")
        const session = sessionRef.current
        if (session)
          void closePublishedTrack(`audio-${session.participantId}`).catch(
            () => {
              sendSocketMessage({
                type: "unpublish",
                trackName: `audio-${session.participantId}`,
              })
            }
          )
        sendSocketMessage({ type: "mute", muted: true })
        rebuildParticipants()
      }
      rebuildParticipants()
    },
    [closePublishedTrack, rebuildParticipants, sendSocketMessage]
  )

  /**
   * Explicit microphone enable — the ONLY place that may request capture.
   * Runs against the existing SFU session: the track is acquired, attached to
   * the live PeerConnection and published, exactly like screen sharing.
   */
  const enableMicrophone = useCallback(async () => {
    if (micRequestRef.current) return
    const pc = peerConnectionRef.current
    const session = sessionRef.current
    if (!pc || !session) return
    micRequestRef.current = true
    setLocalMicState("requesting")
    // Capture failure and publication failure need different recovery: only the
    // latter can have left this PeerConnection unusable.
    let publicationStarted = false
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: false,
      })
      const track = media.getAudioTracks()[0] ?? null
      if (!track) throw new Error("No microphone track available")
      attachLocalMicrophoneTrack(track)
      publicationStarted = true
      addLocalMediaTrack(pc, track, new MediaStream([track]))
      await publishTrack(track, "audio", `audio-${session.participantId}`)
      if (!track.enabled) track.enabled = true
      setLocalMicState("live")
      sendSocketMessage({ type: "mute", muted: false })
      rebuildParticipants()
    } catch (err) {
      // Permission denied, no device, or a failed publication. Either way the
      // Room stays connected and usable and the Human keeps an explicit retry.
      const errorType = diagnosticErrorType(err)
      if (publicationStarted) {
        sfuClientDiagnostic("local_track_publish_failed", {
          track_kind: "audio",
          error_type: errorType,
        })
      } else {
        if (err instanceof Error && err.name === "NotAllowedError") {
          const participantCount =
            participantMapRef.current.size || (sessionRef.current ? 1 : 0)
          const app = resolveProductionRoomAppId(mountedAppRef.current)
          trackAnalyticsEvent("RoomClientError", {
            code: "mic_permission_denied",
            participantsBucket: participantsBucket(participantCount),
            ...(app ? { app } : {}),
          })
        }
        sfuClientDiagnostic("local_microphone_unavailable", {
          error_type: errorType,
        })
      }
      const track = localAudioTrackRef.current
      if (track) {
        track.onended = null
        if (track.readyState === "live") track.stop()
      }
      localAudioTrackRef.current = null
      setLocalMicState("unavailable")
      sendSocketMessage({ type: "mute", muted: true })
      rebuildParticipants()
      if (publicationStarted) {
        // The transceiver/offer/answer path already ran on this PeerConnection,
        // so a failed publication answer can leave its SDP state unusable.
        // Rebuild the media session through the existing recovery path instead
        // of asking the poisoned connection to negotiate again. The failed
        // track is released above, so that rebuild owns no local audio: it
        // calls getUserMedia zero times and publishes no Human audio.
        void mediaReconnectRef.current?.()
      }
    } finally {
      micRequestRef.current = false
    }
  }, [
    attachLocalMicrophoneTrack,
    publishTrack,
    rebuildParticipants,
    sendSocketMessage,
  ])

  /**
   * Canonical Room-level microphone action: enable voice on first use, then
   * soft mute/unmute the SAME live track. Mute never reacquires the device.
   */
  const toggleMicrophone = useCallback(() => {
    const track = localAudioTrackRef.current
    if (!track || track.readyState !== "live") {
      void enableMicrophone()
      return
    }
    track.enabled = !track.enabled
    setLocalMicState(track.enabled ? "live" : "muted")
    sendSocketMessage({ type: "mute", muted: !track.enabled })
    rebuildParticipants()
  }, [enableMicrophone, rebuildParticipants, sendSocketMessage])

  const toggleScreenShare = useCallback(async () => {
    const pc = peerConnectionRef.current
    const session = sessionRef.current
    if (!pc || !session) return
    if (localScreenTrackRef.current) {
      const trackName = localScreenTrackNameRef.current
      const track = localScreenTrackRef.current
      track.onended = null
      try {
        await closePublishedTrack(trackName)
      } catch {
        sendSocketMessage({ type: "unpublish", trackName })
      }
      track.stop()
      localScreenTrackRef.current = null
      rebuildParticipants()
      return
    }
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: 1280, max: 1280 },
          height: { ideal: 720, max: 720 },
          frameRate: { ideal: 15, max: 15 },
        },
        audio: false,
      })
      const track = display.getVideoTracks()[0]
      if (!track) return
      localScreenTrackRef.current = track
      localScreenTrackNameRef.current = `screen-${session.participantId}`
      track.onended = () => {
        if (localScreenTrackRef.current === track) {
          void closePublishedTrack(localScreenTrackNameRef.current)
            .catch(() => {
              sendSocketMessage({
                type: "unpublish",
                trackName: localScreenTrackNameRef.current,
              })
            })
            .finally(() => {
              localScreenTrackRef.current = null
              rebuildParticipants()
            })
        }
      }
      rebuildParticipants()
      await addScreenTrack(pc, track, display)
      await publishTrack(track, "video", localScreenTrackNameRef.current)
    } catch (err) {
      if (localScreenTrackRef.current && !closingRef.current) {
        sfuClientDiagnostic("local_track_publish_failed", {
          track_kind: "video",
          error_type: diagnosticErrorType(err),
        })
        // A local tracks/new answer failure can leave this PeerConnection's
        // SDP state unusable. Rebuild the whole media session so the Room
        // state is re-advertised from a fresh PeerConnection instead of
        // asking the poisoned one to negotiate a second video m-line.
        void mediaReconnectRef.current?.()
      }
      setError(
        err instanceof Error ? err.message : "Screen sharing was not started"
      )
    }
  }, [
    closePublishedTrack,
    publishTrack,
    rebuildParticipants,
    sendSocketMessage,
  ])

  const sendTextMessage = useCallback(
    (text: string, targets: string[] = [], taskRequestId?: string) => {
      sendSocketMessage({
        type: "chat",
        text,
        targets,
        ...(taskRequestId ? { taskRequestId } : {}),
      })
    },
    [sendSocketMessage]
  )

  const sendRoomAppMessage = useCallback(
    (
      lane: RoomAppLane,
      appInstanceId: string,
      payload: Record<string, unknown>
    ): RoomAppSendResult => {
      if (
        !roomAppsEnabledRef.current ||
        !roomAppChannelsReadyRef.current ||
        !isRoomAppInstanceForRoom(roomName, appInstanceId) ||
        payload.type === "runtime-capability-request" ||
        payload.type === "runtime-capability-result"
      ) {
        if (lane === "reliable")
          roomAppDiagnostic.record({
            event: "reliable_send_failed",
            appInstanceId,
            reason: "not_ready",
          })
        return "delivery_unavailable"
      }
      const encoded = encodeRoomAppEnvelope({
        appInstanceId,
        lane,
        payload,
      })
      if (!encoded) {
        if (lane === "reliable")
          roomAppDiagnostic.record({
            event: "reliable_send_failed",
            appInstanceId,
            reason: "invalid_envelope",
          })
        return "unsupported_message"
      }
      const bytes = new TextEncoder().encode(encoded).byteLength
      if (!roomAppOutboundRateRef.current.allow(lane, bytes)) {
        roomAppStatsRef.current.droppedMessages += 1
        if (lane === "reliable")
          roomAppDiagnostic.record({
            event: "reliable_send_failed",
            appInstanceId,
            reason: "rate_limited",
          })
        return "rate_limited"
      }
      const channel = localRoomAppChannelsRef.current.get(lane)
      if (!channel || channel.readyState !== "open") {
        if (lane === "reliable")
          roomAppDiagnostic.record({
            event: "reliable_send_failed",
            appInstanceId,
            reason: "channel_unavailable",
          })
        return "delivery_unavailable"
      }
      channel.send(encoded)
      if (lane === "reliable")
        roomAppDiagnostic.record({
          event: "reliable_sent",
          appInstanceId,
          protocolType: whiteboardProtocolType(payload),
        })
      roomAppStatsRef.current.bytesSent += bytes
      if (lane === "reliable") roomAppStatsRef.current.reliableMessages += 1
      else roomAppStatsRef.current.realtimeMessages += 1
      return "sent"
    },
    [roomName, roomAppDiagnostic]
  )

  const sendRoomAppUnicast = useCallback(
    (
      requestId: string,
      targetParticipantId: string,
      appInstanceId: string,
      payload: Record<string, unknown>
    ):
      | "sent"
      | "rate_limited"
      | "payload_too_large"
      | "delivery_unavailable" => {
      if (
        !roomAppsEnabledRef.current ||
        !isRoomAppInstanceForRoom(roomName, appInstanceId)
      )
        return "delivery_unavailable"
      const encoded = encodeRoomAppUnicastRequest({
        requestId,
        targetParticipantId,
        appInstanceId,
        payload,
      })
      if (!encoded) return "payload_too_large"
      const bytes = new TextEncoder().encode(encoded).byteLength
      if (!roomAppUnicastRateRef.current.allow(bytes)) return "rate_limited"
      let message: object
      try {
        message = JSON.parse(encoded) as object
      } catch {
        return "payload_too_large"
      }
      return sendSocketMessage(message) ? "sent" : "delivery_unavailable"
    },
    [roomName, sendSocketMessage]
  )

  const subscribeRoomAppMessages = useCallback(
    (listener: (message: RoomAppTransportEnvelope) => void) => {
      roomAppListenersRef.current.add(listener)
      return () => roomAppListenersRef.current.delete(listener)
    },
    []
  )

  const subscribeRoomAppUnicast = useCallback(
    (listener: (message: RoomAppUnicastEnvelope) => void) => {
      roomAppUnicastListenersRef.current.add(listener)
      return () => roomAppUnicastListenersRef.current.delete(listener)
    },
    []
  )

  const subscribeRoomAppUnicastResults = useCallback(
    (listener: (result: RoomAppUnicastResult) => void) => {
      roomAppUnicastResultListenersRef.current.add(listener)
      return () => roomAppUnicastResultListenersRef.current.delete(listener)
    },
    []
  )

  const subscribeRoomAppAgentRequests = useCallback(
    (listener: (request: RoomAppAgentRequestEnvelope) => void) => {
      roomAppAgentRequestListenersRef.current.add(listener)
      return () => roomAppAgentRequestListenersRef.current.delete(listener)
    },
    []
  )

  const setRoomAppHostReady = useCallback(
    (appInstanceId: string, ready: boolean) => {
      if (!ready) roomAppHostsRef.current.delete(appInstanceId)
      else {
        if (!isRoomAppInstanceForRoom(roomName, appInstanceId)) return
        roomAppHostsRef.current.add(appInstanceId)
      }
      if (!isRoomAppInstanceForRoom(roomName, appInstanceId)) return
      if (
        sendSocketMessage({ type: "room-app-host-state", appInstanceId, ready })
      )
        roomAppDiagnostic.record({
          event: "room_app_host_state_sent",
          appInstanceId,
          ready,
        })
    },
    [roomName, roomAppDiagnostic, sendSocketMessage]
  )

  const respondRoomAppAgentRequest = useCallback(
    (response: {
      requestId: string
      appInstanceId: string
      ok: boolean
      result?: Record<string, unknown>
      error?: string
    }) => {
      if (!isRoomAppInstanceForRoom(roomName, response.appInstanceId))
        return false
      const wire = { type: "room-app-agent-response", ...response }
      const bytes = serializedRoomAppBytes(wire)
      return bytes !== null && bytes <= 16 * 1024 && sendSocketMessage(wire)
    },
    [roomName, sendSocketMessage]
  )

  const sendGeneratedAppState = useCallback(
    (
      appInstanceId: string,
      expectedRevision: number,
      state: Record<string, unknown>
    ): boolean =>
      sendSocketMessage({
        type: "generated-app-state-update",
        appInstanceId,
        expectedRevision,
        state,
      }),
    [sendSocketMessage]
  )

  const subscribeGeneratedAppState = useCallback(
    (
      listener: (message: {
        appInstanceId: string
        revision: number
        state: Record<string, unknown>
        sourceParticipantId?: string
      }) => void
    ) => {
      generatedAppStateListenersRef.current.add(listener)
      return () => {
        generatedAppStateListenersRef.current.delete(listener)
      }
    },
    []
  )

  const getRoomAppStats = useCallback(
    (): RoomAppTransportStats => ({ ...roomAppStatsRef.current }),
    []
  )

  const sendActionMessage = useCallback(
    (actionType: ActionType, actionPayload: Record<string, string>) => {
      sendSocketMessage({ type: "action", actionType, actionPayload })
    },
    [sendSocketMessage]
  )

  // #305: Human-originated task entry. This is deliberately only a thin
  // socket seam; the Room derives the sender, validates the connected Agent,
  // generates the requestId, and appends the canonical collaboration event.
  //
  // #421: the Start Task modal's large-brief path pins the canonical Task
  // requestId and references the brief attachment it already staged against
  // that exact id, so the brief is part of the canonical Task event itself.
  // Both fields stay optional and the Room validates them exactly like any
  // other canonical request.
  const sendCollabRequest = useCallback(
    (
      targetParticipantId: string,
      summary: string,
      context?: { requestId: string; attachmentIds: string[] }
    ): boolean => {
      const target = targetParticipantId.trim()
      const instruction = summary.trim()
      if (!target || !instruction) return false
      if (websocketRef.current?.readyState !== WebSocket.OPEN) return false
      sendSocketMessage({
        type: "collab-request",
        targetParticipantId: target,
        summary: instruction.slice(0, MAX_COLLAB_SUMMARY_LENGTH),
        ...(context
          ? {
              requestId: context.requestId,
              attachmentIds: context.attachmentIds,
            }
          : {}),
      })
      return true
    },
    [sendSocketMessage]
  )

  /**
   * #421: start ONE canonical Task whose initial brief is a large pasted
   * document.
   *
   * The ordering is the whole point. The browser pins the canonical Task
   * requestId, stages the exact brief as a Task-correlated attachment against
   * that id, and only then creates the Task with an explicit reference to it.
   * The brief is therefore INSIDE the canonical Task event: the Agent's first
   * turn already has it, and no second wake, no follow-up upload race, and no
   * duplicate Room artifact is involved.
   *
   * It fails CLOSED. Any failure before the Task is appended returns false and
   * leaves the modal open with the Human's brief intact — Free4Chat never
   * starts a Task whose context is silently missing.
   */
  const startTaskWithBrief = useCallback(
    async (
      targetParticipantId: string,
      instruction: string,
      brief: File
    ): Promise<boolean> => {
      const target = targetParticipantId.trim()
      const summary = instruction.trim()
      if (!target || !summary) return false
      const session = sessionRef.current
      if (!session) return false
      if (websocketRef.current?.readyState !== WebSocket.OPEN) return false
      if (!isAgentTextFile(brief)) return false
      const taskRequestId = crypto.randomUUID()
      const response = await fetch("/api/room/attachments", {
        method: "POST",
        headers: {
          "Content-Type": agentTextMime(brief) ?? "text/markdown",
          "X-Room-Id": roomName,
          "X-Room-Participant-Id": session.participantId,
          "X-Room-Participant-Token": session.participantToken,
          "X-File-Name": encodeURIComponent(brief.name.slice(0, 256)),
          "X-Task-Request-Id": taskRequestId,
          // Marks this upload as PRE-TASK context: the canonical Task does not
          // exist yet, and the marker is the only reason an unknown Task id is
          // accepted. The Room still requires an authenticated Human and a
          // well-formed canonical id, and the attachment is never addressed.
          [TASK_ATTACHMENT_PENDING_HEADER]: "1",
        },
        body: brief,
      })
      if (!response.ok) return false
      const payload = (await response.json().catch(() => null)) as {
        attachment?: { id?: unknown }
      } | null
      const attachmentId = payload?.attachment?.id
      if (typeof attachmentId !== "string" || !attachmentId) return false
      return sendCollabRequest(target, summary, {
        requestId: taskRequestId,
        attachmentIds: [attachmentId],
      })
    },
    [roomName, sendCollabRequest]
  )

  // #409: the ONE structured "interrupt the current turn and queue this
  // instruction" command. It is deliberately not send-then-interrupt from the
  // browser: the Room persists the instruction first and only then stops the
  // exact turn, so an ambiguous partial order can never lose the instruction.
  // Text only; attachment drafts keep using the ordinary queued Send path.
  const sendTaskInterruptAndSend = useCallback(
    (taskRequestId: string, turnSequence: number, text: string): boolean => {
      const instruction = text.trim()
      if (
        !taskRequestId ||
        taskRequestId.length > MAX_TASK_INTERRUPT_REQUEST_ID_LENGTH ||
        !instruction
      )
        return false
      if (!isAgentActivityTurnSequence(turnSequence)) return false
      if (websocketRef.current?.readyState !== WebSocket.OPEN) return false
      return sendSocketMessage({
        type: "task-interrupt-and-send",
        taskRequestId,
        turnSequence,
        text: instruction.slice(0, MAX_TASK_TEXT_LENGTH),
      })
    },
    [sendSocketMessage]
  )

  // #409: transient Task-scoped interrupt. This is a control-plane seam only:
  // it sends no chat/action message, creates no Room history, and never
  // decides which Agent is targeted — the Room derives the Task owner and the
  // canonical Agent endpoint from the retained collaboration request. The
  // Runtime decides locally whether it still owns a matching live turn.
  const sendTaskInterrupt = useCallback(
    (taskRequestId: string, turnSequence: number): boolean => {
      // The Task id is an opaque canonical Room correlation value: it is sent
      // exactly as given and never trimmed or otherwise repaired. Only an
      // empty, blank, or oversized value is refused locally.
      if (
        !taskRequestId ||
        taskRequestId.length > MAX_TASK_INTERRUPT_REQUEST_ID_LENGTH ||
        !taskRequestId.trim()
      )
        return false
      // #409 exact turn: without a positive safe turn sequence the Room cannot
      // bind the click to one turn, so nothing is sent at all.
      if (!isAgentActivityTurnSequence(turnSequence)) return false
      if (websocketRef.current?.readyState !== WebSocket.OPEN) return false
      return sendSocketMessage({
        type: "task-interrupt",
        taskRequestId,
        turnSequence,
      })
    },
    [sendSocketMessage]
  )

  /**
   * #409: one bounded private discovery request. `Continue session` calls this
   * LAZILY — opening the Start Task modal never exports local session metadata.
   *
   * The Room is the authorization boundary and the Runtime never hands the
   * browser a real ACP session id, cwd, or provider cursor: the resolved page
   * contains opaque selection/project/page tokens and bounded presentation
   * text only.
   */
  const requestTaskSessions = useCallback(
    (
      targetParticipantId: string,
      options?: { projectToken?: string; pageToken?: string }
    ): Promise<TaskSessionListResult> => {
      const target = targetParticipantId.trim()
      if (!target)
        return Promise.resolve({ ok: false, error: "invalid_session_control" })
      if (websocketRef.current?.readyState !== WebSocket.OPEN)
        return Promise.resolve({
          ok: false,
          error: "session_continuation_unavailable",
        })
      const projectToken = options?.projectToken
      const pageToken = options?.pageToken
      const requestId = crypto.randomUUID()
      return new Promise<TaskSessionListResult>((settle) => {
        const timeout = setTimeout(() => {
          pendingTaskSessionRequestsRef.current.delete(requestId)
          settle({ ok: false, error: "session_continuation_unavailable" })
        }, TASK_SESSION_CLIENT_TIMEOUT_MS)
        pendingTaskSessionRequestsRef.current.set(requestId, {
          kind: "list",
          settle: settle as (
            result: TaskSessionListResult | TaskSessionStartResult
          ) => void,
          timeout,
        })
        const sent = sendSocketMessage({
          type: "task-session-list",
          requestId,
          targetParticipantId: target,
          ...(projectToken ? { projectToken } : {}),
          ...(pageToken ? { pageToken } : {}),
        })
        if (sent) return
        pendingTaskSessionRequestsRef.current.delete(requestId)
        clearTimeout(timeout)
        settle({ ok: false, error: "session_continuation_unavailable" })
      })
    },
    [sendSocketMessage]
  )

  /**
   * #409: ONE structured one-click Start with an existing local session.
   *
   * The browser exposes no internal phase: the Room pins the canonical Task
   * requestId, the Runtime PREPAREs it against the selected session, and only
   * then is the canonical Task appended. Success means the Task exists and is
   * already bound to that exact conversation; failure means NO Task was
   * created and the caller must keep the modal open.
   */
  const startTaskWithSession = useCallback(
    (
      targetParticipantId: string,
      sessionToken: string | null,
      summary: string,
      projectToken?: string,
      modeId?: string,
      configOptions?: Record<string, string>,
      brief?: File
    ): Promise<TaskSessionStartResult> => {
      const target = targetParticipantId.trim()
      const instruction = summary.trim()
      const selectionValid =
        (sessionToken !== null &&
          sessionToken.length > 0 &&
          sessionToken.length <= MAX_TASK_SESSION_TOKEN_LENGTH &&
          !projectToken) ||
        (sessionToken === null &&
          !!projectToken &&
          projectToken.length <= MAX_TASK_SESSION_TOKEN_LENGTH)
      if (!target || !instruction || !selectionValid)
        return Promise.resolve({ ok: false, error: "invalid_session_control" })
      if (websocketRef.current?.readyState !== WebSocket.OPEN)
        return Promise.resolve({
          ok: false,
          error: "session_continuation_unavailable",
        })
      if (brief && !isAgentTextFile(brief))
        return Promise.resolve({ ok: false, error: "invalid_session_control" })
      const taskRequestId = brief ? crypto.randomUUID() : undefined
      const stageBrief = async (): Promise<string | null> => {
        if (!brief || !taskRequestId) return null
        const session = sessionRef.current
        if (!session) return ""
        try {
          const response = await fetch("/api/room/attachments", {
            method: "POST",
            headers: {
              "Content-Type": agentTextMime(brief) ?? "text/markdown",
              "X-Room-Id": roomName,
              "X-Room-Participant-Id": session.participantId,
              "X-Room-Participant-Token": session.participantToken,
              "X-File-Name": encodeURIComponent(brief.name.slice(0, 256)),
              "X-Task-Request-Id": taskRequestId,
              [TASK_ATTACHMENT_PENDING_HEADER]: "1",
            },
            body: brief,
          })
          if (!response.ok) return ""
          const payload = (await response.json().catch(() => null)) as {
            attachment?: { id?: unknown }
          } | null
          return typeof payload?.attachment?.id === "string" &&
            payload.attachment.id
            ? payload.attachment.id
            : ""
        } catch {
          return ""
        }
      }
      const requestId = crypto.randomUUID()
      const discardStagedBrief = async (attachmentId: string) => {
        const session = sessionRef.current
        if (!session || !taskRequestId) return
        try {
          await fetch("/api/room/attachments/discard", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Room-Id": roomName,
              "X-Room-Participant-Id": session.participantId,
              "X-Room-Participant-Token": session.participantToken,
            },
            body: JSON.stringify({ attachmentId, taskRequestId }),
          })
        } catch {
          // A failed cleanup is bounded by normal attachment retention/expiry.
        }
      }
      let stagedAttachmentId: string | null = null
      return new Promise<TaskSessionStartResult>((settle) => {
        const pendingRequest: {
          kind: "start"
          settle: (
            result: TaskSessionListResult | TaskSessionStartResult
          ) => void
          timeout: ReturnType<typeof setTimeout>
        } = {
          kind: "start",
          settle: settle as (
            result: TaskSessionListResult | TaskSessionStartResult
          ) => void,
          timeout: setTimeout(() => undefined, 0),
        }
        clearTimeout(pendingRequest.timeout)
        const armTimeout = () => {
          clearTimeout(pendingRequest.timeout)
          pendingRequest.timeout = setTimeout(() => {
            if (
              pendingTaskSessionRequestsRef.current.get(requestId) !==
              pendingRequest
            )
              return
            pendingTaskSessionRequestsRef.current.delete(requestId)
            settle({ ok: false, error: "session_continuation_unavailable" })
          }, TASK_SESSION_CLIENT_TIMEOUT_MS)
        }
        armTimeout()
        pendingTaskSessionRequestsRef.current.set(requestId, pendingRequest)
        const sendStart = (attachmentId: string | null) => {
          // Brief staging is asynchronous and may outlive the client timeout
          // or a socket close. Only the exact still-pending request may cross
          // the wire; a late upload must never create work after failure.
          if (
            pendingTaskSessionRequestsRef.current.get(requestId) !==
            pendingRequest
          ) {
            if (attachmentId) void discardStagedBrief(attachmentId)
            return
          }
          if (attachmentId) stagedAttachmentId = attachmentId
          if (brief && !attachmentId) {
            pendingTaskSessionRequestsRef.current.delete(requestId)
            clearTimeout(pendingRequest.timeout)
            settle({ ok: false, error: "session_continuation_unavailable" })
            return
          }
          // Brief staging has its own bounded client deadline. Runtime PREPARE
          // starts only after this frame is sent, so staging time must not eat
          // into the response window.
          armTimeout()
          const sent = sendSocketMessage({
            type: "task-session-start",
            requestId,
            targetParticipantId: target,
            ...(taskRequestId ? { taskRequestId } : {}),
            ...(attachmentId ? { attachmentIds: [attachmentId] } : {}),
            ...(sessionToken ? { sessionToken } : {}),
            ...(projectToken ? { projectToken } : {}),
            ...(modeId ? { modeId } : {}),
            ...(configOptions ? { configOptions } : {}),
            summary: instruction.slice(0, MAX_COLLAB_SUMMARY_LENGTH),
          })
          if (sent) return
          pendingTaskSessionRequestsRef.current.delete(requestId)
          clearTimeout(pendingRequest.timeout)
          settle({ ok: false, error: "session_continuation_unavailable" })
        }
        if (!brief) {
          sendStart(null)
          return
        }
        void stageBrief().then(sendStart)
      }).then((result) => {
        if (!result.ok && stagedAttachmentId)
          void discardStagedBrief(stagedAttachmentId)
        return result
      })
    },
    [roomName, sendSocketMessage]
  )

  const readRoomAttachment = useCallback(
    async (attachmentId: string): Promise<RoomAttachmentRead> => {
      if (!attachmentId) throw new Error("attachmentId is required")
      const session = sessionRef.current
      if (!session) throw new Error("Not connected to the room")
      const response = await fetch("/api/room/attachments/read", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Room-Id": session.room,
          "X-Room-Participant-Id": session.participantId,
          "X-Room-Participant-Token": session.participantToken,
        },
        body: JSON.stringify({ attachmentId }),
      })
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as {
          error?: unknown
        }
        throw new Error(
          typeof payload.error === "string"
            ? payload.error
            : `attachment_read_failed_${response.status}`
        )
      }
      const payload = (await response.json().catch(() => null)) as unknown
      const validated = validateRoomAttachmentRead(payload, attachmentId)
      if (validated.ok === false)
        throw new Error(`invalid_attachment_payload: ${validated.error}`)
      return validated.read
    },
    []
  )

  // #115: Human accepted/declined for an Agent-originated request addressed
  // to this participant. Returns false when the socket is closed or inputs
  // are invalid — never claims success without sending. The canonical state
  // arrives via the ordinary broadcast (no optimistic echo).
  const sendCollabResponse = useCallback(
    (
      requestId: string,
      decision: "accepted" | "declined",
      summary?: string
    ): boolean => {
      if (!requestId) return false
      if (websocketRef.current?.readyState !== WebSocket.OPEN) return false
      const trimmed = summary?.trim()
      sendSocketMessage({
        type: "collab-response",
        requestId,
        decision,
        ...(trimmed
          ? { summary: trimmed.slice(0, MAX_COLLAB_SUMMARY_LENGTH) }
          : {}),
      })
      return true
    },
    [sendSocketMessage]
  )

  // #121: Human terminal result (completed | failed) for an
  // Agent-originated request this Human accepted. Returns false when the
  // socket is closed or inputs are invalid — never claims success without
  // sending. Canonical state arrives via the ordinary broadcast.
  const sendCollabResult = useCallback(
    (
      requestId: string,
      status: "completed" | "failed",
      summary: string
    ): boolean => {
      if (!requestId) return false
      if (status !== "completed" && status !== "failed") return false
      const trimmed = summary.trim()
      if (!trimmed || trimmed.length > MAX_COLLAB_SUMMARY_LENGTH) return false
      if (websocketRef.current?.readyState !== WebSocket.OPEN) return false
      sendSocketMessage({
        type: "collab-result",
        requestId,
        status,
        summary: trimmed,
      })
      return true
    },
    [sendSocketMessage]
  )

  // #286: an approval is a structured authenticated Room action. The server
  // derives the Human identity and the target Agent from Room state; this
  // client only submits the request and the exact native option id.
  const sendPermissionResponse = useCallback(
    (requestId: string, selectedOptionId: string): boolean => {
      const request = requestId.trim()
      const option = selectedOptionId.trim()
      if (!request || !option) return false
      if (websocketRef.current?.readyState !== WebSocket.OPEN) return false
      sendSocketMessage({
        type: "permission-response",
        requestId: request,
        selectedOptionId: option,
      })
      return true
    },
    [sendSocketMessage]
  )

  const startLiveTranscript = useCallback(
    (runtimeHostId: string) => {
      sendSocketMessage({
        type: "live-transcript-start",
        runtimeHostId,
      })
    },
    [sendSocketMessage]
  )

  const stopLiveTranscript = useCallback(() => {
    sendSocketMessage({ type: "live-transcript-stop" })
  }, [sendSocketMessage])

  const leaveRoom = useCallback(() => {
    sampleSfuEgress("leave", peerConnectionRef.current)
    sendSocketMessage({ type: "leave" })
  }, [sampleSfuEgress, sendSocketMessage])

  const setAgentVoice = useCallback(
    (agentParticipantId: string, enabled: boolean) => {
      sendSocketMessage({
        type: "agent-voice-set",
        agentParticipantId,
        enabled,
      })
    },
    [sendSocketMessage]
  )

  /** #363 review (point 1): a bounded Agent-readable copy applies to a
   * supported image/text-like file while at least one Agent is connected. */
  const agentReadableCopyApplies = useCallback((file: File): boolean => {
    if (!sessionRef.current) return false
    const hasConnectedAgent = [...participantMapRef.current.values()].some(
      (participant) => participant.kind === "agent" && participant.connected
    )
    return hasConnectedAgent && (isAgentImage(file) || isAgentTextFile(file))
  }, [])

  /** #363 review (point 1): publish the bounded Agent-readable copy of one
   * Human Room file. This resolves only once the Room has accepted it, which
   * is what the composer's release edge waits for — never the whole 20 MB
   * DataChannel transfer. */
  const publishAgentReadableCopy = useCallback(
    async (session: SfuSession, file: File): Promise<void> => {
      let uploadType = file.type
      let uploadBody: ArrayBuffer | Blob = file
      if (isAgentImage(file)) {
        const visionCopy = await createAgentVisionCopy(file)
        uploadType = visionCopy.type || file.type
        uploadBody = await visionCopy.arrayBuffer()
      } else {
        uploadType = agentTextMime(file) ?? file.type
      }
      const response = await fetch("/api/room/attachments", {
        method: "POST",
        headers: {
          "Content-Type": uploadType,
          "X-Room-Id": roomName,
          "X-Room-Participant-Id": session.participantId,
          "X-Room-Participant-Token": session.participantToken,
          "X-File-Name": encodeURIComponent(file.name.slice(0, 256)),
        },
        body: uploadBody,
      })
      if (!response.ok)
        throw new Error("Couldn't publish the Agent-readable copy of this file")
    },
    [roomName]
  )

  const sendFileMessage = useCallback(
    async (file: File, hooks?: RoomFileSendHooks) => {
      // Allocate the transfer id before queueing so the queued wire messages
      // and the eventual local bubble share one stable identity.
      const id = crypto.randomUUID()
      const mime = file.type || "application/octet-stream"
      const send = async () => {
        if (file.size > MAX_FILE_SIZE)
          throw new Error("File exceeds the 20 MB limit")
        const channel = localFileChannelRef.current
        if (!channel) throw new Error("SFU file data channel is unavailable")
        await waitForDataChannelOpen(channel)
        // Capture the latest Room sequence observed by this browser directly
        // before file-start. A queued file must not claim a causal position
        // before the preceding transfer has actually started.
        const afterSequence = latestObservedRoomSequence()
        channel.send(
          JSON.stringify({
            type: "file-start",
            id,
            name: file.name,
            mime,
            size: file.size,
            afterSequence,
          })
        )
        // #363 review (point 1): decide the bounded Agent-readable copy up
        // front and publish it concurrently with the Human transfer, so the
        // composer's release edge never waits for the whole 20 MB transfer. A
        // file with no applicable bounded copy keeps today's plain initiation
        // edge, and a failed applicable copy is reported truthfully instead of
        // silently releasing the text.
        const copyApplies = agentReadableCopyApplies(file)
        const copySession = sessionRef.current
        if (copyApplies && copySession) {
          void publishAgentReadableCopy(copySession, file).then(
            () => hooks?.onReadiness?.(),
            (error: unknown) => hooks?.onReadiness?.(error)
          )
        } else {
          hooks?.onReadiness?.()
        }
        for (let offset = 0; offset < file.size; offset += FILE_CHUNK_SIZE) {
          await waitForSendCapacity(channel)
          const chunk = await file
            .slice(offset, offset + FILE_CHUNK_SIZE)
            .arrayBuffer()
          channel.send(chunk)
        }
        await waitForSendCapacity(channel)
        channel.send(JSON.stringify({ type: "file-end", id }))
        const fileLink = URL.createObjectURL(file)
        objectUrlsRef.current.add(fileLink)
        appendEphemeralMessage({
          peerId: LOCAL_PEER_ID,
          name: nickName,
          type: mime.startsWith("image/") ? "image" : "file",
          messageId: id,
          afterSequence,
          fileLink,
          fileName: file.name,
          fileSize: file.size,
        })
        // Existing best-effort behaviour is preserved for the one case the
        // release edge cannot cover: an Agent that only becomes connected while
        // this transfer is already in flight still gets its bounded copy.
        const lateSession = sessionRef.current
        if (!copyApplies && lateSession && agentReadableCopyApplies(file))
          void publishAgentReadableCopy(lateSession, file).catch(
            () => undefined
          )
      }
      const next = fileSendQueueRef.current.then(send, send)
      fileSendQueueRef.current = next.then(
        () => undefined,
        () => undefined
      )
      return next
    },
    [
      agentReadableCopyApplies,
      appendEphemeralMessage,
      latestObservedRoomSequence,
      nickName,
      publishAgentReadableCopy,
      waitForDataChannelOpen,
      waitForSendCapacity,
    ]
  )

  // #363 A2: Human attachment inside an ACTIVE Task. This deliberately reuses
  // the existing bounded, task-correlated Room attachment API (same 768 KB
  // Agent-readable bound, same ephemeral Room store) instead of the 20 MB
  // Human DataChannel transfer, and it always carries the exact active
  // taskRequestId so the Room can fail closed on a stale or unknown Task.
  //
  // #363 second review: `wakeAgent` is the composer's explicit submission
  // intent. It is persisted with the attachment so the Agent event can be
  // rebuilt identically after a reconnect/replay: an attachment-only Task
  // submission wakes the participating Task Agent(s), while an attachment +
  // text submission keeps the attachment as Task context and leaves the
  // following Task text as the single addressed wake boundary. The Room never
  // derives this from the Task correlation alone.
  const sendTaskAttachment = useCallback(
    async (
      file: File,
      taskRequestId: string,
      wakeAgent: boolean
    ): Promise<void> => {
      const requestId = taskRequestId.trim()
      if (!requestId) throw new Error("This task is no longer active")
      const session = sessionRef.current
      if (!session) throw new Error("Not connected to the room")
      if (file.size === 0) throw new Error("Empty files can't be attached")
      let uploadType = agentTextMime(file)
      let uploadBody: ArrayBuffer | Blob = file
      if (isAgentImage(file)) {
        // #363 review (point 2): the Agent-readable 768 KB bound applies to the
        // DERIVED uploaded copy, not to the source screenshot — the same
        // resize/re-encode the ordinary Room path uses. A normal multi-MB
        // screenshot therefore works here too.
        const visionCopy = await createAgentVisionCopy(file)
        if (visionCopy.size > MAX_AGENT_ATTACHMENT_BYTES)
          throw new Error("Task attachments are limited to 768 KB")
        uploadType = visionCopy.type || file.type
        uploadBody = await visionCopy.arrayBuffer()
      } else if (file.size > MAX_AGENT_ATTACHMENT_BYTES) {
        // A text-like source has no derived copy, so the raw Agent-readable
        // bound still applies to it.
        throw new Error("Task attachments are limited to 768 KB")
      }
      if (!uploadType)
        throw new Error("Only images and text files can be attached to a task")
      const response = await fetch("/api/room/attachments", {
        method: "POST",
        headers: {
          "Content-Type": uploadType,
          "X-Room-Id": roomName,
          "X-Room-Participant-Id": session.participantId,
          "X-Room-Participant-Token": session.participantToken,
          "X-File-Name": encodeURIComponent(file.name.slice(0, 256)),
          "X-Task-Request-Id": requestId,
          [TASK_ATTACHMENT_WAKE_HEADER]: encodeTaskAttachmentWake(wakeAgent),
        },
        body: uploadBody,
      })
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as {
          error?: unknown
        } | null
        throw new Error(taskAttachmentErrorMessage(payload?.error))
      }
    },
    [roomName]
  )

  const retryVerification = useCallback(() => {
    if (closingRef.current) return
    setError("")
    void initialConnectRef.current?.()
  }, [])

  // #111: credentials for the LOCAL participant, used to authenticate
  // on-demand workspace-snapshot reads. Never leaves the client except in
  // request headers to this room's own Worker/DO.
  const getLocalRoomAuth = useCallback(() => {
    const session = sessionRef.current
    if (!session) return null
    return {
      roomId: session.room,
      participantId: session.participantId,
      token: session.participantToken,
    }
  }, [])

  return {
    participants,
    getLocalRoomAuth,
    messages,
    attachments,
    analyticsRoomId,
    taskLiveViews,
    generatedApps,
    roomAppsEnabled,
    sendRoomAppMessage,
    subscribeRoomAppMessages,
    sendRoomAppUnicast,
    subscribeRoomAppUnicast,
    subscribeRoomAppUnicastResults,
    subscribeRoomAppAgentRequests,
    setRoomAppHostReady,
    respondRoomAppAgentRequest,
    sendGeneratedAppState,
    subscribeGeneratedAppState,
    getRoomAppStats,
    sendTextMessage,
    sendFileMessage,
    sendTaskAttachment,
    sendActionMessage,
    sendCollabRequest,
    startTaskWithBrief,
    requestTaskSessions,
    startTaskWithSession,
    sendCollabResponse,
    sendCollabResult,
    sendPermissionResponse,
    sendTaskInterrupt,
    sendTaskInterruptAndSend,
    readRoomAttachment,
    localParticipantId: sessionRef.current?.participantId,
    localMicState,
    toggleMicrophone,
    toggleScreenShare,
    retryVerification,
    retryRoomConnection,
    error,
    connectionStatus,
    resolvedRoomType,
    liveTranscript,
    liveTranscriptSegments,
    runtimeHosts,
    requestGeneratedAppCapability,
    recordRoomAppTransportDiagnostic,
    liveTranscriptMediaAvailable,
    startLiveTranscript,
    stopLiveTranscript,
    leaveRoom,
    agentVoice,
    agentVoiceMediaAvailable,
    agentActivities,
    taskExecutions,
    taskControlNotice,
    taskControlNoticeTaskRequestId,
    taskLocalError,
    setAgentVoice,
  }
}
