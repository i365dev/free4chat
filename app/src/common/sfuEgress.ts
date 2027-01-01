export const SFU_EGRESS_SAMPLE_INTERVAL_MS = 5 * 60 * 1000
export const SFU_EGRESS_MIN_INTERVAL_BYTES = 16 * 1024

export type SfuEgressSampleReason =
  | "interval"
  | "leave"
  | "pagehide"
  | "disconnect"

export interface SfuEgressBytes {
  audioBytes: number
  videoBytes: number
  dataChannelBytes: number
}

export type SfuEgressStatCategory = "audio" | "video" | "dataChannel"

export interface SfuEgressStat {
  category: SfuEgressStatCategory
  bytesReceived: number
}

export type SfuEgressStats = ReadonlyMap<string, SfuEgressStat>

export interface SfuEgressSample extends SfuEgressBytes {
  app?: string
  totalBytes: number
  intervalMs: number
  sampleReason: SfuEgressSampleReason
}

const EMPTY_BYTES: SfuEgressBytes = {
  audioBytes: 0,
  videoBytes: 0,
  dataChannelBytes: 0,
}

function nonNegativeInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    return 0
  return Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER)
}

function addBytes(current: number, value: unknown): number {
  const next = current + nonNegativeInteger(value)
  return Math.min(next, Number.MAX_SAFE_INTEGER)
}

function eachStat(
  report: unknown,
  callback: (stat: Record<string, unknown>) => void
) {
  if (!report || typeof report !== "object") return

  const record = report as Record<string, unknown>
  if (typeof record.type === "string") {
    callback(record)
    return
  }

  const candidate = report as {
    forEach?: (callback: (value: unknown) => void) => void
    values?: () => Iterable<unknown>
  }
  if (typeof candidate.forEach === "function") {
    candidate.forEach((value) => {
      if (value && typeof value === "object")
        callback(value as Record<string, unknown>)
    })
    return
  }
  if (typeof candidate.values === "function") {
    for (const value of candidate.values()) {
      if (value && typeof value === "object")
        callback(value as Record<string, unknown>)
    }
    return
  }
  if (Symbol.iterator in report) {
    for (const value of report as Iterable<unknown>) {
      if (value && typeof value === "object")
        callback(value as Record<string, unknown>)
    }
    return
  }
  for (const value of Object.values(report)) {
    if (value && typeof value === "object")
      callback(value as Record<string, unknown>)
  }
}

/** Collect only browser-observed receive counters, keyed by local stats.id. */
export function aggregateSfuEgressStats(report: unknown): SfuEgressStats {
  const stats = new Map<string, SfuEgressStat>()
  eachStat(report, (stat) => {
    const type = stat.type
    const rawId = stat.id
    if (
      (typeof rawId !== "string" && typeof rawId !== "number") ||
      String(rawId).length === 0
    )
      return
    const id = String(rawId)
    const received = nonNegativeInteger(stat.bytesReceived)
    let category: SfuEgressStatCategory | undefined
    if (type === "inbound-rtp") {
      const kind = stat.kind ?? stat.mediaType
      if (kind === "audio") category = "audio"
      else if (kind === "video") category = "video"
    } else if (type === "data-channel") category = "dataChannel"
    if (category) stats.set(id, { category, bytesReceived: received })
  })
  return stats
}

/**
 * Compare WebRTC stats objects independently. New objects count their
 * current counter after the first PeerConnection snapshot has established
 * the initial baseline; reset objects are re-baselined without counting.
 */
export function sfuEgressDelta(
  previous: SfuEgressStats | null,
  current: SfuEgressStats
): SfuEgressBytes | null {
  if (!previous) return null
  const bytes = { ...EMPTY_BYTES }
  for (const [id, currentStat] of current) {
    const previousStat = previous.get(id)
    if (!previousStat) {
      if (currentStat.category === "audio")
        bytes.audioBytes = addBytes(bytes.audioBytes, currentStat.bytesReceived)
      else if (currentStat.category === "video")
        bytes.videoBytes = addBytes(bytes.videoBytes, currentStat.bytesReceived)
      else
        bytes.dataChannelBytes = addBytes(
          bytes.dataChannelBytes,
          currentStat.bytesReceived
        )
      continue
    }
    if (
      previousStat.category !== currentStat.category ||
      currentStat.bytesReceived < previousStat.bytesReceived
    )
      continue
    const delta = currentStat.bytesReceived - previousStat.bytesReceived
    if (currentStat.category === "audio")
      bytes.audioBytes = addBytes(bytes.audioBytes, delta)
    else if (currentStat.category === "video")
      bytes.videoBytes = addBytes(bytes.videoBytes, delta)
    else bytes.dataChannelBytes = addBytes(bytes.dataChannelBytes, delta)
  }
  return bytes
}

function totalBytes(bytes: SfuEgressBytes): number {
  return Math.min(
    bytes.audioBytes + bytes.videoBytes + bytes.dataChannelBytes,
    Number.MAX_SAFE_INTEGER
  )
}

type StatsSource = () => PromiseLike<unknown> | unknown

export interface SfuEgressSampler {
  sample(
    source: unknown,
    getStats: StatsSource,
    reason: SfuEgressSampleReason,
    app?: string
  ): void
}

/**
 * Keep WebRTC stats accounting local to one browser session. Sampling is
 * asynchronous and best-effort; errors are deliberately swallowed so an
 * analytics problem can never affect Room or media behavior.
 */
export function createSfuEgressSampler(
  emit: (sample: SfuEgressSample, source: unknown) => void,
  now: () => number = () => Date.now()
): SfuEgressSampler {
  let source: unknown = undefined
  let previous: SfuEgressStats | null = null
  let lastObservedAt: number | null = null
  let pendingBytes: SfuEgressBytes = { ...EMPTY_BYTES }
  let pendingIntervalMs = 0
  let pending: Promise<void> | null = null

  const run = (
    nextSource: unknown,
    getStats: StatsSource,
    reason: SfuEgressSampleReason,
    app?: string
  ): Promise<void> => {
    if (source !== nextSource) {
      source = nextSource
      previous = null
      lastObservedAt = null
      pendingBytes = { ...EMPTY_BYTES }
      pendingIntervalMs = 0
    }

    let report: PromiseLike<unknown> | unknown
    try {
      // Call getStats before the caller can close the PeerConnection during a
      // best-effort leave/pagehide cleanup.
      report = getStats()
    } catch {
      return Promise.resolve()
    }

    return Promise.resolve(report)
      .then((value) => {
        const current = aggregateSfuEgressStats(value)
        const observedAt = now()
        const delta = sfuEgressDelta(previous, current)
        const stepMs =
          lastObservedAt === null ? 0 : Math.max(0, observedAt - lastObservedAt)
        previous = current
        lastObservedAt = observedAt
        if (!delta) return
        const accumulated: SfuEgressBytes = {
          audioBytes: addBytes(pendingBytes.audioBytes, delta.audioBytes),
          videoBytes: addBytes(pendingBytes.videoBytes, delta.videoBytes),
          dataChannelBytes: addBytes(
            pendingBytes.dataChannelBytes,
            delta.dataChannelBytes
          ),
        }
        const bytes = totalBytes(accumulated)
        const intervalMs = pendingIntervalMs + stepMs
        if (!bytes) {
          pendingIntervalMs = 0
          return
        }
        if (reason === "interval" && bytes < SFU_EGRESS_MIN_INTERVAL_BYTES) {
          pendingBytes = accumulated
          pendingIntervalMs = intervalMs
          return
        }
        pendingBytes = { ...EMPTY_BYTES }
        pendingIntervalMs = 0
        if (reason === "disconnect" && bytes < 1024) return
        try {
          emit(
            {
              ...accumulated,
              totalBytes: bytes,
              ...(app ? { app } : {}),
              intervalMs,
              sampleReason: reason,
            },
            nextSource
          )
        } catch {
          // Analytics must never block the product flow.
        }
      })
      .catch(() => {
        // getStats() is not uniformly available or reliable across browsers.
      })
  }

  return {
    sample(nextSource, getStats, reason, app) {
      const runNext = () => run(nextSource, getStats, reason, app)
      const next = pending ? pending.then(runNext, runNext) : runNext()
      let settled: Promise<void>
      settled = next.finally(() => {
        if (pending === settled) pending = null
      })
      pending = settled
    },
  }
}
