/**
 * Cache-economy math for the adaptive compaction backend.
 *
 * Nothing here touches a Context, a Session, or the LLM seam: every observation
 * is reduced to plain numbers by the caller, and the whole decision — is the
 * cold rate trustworthy, and what context size does it price at — is a pure
 * function of those numbers. That keeps the interesting arithmetic testable in
 * a plain Node process, exactly like `./policy.js`.
 *
 * The model behind {@link cacheBoundTokens}: a step costs `cold × C` in
 * re-reads (a cold step sends the whole context again), `g` in new content, and
 * `R × g / (C − R)` for the fresh prefix a compaction leaves behind. Minimising
 * over C gives `C* = R + sqrt(R × g / cold)`.
 *
 * @module dsh-compaction-adaptive/cache
 */

/** Supported `cacheAware` values. */
export const CACHE_MODES = Object.freeze(['off', 'observe', 'on'])

/** A call whose cache read covers less than this share of its prompt is cold. */
export const DEFAULT_COLD_RATIO = 0.5

/** Fewest observed calls before a cold rate may drive a decision. */
export const MIN_CACHE_SAMPLES = 5

/** Cold share below which the bound is not worth the working room it costs. */
export const MIN_COLD_SHARE = 0.05

/** Lowest cold share the bound prices with, so one all-cold stretch cannot collapse the context. */
export const MAX_PRICED_COLD = 0.5

/**
 * Read the prompt-side tokens of one call.
 *
 * `TokenUsage` counts are disjoint: uncached input, cache reads, and cache
 * writes together are the whole prompt. Providers that had nothing to report
 * omit the cache fields entirely on a miss (DeepSeek-style), so a missing field
 * reads as zero here; distinguishing "omitted because zero" from "this endpoint
 * has no prompt cache" is the gate's job, not this function's.
 * @param {{inputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number}} usage - one call's usage.
 * @returns {null | {promptTokens: number, cacheReadTokens: number, hit: boolean, cold: boolean}} the prompt shape, or `null` when the call carried no prompt at all.
 */
export function promptShape(usage) {
  if (usage === null || typeof usage !== 'object') return null
  const read = usage.cacheReadTokens
  const write = usage.cacheWriteTokens
  const cacheRead = Number.isFinite(read) ? Math.max(0, read) : 0
  const cacheWrite = Number.isFinite(write) ? Math.max(0, write) : 0
  const uncached = Number.isFinite(usage.inputTokens) ? Math.max(0, usage.inputTokens) : 0
  const promptTokens = uncached + cacheRead + cacheWrite
  if (promptTokens <= 0) return null
  return {
    promptTokens,
    cacheReadTokens: cacheRead,
    hit: cacheRead > 0,
    cold: false,
  }
}

/**
 * Classify one call as a cache hit or a cold read.
 * @param {{inputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number}} usage - one call's usage.
 * @param {number} coldRatio - share of the prompt below which the call is cold.
 * @returns {null | {promptTokens: number, cacheReadTokens: number, hit: boolean, cold: boolean}} the classification, or `null` when unclassifiable.
 */
export function classifyUsage(usage, coldRatio = DEFAULT_COLD_RATIO) {
  const shape = promptShape(usage)
  if (shape === null) return null
  const threshold = Number.isFinite(coldRatio) ? coldRatio : DEFAULT_COLD_RATIO
  const share = shape.cacheReadTokens / shape.promptTokens
  return { ...shape, cold: share < threshold }
}

/**
 * Fold one observation into the cold-rate estimate.
 *
 * The first sample seeds the estimate; later samples blend. Unlike growth, a
 * cold sample is always meaningful, so nothing is discarded.
 * @param {number | undefined} previous - current estimate, `undefined` before any sample.
 * @param {boolean} cold - whether this call was cold.
 * @param {number} alpha - weight of the newest sample in (0, 1].
 * @returns {number} the updated share in [0, 1].
 */
export function nextCold(previous, cold, alpha) {
  const sample = cold === true ? 1 : 0
  if (!Number.isFinite(previous)) return sample
  const weight = Number.isFinite(alpha) ? Math.min(Math.max(alpha, 0.01), 1) : 0.35
  return weight * sample + (1 - weight) * previous
}

/**
 * Decide whether the observed cold rate may price a decision.
 *
 * Four gates, in this order: the feature must be on for decisions, there must
 * be enough samples, the route must have demonstrated that it caches at all,
 * and the cold share must be large enough to pay for the working room a lower
 * threshold costs.
 * @param {{mode?: string, samples?: number, hits?: number, cold?: number}} input - observed session state.
 * @returns {{active: boolean, cold: number | null, reason: string}} the gate verdict.
 */
export function cacheGate(input = {}) {
  const mode = input.mode ?? 'off'
  const samples = Number.isFinite(input.samples) ? input.samples : 0
  const hits = Number.isFinite(input.hits) ? input.hits : 0
  const cold = Number.isFinite(input.cold) ? input.cold : null

  if (mode !== 'on') return { active: false, cold, reason: mode === 'observe' ? 'observe-only' : 'off' }
  if (cold === null) return { active: false, cold, reason: 'no-samples' }
  if (samples < MIN_CACHE_SAMPLES) return { active: false, cold, reason: 'insufficient-samples' }
  if (hits < 1) return { active: false, cold, reason: 'no-cache-observed' }
  if (cold < MIN_COLD_SHARE) return { active: false, cold, reason: 'below-threshold' }
  return { active: true, cold: Math.min(cold, MAX_PRICED_COLD), reason: 'priced' }
}

/**
 * Price the context size that minimises re-reads plus summary work.
 * @param {{cold: number, growthTokens: number, retainTokens: number, ceilingTokens: number}} input - priced inputs.
 * @returns {number | null} the token bound, or `null` when the inputs cannot price one.
 */
export function cacheBoundTokens(input) {
  const growth = Number.isFinite(input.growthTokens) ? Math.max(0, input.growthTokens) : 0
  const retain = Number.isFinite(input.retainTokens) ? Math.max(0, input.retainTokens) : 0
  const cold = Number.isFinite(input.cold) ? Math.min(Math.max(input.cold, MIN_COLD_SHARE), MAX_PRICED_COLD) : null
  const ceiling = Number.isFinite(input.ceilingTokens) ? input.ceilingTokens : 0
  if (cold === null || growth <= 0 || retain <= 0 || ceiling <= 0) return null

  const raw = retain + Math.sqrt(retain * growth / cold)
  // Never shrink below one more turn of headroom: a bound tighter than that
  // would re-cross itself immediately and compact twice for no gain.
  const lower = retain + growth
  if (ceiling <= lower) return null
  return Math.floor(Math.min(Math.max(raw, lower), ceiling))
}

/**
 * Desired retained tail before a threshold is known.
 *
 * The real tail budget is clamped against the final threshold, so the bound is
 * priced with the same intent at budget scale instead.
 * @param {{budget: number, growthTokens: number, adaptive: Record<string, any>, preset: Record<string, any>}} input - planning inputs.
 * @returns {number} provisional retained tokens.
 */
export function provisionalRetain(input) {
  const { budget, growthTokens: growth, adaptive, preset } = input
  const floor = Math.max(1, Math.min(adaptive.tailMinTokens, Math.floor(budget * 0.5)))
  const ceil = Math.max(floor, Math.floor(Math.min(
    budget * adaptive.tailMaxRatio * preset.tailMaxScale,
    budget * 0.6,
  )))
  const wanted = Math.max(growth * adaptive.keepTurns, budget * adaptive.tailRatio * preset.tailScale)
  return Math.floor(Math.min(Math.max(wanted, floor), ceil))
}

/** Human-readable one-line verdict for logs. */
export function describeCache(gate, bound) {
  const share = gate.cold === null ? '—' : `${(gate.cold * 100).toFixed(1)}%`
  return `cold=${share} bound=${bound === null ? '—' : bound} (${gate.reason})`
}
