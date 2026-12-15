# 自适应上下文压缩

一个压缩后端（`ctx.compaction`）：它把 **何时压缩** 和 **压缩后保留多少近期历史** 从固定比例改成按模型现场推算。

它复用了 DSH 自带的 `@deepseek-ai/dsh-compaction-basic` 的全部持久化协议（`compaction/start` 锁、重放、单条摘要替换、失败重试、溢出恢复），只替换数字策略，所以会话日志、回放、fork、`/compact` 的行为完全不变。

## 它为什么需要"自适应"

原后端按窗口比例算预算：`thresholdTokens = min(窗口 × thresholdRatio, 消息预算 − headroomTokens)`，保留尾窗按 `retainRatio` 或绝对值算。同一组比例放在不同窗口上会得出很不一样的体感：

- 1M 窗口 + 0.8 → 800K 才压缩，单次 prefill 极贵；
- 128K 窗口 + 0.8 → 100K 就压缩，但尾窗只剩 20K，刚聊完的上下文容易被切掉。

按模型逐个写 `modelPolicies` 能治，但要靠手调，且模型一换、会话增长方式一变就失准。

## 每步实际算的东西

每次进入自动压缩判定（`agent/pre-step` 的压力检查、切换模型时的预算复核、上下文溢出恢复）前：

1. 读当前路由模型的真实窗口：`llm.resolveModelInfo(provider, model)` → `context.contextWindow`；同时扣掉该请求预留的输出（`header.config.maxTokens`，未声明则用适配器默认值）。
2. 用 `ctx.tokenMeter.measure()` 现价本会话的表层，和上一次观测相减得到"这一轮新长了多少 token"，折进指数滑动平均 `growth`（`growthAlpha`，默认 0.35；负增长视为压过了/裁剪过，只重新定基准，不污染均值）。
3. 推算触发点：目标是在**按当前速度再聊 `turnsAhead` 轮**之前就压缩，也就是
   `headroom = clamp(growth × turnsAhead, 窗口 × headroomMinRatio, 窗口 × headroomMaxRatio)`，
   `thresholdTokens = 消息预算 − headroom`，再夹在 `floorRatio ~ ceilRatio` 之间。
4. 推算尾窗：至少保留 `growth × keepTurns`（刚跑完的一轮别被切掉）、至少 `tailMinTokens`，上限 `tailMaxRatio × 消息预算` 且不超过阈值的 60%。
5. 把这份结果写成该 `provider/model` 的策略条目（保留你为该模型显式配置的摘要路由等字段），再交给原后端照常执行。

防抖：刚压缩完的下一步，若表层还没回到 `threshold × thrashMargin`（默认 1.15），这一步不压，避免"压一压、涨一点、再压一压"。

## 谁来摘要：跟随会话主模型

`summarizationRoute` 决定压缩用哪个模型：

| 值 | 摘要用谁 | 什么时候用 |
| --- | --- | --- |
| `session`（默认） | 本会话当前路由到的模型 | 默认。它写的这段历史，读回自己也最准；重放的前缀在这个提供方已经热着，不用为同一段前缀再付一家 |
| `configured` | 行上显式配置的 `summarizationProvider/Model` | 想固定用便宜/快的模型做摘要，或复现 `compaction-basic` 的优先级 |

`session` 下，显式那对只在"会话压根没有路由模型"时兜底。`maxTokens`（摘要输出上限）不受影响，仍取这一行的策略值。

### 模型切换时，"当前模型"是切换后的那个

DSH 0.3（compaction-basic 0.3.0-rc.2）把压力判定收进 `compactPressure(agent, header, signal, requireBelowThreshold)`：普通一步传的是持久化的 `requestHeader()`；**模型切换前的 pre-step 检查则直接用即将生效的 header 调它**（上一个请求的 header 合并 `modelSelection`），此时 session 还没有新路由的 requestHeader。所以插件在这种情况下必须用传给 `compactPressure` 的 `header` 规划预算、选摘要模型，而不是再去读 `requestHeader()` —— 后者是即将被换掉的旧路由，旧路由的 provider 甚至可能已经从配置里删掉。

插件覆写 `compactPressure`：进入时把这个 header 记为本次压缩的 active header（`_withActiveHeader`，按 session 记、退出 `finally` 还原），`_conversationAdaptive` 与 `_summarizationTarget` 都读它。于是从 `astrlink/deepseek-flash` 切到 `magpie/opencode-go/deepseek-v4.1-flash` 时，检查、预算、摘要全部按 magpie 算，摘要由 magpie 做。

切换检查是硬要求（`requireBelowThreshold === true`）：压不下去基础引擎就会抛错、切换失败，所以这时不套用平时那两道软守卫（无新料跳过、刚压过的冷却）——软守卫只推迟机会性压缩，不能妨碍一次必须成功的切换。

同一次升级还改了重放输入的形状：0.3 的 `buildSummarizationInput` 把 system head 作为 `messages[0]` 放在区间消息之前（0.2 是单独的 `system` 字段）。`findCheckpointIndex` 允许检查点前面只有 system 消息，所以检查点续写在这个布局下仍然找得到上一代检查点，不会退化回全量重写。

配了 `modelPolicies` 的本地路由也照顾到了：会话跑在 `new-api` 上就由 `new-api` 摘要，跑在 `strata-local` 上就由 `strata-local` 摘要，不需要再为每个本地模型各写一对。反过来，把 `summarizationProvider` 写成云端、会话跑在本地时，`session` 会推翻它——想要原来的"本地材料也送云端摘要"，显式写 `summarizationRoute: configured`。

## 检查点续写：同一条历史不被反复转述

第二次压缩时，被压区间是以**上一代检查点开头**的那一段。原先后端会把整段重新摘要一次，而它的提示词明确要求 `Do not copy it forward verbatim: preserve still-true facts, drop stale ones` —— 于是每压一次，同一份事实就被重新转述一遍：

- 一条实测会话在 9 次压缩后，检查点从 10.2K 字变成 17.2K 字，中间每一代都是全量重写；
- 另一条会话在 turn 3 连压两次（间隔 12 秒）、turn 4 又压一次，其中两次的 `shadowedSeqs` 只有一个节点 —— 被压的就是上一代检查点本身，期间没有任何新材料，还留下了 5 条 `summary is not smaller than the shadowed content` 失败；
- 检查点以 `user` 消息落盘，含 `This is an automatically generated checkpoint…` 前言和 `<compacted-summary>` 标签。这些框架被当成正文回灌给摘要模型，第四代检查点里出现了字面嵌套的 `<compacted-summary>` 块；
- 同一条会话的三代检查点字数 10533 → 10419 → 8819，第三代少了 18 处反引号标识符、2 处 `:行号`、9 条 bullet。

现在的做法（`carry: true`，默认开）：

1. **原文继承**：从上一代检查点里读出正文（剥掉前言与标签），一个字节都不重新生成；
2. **只写增量**：一次调用只产出 `## Since the Previous Checkpoint` 一段，写新增材料、推翻旧结论的地方用 `Supersedes: 旧 -> 新` 标明；
3. **只有这一段会变**：下一代重写的是增量段本身（`carry.delta`），它之外的检查点正文完全不变；
4. **预算到了才合并**：累计超过 `carryRatio × 被压缩区间`（默认 20%，上限 `carryMaxTokens`）才做一次整段重写。转述深度从"每压一次一层"变成"每个预算周期一层"。

调用仍然是"重放前缀 + 一条指令"，前缀没被改动，所以提供方的 prefix cache 依旧命中；输出只有增量段，比整段检查点短一个数量级。

## 没有新料就不压

区间选择是**头锚定**的：压缩永远从表层第一个节点开始，不会吃进保留尾窗。所以一次压缩能移除的，最多是"尾窗之前的全部"。当这段里除了上一代检查点几乎没有别的东西时，压缩只能把唯一的会话记录再转述一遍 —— 花掉一次完整请求，丢掉细节，表层大小几乎没变。

现在这种判定直接跳过（`minFreshTokens`，默认 4096；小窗口上这个门槛按触发点的 20% 收窄，免得整个预算都被它吃掉）：

```
[compaction-adaptive] skipping compaction: nothing new outside the previous checkpoint (0 new tokens in 2735 reducible, previous checkpoint 2735)
```

跳过不是放弃：如果表层真的压着上限，下一次请求会以 `context-overflow` 触发，那条路径 `retainTokens = 0`，会把尾窗一起压掉，是真能腾出空间的压缩。

顺带的收益：`summary is not smaller than the shadowed content` 这一类连试三次的失败基本消失（它正是"拿 2706 token 的检查点去压出更小的检查点"造成的）。

## 配置

行挂在 Agent 预设的 `compaction` 组里，替换原来的 `compaction-basic`：

```yaml
- id: compaction-adaptive
  name: 'dsh-compaction-adaptive'
  config:
    mode: adaptive            # adaptive（默认）| fixed（完全等于原后端行为）
    profile: balanced         # economy | balanced | quality
    turnsAhead: 3             # 想给"再聊几轮"留出余量
    growthAlpha: 0.35         # 增长速度的 EMA 权重
    floorRatio: 0.35          # 触发点下限（占窗口）
    ceilRatio: 0.9            # 触发点上限（占窗口）
    headroomMinRatio: 0.06    # 余量下限（占窗口）
    headroomMaxRatio: 0.4     # 余量上限（占窗口）
    tailRatio: 0.1            # 尾窗基准（占消息预算）
    tailMinTokens: 4096       # 尾窗绝对下限
    tailMaxRatio: 0.22        # 尾窗上限
    keepTurns: 1              # 至少保证"一轮"的 token 量留在原文
    cooldownSteps: 1          # 压缩后至少隔几步再评估
    thrashMargin: 1.15        # 冷却期允许压缩的额外余量
    verbose: false            # true 时每步都打印推算结果
    # 检查点续写
    carry: true               # 上一代检查点原文继承，只写增量段
    carryRatio: 0.2           # 检查点最多长到被压缩区间的 20%
    carryMaxTokens: 16000     # 同一预算的绝对上限（1M 窗口也不会放大）
    minFreshTokens: 4096      # 可移除区间里的"新料"少于这个数就不压（小窗口按阈值的 20% 收窄）
    # 谁来摘要
    summarizationRoute: session  # session（默认）= 跟随会话主模型；configured = 只用下面显式配置的那对
    # 以下字段与 compaction-basic 同名同义，作为回退值与摘要控制
    summarizationProvider: deepseek-account
    summarizationModel: deepseek-flash
    maxTokens: 12000
    compactionRetries: 2
    maxOverflowRetries: 2
    modelPolicies:
      - provider: strata-local
        model: iq3_xxs
        summarizationProvider: strata-local
        summarizationModel: iq3_xxs
    # 按主机设"成本上限"：本机 prefill 慢，窗口再大也别顶满
    routes:
      - provider: strata-mi50
        model: deepseek-v4.1-flash-2.25bpw
        ceilRatio: 0.25        # 1M 窗口 → 262K 就压
        profile: economy
    # 单次摘要请求过大时分块：预算由"摘要模型自己的窗口"推算，不是写死的字节数
    chunking: auto
    chunkSizing: adaptive
    chunkSingleShotRatio: 0.7   # 一次发送最多占摘要模型可用容量的 70%
    chunkTokenRatio: 0.45       # 每块最多占 45%
    chunkTriggerBytes: 2400000  # 传输层兜底（字节），与此同效的还有 token 预算
    chunkBytes: 700000          # 每块字节上限
    chunkConcurrency: 2
    chunkMaxTokens: 4000        # 每块笔记的输出上限
    mergeMaxTokens: 6000        # 折叠检查点的输出上限
    chunkRetries: 1             # 单次调用的重试次数
    chunkShrinkAttempts: 2      # 被判定"请求太大"后整体缩容重排的次数
    chunkShrinkFactor: 0.6      # 每次缩容比例
    chunkRecoverFactor: 1.15    # 成功后逐步恢复比例
    chunkMinScale: 0.25         # 缩容下限
```

`modelPolicies` 与 `routes` 分工不同，不要混：

| 字段 | 归属 | 作用 |
| --- | --- | --- |
| `modelPolicies` | 被复用引擎 | 摘要路由/摘要上限等原样字段，自适应不会覆盖 |
| `routes` | 本插件 | 只放自适应参数（`ceilRatio`、`profile`、`turnsAhead`…），可只写想改的键 |

`routes` 里只写一部分键时，其余键继续用顶层自适应设置；若只把 `ceilRatio` 压得比默认 `floorRatio`（0.35）还低，下限会自动收到上限处，不会因为"下限高于上限"报错。

## profile 三档

`profile` 是三档预设乘数，不想逐个调字段时用：

| profile | turnsAhead 乘数 | 尾窗乘数 | 余量乘数 |
| --- | --- | --- | --- |
| economy | 0.6 | 0.6 | 0.9 |
| balanced | 1 | 1 | 1 |
| quality | 1.75 | 1.4 | 1.15 |

`mode: fixed` 时插件只做转发，行为与 `compaction-basic` 一致，方便逐模型对比。

## 怎么确认它在工作

启动日志（插件激活时）：

```
[compaction-adaptive] adaptive mode, balanced profile, 3 turn(s) of headroom, tail >= 4096 tokens, chunking auto/adaptive, checkpoints carried forward, summarized by the session model
```

每次自动判定（`verbose: true` 或发生压缩时）：

```
[compaction-adaptive] strata-local/iq3_xxs window=524288 budget=491520 growth=12400 threshold=403200 (76.9%) tail=39321
[compaction-adaptive] shadowed 14 nodes (~268430 tokens)
[compaction-adaptive] skipping compaction: nothing new outside the previous checkpoint (1830 new tokens in 2735 reducible, previous checkpoint 2735)
[compaction-adaptive] carried checkpoint is 16410 tokens, at its 12000-token budget; consolidating it into one rewritten checkpoint
```

压缩本身仍由原后端写下 `compaction/*` 事件，`/compact` 的手动路径不变。

## 分块摘要（单次请求太大时）

自适应决定的是**何时压**；这条决定的是**压不完怎么办**。

### 预算从哪来

不写死字节数，而是问"要来做摘要的那个模型一次能吃多少"：

1. `llm.resolveModelInfo(摘要路由)` 拿到它的真实窗口；
2. 扣掉它为本请求预留的输出（`maxTokens`）和固定开销（系统提示 + 折叠指令 + 工具 schema 的 token 估计）；
3. 剩下的容量里，一次发送最多用 `chunkSingleShotRatio`（默认 70%），每块最多用 `chunkTokenRatio`（默认 45%）；
4. 字节上限（`chunkTriggerBytes` / `chunkBytes`）作为**传输层**的第二道闸：token 与字节任一越线都算超限。

token 估计取「tokenMeter 启发式」与「UTF-8 字节 ÷ 3」的较大者：前者按字符密度算，遇到中文会低估约 3 倍；后者对中文精确、对 ASCII 只悲观约 1/3，是"决定能不能装下"时该偏的方向。

### 学习曲线

每条摘要路由有一个容量乘数（初始 1.0）：

- 请求被判定为"太大"（`CONTEXT_WINDOW_EXCEEDED`、`MAX_TOKENS`、`413`、`payload too large` 等）→ 乘数 × `chunkShrinkFactor`（默认 0.6，下限 `chunkMinScale` 0.25），按更小的块**重排重试**，最多 `chunkShrinkAttempts` 次；
- 成功一次 → 乘数 × `chunkRecoverFactor`（默认 1.15，上限 1.0），逐步恢复到模型声明的容量。

所以它不是"猜一次"，而是跟着真实反馈收敛：小窗口本地模型第一次就会分得很细，大窗口云端模型继续一次性发送；某个中转悄悄收紧限额时，下一次压缩会自动变小并记住。

### 流程

1. 把被压缩区间投影成文本（丢掉 reasoning 块），按当前乘数下的 token / 字节双预算装箱；
2. 每块一次调用产出该段工程笔记（`chunkMaxTokens`，并发 `chunkConcurrency`，失败按 `chunkRetries` 重试）；
3. 笔记本身若超过折叠预算，先分组再摘要一轮（最多 3 轮），最后折叠成一份符合 harness 结构的检查点（`mergeMaxTokens`）。

调用次数 > 1 时返回值里**不带** `llmStreamCall` 标记（该标记的语义就是"恰好一次 `ctx.llm.stream()` 调用"），落盘记录只保留 `rawOutput`，所以日志、回放、`/compact` 的语义都不变。

日志：

```
[compaction-adaptive] chunked summary (20043 tokens > 12822 budget): 2 parts <= 8243 tokens / 700000 B each, concurrency 2, capacity scale 100%
[compaction-adaptive] sum/sum-small rejected a chunked request (chunk summarization: the maximum context length is 32768 tokens); shrinking capacity to 60% and retrying
[compaction-adaptive] chunked summary done: 3 digests folded into 3120 chars
```

`chunking: off` 关掉这条路径，永远单次发送；`chunkSizing: fixed` 则退回"把整段容量当预算"的老口径（不做 70%/45% 缩放），便于对比。

## 边界

- 检查点续写把"增量段之外"的字节固定下来，代价是旧结论只能靠增量段里的 `Supersedes:` 纠正：增量段没提到的旧事实会一直保留，直到预算触发一次合并重写。`carry: false` 退回 0.8.x 的"每次整段重写"，便于对比。
- `summarizationRoute: session` 把摘要成本记在会话主模型那条账单上。会话跑在很贵的长上下文云端路由上时，一次压缩就是一次该模型的全量 prefill；想把它压到便宜模型上，写 `configured` 并配好那一对。
- `minFreshTokens` 的跳过只作用于自动判定（`agent/pre-step` 与溢出恢复）；手动 `/compact` 不走这条判定，它本来就会把尾窗一起压。
- 窗口未知的路由（适配器没有声明 `contextWindow`）不参与 token 推算：只剩字节闸门决定是否分块，不会凭空造出一个 token 上限。
- 分块只解决"摘要请求太大"，不改变区间选择：单个不可分的表层节点（一张巨大的工具结果、一个超大的非工具消息）仍然压不下——那是 `compaction-basic` 的范围规则，工具结果裁剪（`tool-result-pruner`）仍然先行。
- 分块摘要会丢弃 reasoning 块（不发给摘要模型）；需要保留推理过程的场景请用 `chunking: off` 并自行控制上限。
- 容量乘数是运行期学习状态，不写日志，重启后从 1.0 重新收敛（第一次略保守或略乐观，最多多试一轮）。
- 本插件占用 `ctx.compaction`，一个 realm 只能挂一个压缩后端：替换该行即等于停用原后端，不要同时挂两个。
- 会话内观测（增长速度）是派生缓存，不写日志，重启后从零开始重新估计（前几步回落到 `headroomMinRatio` 的保守值）。
