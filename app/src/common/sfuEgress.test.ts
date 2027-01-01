import { describe, expect, it, vi } from "vitest"

import {
  aggregateSfuEgressStats,
  createSfuEgressSampler,
  SFU_EGRESS_MIN_INTERVAL_BYTES,
  SFU_EGRESS_SAMPLE_INTERVAL_MS,
  sfuEgressDelta,
} from "./sfuEgress"

async function settle() {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

function report(
  ...stats: Array<{
    id: string
    type: string
    kind?: string
    mediaType?: string
    bytesReceived?: number
  }>
) {
  return new Map(stats.map((stat) => [stat.id, stat]))
}

describe("SFU egress stats", () => {
  it("drops only small disconnect deltas and snapshots each sample's app", async () => {
    const emit = vi.fn()
    const sampler = createSfuEgressSampler(emit)
    const pc = {}
    for (const bytesReceived of [0, 1023, 2047, 2048]) {
      sampler.sample(
        pc,
        () =>
          report({
            id: "audio",
            type: "inbound-rtp",
            kind: "audio",
            bytesReceived,
          }),
        bytesReceived === 2048 ? "pagehide" : "disconnect",
        bytesReceived === 2047 ? "bingo" : undefined
      )
    }
    await settle()
    expect(emit).toHaveBeenCalledTimes(2)
    expect(emit.mock.calls[0][0]).toMatchObject({
      totalBytes: 1024,
      app: "bingo",
    })
    expect(emit.mock.calls[1][0]).toMatchObject({
      totalBytes: 1,
      sampleReason: "pagehide",
    })
    expect(emit.mock.calls[1][0]).not.toHaveProperty("app")
  })

  it("samples at a bounded five-minute interval with a 16 KiB interval floor", () => {
    expect(SFU_EGRESS_SAMPLE_INTERVAL_MS).toBe(5 * 60 * 1000)
    expect(SFU_EGRESS_MIN_INTERVAL_BYTES).toBe(16 * 1024)
  })

  it("suppresses low-byte interval samples, emits above threshold, and flushes on leave/pagehide", async () => {
    let now = 1_000
    const emit = vi.fn()
    const sampler = createSfuEgressSampler(emit, () => now)
    const pc = {}
    const stats = vi
      .fn()
      // Initial baseline
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: 0,
        })
      )
      // Below interval floor (16 KiB - 1): silently suppressed
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: SFU_EGRESS_MIN_INTERVAL_BYTES - 1,
        })
      )
      // Crosses interval floor on next interval: emits accumulated bytes
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: SFU_EGRESS_MIN_INTERVAL_BYTES + 200,
        })
      )
      // Small delta during next interval: suppressed
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: SFU_EGRESS_MIN_INTERVAL_BYTES + 500,
        })
      )
      // Leave flushes the small pending delta with zero loss
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: SFU_EGRESS_MIN_INTERVAL_BYTES + 500,
        })
      )
      // Short pagehide delta > 0 still flushes immediately
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: SFU_EGRESS_MIN_INTERVAL_BYTES + 512,
        })
      )

    sampler.sample(pc, stats, "interval")
    await settle()
    now += 300_000
    sampler.sample(pc, stats, "interval")
    await settle()
    expect(emit).not.toHaveBeenCalled()

    now += 300_000
    sampler.sample(pc, stats, "interval", "bingo")
    await settle()
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenLastCalledWith(
      {
        audioBytes: SFU_EGRESS_MIN_INTERVAL_BYTES + 200,
        videoBytes: 0,
        dataChannelBytes: 0,
        totalBytes: SFU_EGRESS_MIN_INTERVAL_BYTES + 200,
        app: "bingo",
        intervalMs: 600_000,
        sampleReason: "interval",
      },
      pc
    )

    now += 300_000
    sampler.sample(pc, stats, "interval")
    await settle()
    expect(emit).toHaveBeenCalledTimes(1)

    now += 60_000
    sampler.sample(pc, stats, "leave")
    await settle()
    expect(emit).toHaveBeenCalledTimes(2)
    expect(emit).toHaveBeenLastCalledWith(
      {
        audioBytes: 300,
        videoBytes: 0,
        dataChannelBytes: 0,
        totalBytes: 300,
        intervalMs: 360_000,
        sampleReason: "leave",
      },
      pc
    )

    now += 1_000
    sampler.sample(pc, stats, "pagehide")
    await settle()
    expect(emit).toHaveBeenCalledTimes(3)
    expect(emit).toHaveBeenLastCalledWith(
      {
        audioBytes: 12,
        videoBytes: 0,
        dataChannelBytes: 0,
        totalBytes: 12,
        intervalMs: 1_000,
        sampleReason: "pagehide",
      },
      pc
    )
  })

  it("retains pending bytes on leave even if a stats id disappears after a suppressed interval", async () => {
    let now = 1_000
    const emit = vi.fn()
    const sampler = createSfuEgressSampler(emit, () => now)
    const pc = {}
    const stats = vi
      .fn()
      .mockResolvedValueOnce(
        report({ id: "dc", type: "data-channel", bytesReceived: 0 })
      )
      .mockResolvedValueOnce(
        report({ id: "dc", type: "data-channel", bytesReceived: 8_192 })
      )
      .mockResolvedValueOnce(report())

    sampler.sample(pc, stats, "interval")
    await settle()
    now += 300_000
    sampler.sample(pc, stats, "interval")
    await settle()
    expect(emit).not.toHaveBeenCalled()

    now += 30_000
    sampler.sample(pc, stats, "leave")
    await settle()
    expect(emit).toHaveBeenCalledExactlyOnceWith(
      {
        audioBytes: 0,
        videoBytes: 0,
        dataChannelBytes: 8_192,
        totalBytes: 8_192,
        intervalMs: 330_000,
        sampleReason: "leave",
      },
      pc
    )
  })

  it("collects inbound rows by stats.id and ignores outbound or unrelated rows", () => {
    const stats = aggregateSfuEgressStats(
      new Map([
        [
          "map-key-is-not-used",
          {
            id: "audio-1",
            type: "inbound-rtp",
            kind: "audio",
            bytesReceived: 120,
          },
        ],
        [
          "audio-2",
          {
            id: "audio-2",
            type: "inbound-rtp",
            mediaType: "audio",
            bytesReceived: 30,
          },
        ],
        [
          "outbound",
          {
            id: "outbound",
            type: "outbound-rtp",
            kind: "audio",
            bytesSent: 999,
          },
        ],
        [
          "candidate",
          { id: "candidate", type: "candidate-pair", bytesReceived: 500 },
        ],
        [
          "missing-id",
          { type: "inbound-rtp", kind: "audio", bytesReceived: 500 },
        ],
      ])
    )

    expect([...stats.entries()]).toEqual([
      ["audio-1", { category: "audio", bytesReceived: 120 }],
      ["audio-2", { category: "audio", bytesReceived: 30 }],
    ])
  })

  it("collects separate video and DataChannel receive counters when exposed", () => {
    expect(
      aggregateSfuEgressStats(
        report(
          {
            id: "audio",
            type: "inbound-rtp",
            kind: "audio",
            bytesReceived: 80,
          },
          {
            id: "video-1",
            type: "inbound-rtp",
            kind: "video",
            bytesReceived: 1_000,
          },
          {
            id: "video-2",
            type: "inbound-rtp",
            mediaType: "video",
            bytesReceived: 250,
          },
          { id: "dc-1", type: "data-channel", bytesReceived: 70 },
          { id: "dc-2", type: "data-channel", bytesReceived: 30 }
        )
      )
    ).toEqual(
      new Map([
        ["audio", { category: "audio", bytesReceived: 80 }],
        ["video-1", { category: "video", bytesReceived: 1_000 }],
        ["video-2", { category: "video", bytesReceived: 250 }],
        ["dc-1", { category: "dataChannel", bytesReceived: 70 }],
        ["dc-2", { category: "dataChannel", bytesReceived: 30 }],
      ])
    )
  })

  it("gracefully handles unavailable or malformed browser stats", () => {
    expect(
      aggregateSfuEgressStats({
        id: "single-audio",
        type: "inbound-rtp",
        kind: "audio",
        bytesReceived: 12,
      })
    ).toEqual(
      new Map([["single-audio", { category: "audio", bytesReceived: 12 }]])
    )
    expect(aggregateSfuEgressStats(undefined)).toEqual(new Map())
    expect(
      aggregateSfuEgressStats(
        report(
          {
            id: "bad-audio",
            type: "inbound-rtp",
            kind: "audio",
            bytesReceived: -1,
          },
          {
            id: "bad-video",
            type: "inbound-rtp",
            kind: "video",
            bytesReceived: NaN,
          },
          { id: "missing-bytes", type: "data-channel" }
        )
      )
    ).toEqual(
      new Map([
        ["bad-audio", { category: "audio", bytesReceived: 0 }],
        ["bad-video", { category: "video", bytesReceived: 0 }],
        ["missing-bytes", { category: "dataChannel", bytesReceived: 0 }],
      ])
    )
  })

  it("counts new stats ids after the initial baseline and re-baselines resets", () => {
    const previous = aggregateSfuEgressStats(
      report(
        { id: "audio", type: "inbound-rtp", kind: "audio", bytesReceived: 100 },
        {
          id: "video-old",
          type: "inbound-rtp",
          kind: "video",
          bytesReceived: 200,
        },
        { id: "dc", type: "data-channel", bytesReceived: 50 }
      )
    )
    const current = aggregateSfuEgressStats(
      report(
        { id: "audio", type: "inbound-rtp", kind: "audio", bytesReceived: 150 },
        {
          id: "video-new",
          type: "inbound-rtp",
          kind: "video",
          bytesReceived: 10,
        },
        { id: "dc", type: "data-channel", bytesReceived: 50 }
      )
    )

    expect(sfuEgressDelta(previous, current)).toEqual({
      audioBytes: 50,
      videoBytes: 10,
      dataChannelBytes: 0,
    })
    expect(sfuEgressDelta(null, current)).toBeNull()
  })

  it("re-baselines one reset stats id without suppressing unrelated deltas", () => {
    const previous = aggregateSfuEgressStats(
      report(
        { id: "audio", type: "inbound-rtp", kind: "audio", bytesReceived: 100 },
        {
          id: "video",
          type: "inbound-rtp",
          kind: "video",
          bytesReceived: 200,
        }
      )
    )
    const current = aggregateSfuEgressStats(
      report(
        { id: "audio", type: "inbound-rtp", kind: "audio", bytesReceived: 150 },
        {
          id: "video",
          type: "inbound-rtp",
          kind: "video",
          bytesReceived: 10,
        }
      )
    )

    expect(sfuEgressDelta(previous, current)).toEqual({
      audioBytes: 50,
      videoBytes: 0,
      dataChannelBytes: 0,
    })
  })

  it("emits valid audio when a video stats object disappears", async () => {
    let now = 1_000
    const emit = vi.fn()
    const sampler = createSfuEgressSampler(emit, () => now)
    const peerConnection = {}
    const getStats = vi
      .fn()
      .mockResolvedValueOnce(
        report(
          {
            id: "audio",
            type: "inbound-rtp",
            kind: "audio",
            bytesReceived: 100,
          },
          {
            id: "video",
            type: "inbound-rtp",
            kind: "video",
            bytesReceived: 200,
          }
        )
      )
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: 100 + SFU_EGRESS_MIN_INTERVAL_BYTES,
        })
      )

    sampler.sample(peerConnection, getStats, "interval")
    await settle()
    now += 300_000
    sampler.sample(peerConnection, getStats, "interval")
    await settle()

    expect(emit).toHaveBeenCalledWith(
      {
        audioBytes: SFU_EGRESS_MIN_INTERVAL_BYTES,
        videoBytes: 0,
        dataChannelBytes: 0,
        totalBytes: SFU_EGRESS_MIN_INTERVAL_BYTES,
        intervalMs: 300_000,
        sampleReason: "interval",
      },
      peerConnection
    )
  })

  it("counts an existing RTP stream and a newly appearing video stream", async () => {
    let now = 1_000
    const emit = vi.fn()
    const sampler = createSfuEgressSampler(emit, () => now)
    const peerConnection = {}
    const getStats = vi
      .fn()
      .mockResolvedValueOnce(
        report(
          {
            id: "audio",
            type: "inbound-rtp",
            kind: "audio",
            bytesReceived: 100,
          },
          {
            id: "video-old",
            type: "inbound-rtp",
            kind: "video",
            bytesReceived: 200,
          }
        )
      )
      .mockResolvedValueOnce(
        report(
          {
            id: "audio",
            type: "inbound-rtp",
            kind: "audio",
            bytesReceived: 100 + SFU_EGRESS_MIN_INTERVAL_BYTES,
          },
          {
            id: "video-new",
            type: "inbound-rtp",
            kind: "video",
            bytesReceived: 10,
          }
        )
      )
      .mockResolvedValueOnce(
        report(
          {
            id: "audio",
            type: "inbound-rtp",
            kind: "audio",
            bytesReceived: 100 + SFU_EGRESS_MIN_INTERVAL_BYTES * 2,
          },
          {
            id: "video-new",
            type: "inbound-rtp",
            kind: "video",
            bytesReceived: 30,
          }
        )
      )

    sampler.sample(peerConnection, getStats, "interval")
    await settle()
    now += 300_000
    sampler.sample(peerConnection, getStats, "interval")
    await settle()
    expect(emit).toHaveBeenLastCalledWith(
      {
        audioBytes: SFU_EGRESS_MIN_INTERVAL_BYTES,
        videoBytes: 10,
        dataChannelBytes: 0,
        totalBytes: SFU_EGRESS_MIN_INTERVAL_BYTES + 10,
        intervalMs: 300_000,
        sampleReason: "interval",
      },
      peerConnection
    )

    now += 300_000
    sampler.sample(peerConnection, getStats, "interval")
    await settle()
    expect(emit).toHaveBeenLastCalledWith(
      {
        audioBytes: SFU_EGRESS_MIN_INTERVAL_BYTES,
        videoBytes: 20,
        dataChannelBytes: 0,
        totalBytes: SFU_EGRESS_MIN_INTERVAL_BYTES + 20,
        intervalMs: 300_000,
        sampleReason: "interval",
      },
      peerConnection
    )
  })

  it("keeps RTP deltas when a DataChannel stats object disappears", async () => {
    let now = 1_000
    const emit = vi.fn()
    const sampler = createSfuEgressSampler(emit, () => now)
    const peerConnection = {}
    const getStats = vi
      .fn()
      .mockResolvedValueOnce(
        report(
          {
            id: "audio",
            type: "inbound-rtp",
            kind: "audio",
            bytesReceived: 100,
          },
          { id: "dc", type: "data-channel", bytesReceived: 50 }
        )
      )
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: 100 + SFU_EGRESS_MIN_INTERVAL_BYTES,
        })
      )

    sampler.sample(peerConnection, getStats, "interval")
    await settle()
    now += 300_000
    sampler.sample(peerConnection, getStats, "interval")
    await settle()

    expect(emit).toHaveBeenCalledWith(
      {
        audioBytes: SFU_EGRESS_MIN_INTERVAL_BYTES,
        videoBytes: 0,
        dataChannelBytes: 0,
        totalBytes: SFU_EGRESS_MIN_INTERVAL_BYTES,
        intervalMs: 300_000,
        sampleReason: "interval",
      },
      peerConnection
    )
  })

  it("counts a newly appearing DataChannel stats object", async () => {
    let now = 1_000
    const emit = vi.fn()
    const sampler = createSfuEgressSampler(emit, () => now)
    const peerConnection = {}
    const getStats = vi
      .fn()
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: 100,
        })
      )
      .mockResolvedValueOnce(
        report(
          {
            id: "audio",
            type: "inbound-rtp",
            kind: "audio",
            bytesReceived: 100 + SFU_EGRESS_MIN_INTERVAL_BYTES,
          },
          { id: "dc", type: "data-channel", bytesReceived: 25 }
        )
      )

    sampler.sample(peerConnection, getStats, "interval")
    await settle()
    now += 300_000
    sampler.sample(peerConnection, getStats, "interval")
    await settle()

    expect(emit).toHaveBeenCalledWith(
      {
        audioBytes: SFU_EGRESS_MIN_INTERVAL_BYTES,
        videoBytes: 0,
        dataChannelBytes: 25,
        totalBytes: SFU_EGRESS_MIN_INTERVAL_BYTES + 25,
        intervalMs: 300_000,
        sampleReason: "interval",
      },
      peerConnection
    )
  })

  it("establishes a completely fresh baseline after PeerConnection replacement", async () => {
    let now = 1_000
    const emit = vi.fn()
    const sampler = createSfuEgressSampler(emit, () => now)
    const firstPeerConnection = {}
    const secondPeerConnection = {}
    const firstStats = vi.fn().mockResolvedValueOnce(
      report({
        id: "audio",
        type: "inbound-rtp",
        kind: "audio",
        bytesReceived: 100,
      })
    )
    const secondStats = vi
      .fn()
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: 100,
        })
      )
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: 100 + SFU_EGRESS_MIN_INTERVAL_BYTES,
        })
      )

    sampler.sample(firstPeerConnection, firstStats, "interval")
    await settle()
    now += 300_000
    sampler.sample(secondPeerConnection, secondStats, "interval")
    await settle()
    expect(emit).not.toHaveBeenCalled()

    now += 300_000
    sampler.sample(secondPeerConnection, secondStats, "interval")
    await settle()
    expect(emit).toHaveBeenCalledWith(
      {
        audioBytes: SFU_EGRESS_MIN_INTERVAL_BYTES,
        videoBytes: 0,
        dataChannelBytes: 0,
        totalBytes: SFU_EGRESS_MIN_INTERVAL_BYTES,
        intervalMs: 300_000,
        sampleReason: "interval",
      },
      secondPeerConnection
    )
  })

  it("emits only non-zero deltas and swallows stats or analytics failures", async () => {
    const emit = vi.fn(() => {
      throw new Error("analytics unavailable")
    })
    const sampler = createSfuEgressSampler(emit)
    const peerConnection = {}
    const getStats = vi
      .fn()
      .mockRejectedValueOnce(new Error("stats unavailable"))
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: 10,
        })
      )
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: 10,
        })
      )
      .mockResolvedValueOnce(
        report({
          id: "audio",
          type: "inbound-rtp",
          kind: "audio",
          bytesReceived: 20,
        })
      )

    expect(() =>
      sampler.sample(peerConnection, getStats, "pagehide")
    ).not.toThrow()
    await settle()
    expect(() =>
      sampler.sample(peerConnection, getStats, "pagehide")
    ).not.toThrow()
    await settle()
    expect(() =>
      sampler.sample(peerConnection, getStats, "pagehide")
    ).not.toThrow()
    await settle()
    expect(() =>
      sampler.sample(peerConnection, getStats, "pagehide")
    ).not.toThrow()
    await settle()
    expect(emit).toHaveBeenCalledTimes(1)
  })
})
