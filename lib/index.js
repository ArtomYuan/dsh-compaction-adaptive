/**
 * Adaptive compaction backend: the shipped replay-aware engine, re-planned per
 * routed model and per measured session growth, with checkpoints that are
 * carried forward instead of regenerated.
 *
 * Why a subclass: the durable compaction protocol (start marker, replay, one
 * summary replacement, lock, retries, overflow recovery) already lives in
 * `BasicCompactionEngine` and must not be re-implemented. Two things are
 * replaced:
 *
 * - the numeric policy: before each automatic decision the effective budget for
 *   the routed model is recomputed from its window, the reserved output, and an
 *   exponential moving average of how many tokens the last turns added, then
 *   installed as that model's policy entry;
 * - the summary itself: when the shadowed span already opens with a checkpoint,
 *   that checkpoint is carried through unchanged and only a delta section is
 *   written, so a long session is not paraphrased once per compaction.
 *
 * @module dsh-compaction-adaptive
 */

import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import {
  condenseInstruction,
  conservativeTokens,
  digestMessages,
  isSizeFailure,
  mapLimit,
  mergeInstruction,
  mergeMessages,
  nextScale,
  packByBudget,
  planChunking,
  projectMessages,
  resolveChunkConfig,
  streamCompletion,
  streamText,
  utf8Bytes,
} from './chunking.js'
import {
  applyReply,
  checkpointInstruction,
  checkpointTextOf,
  deltaInstruction,
  findCheckpointIndex,
  instructionMessage,
  isCheckpointText,
  readCheckpoint,
  sanitizeCheckpointMessage,
  splitDelta,
  stripFraming,
} from './checkpoint.js'
import {
  budgetSnapshot,
  chunkSnapshot,
  compactionTotals,
  recordChunkRun,
  recordScaleChange,
  summarizeCompactions,
} from './insight.js'
import { publishLive, readLive } from './live.js'
import { learnRatio, planShrink, resolveShrinkConfig, satisfiesShrink } from './shrink.js'
import {
  ADAPTIVE_KEYS,
  describePlan,
  mergeAdaptive,
  nextGrowth,
  pickSummarizer,
  planPolicy,
  resolveAdaptiveConfig,
  resolveRoutes,
  routeKey,
} from './policy.js'

/** Fields the base backend resolves itself; everything else is adaptive-only. */
const BASE_KEYS = Object.freeze([
  'thresholdRatio',
  'headroomTokens',
  'retainRatio',
  'retainTokens',
  'summarizationProvider',
  'summarizationModel',
  'maxTokens',
  'compactionRetries',
  'maxOverflowRetries',
  'modelPolicies',
  'auto',
])

/** Retained per-session observations; derived cache, never persisted. */
const EMPTY_STATE = Object.freeze({ growth: 0, last: undefined, cooldown: 0, hold: undefined })

/** Keep the per-target policy table bounded on long-lived engines. */
const MAX_POLICY_ENTRIES = 24

/**
 * Split raw plugin configuration into base-backend and adaptive halves.
 * @param {Record<string, any>} config - raw row configuration.
 * @returns {Record<string, any>} the base-backend half.
 */
function baseConfigOf(config) {
  const base = {}
  for (const key of BASE_KEYS) {
    if (config[key] !== undefined) base[key] = config[key]
  }
  return base
}

/** Adaptive compaction engine exposed as `ctx.compaction`. */
export default class AdaptiveCompactionEngine extends BasicCompactionEngine {
  /**
   * Row schema. Every documented field is typed so the settings surface can
   * render it; `resolveAdaptiveConfig` remains the single authority on ranges.
   */
  static Config = z.object({
    mode: z.string(),
    profile: z.string(),
    turnsAhead: z.number(),
    growthAlpha: z.number(),
    floorRatio: z.number(),
    ceilRatio: z.number(),
    headroomMinRatio: z.number(),
    headroomMaxRatio: z.number(),
    minHeadroomTokens: z.number().step(1).min(0),
    tailRatio: z.number(),
    tailMinTokens: z.number().step(1).min(0),
    tailMaxRatio: z.number(),
    keepTurns: z.number(),
    cooldownSteps: z.number().step(1).min(0),
    thrashMargin: z.number(),
    minGrowthTokens: z.number().step(1).min(0),
    carry: z.boolean(),
    carryRatio: z.number(),
    carryMaxTokens: z.number().step(1).min(0),
    minFreshTokens: z.number().step(1).min(0),
    summarizationRoute: z.string(),
    verbose: z.boolean(),
    thresholdRatio: z.number(),
    headroomTokens: z.number().step(1).min(0),
    retainRatio: z.number(),
    retainTokens: z.number().step(1).min(0),
    summarizationProvider: z.string(),
    summarizationModel: z.string(),
    maxTokens: z.number().step(1).min(1),
    compactionRetries: z.number().step(1).min(0),
    maxOverflowRetries: z.number().step(1).min(0),
    modelPolicies: z.array(z.any()),
    routes: z.array(z.any()),
    chunking: z.string(),
    chunkTriggerBytes: z.number().step(1).min(10_000),
    chunkBytes: z.number().step(1).min(10_000),
    chunkConcurrency: z.number().step(1).min(1),
    chunkMaxTokens: z.number().step(1).min(128),
    mergeMaxTokens: z.number().step(1).min(128),
    chunkRetries: z.number().step(1).min(0),
    auto: z.boolean(),
  })

  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
   * @param {Record<string, any>} [config] - row configuration.
   */
  constructor(ctx, config = {}) {
    super(ctx, baseConfigOf(config))
    /** @type {Readonly<Record<string, any>>} */
    this.adaptive = resolveAdaptiveConfig(config)
    /** @type {ReadonlyMap<string, Readonly<Record<string, any>>>} */
    this.routes = resolveRoutes(config.routes)
    /** @type {Readonly<Record<string, any>>} */
    this.chunk = resolveChunkConfig(config)
    /** @type {Map<string, number>} learned per-summarizer capacity multipliers. */
    this.scales = new Map()
    /** @type {object} derived shrink bounds; the adaptive keys only seed them. */
    this.shrink = resolveShrinkConfig({
      floorTokens: Math.max(128, this.adaptive.shrinkMinTokens),
      ratioInit: this.adaptive.shrinkTargetRatio,
      margin: this.adaptive.shrinkRatio,
    })
    /** @type {Map<string, number>} learned achievable summary ratio per route. */
    this.shrinkRatios = new Map()
    /** @type {object[]} newest-last in-process chunk runs (not durable). */
    this.chunkRuns = []
    /** @type {object[]} newest-last learned-capacity changes (not durable). */
    this.scaleSeries = []
    /** @type {WeakMap<object, { growth: number, last: number | undefined, cooldown: number }>} */
    this.sessions = new WeakMap()
    /**
     * The header a compaction is currently priced against, per session. On a
     * model switch DSH 0.3 passes the prospective route (the selected model)
     * to `compactPressure` before that route becomes the durable
     * `requestHeader()` — so summarization must consult this while it runs.
     * @type {WeakMap<object, any>}
     */
    this.activeHeaders = new WeakMap()
    /** @type {Map<string, string>} */
    this.warned = new Map()
    if (this.adaptive.mode === 'adaptive') this._installRequestHook()
    ctx.logger?.info(
      `[compaction-adaptive] ${this.adaptive.mode} mode, ${this.adaptive.profile} profile, `
      + `${this.adaptive.turnsAhead} turn(s) of headroom, tail >= ${this.adaptive.tailMinTokens} tokens, `
      + `chunking ${this.chunk.chunking}/${this.chunk.chunkSizing}, `
      + `checkpoints ${this.adaptive.carry ? 'carried forward' : 'rewritten'}, `
      + `summarized by ${this.adaptive.summarizationRoute === 'session' ? 'the session model' : 'the configured model'}`,
    )
  }

  /**
   * Re-plan the proposed route before the base engine prices a model switch.
   * The hook is registered as an ordinary waterfall listener, so it runs inside
   * the routing listeners that the base engine awaits, and never changes the
   * selected configuration.
   */
  _installRequestHook() {
    this.ctx.on('agent/request', async ({ agent, signal }, next) => {
      const config = await next()
      try {
        if (signal?.aborted) return config
        const provider = config?.provider
        const model = config?.model
        if (typeof provider !== 'string' || typeof model !== 'string' || !provider || !model) {
          return config
        }
        // Only a change of route needs a fresh plan here: an unchanged route is
        // planned by the pre-step path, which also owns growth observation.
        const previous = agent.session?.requestHeader?.()?.config
        if (previous?.provider === provider && previous?.model === model) return config
        await this._observe(agent, agent.session?.requestHeader?.(), { provider, model }, {
          signal,
          reservedOverride: config.maxTokens,
          log: true,
        })
      } catch (error) {
        this._warnOnce('request-hook', error)
      }
      return config
    })
  }

  /**
   * Automatic compaction entry point: plan, install, then delegate.
   * @param {any} agent - agent requesting the step.
   * @param {'pressure' | 'context-overflow'} trigger - why policy is asking.
   * @param {AbortSignal} signal - turn cancellation.
   * @returns {Promise<any>} the base result, or `null`.
   */
  async compactIfNeeded(agent, trigger, signal) {
    if (this.adaptive.mode !== 'adaptive') return super.compactIfNeeded(agent, trigger, signal)

    // DSH 0.3 prices pressure inside compactPressure(), which is also the entry
    // a model switch calls directly with the prospective header. Let the base
    // dispatch so both paths plan for (and summarize with) the same model.
    // 0.2.x has no such method and falls through to the inline planning below.
    if (trigger === 'pressure' && typeof BasicCompactionEngine.prototype.compactPressure === 'function') {
      return super.compactIfNeeded(agent, trigger, signal)
    }

    const header = agent.session?.requestHeader?.()
    const routed = header?.config
    if (!routed || !routed.provider || !routed.model) {
      return super.compactIfNeeded(agent, trigger, signal)
    }

    let planned = null
    try {
      planned = await this._observe(
        agent,
        header,
        { provider: routed.provider, model: routed.model },
        { signal, force: trigger === 'context-overflow', log: true },
      )
    } catch (error) {
      if (signal?.aborted) throw error
      this._warnOnce(`${routed.provider}/${routed.model}`, error)
    }

    if (planned !== null) this._publishPlan(agent, trigger, routed, planned)

    const state = this._state(agent.session)
    if (this._skipFor(agent, state, trigger, planned)) return null
    state.cooldown = 0

    const result = await super.compactIfNeeded(agent, trigger, signal)
    this._afterCompaction(state, result)
    return result
  }

  /**
   * DSH 0.3 entry for pressure and for the pre-step model-switch check.
   *
   * A model switch has no request yet, so `session.requestHeader()` still names
   * the previous route; the base therefore passes the header the step is about
   * to use as `header`. Plan and summarize against THAT header, and remember it
   * for the duration so `_conversationAdaptive` / `_summarizationTarget` do not
   * fall back to the stale durable route.
   * @param {any} agent - agent owning the session.
   * @param {any} header - header the base is pricing (prospective on a switch).
   * @param {AbortSignal | undefined} signal - turn cancellation.
   * @param {boolean} [requireBelowThreshold] - a switch check requires the result.
   * @returns {Promise<any>} the base result, or `null`.
   */
  async compactPressure(agent, header, signal, requireBelowThreshold = false) {
    const routed = header?.config
    if (this.adaptive.mode !== 'adaptive' || !routed?.provider || !routed?.model) {
      return this._withActiveHeader(agent, header, () => super.compactPressure(agent, header, signal, requireBelowThreshold))
    }
    return this._withActiveHeader(agent, header, async () => {
      const target = { provider: routed.provider, model: routed.model }
      const trigger = this._isSwitchedHeader(agent, header) ? 'model-switch' : 'pressure'
      let planned = null
      try {
        planned = await this._observe(agent, header, target, { signal, log: true })
      } catch (error) {
        if (signal?.aborted) throw error
        this._warnOnce(`${target.provider}/${target.model}`, error)
      }
      if (planned !== null) this._publishPlan(agent, trigger, target, planned)

      const state = this._state(agent.session)
      // A switch check is a hard requirement: if it cannot get below the new
      // window's threshold the base throws and the switch fails. The soft
      // guards only defer opportunistic pressure rounds.
      if (requireBelowThreshold !== true && this._skipFor(agent, state, trigger, planned)) return null
      state.cooldown = 0

      const result = await super.compactPressure(agent, header, signal, requireBelowThreshold)
      this._afterCompaction(state, result)
      return result
    })
  }

  /**
   * The header this session's compaction is priced against: the prospective
   * one while a switch check runs, the durable request header otherwise.
   * @param {any} agent - agent owning the session.
   * @returns {any} effective header.
   */
  _activeHeader(agent) {
    const session = agent?.session
    if (session !== undefined && session !== null && this.activeHeaders.has(session)) {
      return this.activeHeaders.get(session)
    }
    return session?.requestHeader?.()
  }

  /**
   * Install an active header for one compaction, restoring any outer one after.
   * @param {any} agent - agent owning the session.
   * @param {any} header - header to price and summarize against.
   * @param {() => Promise<any>} run - the compaction work.
   * @returns {Promise<any>} the result of `run`.
   */
  async _withActiveHeader(agent, header, run) {
    const session = agent?.session
    if (session === undefined || session === null) return run()
    const had = this.activeHeaders.has(session)
    const previous = had ? this.activeHeaders.get(session) : undefined
    this.activeHeaders.set(session, header)
    try {
      return await run()
    } finally {
      if (had) this.activeHeaders.set(session, previous)
      else this.activeHeaders.delete(session)
    }
  }

  /**
   * Whether the header being priced names a different route from the last one
   * the session actually requested — a model switch in progress.
   * @param {any} agent - agent owning the session.
   * @param {any} header - header the base is pricing.
   * @returns {boolean} true when this is a model switch.
   */
  _isSwitchedHeader(agent, header) {
    const durable = agent?.session?.requestHeader?.()?.config
    const next = header?.config
    if (durable === undefined || durable === null || next === undefined || next === null) return false
    return durable.provider !== next.provider || durable.model !== next.model
  }

  /**
   * Publish what the panel's budget and chunk cards need, and record why the
   * engine was asked. Live process state only; it cannot ride the projection.
   * @param {any} agent - agent owning the session.
   * @param {string | null} trigger - why this check is running.
   * @param {{provider: string, model: string}} routed - the priced route.
   * @param {{plan: any, measurement: any}} planned - observation result.
   */
  _publishPlan(agent, trigger, routed, planned) {
    // The durable `compaction/start` event does not say why the engine was
    // asked, so keep a short ring of "planned at T for reason R" and let the
    // panel match each transaction to the nearest entry. Twenty entries cover
    // far more history than the panel renders.
    const previous = readLive(agent.session?.id)
    const triggers = [
      ...(Array.isArray(previous?.triggers) ? previous.triggers : []),
      { at: Date.now(), trigger: trigger ?? null },
    ].slice(-20)
    publishLive(agent.session?.id, {
      at: Date.now(),
      trigger: trigger ?? null,
      triggers,
      provider: routed.provider,
      model: routed.model,
      measurement: planned.measurement,
      plan: planned.plan,
      chunk: {
        mode: this.chunk.chunking,
        sizing: this.chunk.chunkSizing,
        scale: this._scaleFor({ provider: routed.provider, model: routed.model }),
        concurrency: this.chunk.concurrency,
      },
    })
  }

  /**
   * The soft guards that defer an opportunistic compaction: no new material to
   * remove, or a step right after a recent one that is still comfortably below
   * the threshold.
   * @param {any} agent - agent owning the session.
   * @param {any} state - per-session observation state.
   * @param {string} trigger - why this check is running.
   * @param {any} planned - observation result, or `null`.
   * @returns {boolean} whether to skip this round.
   */
  _skipFor(agent, state, trigger, planned) {
    const hold = planned === null ? null : this._holdReason(agent, trigger, planned)
    if (hold !== null) {
      // A head-anchored range can only ever remove what lies before the
      // retained tail. When that span holds nothing but the previous checkpoint,
      // compacting it buys a few hundred tokens and pays for them with a full
      // paraphrase of the only record of the session so far.
      if (state.hold !== hold.reason) {
        state.hold = hold.reason
        this.ctx.logger?.info(
          `[compaction-adaptive] skipping compaction: ${hold.reason} `
          + `(${hold.material} new tokens in ${hold.reducible} reducible, `
          + `previous checkpoint ${hold.carried})`,
        )
      }
      return true
    }
    state.hold = undefined
    if (planned !== null && trigger === 'pressure' && this._shouldHold(planned, state)) {
      if (this.adaptive.verbose) {
        this.ctx.logger?.info(
          `[compaction-adaptive] holding after a recent compaction: `
          + `${planned.measurement.totalTokens} < `
          + `${Math.round(planned.plan.thresholdTokens * this.adaptive.thrashMargin)}`,
        )
      }
      return true
    }
    return false
  }

  /**
   * Record the outcome of a completed compaction for follow-up policy.
   * @param {any} state - per-session observation state.
   * @param {any} result - the base result, or `null`.
   */
  _afterCompaction(state, result) {
    if (result === null || result === undefined) return
    state.cooldown = this.adaptive.cooldownSteps
    state.last = undefined
    this.ctx.logger?.info(
      `[compaction-adaptive] shadowed ${result.shadowedSeqs.length} nodes `
      + `(~${result.shadowedTokenCount} tokens)`,
    )
  }

  /**
   * Measure the surface once, fold growth, plan the routed model's budget, and
   * install it as that model's policy entry.
   * @param {any} agent - agent owning the measured session.
   * @param {any} header - latest durable request header, when known.
   * @param {{provider: string, model: string}} target - routed model.
   * @param {{signal?: AbortSignal, force?: boolean, reservedOverride?: number, log?: boolean}} options - planning options.
   * @returns {Promise<null | {plan: any, measurement: any}>} the plan and measurement.
   */
  async _observe(agent, header, target, options = {}) {
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, options.signal)
    const contextWindow = info?.context?.contextWindow
    const measurement = this.ctx.tokenMeter.measure(agent.session, header)
    const state = this._state(agent.session)

    const previous = state.last
    const delta = previous === undefined ? undefined : measurement.totalTokens - previous
    if (delta !== undefined && delta > this.adaptive.minGrowthTokens) {
      state.growth = nextGrowth(state.growth, delta, this.adaptive.growthAlpha)
    }
    state.last = measurement.totalTokens

    const reservedTokens = options.reservedOverride ?? header?.config?.maxTokens ?? info?.defaultMaxTokens ?? 0
    const adaptive = this._adaptiveFor(target)
    const plan = planPolicy({
      contextWindow,
      reservedTokens,
      growthTokens: state.growth,
      adaptive,
      force: options.force === true,
    })
    if (plan === null) return null

    this._installPlan(target, plan)
    if (options.log) {
      this.ctx.logger?.info(`[compaction-adaptive] ${describePlan(plan, `${target.provider}/${target.model}`)}`)
    }
    return { plan, measurement, adaptive }
  }

  /**
   * Effective adaptive settings for one route: the service defaults, with the
   * route's partial overrides applied. Route overrides exist for cost control
   * (an expensive prefill wants a lower ceiling), so they must win over the
   * growth-derived target whenever they are stricter.
   * @param {{provider: string, model: string}} target - routed model.
   * @returns {Record<string, any>} effective adaptive settings.
   */
  _adaptiveFor(target) {
    const override = this.routes.get(routeKey(target.provider, target.model))
    return mergeAdaptive(this.adaptive, override)
  }

  /**
   * Effective adaptive settings for the model this compaction is priced for:
   * the prospective header during a model-switch check, the durable request
   * header otherwise. The summarizer follows the same route.
   * @param {any} agent - agent owning the session.
   * @returns {Record<string, any>} effective adaptive settings.
   */
  _conversationAdaptive(agent) {
    const config = this._activeHeader(agent)?.config
    if (config?.provider && config?.model) {
      return this._adaptiveFor({ provider: config.provider, model: config.model })
    }
    return this.adaptive
  }

  /**
   * Read the checkpoint lineage out of a summarization input.
   *
   * A compacted session's shadowed span opens with the checkpoint the previous
   * round committed, framed in tags. That text is the only durable record of the
   * span, so it is carried rather than regenerated; only the section after its
   * `## Since the Previous Checkpoint` heading is rewritten.
   * @param {any} input - summarization input.
   * @returns {null | {index: number, base: string, delta: string}} lineage, or `null` when absent.
   */
  _carryOf(input) {
    const messages = input.messages ?? []
    // Range selection is head-anchored, so a checkpoint can only ever open the
    // span — after any system messages the replay puts in front of it (DSH 0.3
    // replays the system head as `messages[0]`).
    const index = findCheckpointIndex(messages)
    if (index === -1) return null
    const read = readCheckpoint(checkpointTextOf(messages[index]) ?? '')
    if (read === null) return null
    const { base, delta } = splitDelta(read.inherited)
    return { index, base, delta }
  }

  /**
   * How large a carried checkpoint may grow before it is consolidated.
   *
   * Relative to the span it replaces, so a checkpoint never becomes a material
   * share of the context it was supposed to free, with an absolute ceiling
   * because the ratio alone scales with a 1M-token window.
   * @param {number} shadowedTokens - size of the span being replaced.
   * @param {Record<string, any>} adaptive - effective adaptive settings.
   * @returns {number} budget in tokens.
   */
  _deltaBudget(shadowedTokens, adaptive) {
    const cap = adaptive.carryMaxTokens > 0 ? adaptive.carryMaxTokens : Number.POSITIVE_INFINITY
    const share = Math.floor(Math.max(0, shadowedTokens) * adaptive.carryRatio)
    return Math.max(1024, Math.min(cap, share))
  }

  /**
   * Summarization hook shared with the base backend.
   *
   * Two shapes of work, chosen by what the input already contains:
   *
   * - the shadowed span carries a checkpoint: carry that checkpoint through
   *   untouched and ask one call for a `## Since the Previous Checkpoint`
   *   section. Only that section is ever rewritten, so a session compacted ten
   *   times paraphrases its first checkpoint once rather than ten times.
   * - no checkpoint yet, or the carried one outgrew its budget: one
   *   consolidated rewrite under the eight-section format.
   *
   * A request that does not fit the summary model is digested in parts sized
   * from that model's own budget and folded back into one checkpoint; the
   * multi-call result is deliberately *unmarked* (`llmStreamCall` absent),
   * because the contract reserves that marker for exactly one
   * `ctx.llm.stream()` call.
   *
   * @param {any} input - replayed conversation prefix to condense.
   * @param {any} agent - routed model, session, and tool history.
   * @param {AbortSignal} [signal] - cancellation forwarded to every call.
   * @returns {Promise<any>} summary blocks and the call envelope.
   */
  async summarize(input, agent, signal) {
    const adaptive = this._conversationAdaptive(agent)
    const carry = adaptive.carry ? this._carryOf(input) : null
    const outcome = carry === null
      ? { result: await this._summarizeWhole(input, agent, signal), carried: false }
      : await this._summarizeCarried(input, carry, adaptive, agent, signal)
    return this._enforceCompressed(outcome.result, input, agent, signal, outcome.carried)
  }

  /**
   * Consolidated path: chunk when the request is too large, otherwise one
   * rewriting call.
   * @param {any} input - summarization input.
   * @param {any} agent - owning agent.
   * @param {AbortSignal | undefined} signal - cancellation.
   * @returns {Promise<any>} summary result.
   */
  async _summarizeWhole(input, agent, signal) {
    if (this.chunk.chunking === 'off') return this._rewrite(input, agent, signal)
    let prepared
    try {
      prepared = await this._chunkPlan(input, agent)
    } catch (error) {
      this._warnOnce('chunk-plan', error)
      return this._rewrite(input, agent, signal)
    }
    if (!prepared.plan.needed) return this._rewrite(input, agent, signal)
    return this._chunkedSummarize(prepared, agent, signal)
  }

  /**
   * Incremental path: keep the inherited checkpoint byte for byte and pay for
   * one delta section instead of a fresh paraphrase of everything.
   *
   * The carried text is read back out of the message the base backend framed
   * last round, tags included, so it is exactly what the model was told to treat
   * as established — nothing in it is regenerated here.
   * @param {any} input - summarization input, whose messages are the shadowed range.
   * @param {{index: number, base: string, delta: string}} carry - the parsed checkpoint lineage.
   * @param {Record<string, any>} adaptive - effective adaptive settings for this route.
   * @param {any} agent - owning agent.
   * @param {AbortSignal | undefined} signal - cancellation.
   * @returns {Promise<{result: any, carried: boolean}>} summary result and whether it kept a checkpoint.
   */
  async _summarizeCarried(input, carry, adaptive, agent, signal) {
    const estimate = (text) => this._estimateText(text)
    const shadowed = this._contentTokens(input)
    const budget = this._deltaBudget(shadowed, adaptive)
    const baseTokens = conservativeTokens(carry.base, estimate(carry.base))
    if (baseTokens >= budget) {
      this.ctx.logger?.info(
        `[compaction-adaptive] carried checkpoint is ${baseTokens} tokens, at its ${budget}-token budget; `
        + 'consolidating it into one rewritten checkpoint',
      )
      return { result: await this._summarizeWhole(input, agent, signal), carried: false }
    }

    // The delta only has to describe material the checkpoint does not cover, so
    // that — not the whole shadowed span — decides whether it must be chunked.
    const fresh = {
      ...input,
      messages: (input.messages ?? []).filter((_, index) => index !== carry.index),
    }
    const deltaBudget = Math.max(256, budget - baseTokens)
    let result
    let prepared = null
    if (this.chunk.chunking !== 'off') {
      try {
        prepared = await this._chunkPlan(fresh, agent)
      } catch (error) {
        this._warnOnce('chunk-plan', error)
      }
    }
    if (prepared?.plan.needed === true) {
      result = await this._chunkedSummarize(prepared, agent, signal, { ...carry, deltaBudget })
    } else {
      const target = this._summarizationTarget(agent)
      const reply = await this._callDelta(input, carry, deltaBudget, target, agent, signal)
      result = {
        summary: [{ type: 'text', text: this._applyDelta(reply.text, carry) }],
        provider: target.provider,
        model: target.model,
        maxTokens: target.maxTokens,
        ...reply.usage === undefined ? {} : { usage: reply.usage },
      }
    }

    const composed = result.summary.map((block) => block.text).join('\n')
    const composedTokens = conservativeTokens(composed, estimate(composed))
    if (composedTokens > budget) {
      this.ctx.logger?.info(
        `[compaction-adaptive] carried checkpoint grew to ${composedTokens} tokens, past its ${budget}-token budget; `
        + 'consolidating it into one rewritten checkpoint',
      )
      return { result: await this._summarizeWhole(input, agent, signal), carried: false }
    }
    return { result, carried: true }
  }

  /**
   * Compose the committed checkpoint from a raw model answer.
   *
   * A model that ignores the delta instruction and writes a whole checkpoint is
   * accepted as one: grafting eight sections under a delta heading would be
   * worse than the paraphrase it just paid for.
   * @param {string} text - raw model output.
   * @param {{base: string}} carry - the inherited checkpoint.
   * @returns {string} checkpoint body, without tags.
   */
  _applyDelta(text, carry) {
    return applyReply(text, carry).checkpoint
  }

  /**
   * One rewriting call: the model sees the replayed prefix and is asked for a
   * whole checkpoint under the eight-section format.
   * @param {any} input - summarization input.
   * @param {any} agent - owning agent.
   * @param {AbortSignal | undefined} signal - cancellation.
   * @returns {Promise<any>} summary result.
   */
  async _rewrite(input, agent, signal) {
    const target = this._summarizationTarget(agent)
    const messages = [
      ...(input.messages ?? []),
      instructionMessage(checkpointInstruction()),
    ]
    const completion = await streamCompletion(
      (options) => this.ctx.llm.stream(options),
      this._callOptions(input, target, agent, signal),
      messages,
      { BlockAssembler, LlmError },
    )
    const text = stripFraming(completion.text)
    if (text.length === 0) throw new Error('summarization produced no text')
    return {
      summary: [{ type: 'text', text }],
      rawOutput: completion.blocks,
      llmStreamCall: true,
      provider: target.provider,
      model: target.model,
      maxTokens: target.maxTokens,
      ...completion.usage === undefined ? {} : { usage: completion.usage },
    }
  }

  /**
   * One incremental call: the model sees the replayed prefix (checkpoint
   * included, which keeps the provider's prefix cache warm) and is asked only
   * for the delta section.
   * @param {any} input - summarization input.
   * @param {{delta: string}} carry - the inherited checkpoint.
   * @param {number} budgetTokens - ceiling for the delta section.
   * @param {any} target - summarization route.
   * @param {any} agent - owning agent.
   * @param {AbortSignal | undefined} signal - cancellation.
   * @returns {Promise<{text: string, usage: any}>} raw model output and its token usage.
   */
  async _callDelta(input, carry, budgetTokens, target, agent, signal) {
    const messages = [
      ...(input.messages ?? []),
      instructionMessage(deltaInstruction({ budgetTokens, hasDelta: carry.delta.length > 0 })),
    ]
    return this._withRetries(signal, async () => {
      const completion = await streamCompletion(
        (options) => this.ctx.llm.stream(options),
        this._callOptions(input, target, agent, signal),
        messages,
        { BlockAssembler, LlmError },
      )
      return { text: completion.text, usage: completion.usage }
    })
  }

  /**
   * Generate options shared by the summarization calls, mirroring the base
   * backend: same provider, tools, and system head, so the call is a prefix of
   * the conversation's own request.
   * @param {any} input - summarization input.
   * @param {any} target - summarization route.
   * @param {any} agent - owning agent.
   * @param {AbortSignal | undefined} signal - cancellation.
   * @returns {Record<string, any>} options without messages.
   */
  _callOptions(input, target, agent, signal) {
    return {
      provider: target.provider,
      model: target.model,
      ...input.system === undefined ? {} : { system: input.system },
      ...input.tools === undefined ? {} : { tools: [...input.tools] },
      // DSH 0.3's own summarization call forwards the tool history; mirror it
      // when the session exposes it so the auxiliary call stays a genuine
      // prefix of the conversation's request.
      ...(typeof agent.session?.toolHistory === 'function' ? { toolHistory: agent.session.toolHistory() } : {}),
      maxTokens: target.maxTokens,
      ...agent.session?.id === undefined ? {} : { sessionId: agent.session.id },
      purpose: 'compaction',
      ...signal === undefined ? {} : { signal },
    }
  }

  /**
   * Reject a summary that is not meaningfully smaller than what it shadows.
   *
   * The base engine fails the compaction in that case — correctly, since such a
   * summary buys nothing and can even grow the request — but a small shadowed
   * range plus a generous budget makes it likely, so compress the summary once
   * under a hard target before returning. Anything unexpected keeps the original
   * result: this pass may only improve, never break, a working summary.
   * @param {any} result - result from {@link summarize}.
   * @param {any} input - summarization input, whose messages are the shadowed range.
   * @param {any} agent - owning agent.
   * @param {AbortSignal | undefined} signal - cancellation.
   * @param {boolean} [carried] - whether the summary kept an inherited checkpoint verbatim.
   * @returns {Promise<any>} the result to commit.
   */
  async _enforceCompressed(result, input, agent, signal, carried = false) {
    if (result === null || result === undefined) return result
    const blocks = Array.isArray(result.summary) ? result.summary : []
    const text = blocks.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n').trim()
    if (text === '') return result

    const estimate = (value) => this._estimateText(value)
    const summaryTokens = conservativeTokens(text, estimate(text))
    const shadowed = this._contentTokens(input)
    const target = this._summarizationTarget(agent)
    const key = routeKey(target.provider, target.model)
    const plan = planShrink({
      shadowedTokens: shadowed,
      ratio: this.shrinkRatios.get(key) ?? this.shrink.ratioInit,
      config: this.shrink,
    })
    if (!satisfiesShrink({ summaryTokens, shadowedTokens: shadowed, config: this.shrink })) {
      if (carried) {
        // A carried checkpoint is never re-paraphrased here: the whole point of the
        // delta path is that the inherited text is not regenerated. If what it
        // inherited is already as large as its own span, the compaction cannot pay
        // for itself and the base guard should reject it.
        this.ctx.logger?.info(
          `[compaction-adaptive] carried checkpoint (${summaryTokens} tokens) is not smaller than `
          + `its span (${shadowed}); leaving it to the size guard`,
        )
        return result
      }
      if (!plan.attempt) {
        // Nothing to gain, so nothing to spend: attempting here is what used to
        // produce a summary as long as its own source and fail the base guard.
        this.ctx.logger?.info(
          `[compaction-adaptive] not worth compacting: shadowed ${shadowed} tokens, `
          + `summary already ${summaryTokens} (${plan.reason})`,
        )
        return result
      }
      this.ctx.logger?.info(
        `[compaction-adaptive] summary ${summaryTokens} tokens is not smaller enough than the shadowed ${shadowed}; `
        + `ratio ${plan.ratio.toFixed(2)} -> budgets ${plan.budgets.join(', ')}`,
      )
    } else {
      return result
    }

    const stream = (options) => this.ctx.llm.stream(options)
    const base = {
      provider: target.provider,
      model: target.model,
      ...agent.session?.id === undefined ? {} : { sessionId: agent.session.id },
      purpose: 'compaction',
      ...signal === undefined ? {} : { signal },
    }

    let best = { tokens: summaryTokens, text }
    for (const budget of plan.budgets) {
      let condensed
      try {
        condensed = await this._withRetries(signal, () => streamText(
          stream,
          { ...base, maxTokens: budget },
          mergeMessages(null, [text, condenseInstruction(budget, best.tokens)]),
          { BlockAssembler, LlmError },
        ))
      } catch (error) {
        this._warnOnce('condense', error)
        break
      }
      const candidate = typeof condensed === 'string' ? condensed.trim() : ''
      if (candidate === '') continue
      const tokens = conservativeTokens(candidate, estimate(candidate))
      if (tokens >= best.tokens) continue
      best = { tokens, text: candidate, raw: [{ type: 'text', text: candidate }] }
      if (satisfiesShrink({ summaryTokens: tokens, shadowedTokens: shadowed, config: this.shrink })) break
    }

    if (best.raw === undefined) return result
    this.shrinkRatios.set(key, learnRatio(this.shrinkRatios.get(key) ?? this.shrink.ratioInit, {
      observedRatio: best.tokens / Math.max(1, shadowed),
      config: this.shrink,
    }))
    this.ctx.logger?.info(
      `[compaction-adaptive] condensed summary ${summaryTokens} -> ${best.tokens} tokens `
      + `(${Math.round((best.tokens / Math.max(1, shadowed)) * 100)}% of shadowed, ratio now ${this.shrinkRatios.get(key).toFixed(2)})`,
    )
    // Our own call replaces the base one, so the result must not claim a single
    // base stream call: an unmarked result stores `rawOutput` only.
    const { llmStreamCall: _dropped, ...rest } = result
    return {
      ...rest,
      summary: [{ type: 'text', text: best.text }],
      rawOutput: best.raw,
    }
  }

  /**
   * Conservative token count of the content a summarization call shadows.
   * @param {any} input - summarization input.
   * @returns {number} estimated tokens.
   */
  _contentTokens(input) {
    const { system, parts } = projectMessages(input.messages ?? [])
    const estimate = (value) => this._estimateText(value)
    let total = system === null ? 0 : conservativeTokens(system, estimate(system))
    for (const part of parts) total += conservativeTokens(part, estimate(part))
    return total
  }

  /**
   * Measure the single-shot request and derive the chunk budgets from the model
   * that will summarize it.
   * @param {any} input - summarization input.
   * @param {any} agent - owning agent.
   * @returns {Promise<{target: any, system: string | null, parts: string[], capacity: any, contentTokens: number, contentBytes: number, plan: any}>} plan.
   */
  async _chunkPlan(input, agent) {
    const target = this._summarizationTarget(agent)
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model)
    // A checkpoint arrives framed in tags the digest model would otherwise treat
    // as prose; its body is all a digest needs.
    const { system, parts } = projectMessages((input.messages ?? []).map(sanitizeCheckpointMessage))
    const estimate = (text) => this._estimateText(text)
    const systemTokens = system === null ? 0 : conservativeTokens(system, estimate(system))
    let contentTokens = systemTokens
    let contentBytes = system === null ? 0 : utf8Bytes(system)
    for (const part of parts) {
      contentTokens += conservativeTokens(part, estimate(part))
      contentBytes += utf8Bytes(part) + 1
    }
    const toolsBytes = input.tools === undefined ? 0 : utf8Bytes(JSON.stringify(input.tools))
    const capacity = {
      window: info?.context?.contextWindow ?? 0,
      reservedTokens: target.reserveTokens ?? 0,
      overheadTokens: systemTokens + this._estimateText(mergeInstruction(0)) + Math.ceil(toolsBytes / 3),
    }
    const plan = planChunking({
      contentTokens,
      contentBytes,
      capacity,
      config: this.chunk,
      scale: this._scaleFor(target),
    })
    return { target, system, parts, capacity, contentTokens, contentBytes, plan }
  }

  /**
   * Digest the shadowed content in parts, then fold the digests into one
   * checkpoint — shrinking the parts and retrying when the route rejects a
   * request as too large, and recovering the learned capacity after success.
   * @param {any} prepared - measured plan from {@link _chunkPlan}.
   * @param {any} agent - owning agent.
   * @param {AbortSignal | undefined} signal - cancellation.
   * @param {null | {base: string, delta: string}} [carry] - inherited checkpoint, when folding a delta.
   * @returns {Promise<any>} unmarked summary result.
   */
  async _chunkedSummarize(prepared, agent, signal, carry = null) {
    const { target, system, parts, capacity, contentTokens, contentBytes } = prepared
    const key = routeKey(target.provider, target.model)
    const stream = (options) => this.ctx.llm.stream(options)
    const base = {
      provider: target.provider,
      model: target.model,
      sessionId: agent.session?.id,
      purpose: 'compaction',
      ...signal === undefined ? {} : { signal },
    }
    const estimate = (text) => this._estimateText(text)

    let attempt = 0
    for (;;) {
      const plan = planChunking({
        contentTokens,
        contentBytes,
        capacity,
        config: this.chunk,
        scale: this._scaleFor(target),
      })
      const chunks = packByBudget(
        parts,
        { tokenBudget: plan.partTokenBudget, byteBudget: plan.partByteBudget },
        estimate,
      )
      if (chunks.length === 0) throw new Error('chunked summarization: the shadowed span has no text content')

      this.ctx.logger?.info(
        `[compaction-adaptive] chunked summary (${plan.reason}): ${chunks.length} parts `
        + `<= ${plan.partTokenBudget} tokens / ${plan.partByteBudget} B each, `
        + `concurrency ${this.chunk.chunkConcurrency}, capacity scale ${(plan.scale * 100).toFixed(0)}%`,
      )

      try {
        const digests = await mapLimit(chunks, this.chunk.chunkConcurrency, (text, index) => (
          this._withRetries(signal, (label) => this._call(stream, base, text, index, chunks.length, system, label))
        ))
        signal?.throwIfAborted()
        const folded = await this._fold(target, system, digests, capacity, signal, base, carry)
        const merged = carry === null ? folded : this._applyDelta(folded, carry)
        const recovered = nextScale(this._scaleFor(target), 'recover', this.chunk)
        this.scales.set(key, recovered)
        recordScaleChange(this.scaleSeries, { at: Date.now(), scale: recovered, reason: 'recover' })
        recordChunkRun(this.chunkRuns, {
          at: Date.now(),
          provider: target.provider,
          model: target.model,
          parts: chunks.length,
          tokens: contentTokens,
          bytes: contentBytes,
          scale: plan.scale,
        })
        this.ctx.logger?.info(
          `[compaction-adaptive] chunked summary done: ${chunks.length} digests folded into ${merged.length} chars`,
        )
        const summary = [{ type: 'text', text: merged }]
        return {
          summary,
          rawOutput: summary,
          provider: target.provider,
          model: target.model,
          maxTokens: this.chunk.mergeMaxTokens,
        }
      } catch (error) {
        if (signal?.aborted) throw error
        if (!isSizeFailure(error) || attempt >= this.chunk.chunkShrinkAttempts) throw error
        attempt += 1
        const next = nextScale(this._scaleFor(target), 'shrink', this.chunk)
        this.scales.set(key, next)
        recordScaleChange(this.scaleSeries, { at: Date.now(), scale: next, reason: 'shrink' })
        this.ctx.logger?.warn(
          `[compaction-adaptive] ${key} rejected a chunked request (${error instanceof Error ? error.message : String(error)}); `
          + `shrinking capacity to ${(next * 100).toFixed(0)}% and retrying`,
        )
      }
    }
  }

  /**
   * One digest call for a packed part.
   * @param {(options: any) => AsyncIterable<any>} stream - LLM stream factory.
   * @param {Record<string, any>} base - shared generate options.
   * @param {string} text - packed part text.
   * @param {number} index - part index.
   * @param {number} total - part count.
   * @param {string | null} system - replayed system head.
   * @param {string} label - retry label.
   * @returns {Promise<string>} digest text.
   */
  async _call(stream, base, text, index, total, system, label) {
    try {
      return await streamText(
        stream,
        { ...base, maxTokens: this.chunk.chunkMaxTokens },
        digestMessages(system, text, index, total),
        { BlockAssembler, LlmError },
      )
    } catch (error) {
      throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
  }

  /**
   * Fold digests into the structured checkpoint, grouping them first when the
   * digests themselves no longer fit one request.
   * @param {any} target - summarization route.
   * @param {string | null} system - replayed system head.
   * @param {string[]} digests - per-part notes.
   * @param {any} capacity - summarizer capacity.
   * @param {AbortSignal | undefined} signal - cancellation.
   * @param {Record<string, any>} base - shared generate options.
   * @param {null | {base: string, delta: string}} [carry] - inherited checkpoint, when folding a delta.
   * @returns {Promise<string>} checkpoint text (a delta body when `carry` is set).
   */
  async _fold(target, system, digests, capacity, signal, base, carry = null) {
    const stream = (options) => this.ctx.llm.stream(options)
    const foldBudget = Math.max(
      1_024,
      Math.floor(
        Math.max(0, capacity.window - capacity.reservedTokens - capacity.overheadTokens)
        * (this.chunk.chunkSizing === 'fixed' ? 1 : this.chunk.chunkSingleShotRatio)
        * this._scaleFor(target),
      ),
    )
    let notes = digests
    for (let round = 0; round < 3; round += 1) {
      const estimate = (text) => this._estimateText(text)
      const total = notes.reduce((sum, note) => sum + conservativeTokens(note, estimate(note)), 0)
      if (total <= foldBudget) break
      const groups = packByBudget(
        notes,
        { tokenBudget: Math.max(1_024, Math.floor(foldBudget * 0.5)), byteBudget: this.chunk.chunkBytes },
        estimate,
      )
      if (groups.length >= notes.length) break
      this.ctx.logger?.info(
        `[compaction-adaptive] digests (${total} tokens) exceed the fold budget ${foldBudget}; `
        + `condensing ${notes.length} → ${groups.length} in round ${round + 1}`,
      )
      notes = await mapLimit(groups, this.chunk.chunkConcurrency, (text, index) => (
        this._withRetries(signal, (label) => this._call(stream, base, text, index, groups.length, system, label))
      ))
      signal?.throwIfAborted()
    }
    return this._withRetries(signal, () => streamText(
      stream,
      { ...base, maxTokens: this.chunk.mergeMaxTokens },
      mergeMessages(
        system,
        notes,
        carry === null
          ? undefined
          : deltaInstruction({
            budgetTokens: carry.deltaBudget ?? this.chunk.mergeMaxTokens,
            hasDelta: carry.delta.length > 0,
          }),
      ),
      { BlockAssembler, LlmError },
    ))
  }

  /**
   * Conservative token estimate for arbitrary text.
   * @param {string} text - measured text.
   * @returns {number} tokens.
   */
  _estimateText(text) {
    const meter = this.ctx.tokenMeter
    if (typeof meter?.estimateMessage === 'function') {
      try {
        return meter.estimateMessage({ role: 'user', content: [{ type: 'text', text }] })
      } catch {
        // Fall through to the character heuristic below.
      }
    }
    return Math.ceil(text.length / 3)
  }

  /**
   * Learned capacity multiplier for a route.
   * @param {{provider: string, model: string}} target - summarization route.
   * @returns {number} multiplier in [chunkMinScale, 1].
   */
  _scaleFor(target) {
    const scale = this.scales.get(routeKey(target.provider, target.model))
    return Number.isFinite(scale) ? scale : 1
  }

  /**
   * Resolve the summarization route and budget.
   *
   * `summarizationRoute` decides which model summarizes:
   *
   * - `session` (default): the model the session is actually routed to. It
   *   produced the conversation, so it reads its own history most faithfully,
   *   and the call reuses that provider's prefix cache instead of paying a
   *   second provider for the same prefix. During a model-switch check that is
   *   the model being switched TO (the active header), not the durable one.
   *   A configured `summarizationProvider` pair is then only used for a session
   *   that has no routed model at all.
   * - `configured`: the explicit pair wins, as `compaction-basic` resolves it.
   *
   * @param {any} agent - owning agent.
   * @returns {{provider: string, model: string, maxTokens: number, reserveTokens: number}} target.
   */
  _summarizationTarget(agent) {
    const routed = this._activeHeader(agent)?.config
    const conversation = routed?.provider && routed?.model
      ? { provider: routed.provider, model: routed.model }
      : agent.options?.provider && agent.options?.model
        ? { provider: agent.options.provider, model: agent.options.model }
        : undefined
    const policy = conversation === undefined ? this.config : this._policyFor(conversation)
    const configured = policy.summarizationProvider
      ? { provider: policy.summarizationProvider, model: policy.summarizationModel }
      : undefined
    const resolved = pickSummarizer(conversation, configured, this._conversationAdaptive(agent).summarizationRoute)
    if (resolved === undefined) {
      throw new Error('compaction: no provider/model available to summarize with')
    }
    return {
      provider: resolved.provider,
      model: resolved.model,
      // Output cap of the rewriting call (the base backend's `maxTokens`), and
      // the reservation the chunk planner must leave for its own fold.
      maxTokens: policy.maxTokens ?? this.chunk.mergeMaxTokens,
      reserveTokens: this.chunk.mergeMaxTokens,
    }
  }

  /**
   * Read the effective policy for one routed model (explicit entry over the
   * service defaults), without re-planning it.
   * @param {{provider: string, model: string}} target - routed model.
   * @returns {Record<string, any>} effective policy fields.
   */
  _policyFor(target) {
    const entry = (this.config.modelPolicies ?? []).find((policy) => (
      policy.provider === target.provider && policy.model === target.model
    ))
    return {
      summarizationProvider: entry?.summarizationProvider ?? this.config.summarizationProvider,
      summarizationModel: entry?.summarizationModel ?? this.config.summarizationModel,
      maxTokens: entry?.maxTokens ?? this.config.maxTokens,
    }
  }

  /**
   * Retry one call a bounded number of times, never past cancellation.
   * @param {AbortSignal | undefined} signal - cancellation.
   * @param {(label: string) => Promise<any>} run - call to attempt.
   * @returns {Promise<any>} the successful result.
   */
  async _withRetries(signal, run) {
    let attempt = 0
    for (;;) {
      signal?.throwIfAborted()
      try {
        return await run(attempt === 0 ? 'chunk summarization' : `chunk summarization (retry ${attempt})`)
      } catch (error) {
        signal?.throwIfAborted()
        if (attempt >= this.chunk.chunkRetries) throw error
        attempt += 1
      }
    }
  }

  /**
   * Build the read-only snapshot the insight panel renders.
   *
   * Pure projection: reads the same measurement the pressure gate uses, the
   * plan the engine would install for the current route, the chunk budgets the
   * summary model implies, and the durable `compaction/*` events. Nothing is
   * written, so a panel may poll it.
   * @param {any} agent - agent whose session is being described.
   * @returns {Promise<object>} panel snapshot.
   */
  async insight(agent) {
    const session = agent?.session
    const header = session?.requestHeader?.()
    const routed = header?.config
    const measurement = this.ctx.tokenMeter.measure(session, header)
    const state = this._state(session)

    const conversation = routed?.provider && routed?.model
      ? { provider: routed.provider, model: routed.model }
      : agent?.options?.provider && agent?.options?.model
        ? { provider: agent.options.provider, model: agent.options.model }
        : undefined

    const conversationInfo = conversation === undefined
      ? undefined
      : await this.ctx.llm.resolveModelInfo(conversation.provider, conversation.model)
    const conversationWindow = conversationInfo?.context?.contextWindow ?? 0
    const reserved = routed?.maxTokens ?? conversationInfo?.defaultMaxTokens ?? 0
    const adaptive = conversation === undefined ? this.adaptive : this._adaptiveFor(conversation)
    const plan = conversationWindow > 0
      ? planPolicy({
        contextWindow: conversationWindow,
        reservedTokens: reserved,
        growthTokens: state.growth,
        adaptive,
        profile: adaptive.profile,
      })
      : null

    const summaryTarget = this._summarizationTarget(agent)
    const summaryInfo = await this.ctx.llm.resolveModelInfo(summaryTarget.provider, summaryTarget.model)
    const capacity = {
      window: summaryInfo?.context?.contextWindow ?? 0,
      reservedTokens: summaryTarget.reserveTokens ?? 0,
      overheadTokens: this._overheadTokens(agent, header),
    }
    const scale = this._scaleFor(summaryTarget)
    const records = summarizeCompactions(this._eventsOf(session), 20)

    return {
      at: Date.now(),
      conversation: conversation ?? null,
      conversationWindow,
      summaryRoute: { provider: summaryTarget.provider, model: summaryTarget.model },
      budget: budgetSnapshot({ plan, measurement, adaptive }),
      chunk: chunkSnapshot({ chunkConfig: this.chunk, capacity, scale }),
      compactions: records,
      compactionTotals: compactionTotals(records),
      chunkRuns: this.chunkRuns.slice().reverse(),
      scaleSeries: this.scaleSeries.slice(),
      growth: { ema: Math.round(state.growth), cooldown: state.cooldown },
    }
  }

  /**
   * Read a session's events without depending on an events collection.
   * @param {any} session - session to read.
   * @returns {any[]} events in log order.
   */
  _eventsOf(session) {
    const events = []
    const end = session?.seq ?? 0
    for (let seq = 0; seq < end; seq += 1) {
      const event = session.eventAt?.(seq)
      if (event !== undefined) events.push(event)
    }
    return events
  }

  /**
   * Estimate the fixed overhead a summarization request carries: the replayed
   * system head, the instruction, and the tool schemas.
   * @param {any} agent - owning agent.
   * @param {any} header - latest request header.
   * @returns {number} overhead tokens.
   */
  _overheadTokens(agent, header) {
    let systemTokens = 0
    try {
      const head = agent?.session?.eventAt?.(0)
      const message = head === undefined ? null : agent.session.deriveEventMessage(head)
      const text = message === null
        ? ''
        : (message.content ?? [])
          .filter((block) => block?.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
      if (text.length > 0) systemTokens = conservativeTokens(text, this._estimateText(text))
    } catch {
      // A session whose head does not project (custom seed) contributes no system prompt.
    }
    const toolsBytes = header?.tools === undefined ? 0 : utf8Bytes(JSON.stringify(header.tools))
    return systemTokens + this._estimateText(mergeInstruction(0)) + Math.ceil(toolsBytes / 3)
  }

  /**
   * Record one routed model's adaptive budget without discarding the explicit
   * routing a user configured for that model (its summarization target, for
   * instance, which must survive re-planning).
   * @param {{provider: string, model: string}} target - routed model.
   * @param {any} plan - planned budget.
   */
  _installPlan(target, plan) {
    const current = this.config
    const policies = current.modelPolicies ?? []
    const existing = policies.find((policy) => (
      policy.provider === target.provider && policy.model === target.model
    ))
    /** @type {Record<string, any>} */
    const entry = { ...existing, provider: target.provider, model: target.model }
    delete entry.retainRatio
    entry.thresholdRatio = plan.thresholdRatio
    entry.headroomTokens = plan.headroomTokens
    entry.retainTokens = plan.retainTokens

    const others = policies.filter((policy) => (
      policy.provider !== target.provider || policy.model !== target.model
    ))
    const next = [...others, entry].slice(-MAX_POLICY_ENTRIES)
    // The base engine re-reads `config` at every decision and at summary time,
    // so replacing the resolved value is enough and leaves no cross-agent state.
    this.config = { ...current, modelPolicies: next }
  }

  /**
   * Whether this compaction can pay for itself at all.
   *
   * Range selection is head-anchored and never eats into the retained tail, so
   * the most a compaction can remove is everything before that tail. When the
   * span holds little more than the previous checkpoint, the only thing a call
   * can do is paraphrase the single durable record of the session: it costs a
   * full request, loses detail, and leaves the session just as full. Skipping is
   * the honest answer; if the request then overflows, the overflow path
   * compacts the tail too and makes real progress.
   * @param {any} agent - agent requesting the compaction.
   * @param {'pressure' | 'context-overflow'} trigger - why policy is asking.
   * @param {{plan: any, measurement: any}} planned - current plan and measurement.
   * @returns {null | {reason: string, material: number, reducible: number, carried: number}} why to hold.
   */
  _holdReason(agent, trigger, planned) {
    const configured = this._conversationAdaptive(agent).minFreshTokens
    if (!(configured > 0)) return null
    // On a small window an absolute floor would be most of the budget, so the
    // floor is capped at a fifth of the trigger: the checkpoint-only case still
    // has zero material to remove, which is the case this guard exists for.
    const threshold = planned.plan?.thresholdTokens ?? 0
    const floor = Math.min(configured, Math.max(256, Math.round(threshold * 0.2)))
    if (!(floor > 0)) return null
    const nodes = planned.measurement?.nodes ?? []
    if (nodes.length === 0) return null
    const total = planned.measurement.totalTokens ?? 0
    const last = nodes[nodes.length - 1]?.tokens ?? 0
    const retain = trigger === 'context-overflow' ? 0 : planned.plan?.retainTokens ?? 0
    // An upper bound on any head-anchored trim: the base keeps the shortest
    // suffix whose price reaches `retain`, so at least `max(retain, last)` stays.
    const reducible = total - Math.max(retain, last)
    const carried = this._leadingCheckpointTokens(agent, nodes)
    const material = reducible - carried
    if (material >= floor) return null
    return {
      reason: carried > 0
        ? 'nothing new outside the previous checkpoint'
        : 'nothing worth removing',
      material: Math.max(0, material),
      reducible: Math.max(0, reducible),
      carried,
    }
  }

  /**
   * Price the leading surface node when it is a checkpoint this backend wrote.
   * @param {any} agent - agent owning the session.
   * @param {{seq: number, tokens: number}[]} nodes - priced surface nodes.
   * @returns {number} its tokens, or 0 when the surface does not open with one.
   */
  _leadingCheckpointTokens(agent, nodes) {
    const first = nodes[0]
    if (first === undefined) return 0
    try {
      const event = agent.session?.eventAt?.(first.seq)
      if (event === undefined) return 0
      const text = checkpointTextOf(agent.session.deriveEventMessage(event))
      return text !== null && isCheckpointText(text) ? first.tokens : 0
    } catch {
      return 0
    }
  }

  /**
   * Skip a step immediately after a compaction unless the surface has climbed
   * back past the threshold with a margin: this is what stops two summarization
   * attempts from trading a few tokens back and forth.
   * @param {{plan: any, measurement: any}} planned - current plan and measurement.
   * @param {{cooldown: number}} state - session observation state.
   * @returns {boolean} whether to hold this step.
   */
  _shouldHold(planned, state) {
    if (state.cooldown <= 0) return false
    state.cooldown -= 1
    const margin = planned.adaptive?.thrashMargin ?? this.adaptive.thrashMargin
    return planned.measurement.totalTokens < planned.plan.thresholdTokens * margin
  }

  /**
   * Read or create the derived per-session observation state.
   * @param {object} session - measured session.
   * @returns {{ growth: number, last: number | undefined, cooldown: number, hold: string | undefined }} state.
   */
  _state(session) {
    let state = this.sessions.get(session)
    if (state === undefined) {
      state = { ...EMPTY_STATE }
      this.sessions.set(session, state)
    }
    return state
  }

  /**
   * Log one warning per key; a missing window declaration must not repeat on
   * every step of a long turn.
   * @param {string} key - deduplication key.
   * @param {unknown} error - failure to report.
   */
  _warnOnce(key, error) {
    const message = error instanceof Error ? error.message : String(error)
    if (this.warned.get(key) === message) return
    this.warned.set(key, message)
    this.ctx.logger?.warn(`[compaction-adaptive] ${key}: ${message}`)
  }
}

export { ADAPTIVE_KEYS }
