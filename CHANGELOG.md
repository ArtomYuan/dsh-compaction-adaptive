# Changelog

Newest first. Each version is released from a `v*` tag: the workflow stages the
tarball on npm and a maintainer approves it, so the tag name and the version in
`package.json` always agree.

## 0.11.0

Works on DSH 0.3.0-rc.2, and a model switch summarizes with the model being
switched to.

- DSH 0.3 prices pressure through `compactPressure(agent, header, signal,
  requireBelowThreshold)`. A normal step passes the durable request header, but
  the `agent/pre-step` model-switch check calls it directly with the prospective
  header (previous header merged with the selected model) before the new route
  is committed. The plugin only overrode `compactIfNeeded`, and resolved both its
  plan and its summary model from `session.requestHeader()` — the previous
  route. Switching from `astrlink/deepseek-flash` (already removed from the
  provider config) to `magpie/opencode-go/deepseek-v4.1-flash` therefore threw
  `no adapter registered for provider "astrlink"` while selecting the new model,
  instead of compacting with magpie. `compactPressure` is now overridden: it
  plans for, and summarizes with, the header the base is pricing. The header is
  remembered per session for the duration of that compaction and restored in a
  `finally`, so `_conversationAdaptive` / `_summarizationTarget` follow it.
- A model-switch check is a hard requirement (`requireBelowThreshold`): the two
  soft guards (no new material, after-compaction cooldown) no longer defer it.
  The hard path still installs the adaptive plan for the new route.
- DSH 0.3's `buildSummarizationInput` also changed shape: the system head is now
  replayed as `messages[0]` (it was a separate `system` field in 0.2), so the
  checkpoint sits at index 1. `findCheckpointIndex` now allows leading system
  messages (and only those), keeping checkpoint lineage working instead of
  silently falling back to a full rewrite.
- Summarization calls now forward `toolHistory` when the session exposes it,
  mirroring 0.3's own `summarizeWithLlm` options.
- 0.2.x behaviour is preserved behind a feature check; the startup line and
  docs describe the switch semantics.

## 0.10.0

The session's own model summarizes the session.

- New `summarizationRoute: session | configured`, default `session`. The model
  the session is actually routed to writes the checkpoint, instead of the
  `summarizationProvider`/`summarizationModel` pair on the row. That model
  produced the history, and the replayed prefix is already warm at its provider,
  so the call is not a second full prefill bought from a second vendor.
- The configured pair is not dropped: with `session` it covers a session that
  has no routed model, and `configured` restores `compaction-basic`'s precedence
  where it always wins.
- `routes[]` and `modelPolicies[]` follow the same rule: a route that already
  declares its own summarizer pair no longer needs one, because its sessions now
  summarize themselves. `maxTokens` (the summary output cap) is unchanged.
- The startup line now says which model summarizes.
- `pickSummarizer` is a pure function in `lib/policy.js`, covered by the policy
  suite.

## 0.9.0

A session that is compacted repeatedly stops being degraded by the compaction
itself.

- Checkpoints are carried forward instead of rewritten. The shadowed span of a
  later compaction begins with the checkpoint the previous round committed, and
  the summary model used to be asked for a fresh paraphrase of it every time
  (with `Do not copy it forward verbatim` in the prompt). Now that checkpoint is
  read back, stripped of its framing, and carried through byte for byte; one
  call writes only a `## Since the Previous Checkpoint` section, which the next
  round replaces. A full rewrite is paid for once per `carryRatio` of growth
  instead of once per compaction.
- A compaction whose reducible span holds no new material is skipped. When a
  head-anchored range cannot remove anything but the previous checkpoint, the
  call buys a few hundred tokens and re-paraphrases the only record of the
  session; one observed session did exactly that twice, 12 seconds apart, and
  left five `summary is not smaller than the shadowed content` failures behind.
- The backend's own framing no longer leaks into summaries. Checkpoints are
  stored inside `<compacted-summary>` tags and replayed as user messages, so
  models reproduced the tags inside the next summary (a nested tag was observed
  in a fourth-generation checkpoint); the tags are now stripped on read and on
  write, and the instructions forbid emitting them.
- The shrink pass only spends a call when it can save at least
  `minGainTokens` (512, was 64), and never re-paraphrases a carried checkpoint:
  that case is left to the size guard instead of being rewritten.
- The shrink pass itself never worked: it read the streamed reply as a block
  array, so the candidate was always empty and the original summary came back
  unchanged after spending up to three calls. That is what produced the repeated
  `summary is not smaller than the shadowed content` failures.
- New configuration: `carry`, `carryRatio`, `carryMaxTokens`, `minFreshTokens`.
  `carry: false` reproduces the 0.8.x behaviour.

## 0.8.0

Both panels are rebuilt around what they are supposed to answer.

- Overview: five KPI cards, a per-session ranking of folded tokens, a donut over
  automatic / manual / failed, and a sortable session table (folded, count,
  recency) instead of a wall of cards.
- Session tab: four numbers (used, threshold, retained tail, growth per turn), a
  segmented window bar with the threshold tick and turns-to-trigger, one bar per
  compaction showing what each fold removed, a derivation card that spells out
  `window × ratio → bound → threshold` and whether the floor raised it, and a
  records table with the trigger reason.
- The engine now keeps a short ring of `{at, trigger}` for each session and
  publishes it with the live snapshot, so a record can name why it ran
  (window bound, context overflow, manual). The durable `compaction/start`
  event does not carry that.
- `docs/preview.html` renders both panels from the shipped `client.js` with mock
  data, so a change can be checked without installing the plugin.

## 0.7.0

Removed the cache-priced bound added in 0.6.4.

The bound existed to stop a large context from paying a full prefix rebuild after
every idle gap or model switch. That is now handled upstream: the gateway keeps a
session on one channel, so a rewrite is written once instead of once per channel,
and this session's cold-read share sits at zero on the routes we run. The panel
row and the extra policy inputs went with it.

- Reverted `cacheAware`, `cacheColdRatio`, the cold-rate fold and the panel rows.
- Restored the window-and-growth description in both locales.
- The trigger is again the window bound alone, as in 0.5.x.

## 0.6.6

Fixed:

- The session panel's detail route could end up registered by nobody after a
  plugin reload, answering 404 while the overview route kept working. The web
  server rejects a second registration of the same path, and on reload the
  outgoing row's disposer can run after the incoming row's attempt, removing the
  entry the incoming row failed to add. Registration now retries that race and
  warns if it still loses.

## 0.6.5

Documentation only; no behaviour change.

- Added this changelog.
- The plugin description (English and Chinese) now names the cache-priced
  bound, so the plugin list and detail page describe what the engine does.

## 0.6.4

Added — a second trigger bound priced by the prompt cache:

- `cacheAware` (`off` | `observe` | `on`, default `off`), `cacheColdRatio`
  (default `0.5`). With `on` and a trusted measurement the trigger is the
  smaller of the window bound and `R + sqrt(R × g / cold)`, where `cold` is the
  session's measured cold-read share.
- Four gates keep it inert: mode must be `on`, at least five calls, at least one
  observed cache hit, and a cold share of at least 5%. A route that reports no
  cache fields keeps the window bound exactly as before.
- `observe` folds the same numbers for the panel without changing a decision.
- The session panel gained a cold-rate row and an economic-bound row.

Fixed:

- The live snapshot published the engine's plan and measurement nested, while
  the panel and the overview read flat card fields, so the budget card rendered
  dashes. Both shapes are published now.

Changed:

- The release workflow runs all seven checks, not three, and installs the single
  runtime dependency (`zod`) those checks import.

## 0.6.3

- The summary shrink target is derived from what the route actually achieved
  instead of a fixed ratio.

## 0.6.2

- A summary that is not meaningfully smaller than the span it shadows is refused
  rather than committed.

## 0.6.1

- The overview shows real session titles and names the shadowed span correctly.

## 0.6.0

- Cross-session overview: KPI cards and a session card wall.

## 0.5.1

- The session view registers where the shell keeps views.

## 0.5.0

- Live plan channel, session detail card, cross-workspace overview.

## 0.4.0

- The panel's main page is backed by a host route.

## 0.3.1

- The browser half declares the services it reads.

## 0.3.0

- The root row is the panel host; the compaction backend moves to `./engine`.

## 0.2.3

- Restored `dsh.client.immediately`.

## 0.2.2

- Left-sidebar entry for the panel.

## 0.2.1

- `zod` stays a runtime dependency.

## 0.2.0

- Session projection and the right-sidebar observation panel; install metadata
  fixed.

## 0.1.3

- npm release flow documented; the workflow stages from CI and a maintainer
  approves.

## 0.1.2

- First npm publication.

## 0.1.1

- One-line install instructions and npm metadata.

## 0.1.0

- Adaptive context compaction backend for DeepSeek Harness.
