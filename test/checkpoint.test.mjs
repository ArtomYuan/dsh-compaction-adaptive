/**
 * Checks for checkpoint lineage: reading the previous checkpoint, carrying it,
 * and writing only the delta.
 * Run: ELECTRON_RUN_AS_NODE=1 "<dsh node>" test/checkpoint.test.mjs
 */
import assert from 'node:assert/strict'
import {
  CHECKPOINT_CLOSE,
  CHECKPOINT_OPEN,
  CHECKPOINT_SECTIONS,
  DELTA_HEADING,
  applyReply,
  checkpointInstruction,
  checkpointTextOf,
  composeCheckpoint,
  deltaInstruction,
  findCheckpointIndex,
  instructionMessage,
  isCheckpointMessage,
  isCheckpointText,
  looksLikeWholeCheckpoint,
  readCheckpoint,
  sanitizeCheckpointMessage,
  splitDelta,
  stripFraming,
} from '../lib/checkpoint.js'

/** The preamble the base backend puts in front of every checkpoint it commits. */
const PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

/** Build a wire message whose blocks are framed the way the base backend frames them. */
const framed = (body) => ({
  role: 'user',
  content: [
    { type: 'text', text: `${PREAMBLE}\n\n${CHECKPOINT_OPEN}` },
    { type: 'text', text: body },
    { type: 'text', text: CHECKPOINT_CLOSE },
  ],
})

const body = '## Primary Request and Intent\n- ship the fix\n\n## Next Step\n- run the suite'

// --- reading one message ------------------------------------------------------
assert.equal(checkpointTextOf({ role: 'user', content: [{ type: 'text', text: 'hi' }] }), 'hi')
assert.equal(checkpointTextOf({ role: 'user', content: [] }), null)
assert.equal(checkpointTextOf({ role: 'assistant', content: [{ type: 'tool-call', name: 'x' }] }), null)
assert.equal(checkpointTextOf(undefined), null)

// A framed checkpoint is recognised; ordinary conversation and a tool result are not.
assert.equal(isCheckpointMessage(framed(body)), true)
assert.equal(isCheckpointMessage({ role: 'user', content: [{ type: 'text', text: 'plain words' }] }), false)
assert.equal(isCheckpointText(`${CHECKPOINT_OPEN}\nanything`), true)
assert.equal(isCheckpointText(`${PREAMBLE}\n\nno tags at all`), true)
assert.equal(isCheckpointText(''), false)

// --- the body survives the framing, and only the body -------------------------
const read = readCheckpoint(checkpointTextOf(framed(body)))
assert.equal(read.framed, true)
assert.equal(read.inherited, body)
assert.equal(readCheckpoint(checkpointTextOf(framed(body))).inherited.includes(CHECKPOINT_OPEN), false)
assert.equal(readCheckpoint(checkpointTextOf({ role: 'user', content: [{ type: 'text', text: PREAMBLE }] })), null,
  'a preamble with no body is not a checkpoint')
const lostTags = readCheckpoint(`${PREAMBLE}\n\n${body}`)
assert.equal(lostTags.framed, false)
assert.equal(lostTags.inherited, body, 'a checkpoint whose tags were lost still yields its body')

// --- the delta section is the only part that is ever rewritten ----------------
const withDelta = composeCheckpoint(body, '- the suite is green now')
assert.ok(withDelta.startsWith(body), 'the inherited part must be byte-identical')
assert.ok(withDelta.includes(DELTA_HEADING))
const split = splitDelta(withDelta)
assert.equal(split.base, body)
assert.equal(split.delta, '- the suite is green now')
assert.deepEqual(splitDelta(body), { base: body, delta: '' }, 'no heading means no delta')
assert.equal(composeCheckpoint(body, ''), body, 'an empty delta leaves the checkpoint alone')
assert.equal(composeCheckpoint('', '- only a delta'), `${DELTA_HEADING}\n- only a delta`)
assert.equal(splitDelta(composeCheckpoint(split.base, '- second round')).delta, '- second round',
  'a second round replaces the first delta rather than stacking one')

// --- model output never reinstalls the framing ---------------------------------
assert.equal(stripFraming(`a ${CHECKPOINT_OPEN} b ${CHECKPOINT_CLOSE} c`), 'a  b  c',
  'tags are removed in place, never used as delimiters that truncate a summary')
assert.equal(stripFraming(`${PREAMBLE}\n\n${body}`), body)
assert.equal(stripFraming(undefined), '')

const sanitized = sanitizeCheckpointMessage(framed(body))
assert.deepEqual(sanitized.content, [{ type: 'text', text: body }], 'the digest path must not see the framing')
assert.equal(sanitized.role, 'user')
const plain = { role: 'assistant', content: [{ type: 'text', text: 'keep me' }] }
assert.equal(sanitizeCheckpointMessage(plain), plain, 'ordinary messages pass through untouched')

// --- disobedience is detectable, so it can be accommodated ---------------------
assert.equal(looksLikeWholeCheckpoint(body), false, 'two required sections are not a whole checkpoint')
assert.equal(looksLikeWholeCheckpoint([
  '## Primary Request and Intent', '- a',
  '## Files and Code', '- b',
  '## Next Step', '- c',
].join('\n')), true)
assert.equal(looksLikeWholeCheckpoint(`${DELTA_HEADING}\n- only a delta`), false)
assert.equal(looksLikeWholeCheckpoint(''), false)

// --- composing a reply ----------------------------------------------------------
const reply = (text) => applyReply(text, { base: body })

const incremental = reply(`${DELTA_HEADING}\n- tests are green`)
assert.equal(incremental.whole, false)
assert.ok(incremental.checkpoint.startsWith(body), 'the inherited part must survive untouched')
assert.equal(incremental.delta, '- tests are green')

// A reply with no heading is still the delta body.
assert.equal(reply('- just the facts').checkpoint, composeCheckpoint(body, '- just the facts'))

// A model that reproduces the framing anyway must not install it.
const echoed = reply(`${PREAMBLE}\n\n${CHECKPOINT_OPEN}\n${body}\n${CHECKPOINT_CLOSE}`)
assert.ok(!echoed.checkpoint.includes(CHECKPOINT_OPEN), 'the tags must never reach the committed checkpoint')
assert.ok(!echoed.checkpoint.includes('automatically generated checkpoint'))

// A model that rewrites the whole checkpoint is taken at its word.
const rewrite = reply([
  '## Primary Request and Intent', '- a',
  '## Files and Code', '- b',
  '## Next Step', '- c',
].join('\n'))
assert.equal(rewrite.whole, true)
assert.ok(!rewrite.checkpoint.includes(body), 'a whole rewrite replaces the inherited checkpoint')

// A second round replaces the previous delta instead of stacking one.
const round2 = applyReply(`${DELTA_HEADING}\n- and now the suite is green`, { base: splitDelta(incremental.checkpoint).base })
assert.equal(round2.checkpoint.split(DELTA_HEADING).length, 2, 'exactly one delta heading may remain')

// --- finding the checkpoint in a replay -----------------------------------------
const systemMsg = { role: 'system', content: [{ type: 'text', text: 'you are a coding agent' }] }
const plainUser = { role: 'user', content: [{ type: 'text', text: 'hello' }] }

assert.equal(findCheckpointIndex([framed(body), plainUser]), 0, 'the 0.2 layout: the checkpoint opens the replay')
assert.equal(findCheckpointIndex([systemMsg, framed(body), plainUser]), 1,
  'DSH 0.3 replays the system head as messages[0]; the checkpoint is the first non-system message')
assert.equal(findCheckpointIndex([systemMsg, plainUser]), -1, 'no checkpoint in an uncompacted session')
assert.equal(findCheckpointIndex([systemMsg, plainUser, framed(body)]), -1,
  'a checkpoint after real conversation must not be carried: that would drop the messages before it')
assert.equal(findCheckpointIndex([plainUser, framed(body)]), -1)
assert.equal(findCheckpointIndex([]), -1)
assert.equal(findCheckpointIndex(undefined), -1)
assert.equal(findCheckpointIndex([systemMsg]), -1,
  'a system message that merely mentions the tag is not a checkpoint')
assert.equal(findCheckpointIndex([{ role: 'system', content: [{ type: 'text', text: '<compacted-summary>' }] }, framed(body)]), 1,
  'the system head is skipped even if its text mentions the tag')
assert.equal(findCheckpointIndex([{ role: 'system', content: [{ type: 'text', text: '<compacted-summary>' }] }]), -1,
  'a system message carrying the tag is never taken for a checkpoint')

// --- instructions ---------------------------------------------------------------
const delta = deltaInstruction({ budgetTokens: 900, hasDelta: true })
assert.ok(delta.includes(DELTA_HEADING))
assert.match(delta, /at most 900 tokens/)
assert.match(delta, /replaces it and must keep every fact/, 'an existing delta must be merged, not dropped')
assert.match(delta, /Supersedes:/)
assert.ok(!delta.includes(CHECKPOINT_OPEN.slice(0, 8)) || delta.includes('never output'),
  'the delta instruction must forbid the framing tags')
const firstDelta = deltaInstruction({ budgetTokens: 900, hasDelta: false })
assert.match(firstDelta, /Cover the whole span after the checkpoint/)
assert.ok(!firstDelta.includes('replaces it and must keep every fact'))

const whole = checkpointInstruction()
for (const section of CHECKPOINT_SECTIONS) {
  assert.ok(whole.includes(`## ${section}`), `the checkpoint format must keep "${section}"`)
}
assert.ok(whole.indexOf('## Files and Code') > whole.indexOf('## Key Technical Concepts'), 'sections stay in order')
assert.match(whole, /Never output <compacted-summary>/)

assert.deepEqual(instructionMessage('do it'), { role: 'user', content: [{ type: 'text', text: 'do it' }] })

console.log('checkpoint: all checks passed')
