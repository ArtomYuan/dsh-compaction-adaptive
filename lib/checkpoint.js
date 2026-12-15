/**
 * Checkpoint lineage: reading the previous checkpoint out of a summarization
 * input, carrying it forward, and writing only what is new.
 *
 * The base backend summarizes a head-anchored span by replaying it and asking
 * for a fresh eight-section checkpoint. Once a session has been compacted, that
 * span *starts with the checkpoint the previous round produced*, so every
 * further compaction re-paraphrases the whole checkpoint. Facts decay one
 * paraphrase at a time, and the framing the backend wraps around the summary
 * (`<compacted-summary>` … `</compacted-summary>`) is replayed as if it were
 * conversation, so models start reproducing the tags inside the summary.
 *
 * This module makes the lineage explicit instead: the inherited part is carried
 * through byte for byte, and one model call writes only a
 * `## Since the Previous Checkpoint` section. That section is the only text that
 * is ever rewritten, so detail loss is bounded by the delta's own size rather
 * than by how many times the session was compacted.
 *
 * Everything here is pure text work; no Context, Session, or LLM seam.
 *
 * @module dsh-compaction-adaptive/checkpoint
 */

/** Opening tag the base backend frames every checkpoint with. */
export const CHECKPOINT_OPEN = '<compacted-summary>'

/** Closing tag the base backend frames every checkpoint with. */
export const CHECKPOINT_CLOSE = '</compacted-summary>'

/** Heading of the carried-forward section; also its identity when re-reading. */
export const DELTA_HEADING = '## Since the Previous Checkpoint'

/** Sections the checkpoint format requires, in order. */
export const CHECKPOINT_SECTIONS = Object.freeze([
  'Primary Request and Intent',
  'Key Technical Concepts',
  'Files and Code',
  'Errors and Fixes',
  'Pending Jobs',
  'Current Work',
  'Next Step',
  'Critical Context',
])

/** The preamble the base backend puts in front of the opening tag. */
const PREAMBLE = /^\s*This is an automatically generated checkpoint[^\n]*(?:\n+|$)/i

/** Heading line of the delta section, tolerant of spacing and case. */
const DELTA_HEADING_LINE = /^##\s*Since the Previous Checkpoint\s*$/im

/**
 * Concatenate the text blocks of one wire message.
 * @param {any} message - message to read.
 * @returns {string | null} its text, or `null` when it has none.
 */
export function checkpointTextOf(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  const text = content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
  return text.length === 0 ? null : text
}

/**
 * Whether a message carries a checkpoint this plugin wrote (or the base did).
 * @param {any} message - wire message to test.
 * @returns {boolean} true when the message is a checkpoint.
 */
export function isCheckpointMessage(message) {
  const text = checkpointTextOf(message)
  return text !== null && isCheckpointText(text)
}

/**
 * Whether one text is a checkpoint rather than ordinary conversation.
 * @param {string} text - text to test.
 * @returns {boolean} true when it carries the framing this backend adds.
 */
export function isCheckpointText(text) {
  if (typeof text !== 'string') return false
  return text.includes(CHECKPOINT_OPEN) || PREAMBLE.test(text)
}

/**
 * Find the checkpoint that opens a compacted span.
 *
 * DSH 0.3 replays the system prompt as `messages[0]` (role `system`) before the
 * region's own messages, so the checkpoint is no longer literally index 0. Any
 * leading system messages are allowed; a checkpoint after real conversation is
 * not — that belongs to a history this plugin did not produce end to end, and
 * carrying it would silently drop the messages before it.
 * @param {readonly any[]} messages - summarization input messages.
 * @returns {number} index of the checkpoint message, or -1 when absent.
 */
export function findCheckpointIndex(messages) {
  if (!Array.isArray(messages)) return -1
  const index = messages.findIndex((message) => {
    if (message?.role === 'system') return false
    const text = checkpointTextOf(message)
    return text !== null && isCheckpointText(text)
  })
  if (index === -1) return -1
  for (let i = 0; i < index; i += 1) {
    if (messages[i]?.role !== 'system') return -1
  }
  return index
}

/**
 * Read the inherited body out of one checkpoint message.
 *
 * The tags win over the preamble: everything between them is the checkpoint
 * proper, and the preamble is scaffolding the next model does not need. A
 * checkpoint whose tags were lost still yields its body, with the preamble
 * line stripped, because the body is what matters.
 * @param {string} text - message text, framed or not.
 * @returns {{ inherited: string, framed: boolean } | null} body, or `null` when empty.
 */
export function readCheckpoint(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const open = text.indexOf(CHECKPOINT_OPEN)
  const close = text.lastIndexOf(CHECKPOINT_CLOSE)
  let inherited = text
  let framed = false
  if (open !== -1 && close > open) {
    inherited = text.slice(open + CHECKPOINT_OPEN.length, close)
    framed = true
  } else {
    inherited = text.replace(PREAMBLE, '')
  }
  inherited = inherited.trim()
  if (inherited.length === 0) return null
  return { inherited, framed }
}

/**
 * Split a carried checkpoint into the frozen part and the delta section.
 *
 * Only the delta is rewritten on the next round; everything before it is
 * carried byte for byte, which is what stops generation-by-generation drift.
 * @param {string} text - checkpoint body, tags already removed.
 * @returns {{ base: string, delta: string }} the frozen part and the section after the heading.
 */
export function splitDelta(text) {
  if (typeof text !== 'string') return { base: '', delta: '' }
  const match = DELTA_HEADING_LINE.exec(text)
  if (match === null) return { base: text.trim(), delta: '' }
  return {
    base: text.slice(0, match.index).trim(),
    delta: text.slice(match.index + match[0].length).trim(),
  }
}

/**
 * Assemble a checkpoint from its frozen part and one delta section.
 * @param {string} base - everything that must not change.
 * @param {string} delta - the section body (without its heading).
 * @returns {string} the checkpoint body, tags excluded.
 */
export function composeCheckpoint(base, delta) {
  const head = typeof base === 'string' ? base.trim() : ''
  const body = typeof delta === 'string' ? delta.trim() : ''
  if (body.length === 0) return head
  if (head.length === 0) return `${DELTA_HEADING}\n${body}`
  return `${head}\n\n${DELTA_HEADING}\n${body}`
}

/**
 * Remove this backend's own framing from model output.
 *
 * Models that see a framed checkpoint in their input reproduce the tags
 * verbatim; committing that would nest the framing one level deeper on every
 * compaction. Tags are dropped rather than used as delimiters: a mid-text tag
 * must not silently truncate a summary.
 * @param {string} text - raw model output.
 * @returns {string} output without the preamble or the tags.
 */
export function stripFraming(text) {
  if (typeof text !== 'string') return ''
  return text
    .replaceAll(CHECKPOINT_OPEN, '')
    .replaceAll(CHECKPOINT_CLOSE, '')
    .replace(PREAMBLE, '')
    .trim()
}

/**
 * Drop the framing from a checkpoint message, keeping its role and shape.
 *
 * The chunked path projects messages to text and ships them to a digest model,
 * so a framed checkpoint would arrive as ordinary conversation with the tags
 * spelled out. Replacing the message content with its body keeps the digest
 * notes free of scaffolding.
 * @param {any} message - wire message, possibly a checkpoint.
 * @returns {any} the same message, or a text-only stand-in for a checkpoint.
 */
export function sanitizeCheckpointMessage(message) {
  if (!isCheckpointMessage(message)) return message
  const read = readCheckpoint(checkpointTextOf(message) ?? '')
  if (read === null) return message
  return { ...message, content: [{ type: 'text', text: read.inherited }] }
}

/**
 * Whether one text looks like a whole checkpoint rather than a delta section.
 *
 * Used only to survive a disobedient model: if it answers with a full
 * checkpoint, committing that is better than grafting eight sections under a
 * delta heading.
 * @param {string} text - stripped model output.
 * @returns {boolean} true when at least three required sections are present.
 */
export function looksLikeWholeCheckpoint(text) {
  if (typeof text !== 'string') return false
  const headings = new Set([...text.matchAll(/^##\s+(.+)$/gm)].map((match) => match[1].trim()))
  let hits = 0
  for (const section of CHECKPOINT_SECTIONS) if (headings.has(section)) hits += 1
  return hits >= 3
}

/**
 * Turn one model reply into the checkpoint to commit.
 *
 * A model that ignores the delta instruction and writes a whole checkpoint is
 * accepted as one: grafting eight sections under a delta heading would be worse
 * than the paraphrase it just paid for.
 * @param {string} text - raw model output.
 * @param {{base: string}} carry - the inherited checkpoint body.
 * @returns {{ checkpoint: string, whole: boolean, delta: string }} composed body.
 */
export function applyReply(text, carry) {
  const clean = stripFraming(text)
  if (looksLikeWholeCheckpoint(clean)) return { checkpoint: clean, whole: true, delta: '' }
  const { delta } = splitDelta(clean)
  const body = delta.length > 0 ? delta : clean
  return { checkpoint: composeCheckpoint(carry.base, body), whole: false, delta: body }
}

/**
 * The instruction for the incremental call.
 * @param {{ budgetTokens: number, hasDelta: boolean }} input - delta budget and whether one already exists.
 * @returns {string} instruction text.
 */
export function deltaInstruction(input) {
  return [
    'You are extending a durable checkpoint of a long coding conversation.',
    `The conversation above contains the current checkpoint, framed by ${CHECKPOINT_OPEN} tags; everything after it is material that checkpoint does not cover yet.`,
    '',
    'Output exactly one section, and nothing else:',
    '',
    DELTA_HEADING,
    '- [what the new material adds or changes: decisions, corrections, exact paths, commands, identifiers, error strings, numbers, unfinished work, and the next action]',
    '',
    'Rules:',
    `- Terse bullets, at most ${input.budgetTokens} tokens. No prose paragraphs, no code fences, no preamble, no closing remarks.`,
    input.hasDelta
      ? `- The checkpoint already ends with a ${DELTA_HEADING} section. Your output replaces it and must keep every fact in it that is still true.`
      : `- Cover the whole span after the checkpoint, including anything the checkpoint's "Current Work" and "Next Step" sections no longer describe.`,
    '- State supersessions explicitly on their own bullet: `Supersedes: <old> -> <new>`.',
    '- Keep exact file paths, commands, error strings, identifiers, numbers, and function signatures.',
    `- Do not reproduce the checkpoint, do not restate the conversation, do not mention summarization or context limits, and never output ${CHECKPOINT_OPEN} or ${CHECKPOINT_CLOSE}.`,
  ].join('\n')
}

/**
 * The instruction for a whole-checkpoint rewrite.
 *
 * Used for a session's first compaction and when a carried checkpoint has grown
 * past its budget: in both cases one consolidated checkpoint is the right
 * result, and only then is a full paraphrase paid for.
 * @returns {string} instruction text.
 */
export function checkpointInstruction() {
  const sections = []
  const hints = {
    'Primary Request and Intent': "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
    'Key Technical Concepts': '- [technologies, frameworks, patterns, and conventions in play]',
    'Files and Code': '- [exact path: why it matters, key changes or snippets]',
    'Errors and Fixes': '- [error: how it was resolved, plus any related user feedback]',
    'Pending Jobs': '- [explicitly requested work not yet completed]',
    'Current Work': '- [precisely what was in progress at this checkpoint]',
    'Next Step': '- [the single next action, directly in line with the most recent request, or "(none)"]',
    'Critical Context': '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
  }
  for (const section of CHECKPOINT_SECTIONS) {
    sections.push(`## ${section}`, hints[section], '')
  }
  return [
    'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
    '',
    'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
    '',
    ...sections,
    'Rules:',
    '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
    '- Capture user feedback and explicit instructions faithfully, especially corrections.',
    `- If the conversation already contains a checkpoint, framed by ${CHECKPOINT_OPEN} tags, preserve the facts in it that are still true and drop the stale ones; merge everything into one consolidated checkpoint under the same structure.`,
    '- Do NOT mention this summarization request or that the context was compacted.',
    `- Output only the checkpoint text. Never output ${CHECKPOINT_OPEN} or ${CHECKPOINT_CLOSE}, and do not call any tool.`,
  ].join('\n')
}

/**
 * Build one user message carrying an instruction.
 * @param {string} text - instruction text.
 * @returns {{ role: 'user', content: { type: 'text', text: string }[] }} wire message.
 */
export function instructionMessage(text) {
  return { role: 'user', content: [{ type: 'text', text }] }
}
