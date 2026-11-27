/**
 * Prometheus exposition format renderer.
 *
 * Counters and histograms are lifetime accumulators fed by observe(), so they
 * only reset on process restart; rate()/increase() handle that reset. Deriving
 * them from the bounded request buffer instead would make them shrink as
 * records age out, which breaks rate().
 *
 * No dependencies — hand-rolled per the exposition format spec:
 * https://prometheus.io/docs/instrumenting/exposition_formats/
 */

import { resolveModelPricing, estimateRequestCostUsd } from "./pricing"
import type { PricingOverrides } from "./pricingStore"
import type { RequestMetric } from "./types"
import { isCacheKeepaliveMetric } from "./percentiles"

const DURATION_BUCKETS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000]

const PHASES: { key: string; extract: (m: RequestMetric) => number | null }[] = [
  { key: "queue_wait", extract: (m) => m.queueWaitMs },
  { key: "session_queue_wait", extract: (m) => m.sessionQueueWaitMs ?? 0 },
  { key: "sdk_queue_wait", extract: (m) => m.sdkQueueWaitMs ?? 0 },
  { key: "proxy_overhead", extract: (m) => m.proxyOverheadMs },
  { key: "ttfb", extract: (m) => m.ttfbMs },
  { key: "upstream", extract: (m) => m.upstreamDurationMs },
  { key: "total", extract: (m) => m.totalDurationMs },
]

const TOKEN_TYPES: { key: string; extract: (m: RequestMetric) => number | undefined }[] = [
  { key: "input", extract: (m) => m.inputTokens },
  { key: "output", extract: (m) => m.outputTokens },
  { key: "cache_read", extract: (m) => m.cacheReadInputTokens },
  { key: "cache_creation", extract: (m) => m.cacheCreationInputTokens },
]

interface Histogram {
  buckets: number[]
  sum: number
  count: number
}

function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")
}

function formatLabels(labels: Record<string, string>): string {
  return Object.entries(labels)
    .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
    .join(",")
}

function increment(map: Map<string, number>, key: string, by: number): void {
  map.set(key, (map.get(key) ?? 0) + by)
}

export class PrometheusMetrics {
  private readonly requests = new Map<string, number>()
  private readonly tokens = new Map<string, number>()
  private readonly costUsd = new Map<string, number>()
  private readonly keepaliveBeats = new Map<string, number>()
  private readonly durations = new Map<string, Histogram>(
    PHASES.map((p) => [p.key, { buckets: DURATION_BUCKETS.map(() => 0), sum: 0, count: 0 }]),
  )

  constructor(private readonly getPricingOverrides: () => PricingOverrides = () => ({})) {}

  observe(m: RequestMetric): void {
    // Keepalive beats answer no client; they get their own counter.
    if (isCacheKeepaliveMetric(m)) {
      increment(this.keepaliveBeats, formatLabels({ outcome: m.error === null ? "reached" : "not_reached" }), 1)
      return
    }
    increment(this.requests, formatLabels({ model: m.model, mode: m.mode, status: String(m.status) }), 1)

    for (const phase of PHASES) {
      const v = phase.extract(m)
      if (v === null) continue
      const h = this.durations.get(phase.key)!
      DURATION_BUCKETS.forEach((le, i) => {
        if (v <= le) h.buckets[i]!++
      })
      h.sum += v
      h.count++
    }

    for (const type of TOKEN_TYPES) {
      const v = type.extract(m)
      if (v) increment(this.tokens, formatLabels({ model: m.model, type: type.key }), v)
    }

    // Unpriced models are omitted rather than counted as $0.
    const pricing = resolveModelPricing(m.requestModel || m.model, this.getPricingOverrides())
    if (pricing) {
      increment(this.costUsd, formatLabels({ model: m.model }), estimateRequestCostUsd(m, pricing))
    }
  }

  render(): string {
    const lines: string[] = []

    const counter = (name: string, help: string, values: Map<string, number>) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`)
      for (const [labels, v] of values) lines.push(`${name}{${labels}} ${v}`)
      lines.push("")
    }

    counter("meridian_requests_total", "Total proxy requests", this.requests)

    lines.push("# HELP meridian_request_duration_ms Request duration by phase in milliseconds")
    lines.push("# TYPE meridian_request_duration_ms histogram")
    for (const [phase, h] of this.durations) {
      const phaseLabel = `phase="${escapeLabelValue(phase)}"`
      DURATION_BUCKETS.forEach((le, i) => {
        lines.push(`meridian_request_duration_ms_bucket{${phaseLabel},le="${le}"} ${h.buckets[i]}`)
      })
      lines.push(`meridian_request_duration_ms_bucket{${phaseLabel},le="+Inf"} ${h.count}`)
      lines.push(`meridian_request_duration_ms_sum{${phaseLabel}} ${h.sum}`)
      lines.push(`meridian_request_duration_ms_count{${phaseLabel}} ${h.count}`)
    }
    lines.push("")

    counter("meridian_tokens_total", "Tokens processed by model and token type", this.tokens)
    counter(
      "meridian_cost_usd_total",
      "Estimated API-equivalent cost in USD, not an invoice; unpriced models are omitted",
      this.costUsd,
    )

    if (this.keepaliveBeats.size > 0) {
      counter(
        "meridian_cache_keepalive_beats_total",
        "Prompt-cache keepalive beats, by whether they reached upstream",
        this.keepaliveBeats,
      )
    }

    return lines.join("\n")
  }
}
