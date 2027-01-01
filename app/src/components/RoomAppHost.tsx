import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  decodeRoomAppClientMessage,
  isBoundedRoomAppLocalRecovery,
  isRoomAppAllowlisted,
  projectRoomAppParticipants,
  serializedRoomAppBytes,
  validateRoomAppDefinition,
  type RoomAppClientMessage,
  type RoomAppMilestone,
  type RoomAppDefinition,
  type RoomAppHostMessage,
  type RoomAppParticipantProjection,
  type RoomAppSendResult,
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
import { trackAnalyticsEvent } from "../common/utils"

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
  ) => RoomAppSendResult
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
  onEngaged?: (appId: string, mode?: string) => void
  onMilestone?: (
    appId: string,
    milestone: RoomAppMilestone,
    mode?: string
  ) => void
  compactMobileChrome?: boolean
  isFullscreen?: boolean
  onToggleFullscreen?: () => void
  onInvite?: () => Promise<boolean>
  /** Clean Room App invite URL used for client-side share and QR rendering. */
  inviteUrl?: string
  /** Called after a successful Web Share, alongside the copy analytics. */
  onInviteShared?: () => void
  onUnavailable?: (appId: string) => void
  showReadyStatus?: boolean
  /** Whether this resident slot is the visible, interactive Stage surface. */
  visible?: boolean
}

type RoomAppCapabilityRequestMessage = Extract<
  RoomAppClientMessage,
  { type: "capabilityRequest" }
>

function capabilityArgsPreview(
  args: Record<string, unknown> | undefined
): string {
  let serialized = "{}"
  try {
    serialized = JSON.stringify(args ?? {})
  } catch {
    serialized = "{}"
  }
  const singleLine = serialized.replace(/\s+/g, " ")
  return singleLine.length > 160 ? `${singleLine.slice(0, 157)}...` : singleLine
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

type QrEccLevel = "L" | "M"

interface QrVersionSpec {
  version: number
  level: QrEccLevel
  eccPerBlock: number
  blocks: number[]
}

// QR versions 1-10 cover every bounded Free4Chat invite URL. L is the fallback
// when M would need a larger version.
const QR_VERSION_SPECS: readonly QrVersionSpec[] = [
  { version: 1, level: "M", eccPerBlock: 10, blocks: [16] },
  { version: 1, level: "L", eccPerBlock: 7, blocks: [19] },
  { version: 2, level: "M", eccPerBlock: 16, blocks: [28] },
  { version: 2, level: "L", eccPerBlock: 10, blocks: [34] },
  { version: 3, level: "M", eccPerBlock: 26, blocks: [44] },
  { version: 3, level: "L", eccPerBlock: 15, blocks: [55] },
  { version: 4, level: "M", eccPerBlock: 18, blocks: [32, 32] },
  { version: 4, level: "L", eccPerBlock: 20, blocks: [80] },
  { version: 5, level: "M", eccPerBlock: 24, blocks: [43, 43] },
  { version: 5, level: "L", eccPerBlock: 26, blocks: [108] },
  { version: 6, level: "M", eccPerBlock: 16, blocks: [27, 27, 27, 27] },
  { version: 6, level: "L", eccPerBlock: 18, blocks: [68, 68] },
  { version: 7, level: "M", eccPerBlock: 18, blocks: [31, 31, 31, 31] },
  { version: 7, level: "L", eccPerBlock: 20, blocks: [78, 78] },
  { version: 8, level: "M", eccPerBlock: 22, blocks: [38, 38, 39, 39] },
  { version: 8, level: "L", eccPerBlock: 24, blocks: [97, 97] },
  { version: 9, level: "M", eccPerBlock: 22, blocks: [36, 36, 36, 37, 37] },
  { version: 9, level: "L", eccPerBlock: 30, blocks: [116, 116] },
  { version: 10, level: "M", eccPerBlock: 26, blocks: [43, 43, 43, 43, 44] },
  { version: 10, level: "L", eccPerBlock: 18, blocks: [68, 68, 69, 69] },
]

const QR_ALIGNMENT_POSITIONS: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
}

const QR_FORMAT_LEVEL_BITS: Record<QrEccLevel, number> = { L: 1, M: 0 }

function buildQrGfTables(): { exp: Uint8Array; log: Uint8Array } {
  const exp = new Uint8Array(512)
  const log = new Uint8Array(256)
  let x = 1
  for (let i = 0; i < 255; i++) {
    exp[i] = x
    log[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) exp[i] = exp[i - 255]
  return { exp, log }
}

const QR_GF = buildQrGfTables()

function qrGfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return QR_GF.exp[QR_GF.log[a] + QR_GF.log[b]]
}

const qrRsGenerators = new Map<number, number[]>()

function qrRsGenerator(degree: number): number[] {
  const cached = qrRsGenerators.get(degree)
  if (cached) return cached
  let poly = [1]
  let root = 1
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= qrGfMul(poly[j], root)
    }
    poly = next
    root = qrGfMul(root, 2)
  }
  qrRsGenerators.set(degree, poly)
  return poly
}

function qrRsRemainder(data: number[], degree: number): number[] {
  const generator = qrRsGenerator(degree)
  const remainder = new Array(degree).fill(0)
  for (const byte of data) {
    const factor = byte ^ remainder[0]
    remainder.shift()
    remainder.push(0)
    if (factor !== 0) {
      for (let i = 0; i < degree; i++) {
        remainder[i] ^= qrGfMul(generator[i + 1], factor)
      }
    }
  }
  return remainder
}

function qrFormatBits(level: QrEccLevel, mask: number): number {
  const data = (QR_FORMAT_LEVEL_BITS[level] << 3) | mask
  let remainder = data
  for (let i = 0; i < 10; i++) {
    remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537)
  }
  return ((data << 10) | remainder) ^ 0x5412
}

function qrFormatPositions(size: number): Array<{
  x: number
  y: number
  bit: number
}> {
  const positions: Array<{ x: number; y: number; bit: number }> = []
  for (let i = 0; i <= 5; i++) positions.push({ x: 8, y: i, bit: i })
  positions.push({ x: 8, y: 7, bit: 6 })
  positions.push({ x: 8, y: 8, bit: 7 })
  positions.push({ x: 7, y: 8, bit: 8 })
  for (let i = 9; i < 15; i++) positions.push({ x: 14 - i, y: 8, bit: i })
  for (let i = 0; i < 8; i++) positions.push({ x: size - 1 - i, y: 8, bit: i })
  for (let i = 8; i < 15; i++)
    positions.push({ x: 8, y: size - 15 + i, bit: i })
  return positions
}

function qrMaskInverts(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0
    case 1:
      return y % 2 === 0
    case 2:
      return x % 3 === 0
    case 3:
      return (x + y) % 3 === 0
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0
    case 7:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
    default:
      return false
  }
}

function qrPenalty(modules: boolean[][]): number {
  const size = modules.length
  let penalty = 0
  const patternA = [
    true,
    false,
    true,
    true,
    true,
    false,
    true,
    false,
    false,
    false,
    false,
  ]
  const patternB = [
    false,
    false,
    false,
    false,
    true,
    false,
    true,
    true,
    true,
    false,
    true,
  ]
  const checkLine = (get: (index: number) => boolean) => {
    let runColor = get(0)
    let runLength = 1
    for (let i = 1; i < size; i++) {
      const current = get(i)
      if (current === runColor) {
        runLength += 1
        if (runLength === 5) penalty += 3
        else if (runLength > 5) penalty += 1
      } else {
        runColor = current
        runLength = 1
      }
    }
    for (let i = 0; i <= size - 11; i++) {
      let matchA = true
      let matchB = true
      for (let j = 0; j < 11; j++) {
        const current = get(i + j)
        if (current !== patternA[j]) matchA = false
        if (current !== patternB[j]) matchB = false
        if (!matchA && !matchB) break
      }
      if (matchA) penalty += 40
      if (matchB) penalty += 40
    }
  }
  for (let y = 0; y < size; y++) checkLine((x) => modules[y][x])
  for (let x = 0; x < size; x++) checkLine((y) => modules[y][x])
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const color = modules[y][x]
      if (
        modules[y][x + 1] === color &&
        modules[y + 1][x] === color &&
        modules[y + 1][x + 1] === color
      )
        penalty += 3
    }
  }
  let dark = 0
  for (const row of modules) for (const cell of row) if (cell) dark += 1
  const percent = (dark * 100) / (size * size)
  penalty += Math.floor(Math.abs(percent - 50) / 5) * 10
  return penalty
}

/** Pure client-side QR matrix generator (byte mode, ECC M with L fallback). */
function qrMatrix(value: string): boolean[][] | null {
  const bytes = Array.from(new TextEncoder().encode(value))
  let spec: QrVersionSpec | null = null
  for (let version = 1; version <= 10 && !spec; version++) {
    for (const level of ["M", "L"] as const) {
      const candidate = QR_VERSION_SPECS.find(
        (entry) => entry.version === version && entry.level === level
      )
      if (!candidate) continue
      const dataCodewords = candidate.blocks.reduce(
        (sum, count) => sum + count,
        0
      )
      const overheadBits = 4 + (version <= 9 ? 8 : 16)
      if (overheadBits + bytes.length * 8 <= dataCodewords * 8) {
        spec = candidate
        break
      }
    }
  }
  if (!spec) return null

  const version = spec.version
  const size = 17 + version * 4
  const modules: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false)
  )
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false)
  )
  const setFunctionModule = (x: number, y: number, dark: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    modules[y][x] = dark
    isFunction[y][x] = true
  }

  for (let i = 0; i < size; i++) {
    setFunctionModule(6, i, i % 2 === 0)
    setFunctionModule(i, 6, i % 2 === 0)
  }
  const drawFinder = (centerX: number, centerY: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const distance = Math.max(Math.abs(dx), Math.abs(dy))
        setFunctionModule(
          centerX + dx,
          centerY + dy,
          distance !== 2 && distance !== 4
        )
      }
    }
  }
  drawFinder(3, 3)
  drawFinder(size - 4, 3)
  drawFinder(3, size - 4)

  const alignmentPositions = QR_ALIGNMENT_POSITIONS[version] ?? []
  for (let i = 0; i < alignmentPositions.length; i++) {
    for (let j = 0; j < alignmentPositions.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === alignmentPositions.length - 1) ||
        (i === alignmentPositions.length - 1 && j === 0)
      )
        continue
      const centerX = alignmentPositions[i]
      const centerY = alignmentPositions[j]
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunctionModule(
            centerX + dx,
            centerY + dy,
            Math.max(Math.abs(dx), Math.abs(dy)) !== 1
          )
        }
      }
    }
  }

  const formatPositions = qrFormatPositions(size)
  for (const position of formatPositions) {
    isFunction[position.y][position.x] = true
    modules[position.y][position.x] = false
  }
  isFunction[size - 8][8] = true
  modules[size - 8][8] = true

  if (version >= 7) {
    let remainder = version
    for (let i = 0; i < 12; i++) {
      remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25)
    }
    const bits = (version << 12) | remainder
    for (let i = 0; i < 18; i++) {
      const bit = ((bits >>> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunctionModule(a, b, bit)
      setFunctionModule(b, a, bit)
    }
  }

  const dataCodewords = spec.blocks.reduce((sum, count) => sum + count, 0)
  const bits: number[] = []
  const pushBits = (valueToPush: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((valueToPush >>> i) & 1)
  }
  pushBits(0b0100, 4)
  pushBits(bytes.length, version <= 9 ? 8 : 16)
  for (const byte of bytes) pushBits(byte, 8)
  const dataCapacityBits = dataCodewords * 8
  for (let i = 0; i < Math.min(4, dataCapacityBits - bits.length); i++)
    bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)
  const codewords: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j]
    codewords.push(byte)
  }
  const padBytes = [0xec, 0x11]
  for (let i = 0; codewords.length < dataCodewords; i++) {
    codewords.push(padBytes[i % 2])
  }

  const dataBlocks: number[][] = []
  let offset = 0
  for (const count of spec.blocks) {
    dataBlocks.push(codewords.slice(offset, offset + count))
    offset += count
  }
  const eccBlocks = dataBlocks.map((block) =>
    qrRsRemainder(block, spec!.eccPerBlock)
  )
  const interleaved: number[] = []
  const maxBlockLength = Math.max(...spec.blocks)
  for (let i = 0; i < maxBlockLength; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) interleaved.push(block[i])
    }
  }
  for (let i = 0; i < spec.eccPerBlock; i++) {
    for (const block of eccBlocks) interleaved.push(block[i])
  }

  const dataBits: number[] = []
  for (const byte of interleaved) {
    for (let i = 7; i >= 0; i--) dataBits.push((byte >>> i) & 1)
  }
  let bitIndex = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vert : vert
        if (!isFunction[y][x]) {
          modules[y][x] = bitIndex < dataBits.length && dataBits[bitIndex] === 1
          bitIndex += 1
        }
      }
    }
  }

  const applyMask = (mask: number, target: boolean[][]) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (!isFunction[y][x] && qrMaskInverts(mask, x, y)) {
          target[y][x] = !target[y][x]
        }
      }
    }
  }
  const drawFormat = (mask: number, target: boolean[][]) => {
    const bits = qrFormatBits(spec!.level, mask)
    for (const position of formatPositions) {
      target[position.y][position.x] = ((bits >>> position.bit) & 1) !== 0
    }
    target[size - 8][8] = true
  }

  let best: boolean[][] | null = null
  let bestPenalty = Number.POSITIVE_INFINITY
  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row) => row.slice())
    applyMask(mask, candidate)
    drawFormat(mask, candidate)
    const penalty = qrPenalty(candidate)
    if (penalty < bestPenalty) {
      bestPenalty = penalty
      best = candidate
    }
  }
  return best
}

export function InviteQrCode({ value }: { value: string }) {
  const matrix = useMemo(() => qrMatrix(value), [value])
  if (!matrix) {
    return (
      <p className="max-w-[200px] text-[10px] text-gray-800">
        Invite link is too long for a QR code.
      </p>
    )
  }
  const quietZone = 4
  const total = matrix.length + quietZone * 2
  let path = ""
  for (let y = 0; y < matrix.length; y++) {
    for (let x = 0; x < matrix[y].length; x++) {
      if (matrix[y][x]) {
        path += `M${x + quietZone},${y + quietZone}h1v1h-1z`
      }
    }
  }
  return (
    <svg
      role="img"
      aria-label="QR code for invite link"
      data-testid="room-app-invite-qr-svg"
      viewBox={`0 0 ${total} ${total}`}
      width={180}
      height={180}
      shapeRendering="crispEdges"
      className="block h-[180px] w-[180px]"
    >
      <rect width={total} height={total} fill="#ffffff" />
      <path d={path} fill="#000000" />
    </svg>
  )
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
  onMilestone,
  compactMobileChrome = false,
  isFullscreen = false,
  onToggleFullscreen,
  onInvite,
  inviteUrl,
  onInviteShared,
  onUnavailable,
  showReadyStatus = true,
  visible = true,
}: RoomAppHostProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const portRef = useRef<MessagePort | null>(null)
  const tokenRef = useRef(handshakeToken())
  const readyRef = useRef(false)
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const pendingCapabilityRef = useRef<RoomAppCapabilityRequestMessage | null>(
    null
  )
  const observeApprovalsRef = useRef(new Set<string>())
  const [pendingCapability, setPendingCapability] =
    useState<RoomAppCapabilityRequestMessage | null>(null)
  const selfRef = useRef(self)
  selfRef.current = self
  const previousSelfRef = useRef(self)
  const sharedStateRevisionRef = useRef<number | null>(null)
  const readyNotifiedRef = useRef(false)
  const engagedNotifiedRef = useRef(false)
  const milestonesRef = useRef(new Set<string>())
  const handshakeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined
  )
  const unavailableNotifiedRef = useRef(false)
  const previousParticipantsRef = useRef<RoomAppParticipantProjection[]>([])
  const sendRef = useRef(send)
  sendRef.current = send
  const sendUnicastRef = useRef(sendUnicast)
  sendUnicastRef.current = sendUnicast
  const generatedBundleRevision =
    app.source === "generated" ? generatedAppBundleRevision : undefined
  const generatedRouteRef = useRef({
    source: app.source,
    bundleRevision: generatedBundleRevision,
    taskRequestId: generatedAppTaskRequestId,
    agentParticipantId: generatedAppAgentParticipantId,
    requestGeneratedCapability,
  })
  generatedRouteRef.current = {
    source: app.source,
    bundleRevision: generatedBundleRevision,
    taskRequestId: generatedAppTaskRequestId,
    agentParticipantId: generatedAppAgentParticipantId,
    requestGeneratedCapability,
  }
  const pendingUnicastRequestsRef = useRef(new Map<string, number>())
  const pendingAgentRequestsRef = useRef(new Map<string, number>())
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  const [copiedSource, setCopiedSource] = useState<"header" | "solo" | null>(
    null
  )
  const [sharedSource, setSharedSource] = useState<"header" | "solo" | null>(
    null
  )
  const [qrOpen, setQrOpen] = useState(false)
  const [isDesktopViewport, setIsDesktopViewport] = useState(() =>
    typeof window === "undefined" ? true : window.innerWidth >= 768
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

  useEffect(() => {
    const updateViewport = () => setIsDesktopViewport(window.innerWidth >= 768)
    updateViewport()
    window.addEventListener("resize", updateViewport)
    return () => window.removeEventListener("resize", updateViewport)
  }, [])

  const resetInviteFeedbackTimer = () => {
    if (inviteCopiedTimerRef.current) clearTimeout(inviteCopiedTimerRef.current)
    inviteCopiedTimerRef.current = setTimeout(() => {
      inviteCopiedTimerRef.current = null
      setCopiedSource(null)
      setSharedSource(null)
    }, 2000)
  }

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
    setSharedSource(null)
    resetInviteFeedbackTimer()
  }

  const inviteLink =
    inviteUrl ?? (typeof window !== "undefined" ? window.location.href : "")
  const shareSupported =
    typeof navigator !== "undefined" && typeof navigator.share === "function"
  const showShareInvite = !isDesktopViewport || shareSupported

  const handleShareInvite = async (source: "header" | "solo" = "solo") => {
    if (!inviteLink) {
      await handleInvite(source)
      return
    }
    const share = typeof navigator !== "undefined" ? navigator.share : undefined
    if (typeof share !== "function") {
      await handleInvite(source)
      return
    }
    try {
      await share.call(navigator, {
        title: app.label,
        text: `Join me in ${app.label} on Free4Chat`,
        url: inviteLink,
      })
      onInviteShared?.()
      setCopiedSource(null)
      setSharedSource(source)
      resetInviteFeedbackTimer()
    } catch (err) {
      // Dismissing the OS share sheet is not a copy trigger. Other share
      // failures fall back to the existing clipboard copy path.
      if (err instanceof Error && err.name === "AbortError") return
      await handleInvite(source)
    }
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

  const postCapabilityRejection = useCallback(
    (
      requestId: string,
      error: NonNullable<RuntimeCapabilityResult["error"]> = "unauthorized"
    ) => {
      post({
        type: "capability_result",
        appInstanceId,
        requestId,
        result: {
          type: "runtime-capability-result",
          requestId,
          ok: false,
          error,
        },
      })
    },
    [appInstanceId, post]
  )

  const denyPendingCapability = useCallback(() => {
    const pending = pendingCapabilityRef.current
    if (!pending) return
    pendingCapabilityRef.current = null
    setPendingCapability(null)
    postCapabilityRejection(pending.requestId, "unauthorized")
  }, [postCapabilityRejection])

  const dispatchGeneratedCapability = useCallback(
    (message: RoomAppCapabilityRequestMessage) => {
      const route = generatedRouteRef.current
      if (
        !route.requestGeneratedCapability ||
        !route.taskRequestId ||
        !route.agentParticipantId
      ) {
        postCapabilityRejection(message.requestId, "unavailable")
        return
      }
      void route
        .requestGeneratedCapability({
          ...message,
          taskRequestId: route.taskRequestId,
          agentParticipantId: route.agentParticipantId,
        })
        .then(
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
              postCapabilityRejection(message.requestId, "unavailable")
          }
        )
    },
    [appInstanceId, post, postCapabilityRejection]
  )

  const handleCapabilityAllow = useCallback(() => {
    const pending = pendingCapabilityRef.current
    if (!pending) return
    pendingCapabilityRef.current = null
    setPendingCapability(null)
    if (!visibleRef.current) {
      postCapabilityRejection(pending.requestId, "unauthorized")
      return
    }
    const route = generatedRouteRef.current
    if (
      route.source !== "generated" ||
      pending.appInstanceId !== appInstanceId ||
      pending.bundleRevision !== route.bundleRevision ||
      !route.taskRequestId ||
      !route.agentParticipantId ||
      !route.requestGeneratedCapability
    ) {
      postCapabilityRejection(pending.requestId, "unavailable")
      return
    }
    if (pending.operation === "observe") {
      observeApprovalsRef.current.add(
        `${appInstanceId}:${route.bundleRevision}:${pending.capabilityId}`
      )
    }
    dispatchGeneratedCapability(pending)
  }, [appInstanceId, dispatchGeneratedCapability, postCapabilityRejection])

  const handleCapabilityDeny = useCallback(() => {
    const pending = pendingCapabilityRef.current
    if (!pending) return
    pendingCapabilityRef.current = null
    setPendingCapability(null)
    postCapabilityRejection(pending.requestId, "unauthorized")
  }, [postCapabilityRejection])

  useEffect(() => {
    if (!visible) denyPendingCapability()
  }, [denyPendingCapability, visible])

  useEffect(() => {
    const observeApprovals = observeApprovalsRef.current
    observeApprovals.clear()
    return () => {
      denyPendingCapability()
      observeApprovals.clear()
    }
  }, [appInstanceId, denyPendingCapability, generatedBundleRevision])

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
    denyPendingCapability()
    observeApprovalsRef.current.clear()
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
    clearTimeout(handshakeTimer.current)
    handshakeTimer.current = setTimeout(() => {
      if (portRef.current === port && !readyRef.current)
        trackAnalyticsEvent("RoomClientError", {
          code: "app_handshake_timeout",
          ...(app.source === "generated"
            ? { appSource: "generated" }
            : { app: app.id }),
        })
    }, 15_000)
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
        if (readyRef.current) return
        if (message.handshakeToken !== tokenRef.current) {
          setFailed(true)
          return
        }
        clearTimeout(handshakeTimer.current)
        readyRef.current = true
        setReady(true)
        if (app.source !== "generated") setAgentHostReady(appInstanceId, true)
        if (!readyNotifiedRef.current) {
          readyNotifiedRef.current = true
          onReady?.(app.id)
        }
        const projected = projectRoomAppParticipants(participants)
        const currentSelf = selfRef.current
        previousSelfRef.current = currentSelf
        previousParticipantsRef.current = projected
        sharedStateRevisionRef.current = sharedState?.revision ?? null
        post({
          type: "ready",
          protocolVersion: 1,
          appInstanceId,
          self: currentSelf,
          participants: projected,
          ...(app.source === "generated"
            ? {}
            : { localRecovery: readLocalRecovery(appInstanceId) }),
          ...(sharedState ? { shared: sharedState } : {}),
        })
        return
      }
      if (!readyRef.current) return
      if (generatedRouteRef.current.source === "generated") {
        if (
          message.type !== "capabilityRequest" &&
          message.type !== "sendGeneratedState"
        ) {
          post({
            type: "error",
            appInstanceId,
            error: "unsupported_message",
          })
          return
        }
      } else if (
        message.type === "capabilityRequest" ||
        message.type === "sendGeneratedState"
      ) {
        post({
          type: "error",
          appInstanceId,
          error: "unsupported_message",
        })
        return
      }
      if (message.type === "setLocalRecovery") {
        if (app.source !== "generated")
          writeLocalRecovery(appInstanceId, message.snapshot)
        return
      }
      if (message.type === "agentResponse") {
        if (!pendingAgentRequestsRef.current.has(message.requestId)) return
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
        if (!visibleRef.current) {
          postCapabilityRejection(message.requestId, "unauthorized")
          return
        }
        const route = generatedRouteRef.current
        if (
          route.source !== "generated" ||
          message.bundleRevision !== route.bundleRevision ||
          !route.taskRequestId ||
          !route.agentParticipantId ||
          !route.requestGeneratedCapability
        ) {
          const reason = !route.agentParticipantId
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
          postCapabilityRejection(message.requestId, "unavailable")
          return
        }
        if (pendingCapabilityRef.current) {
          postCapabilityRejection(message.requestId, "unauthorized")
          return
        }
        if (
          message.operation === "observe" &&
          observeApprovalsRef.current.has(
            `${appInstanceId}:${route.bundleRevision}:${message.capabilityId}`
          )
        ) {
          dispatchGeneratedCapability(message)
          return
        }
        pendingCapabilityRef.current = message
        setPendingCapability(message)
        return
      }
      if (message.type === "milestone") {
        const { milestone, mode } = message
        if (milestone === "engaged") {
          if (engagedNotifiedRef.current) return
          engagedNotifiedRef.current = true
          if (mode) onEngaged?.(app.id, mode)
          else onEngaged?.(app.id)
          return
        }
        // Reserve one of five slots for the one-shot engagement, even when
        // round events arrive first. Generated bundles cannot supply metadata.
        if (app.source === "generated") return
        const key = milestone + ":" + (mode ?? "")
        const seen = milestonesRef.current
        if (seen.size >= 4 || seen.has(key)) return
        seen.add(key)
        onMilestone?.(app.id, milestone, mode)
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
      const result = sendRef.current(lane, appInstanceId, message.payload)
      if (result !== "sent")
        post({ type: "error", appInstanceId, error: result })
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
    denyPendingCapability,
    dispatchGeneratedCapability,
    generatedBundleRevision,
    onEngaged,
    onMilestone,
    onReady,
    participants,
    post,
    postCapabilityRejection,
    recordTransportDiagnostic,
    respondAgentRequest,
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
    clearTimeout(handshakeTimer.current)
    denyPendingCapability()
    observeApprovalsRef.current.clear()
    readyRef.current = false
    setReady(false)
    if (app.source !== "generated") setAgentHostReady(appInstanceId, false)
    portRef.current?.close()
    portRef.current = null
    pendingUnicastRequestsRef.current.clear()
    pendingAgentRequestsRef.current.clear()
  }, [app.source, appInstanceId, denyPendingCapability, setAgentHostReady])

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
    if (app.source === "generated") return
    return subscribe((message) => {
      if (!readyRef.current || message.appInstanceId !== appInstanceId) return
      // Host-owned presence beacons share the Room App transport but are not
      // part of any curated App's protocol; never hand them to the iframe.
      if (message.payload.__free4chatHostPresence !== undefined) return
      post({
        type: message.lane,
        appInstanceId,
        sourceParticipantId: message.sourceParticipantId,
        payload: message.payload,
      })
    })
  }, [app.source, appInstanceId, post, subscribe])

  useEffect(() => {
    if (app.source === "generated") return
    return subscribeUnicast((message) => {
      if (!readyRef.current || message.appInstanceId !== appInstanceId) return
      post({
        type: "unicast",
        appInstanceId,
        sourceParticipantId: message.sourceParticipantId,
        payload: message.payload,
      })
    })
  }, [app.source, appInstanceId, post, subscribeUnicast])

  useEffect(() => {
    if (app.source === "generated") return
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
  }, [app.source, appInstanceId, post, subscribeUnicastResults])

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
    const previousSelf = previousSelfRef.current
    if (
      previousSelf.participantId !== self.participantId ||
      previousSelf.name !== self.name ||
      previousSelf.kind !== self.kind
    ) {
      previousSelfRef.current = self
      previousParticipantsRef.current = next
      sharedStateRevisionRef.current = sharedState?.revision ?? null
      post({
        type: "ready",
        protocolVersion: 1,
        appInstanceId,
        self,
        participants: next,
        ...(app.source === "generated"
          ? {}
          : { localRecovery: readLocalRecovery(appInstanceId) }),
        ...(sharedState ? { shared: sharedState } : {}),
      })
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
  }, [app.source, appInstanceId, participants, post, self, sharedState])

  if (!appUsable)
    return <div role="alert">This Room App is not allowlisted.</div>

  const humanParticipantCount = projectRoomAppParticipants(participants).filter(
    (participant) => participant.kind === "human"
  ).length
  const showSoloInvite =
    Boolean(onInvite) && !failed && humanParticipantCount === 1
  const pendingCapabilityArgsPreview = pendingCapability
    ? capabilityArgsPreview(pendingCapability.args)
    : ""

  return (
    <section
      aria-label={app.label}
      className={`flex min-h-0 w-full min-w-0 max-w-full flex-1 flex-col overflow-hidden bg-gray-950 ${
        isFullscreen ? "room-app-host--fullscreen" : ""
      }`}
      data-layout={isFullscreen ? "fullscreen" : "stage"}
      data-testid="room-app-host"
    >
      {compactMobileChrome && !isFullscreen ? (
        (failed || !ready) && (
          <span aria-live="polite" className="px-2 text-xs text-gray-300">
            {failed ? "unavailable" : "connecting…"}
          </span>
        )
      ) : (
        <div className="flex flex-none items-center justify-between gap-2 border-b border-gray-800 px-3 py-2 text-xs text-gray-300">
          <span className="min-w-0 truncate">{app.label}</span>
          <div className="relative flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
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
            {onInvite && !showSoloInvite && (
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
            {onInvite && !showSoloInvite && showShareInvite && (
              <button
                type="button"
                onClick={() => void handleShareInvite("header")}
                aria-label="Share Invite"
                title="Share an invite link for this activity"
                className="rounded px-2 py-1 text-gray-400 hover:bg-gray-800 hover:text-white"
              >
                <span aria-live="polite">
                  {sharedSource === "header" ? "Shared!" : "Share"}
                </span>
              </button>
            )}
            {onInvite && !showSoloInvite && isDesktopViewport && (
              <>
                <button
                  type="button"
                  onClick={() => setQrOpen((open) => !open)}
                  aria-expanded={qrOpen}
                  aria-label="QR"
                  title="Show invite QR code"
                  className="rounded px-2 py-1 text-gray-400 hover:bg-gray-800 hover:text-white"
                >
                  QR
                </button>
                {qrOpen && (
                  <div
                    data-testid="room-app-invite-qr"
                    role="dialog"
                    aria-label="Invite QR code"
                    className="absolute right-0 top-full z-50 mt-1 rounded-lg border border-gray-700 bg-white p-2 shadow-xl"
                  >
                    <InviteQrCode value={inviteLink} />
                    <p className="mt-1 max-w-[180px] break-all text-center text-[10px] text-gray-800">
                      {inviteLink}
                    </p>
                  </div>
                )}
              </>
            )}
            <button
              type="button"
              onClick={onToggleFullscreen}
              aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
              aria-pressed={isFullscreen}
              title={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
              className="rounded px-2 py-1 text-gray-400 hover:bg-gray-800 hover:text-white"
            >
              {isFullscreen ? (
                <>
                  <span className="min-[520px]:hidden">Exit</span>
                  <span className="hidden min-[520px]:inline">
                    Exit fullscreen
                  </span>
                </>
              ) : (
                "Fullscreen"
              )}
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
      )}
      {!compactMobileChrome && showSoloInvite && (
        <div
          data-testid="room-app-solo-invite"
          className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-gray-800 bg-gray-900/80 px-3 py-1.5 text-xs text-gray-300"
        >
          <span className="min-w-0 flex-1 basis-28 break-words text-gray-300">
            Only you are in this Room — share the link to invite others
          </span>
          <div className="relative flex shrink-0 flex-wrap items-center gap-1.5">
            {showShareInvite && (
              <button
                type="button"
                onClick={() => void handleShareInvite("solo")}
                aria-label="Share Invite"
                className="whitespace-nowrap rounded border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 font-medium text-emerald-200 hover:bg-emerald-500/25"
              >
                <span aria-live="polite">
                  {sharedSource === "solo" ? "Shared!" : "Share Invite"}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleInvite("solo")}
              aria-label="Copy Link"
              className={`whitespace-nowrap rounded border px-2.5 py-1 font-medium ${
                showShareInvite
                  ? "border-gray-600 bg-gray-800/80 text-gray-200 hover:bg-gray-700"
                  : "border-emerald-500/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25"
              }`}
            >
              <span aria-live="polite">
                {copiedSource === "solo" ? "Copied!" : "Copy Link"}
              </span>
            </button>
            {isDesktopViewport && (
              <button
                type="button"
                onClick={() => setQrOpen((open) => !open)}
                aria-expanded={qrOpen}
                title="Show invite QR code"
                className="whitespace-nowrap rounded border border-gray-600 bg-gray-800/80 px-2.5 py-1 font-medium text-gray-200 hover:bg-gray-700"
              >
                QR
              </button>
            )}
            {isDesktopViewport && qrOpen && (
              <div
                data-testid="room-app-invite-qr"
                role="dialog"
                aria-label="Invite QR code"
                className="absolute right-0 top-full z-50 mt-1 rounded-lg border border-gray-700 bg-white p-2 shadow-xl"
              >
                <InviteQrCode value={inviteLink} />
                <p className="mt-1 max-w-[180px] break-all text-center text-[10px] text-gray-800">
                  {inviteLink}
                </p>
              </div>
            )}
          </div>
        </div>
      )}
      {pendingCapability && (
        <div
          role="region"
          aria-label="Confirm Room App capability request"
          data-testid="room-app-capability-confirm"
          className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-100"
        >
          <span
            className="min-w-0 flex-1 truncate"
            title={
              pendingCapability.operation === "observe"
                ? `Room App requests status read for ${pendingCapability.capabilityId}`
                : `Room App requests ${pendingCapability.capabilityId}.${pendingCapability.action} ${pendingCapabilityArgsPreview}`
            }
          >
            {pendingCapability.operation === "observe"
              ? `Room App requests status read for ${pendingCapability.capabilityId}`
              : `Room App requests ${pendingCapability.capabilityId}.${pendingCapability.action} ${pendingCapabilityArgsPreview}`}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="room-app-capability-allow"
              onClick={handleCapabilityAllow}
              className="whitespace-nowrap rounded border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 font-medium text-emerald-200 hover:bg-emerald-500/25"
            >
              {pendingCapability.operation === "observe"
                ? "Allow status read"
                : "Allow"}
            </button>
            <button
              type="button"
              data-testid="room-app-capability-deny"
              onClick={handleCapabilityDeny}
              className="whitespace-nowrap rounded border border-gray-600 bg-gray-800/80 px-2.5 py-1 font-medium text-gray-200 hover:bg-gray-700"
            >
              Deny
            </button>
          </div>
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
          className="block min-h-0 w-full min-w-0 max-w-full flex-1 border-0"
          data-testid="room-app-iframe"
        />
      )}
    </section>
  )
}
