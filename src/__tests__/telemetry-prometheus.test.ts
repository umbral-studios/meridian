import { describe, expect, it, beforeEach } from "bun:test"
import { PrometheusMetrics } from "../telemetry/prometheus"
import type { RequestMetric } from "../telemetry/types"

function makeMetric(overrides: Partial<RequestMetric> = {}): RequestMetric {
  return {
    requestId: `req-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: Date.now(),
    model: "sonnet",
    mode: "stream",
    isResume: false,
    isPassthrough: false,
    status: 200,
    queueWaitMs: 5,
    proxyOverheadMs: 12,
    ttfbMs: 120,
    upstreamDurationMs: 800,
    totalDurationMs: 850,
    contentBlocks: 3,
    textEvents: 10,
    error: null,
    ...overrides,
  }
}

describe("PrometheusMetrics", () => {
  let metrics: PrometheusMetrics

  beforeEach(() => {
    metrics = new PrometheusMetrics()
  })

  it("returns valid output for empty store", () => {
    const output = metrics.render()
    expect(output).toContain("# HELP meridian_requests_total")
    expect(output).toContain("# TYPE meridian_requests_total counter")
    expect(output).toContain("# HELP meridian_request_duration_ms")
    expect(output).toContain("# TYPE meridian_request_duration_ms histogram")
    // Must be valid (no NaN, no undefined)
    expect(output).not.toContain("NaN")
    expect(output).not.toContain("undefined")
  })

  it("counts requests by model, mode, status", () => {
    metrics.observe(makeMetric({ model: "sonnet", mode: "stream", status: 200 }))
    metrics.observe(makeMetric({ model: "sonnet", mode: "stream", status: 200 }))
    metrics.observe(makeMetric({ model: "opus", mode: "non-stream", status: 200 }))
    metrics.observe(makeMetric({ model: "sonnet", mode: "stream", status: 500, error: "api_error" }))

    const output = metrics.render()
    expect(output).toContain('meridian_requests_total{model="sonnet",mode="stream",status="200"} 2')
    expect(output).toContain('meridian_requests_total{model="opus",mode="non-stream",status="200"} 1')
    expect(output).toContain('meridian_requests_total{model="sonnet",mode="stream",status="500"} 1')
  })

  it("produces valid histogram buckets with +Inf, _count, _sum", () => {
    metrics.observe(makeMetric({ totalDurationMs: 50 }))
    metrics.observe(makeMetric({ totalDurationMs: 150 }))

    const output = metrics.render()

    // Must have +Inf bucket
    expect(output).toContain('meridian_request_duration_ms_bucket{phase="total",le="+Inf"} 2')
    // Must have _count and _sum
    expect(output).toContain('meridian_request_duration_ms_count{phase="total"} 2')
    expect(output).toContain('meridian_request_duration_ms_sum{phase="total"} 200')

    // Bucket boundaries: 50ms falls in le="50" and above
    expect(output).toContain('meridian_request_duration_ms_bucket{phase="total",le="50"} 1')
    expect(output).toContain('meridian_request_duration_ms_bucket{phase="total",le="250"} 2')
  })

  it("includes all five phases in histogram", () => {
    metrics.observe(makeMetric())

    const output = metrics.render()
    for (const phase of ["queue_wait", "session_queue_wait", "sdk_queue_wait", "proxy_overhead", "ttfb", "upstream", "total"]) {
      expect(output).toContain(`phase="${phase}"`)
    }
  })

  it("skips null ttfb values in histogram", () => {
    metrics.observe(makeMetric({ ttfbMs: null }))
    metrics.observe(makeMetric({ ttfbMs: 100 }))

    const output = metrics.render()
    // ttfb count should be 1 (only the non-null one)
    expect(output).toContain('meridian_request_duration_ms_count{phase="ttfb"} 1')
    expect(output).toContain('meridian_request_duration_ms_sum{phase="ttfb"} 100')
  })

  it("escapes label values correctly", () => {
    metrics.observe(makeMetric({ model: 'sonnet"special' }))

    const output = metrics.render()
    // Quotes in label values must be escaped
    expect(output).toContain('model="sonnet\\"special"')
  })

  it("each metric family has exactly one HELP and TYPE line", () => {
    metrics.observe(makeMetric())
    metrics.observe(makeMetric({ model: "opus" }))

    const output = metrics.render()
    const helpLines = output.split("\n").filter(l => l.startsWith("# HELP"))
    const typeLines = output.split("\n").filter(l => l.startsWith("# TYPE"))

    expect(helpLines.length).toBe(4)
    expect(typeLines.length).toBe(4)
  })

  it("sums tokens by model and type, skipping absent fields", () => {
    metrics.observe(makeMetric({ inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 900 }))
    metrics.observe(makeMetric({ inputTokens: 50, outputTokens: 5, cacheCreationInputTokens: 300 }))
    metrics.observe(makeMetric({ model: "opus", outputTokens: 7 }))

    const output = metrics.render()
    expect(output).toContain('meridian_tokens_total{model="sonnet",type="input"} 150')
    expect(output).toContain('meridian_tokens_total{model="sonnet",type="output"} 25')
    expect(output).toContain('meridian_tokens_total{model="sonnet",type="cache_read"} 900')
    expect(output).toContain('meridian_tokens_total{model="sonnet",type="cache_creation"} 300')
    expect(output).toContain('meridian_tokens_total{model="opus",type="output"} 7')
    expect(output).not.toContain('meridian_tokens_total{model="opus",type="input"}')
  })

  it("accumulates estimated cost using pricing overrides and omits unpriced models", () => {
    metrics = new PrometheusMetrics(() => ({
      sonnet: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 },
    }))
    metrics.observe(makeMetric({ inputTokens: 1_000_000, outputTokens: 1_000_000 }))
    metrics.observe(makeMetric({ model: "mystery-model", inputTokens: 1_000_000 }))

    const output = metrics.render()
    expect(output).toContain('meridian_cost_usd_total{model="sonnet"} 18')
    expect(output).not.toContain('meridian_cost_usd_total{model="mystery-model"}')
  })

  it("keeps counting past any request buffer, so counters never decrease", () => {
    for (let i = 0; i < 20_000; i++) metrics.observe(makeMetric({ outputTokens: 1 }))

    const output = metrics.render()
    expect(output).toContain('meridian_requests_total{model="sonnet",mode="stream",status="200"} 20000')
    expect(output).toContain('meridian_tokens_total{model="sonnet",type="output"} 20000')
  })
})
