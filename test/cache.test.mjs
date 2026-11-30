/**
 * Plain-Node checks for the cache-economy math and its policy integration.
 * Run: ELECTRON_RUN_AS_NODE=1 "<dsh node>" test/cache.test.mjs
 */
import assert from 'node:assert/strict'
import {
  CACHE_MODES,
  DEFAULT_COLD_RATIO,
  MAX_PRICED_COLD,
  MIN_CACHE_SAMPLES,
  MIN_COLD_SHARE,
  cacheBoundTokens,
  cacheGate,
  classifyUsage,
  nextCold,
  promptShape,
  provisionalRetain,
} from '../lib/cache.js'
import { PROFILES, planPolicy, resolveAdaptiveConfig } from '../lib/policy.js'

// An omitted cache field reads as zero: that is how a miss looks on providers
// that leave the fields out. The gate, not this function, keeps a cache-less
// route out of the math.
assert.equal(promptShape(null), null)
assert.equal(promptShape({}), null)
assert.deepEqual(promptShape({ inputTokens: 900 }), {
  promptTokens: 900,
  cacheReadTokens: 0,
  hit: false,
  cold: false,
})

// Counts are disjoint: the prompt is input + read + write.
assert.deepEqual(promptShape({ inputTokens: 900, cacheReadTokens: 100, cacheWriteTokens: 50 }), {
  promptTokens: 1050,
  cacheReadTokens: 100,
  hit: true,
  cold: false,
})

// Classification is a strict share test; the boundary stays warm.
const usage = (read, input) => ({ inputTokens: input, cacheReadTokens: read, cacheWriteTokens: 0 })
assert.equal(classifyUsage(usage(500, 500), 0.5).cold, false)
assert.equal(classifyUsage(usage(499, 501), 0.5).cold, true)
assert.equal(classifyUsage(usage(0, 1000), DEFAULT_COLD_RATIO).cold, true)
assert.equal(classifyUsage(usage(0, 1000), DEFAULT_COLD_RATIO).hit, false)
assert.equal(classifyUsage(undefined, 0.5), null)

// The estimate seeds on the first sample and blends afterwards.
assert.equal(nextCold(undefined, true, 0.35), 1)
assert.equal(nextCold(undefined, false, 0.35), 0)
assert.equal(nextCold(0.2, false, 0.5), 0.1)
assert.equal(nextCold(0.2, true, 0.5), 0.6)
assert.equal(nextCold(0.2, true, 0), 0.2 * 0.99 + 0.01, 'alpha is clamped into (0, 1]')

// Four gates, in order: mode, samples, demonstrated caching, cold share.
assert.deepEqual(cacheGate({ mode: 'off', cold: 0.9, samples: 99, hits: 99 }), { active: false, cold: 0.9, reason: 'off' })
assert.equal(cacheGate({ mode: 'observe', cold: 0.9, samples: 99, hits: 99 }).reason, 'observe-only')
assert.equal(cacheGate({ mode: 'on', cold: 0.9, samples: MIN_CACHE_SAMPLES - 1, hits: 9 }).reason, 'insufficient-samples')
assert.equal(cacheGate({ mode: 'on', cold: 0.9, samples: 9, hits: 0 }).reason, 'no-cache-observed')
assert.equal(cacheGate({ mode: 'on', cold: MIN_COLD_SHARE / 2, samples: 9, hits: 9 }).reason, 'below-threshold')
const priced = cacheGate({ mode: 'on', cold: 0.1, samples: 9, hits: 9 })
assert.deepEqual(priced, { active: true, cold: 0.1, reason: 'priced' })
assert.equal(cacheGate({ mode: 'on', cold: 0.95, samples: 9, hits: 9 }).cold, MAX_PRICED_COLD, 'priced cold is capped')
assert.ok(CACHE_MODES.includes('off'))

// The bound minimises cold·C + g + R·g/(C−R): C* = R + sqrt(R·g/cold).
const bound = (cold, growth = 3_300, retain = 62_000, ceiling = 550_000) => cacheBoundTokens({
  cold, growthTokens: growth, retainTokens: retain, ceilingTokens: ceiling,
})
assert.equal(bound(0.10), Math.floor(62_000 + Math.sqrt(62_000 * 3_300 / 0.10)))
assert.ok(bound(0.4) < bound(0.1), 'a colder route prices smaller')
assert.ok(bound(0.1) < bound(0.01), 'a warm route prices larger')
assert.equal(bound(0.1, 0), null, 'no growth means nothing to amortise')
assert.equal(bound(0.1, 3_300, 0), null, 'no retained tail means no bound')
assert.equal(bound(0.1, 3_300, 62_000, 60_000), null, 'a ceiling below one turn of headroom is not a bound')
assert.ok(bound(0.1, 100_000, 10_000) >= 10_000 + 100_000, 'never tighter than one turn of headroom')

// Provisional tail keeps the same intent at budget scale.
const preset = PROFILES.balanced
const adaptive = resolveAdaptiveConfig()
const tail = provisionalRetain({ budget: 616_000, growthTokens: 3_300, adaptive, preset })
assert.ok(tail > 0 && tail < 616_000)

/** Plan helper kept readable in assertions. */
const plan = (extra = {}) => planPolicy({
  contextWindow: 1_000_000,
  reservedTokens: 384_000,
  growthTokens: 3_300,
  adaptive: resolveAdaptiveConfig(),
  cache: extra.cache,
  force: extra.force === true,
})

// Feature off (or an inactive gate) leaves the structural threshold untouched.
const plain = plan()
assert.equal(plain.cacheBoundTokens, null)
assert.equal(plain.cacheActive, false)
assert.equal(plan({ cache: { active: false, cold: 0.4 } }).thresholdTokens, plain.thresholdTokens)

// An active gate takes the smaller of the two bounds and makes it reachable.
const pricedPlan = plan({ cache: { active: true, cold: 0.1 } })
assert.equal(pricedPlan.cacheActive, true)
assert.ok(pricedPlan.cacheBoundTokens !== null)
assert.equal(pricedPlan.thresholdTokens, pricedPlan.cacheBoundTokens)
assert.ok(pricedPlan.thresholdTokens < plain.thresholdTokens)
assert.ok(pricedPlan.thresholdTokens >= pricedPlan.retainTokens, 'tail must fit under the threshold')
assert.ok(Math.abs(pricedPlan.thresholdRatio - pricedPlan.thresholdTokens / 1_000_000) < 1e-9)

// A route colder than half a turn's growth is priced; the gate's job is to keep
// a warm route (below MIN_COLD_SHARE) and a cache-less route out of the math.
const pricedWarm = plan({ cache: { active: true, cold: MIN_COLD_SHARE } })
assert.ok(pricedWarm.thresholdTokens < plain.thresholdTokens, 'any priced route compacts earlier')
assert.ok(pricedWarm.thresholdTokens >= pricedWarm.retainTokens, 'the tail must still fit')

// Overflow recovery ignores the cache bound entirely.
const forced = plan({ cache: { active: true, cold: 0.4 }, force: true })
assert.equal(forced.cacheBoundTokens, null)
assert.equal(forced.thresholdTokens, plan({ force: true }).thresholdTokens)

// Small windows keep both bounds inside the message budget.
const small = planPolicy({
  contextWindow: 131_072,
  reservedTokens: 32_768,
  growthTokens: 2_000,
  adaptive: resolveAdaptiveConfig(),
  cache: { active: true, cold: 0.2 },
})
assert.ok(small.thresholdTokens <= small.messageBudget - 1024)

console.log('cache: all checks passed')
