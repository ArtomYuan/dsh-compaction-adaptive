window.__ModuleLoader__.load({
  id: 'dsh-compaction-adaptive',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Projection key published by the host row. */
    const KEY = 'compaction-adaptive/insight'
    /** Right-sidebar tab type id. */
    const TYPE = 'compaction-insight'
    /** One session: durable transactions + live plan. */
    const DETAIL_ROUTE = 'compaction-adaptive/insight'
    /** Every session this process planned. */
    const OVERVIEW_ROUTE = 'compaction-adaptive/overview'

    const COLORS = {
      ink: 'var(--dsw-alias-text-primary, #e7e8ea)',
      muted: 'var(--dsw-alias-text-secondary, #9aa0a8)',
      dim: '#6b7078',
      line: 'var(--dsw-alias-border, #2b2d31)',
      card: 'var(--dsw-alias-surface, #1c1d20)',
      track: 'var(--dsw-alias-surface-hover, #262a30)',
      ok: '#42c58a',
      warn: '#e0a63c',
      bad: '#e5534b',
      accent: '#4c8dff',
      violet: '#8b7cf6',
    }

    const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace'

    /** Format a token count as `12.4K` / `1.02M`. */
    function tok(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
      if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}K`
      return String(Math.round(value))
    }

    /** Percent with one decimal, from a 0..1 share. */
    function pct(share, digits = 1) {
      return typeof share !== 'number' || !Number.isFinite(share) ? '—' : `${(share * 100).toFixed(digits)}%`
    }

    /** `14:20` for today's timestamps, `12-01 14:20` otherwise. */
    function when(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
      const date = new Date(ms)
      const now = new Date()
      const sameDay = date.toDateString() === now.toDateString()
      const hh = String(date.getHours()).padStart(2, '0')
      const mm = String(date.getMinutes()).padStart(2, '0')
      if (sameDay) return `${hh}:${mm}`
      const mo = String(date.getMonth() + 1).padStart(2, '0')
      const dd = String(date.getDate()).padStart(2, '0')
      return `${mo}-${dd} ${hh}:${mm}`
    }

    /** Clamp a 0..1 share into a CSS width. */
    function width(share) {
      const value = typeof share === 'number' && Number.isFinite(share) ? share : 0
      return `${Math.max(0, Math.min(1, value)) * 100}%`
    }

    /** Shared frame: title row plus body. */
    function Section({ title, note, right, children }) {
      return h('div', {
        style: {
          background: COLORS.card, border: `1px solid ${COLORS.line}`,
          borderRadius: 12, padding: '12px 14px',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 8 } },
        h('span', { style: { fontSize: 12.5, fontWeight: 600 } }, title),
        note === undefined ? null : h('span', { style: { color: COLORS.dim, fontSize: 10.5 } }, note),
        h('span', { style: { marginLeft: 'auto' } }),
        right),
      children)
    }

    /** Label + big number + optional footnote. */
    function Kpi({ label, value, unit, foot, tone }) {
      return h('div', {
        style: {
          background: COLORS.card, border: `1px solid ${COLORS.line}`,
          borderRadius: 12, padding: '12px 14px', minWidth: 0,
        },
      },
      h('div', { style: { color: COLORS.muted, fontSize: 11 } }, label),
      h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 4, marginTop: 4 } },
        h('span', { style: { fontFamily: MONO, fontSize: 22, fontWeight: 600, color: tone ?? COLORS.ink, lineHeight: 1.2 } }, value),
        unit === undefined ? null : h('span', { style: { color: COLORS.muted, fontSize: 12 } }, unit)),
      foot === undefined ? null : h('div', { style: { color: COLORS.muted, fontSize: 10.5, marginTop: 2 } }, foot))
    }

    /** Segmented window bar: used, retained tail, threshold tick. */
    function BudgetBar({ window, used, threshold, tail }) {
      const share = (value) => (typeof value === 'number' && window > 0 ? value / window : 0)
      const usedShare = share(used)
      const usedTone = usedShare >= 0.9 ? COLORS.bad : usedShare >= 0.7 ? COLORS.warn : COLORS.accent
      const tailLeft = typeof threshold === 'number' && typeof tail === 'number'
        ? Math.max(0, share(threshold - tail))
        : 0
      return h('div', null,
        h('div', {
          style: {
            position: 'relative', height: 14, borderRadius: 7, overflow: 'hidden',
            background: COLORS.track, border: `1px solid ${COLORS.line}`,
          },
        },
        h('div', { style: { position: 'absolute', left: 0, top: 0, bottom: 0, width: width(usedShare), background: usedTone } }),
        typeof tail === 'number' && typeof threshold === 'number'
          ? h('div', {
            style: {
              position: 'absolute', top: 0, bottom: 0, left: width(tailLeft),
              width: width(share(tail)), background: COLORS.accent, opacity: 0.32,
            },
          })
          : null,
        typeof threshold === 'number'
          ? h('div', { style: { position: 'absolute', top: -2, bottom: -2, left: width(share(threshold)), width: 2, background: COLORS.warn } })
          : null),
        h('div', {
          style: {
            display: 'flex', gap: 14, marginTop: 8, color: COLORS.muted,
            fontSize: 10.5, fontFamily: MONO, flexWrap: 'wrap',
          },
        },
        h('span', null, h('i', { style: { display: 'inline-block', width: 7, height: 7, borderRadius: 2, background: usedTone, marginRight: 5 } }), `已用 ${tok(used)}`),
        typeof tail === 'number'
          ? h('span', null, h('i', { style: { display: 'inline-block', width: 7, height: 7, borderRadius: 2, background: COLORS.accent, opacity: 0.35, marginRight: 5 } }), `尾窗 ${tok(tail)}`)
          : null,
        typeof threshold === 'number'
          ? h('span', null, h('i', { style: { display: 'inline-block', width: 7, height: 7, borderRadius: 2, background: COLORS.warn, marginRight: 5 } }), `阈值 ${tok(threshold)}`)
          : null,
        h('span', { style: { marginLeft: 'auto', color: COLORS.muted } },
          typeof window === 'number' ? `窗口 ${tok(window)}` : '窗口未知')))
    }

    /**
     * One bar per compaction, height proportional to the tokens it folded away.
     * Bars are laid out newest-last so the reading order matches the timeline.
     */
    function HistoryChart({ records }) {
      const items = records.filter((record) => typeof record.shadowedTokenCount === 'number')
      if (items.length === 0) {
        return h('div', { style: { color: COLORS.muted, fontSize: 12, padding: '18px 0' } }, '还没有压缩记录。')
      }
      const total = items.reduce((sum, record) => sum + record.shadowedTokenCount, 0)
      const max = Math.max(...items.map((record) => record.shadowedTokenCount), 1)
      const HEIGHT = 132
      const newest = items.slice(-12)
      return h('div', null,
        h('div', {
          style: {
            display: 'flex', alignItems: 'flex-end', gap: 18, height: HEIGHT + 26,
            borderLeft: `1px solid ${COLORS.line}`, borderBottom: `1px solid ${COLORS.line}`,
            paddingLeft: 10, paddingBottom: 0,
          },
        },
        ...newest.map((record, index) => {
          const share = record.shadowedTokenCount / max
          const tone = record.status === 'failed' ? COLORS.bad : COLORS.accent
          return h('div', {
            key: record.compactionId ?? String(index),
            style: { flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', height: '100%', minWidth: 0 },
            title: `${when(record.startedAt)} · 折叠 ${tok(record.shadowedTokenCount)}`,
          },
          h('span', { style: { fontFamily: MONO, fontSize: 10, color: COLORS.muted, marginBottom: 4 } }, tok(record.shadowedTokenCount)),
          h('div', {
            style: {
              width: '72%', maxWidth: 44, height: Math.max(3, Math.round(share * HEIGHT)),
              borderRadius: '4px 4px 0 0',
              background: `linear-gradient(180deg, ${tone}, ${tone}99)`,
            },
          }))
        })),
        h('div', {
          style: {
            display: 'flex', gap: 18, paddingLeft: 10, marginTop: 4,
            color: COLORS.dim, fontSize: 10, fontFamily: MONO,
          },
        },
        ...newest.map((record, index) => h('span', {
          key: `t${record.compactionId ?? index}`,
          style: { flex: 1, textAlign: 'center', overflow: 'hidden', whiteSpace: 'nowrap' },
        }, when(record.startedAt)))),
        h('div', { style: { display: 'flex', gap: 14, marginTop: 8, color: COLORS.muted, fontSize: 10.5, fontFamily: MONO } },
          h('span', null, `累计折叠 ${tok(total)}`),
          h('span', null, `最大一次 ${tok(max)}`),
          items.length > newest.length ? h('span', null, `只显示最近 ${newest.length} 次`) : null))
    }

    /** Four-cell derivation strip: window → ratio → bound → final. */
    function Derivation({ windowTokens, ratio, threshold, tail, growth, floor }) {
      const cell = (label, value, note, tone) => h('div', { style: { padding: '10px 12px', borderRight: `1px solid ${COLORS.line}` } },
        h('div', { style: { color: COLORS.muted, fontSize: 10.5 } }, label),
        h('div', { style: { fontFamily: MONO, fontSize: 14, fontWeight: 600, marginTop: 3, color: tone ?? COLORS.ink } }, value),
        note === undefined ? null : h('div', { style: { color: COLORS.dim, fontSize: 10, marginTop: 2 } }, note))
      return h('div', {
        style: {
          display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)',
          border: `1px solid ${COLORS.line}`, borderRadius: 10, overflow: 'hidden',
        },
      },
      cell('模型窗口', tok(windowTokens), '按当前路由的上下文窗口'),
      cell('模式上限', pct(ratio, 0), 'balanced · ceilRatio'),
      cell('窗口边界', tok(typeof windowTokens === 'number' && typeof ratio === 'number' ? windowTokens * ratio : undefined), '窗口 × 比例'),
      cell('实际阈值', tok(threshold), floor === true ? '被 floor 抬高' : '未被 floor 抬高', COLORS.warn),
      cell('保留尾窗', tok(tail), '压缩后至少留下的原文'),
      cell('增长速度', `${tok(growth)}/轮`, '最近几轮的 EMA'))
    }

    /** Horizontal ranking used by the overview. */
    function RankList({ rows, onOpen }) {
      const ranked = rows
        .filter((row) => (row.totals?.shadowedTokens ?? 0) > 0)
        .sort((left, right) => (right.totals?.shadowedTokens ?? 0) - (left.totals?.shadowedTokens ?? 0))
        .slice(0, 8)
      if (ranked.length === 0) {
        return h('div', { style: { color: COLORS.muted, fontSize: 12, padding: '10px 0' } }, '还没有折叠记录。')
      }
      const max = Math.max(...ranked.map((row) => row.totals?.shadowedTokens ?? 0), 1)
      return h('div', null,
        ...ranked.map((row) => h('div', {
          key: row.sessionId,
          onClick: () => onOpen?.(row.sessionId),
          style: { display: 'grid', gridTemplateColumns: '1fr 88px 56px', gap: 10, alignItems: 'center', padding: '5px 0', cursor: onOpen === undefined ? 'default' : 'pointer' },
        },
        h('span', {
          style: { fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          title: row.title,
        }, row.title),
        h('span', { style: { height: 8, borderRadius: 4, background: COLORS.track, overflow: 'hidden', display: 'block' } },
          h('span', {
            style: {
              display: 'block', height: '100%',
              width: width((row.totals?.shadowedTokens ?? 0) / max),
              background: `linear-gradient(90deg, ${COLORS.accent}, ${COLORS.violet})`,
            },
          })),
        h('span', { style: { fontFamily: MONO, fontSize: 11, color: COLORS.muted, textAlign: 'right' } }, tok(row.totals?.shadowedTokens)))))
    }

    /** Donut split by automatic / manual / failed. */
    function Donut({ kpi }) {
      const segments = [
        { value: Math.max(0, kpi.automatic - kpi.failed), color: COLORS.accent, label: '窗口触发' },
        { value: kpi.manual, color: COLORS.violet, label: '手动 /compact' },
        { value: kpi.failed, color: COLORS.bad, label: '失败' },
      ]
      const total = segments.reduce((sum, segment) => sum + segment.value, 0) || 1
      const C = 2 * Math.PI * 15.9
      let offset = 0
      const rings = []
      for (const segment of segments) {
        if (segment.value === 0) continue
        const length = (segment.value / total) * C
        rings.push(h('circle', {
          key: segment.label,
          cx: 21, cy: 21, r: 15.9, fill: 'none', stroke: segment.color, strokeWidth: 6,
          strokeDasharray: `${length} ${C - length}`,
          strokeDashoffset: -offset,
        }))
        offset += length
      }
      return h('div', { style: { display: 'flex', gap: 16, alignItems: 'center' } },
        h('svg', { width: 118, height: 118, viewBox: '0 0 42 42' },
          h('circle', { cx: 21, cy: 21, r: 15.9, fill: 'none', stroke: COLORS.track, strokeWidth: 6 }),
          h('g', { transform: 'rotate(-90 21 21)' }, ...rings),
          h('text', { x: 21, y: 20.4, textAnchor: 'middle', fill: COLORS.ink, fontSize: 6.4, fontFamily: MONO }, String(kpi.transactions)),
          h('text', { x: 21, y: 26, textAnchor: 'middle', fill: COLORS.muted, fontSize: 3.4 }, '次压缩')),
        h('div', { style: { flex: 1, minWidth: 0 } },
          ...segments.map((segment) => h('div', {
            key: segment.label,
            style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, marginBottom: 7 },
          },
          h('i', { style: { width: 7, height: 7, borderRadius: 2, background: segment.color } }),
          h('span', null, segment.label),
          h('span', { style: { marginLeft: 'auto', color: COLORS.muted, fontFamily: MONO } },
            `${segment.value} · ${Math.round((segment.value / total) * 100)}%`)))))
    }

    /** Trigger label for one record, matched against the live trigger ring. */
    function triggerLabel(record, triggers) {
      if (record.manual) return '手动 /compact'
      const at = record.startedAt
      if (typeof at !== 'number' || !Array.isArray(triggers)) return record.status === 'failed' ? '自动' : '自动'
      let best
      let bestGap = Infinity
      for (const entry of triggers) {
        if (typeof entry?.at !== 'number') continue
        const gap = Math.abs(entry.at - at)
        if (gap < bestGap) {
          bestGap = gap
          best = entry.trigger
        }
      }
      if (bestGap > 10 * 60 * 1000) return '自动'
      if (best === 'context-overflow') return '溢出兜底'
      if (best === 'pressure') return '窗口边界'
      return '自动'
    }

    /** Small status pill. */
    function StatusPill({ status }) {
      const tone = status === 'ok' ? COLORS.ok : status === 'failed' ? COLORS.bad : COLORS.warn
      const text = status === 'ok' ? '成功' : status === 'failed' ? '失败' : '进行中'
      return h('span', {
        style: {
          color: tone, border: `1px solid ${tone}44`, background: `${tone}18`,
          borderRadius: 999, padding: '1px 8px', font: `600 10px/1.6 ${MONO}`,
        },
      }, text)
    }

    /** Shared fetch of one route returning JSON. */
    function fetchJson(path, query, onDone) {
      const url = new URL(path, document.baseURI)
      for (const [key, value] of Object.entries(query ?? {})) {
        if (value !== undefined) url.searchParams.set(key, String(value))
      }
      fetch(url, { headers: { accept: 'application/json' } })
        .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
        .then((data) => onDone({ status: 'ready', data }))
        .catch((error) => onDone({ status: 'error', message: error instanceof Error ? error.message : String(error) }))
    }

    const TABLE_TH = { textAlign: 'left', color: COLORS.dim, fontWeight: 500, fontSize: 10.5, padding: '7px 10px', borderBottom: `1px solid ${COLORS.line}` }
    const TABLE_TD = { padding: '8px 10px', borderBottom: `1px solid ${COLORS.line}`, fontSize: 11.5 }
    const MONO_TD = { ...TABLE_TD, fontFamily: MONO, fontSize: 11 }

    /** Budget, derivation, history and records for one session. */
    function Detail({ sessionId }) {
      const [state, setState] = React.useState({ status: 'loading' })
      const load = React.useCallback(() => { fetchJson(DETAIL_ROUTE, { sessionId }, setState) }, [sessionId])
      React.useEffect(() => { load() }, [load])

      const live = state.data?.live ?? null
      const view = state.data?.view
      const records = view?.transactions ?? []
      const plan = live?.plan ?? null
      const measurement = live?.measurement ?? null
      const windowTokens = measurement?.windowTokens ?? plan?.contextWindow ?? null
      const used = measurement?.totalTokens ?? null
      const threshold = plan?.thresholdTokens ?? null
      const tail = plan?.retainTokens ?? null
      const growth = plan?.growthTokens ?? null
      const ratio = plan?.thresholdRatio ?? null
      const usedShare = typeof windowTokens === 'number' && windowTokens > 0 && typeof used === 'number' ? used / windowTokens : null
      const turns = typeof growth === 'number' && growth > 0 && typeof threshold === 'number' && typeof used === 'number'
        ? Math.max(0, Math.round((threshold - used) / growth))
        : null
      const floorRaised = typeof plan?.thresholdTokens === 'number' && typeof windowTokens === 'number' && typeof ratio === 'number'
        ? Math.abs(plan.thresholdTokens - windowTokens * ratio) > 1
        : false

      const header = h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 12 } },
        h('div', { style: { fontWeight: 650 } }, '压缩洞察'),
        h('span', { style: { color: COLORS.muted, fontSize: 11 } },
          live === null ? '（本进程还没为它做过规划）' : `${live.provider}/${live.model}`),
        h('button', {
          type: 'button',
          onClick: load,
          style: {
            marginLeft: 'auto', background: 'transparent', color: COLORS.muted, cursor: 'pointer',
            border: `1px solid ${COLORS.line}`, borderRadius: 8, padding: '2px 9px', fontSize: 11,
          },
        }, '刷新'))

      if (windowTokens === null && records.length === 0) {
        return h('div', { style: { color: COLORS.ink, fontSize: 13 } }, header,
          h('div', { style: { color: COLORS.muted, fontSize: 12 } },
            '还没有数据：这个会话既没有被压缩过，本进程也没为它做过预算规划。'))
      }

      const rows = records.slice().reverse()
      return h('div', { style: { color: COLORS.ink, fontSize: 13 } },
        header,
        state.status === 'error'
          ? h('div', { style: { color: COLORS.bad, marginBottom: 8 } }, `读取失败：${state.message}`)
          : null,

        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginBottom: 12 } },
          h(Kpi, {
            label: '当前上下文',
            value: tok(used),
            unit: ` / ${tok(windowTokens)}`,
            foot: turns === null ? `占窗口 ${pct(usedShare)}` : `距阈值还有 ${tok(threshold - used)} · 约 ${turns} 轮`,
          }),
          h(Kpi, { label: '触发阈值', value: tok(threshold), foot: `窗口的 ${pct(ratio, 0)}`, tone: COLORS.warn }),
          h(Kpi, { label: '保留尾窗', value: tok(tail), foot: '压缩后至少留下的原文' }),
          h(Kpi, { label: '增长 / 轮', value: tok(growth), foot: '最近几轮的 EMA' })),

        h('div', { style: { marginBottom: 12 } },
          h(Section, {
            title: '窗口占用',
            note: typeof windowTokens === 'number' ? `${tok(windowTokens)} 的窗口里，已用 ${pct(usedShare)}` : undefined,
            right: typeof threshold === 'number' ? h('span', {
              style: {
                color: COLORS.warn, border: `1px solid ${COLORS.warn}44`, background: `${COLORS.warn}18`,
                borderRadius: 999, padding: '1px 8px', font: `600 10px/1.6 ${MONO}`,
              },
            }, `阈值 ${pct(ratio, 0)}`) : null,
          }, h(BudgetBar, { window: windowTokens, used, threshold, tail }))),

        h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1.6fr) minmax(0, 1fr)', gap: 12, marginBottom: 12 } },
          h(Section, {
            title: '压缩历史',
            note: '每根柱 = 一次压缩折叠掉的 tokens',
          }, h(HistoryChart, { records })),
          h(Section, {
            title: '阈值推导',
            right: h('span', {
              style: {
                color: COLORS.ok, border: `1px solid ${COLORS.ok}44`, background: `${COLORS.ok}18`,
                borderRadius: 999, padding: '1px 8px', font: `600 10px/1.6 ${MONO}`,
              },
            }, '自适应'),
          }, h(Derivation, {
            windowTokens, ratio, threshold, tail, growth, floor: floorRaised,
          }))),

        h('div', { style: { background: COLORS.card, border: `1px solid ${COLORS.line}`, borderRadius: 12, overflow: 'hidden' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '11px 14px 8px' } },
            h('span', { style: { fontSize: 12.5, fontWeight: 600 } }, '压缩记录'),
            h('span', { style: { color: COLORS.dim, fontSize: 10.5 } }, '折叠 = 被摘要替代的原文，压缩后不再进上下文'),
            h('span', { style: { marginLeft: 'auto' } }),
            h('span', {
              style: {
                color: live?.chunk ? COLORS.ok : COLORS.muted,
                border: `1px solid ${COLORS.line}`, borderRadius: 999, padding: '1px 8px',
                fontSize: 10, fontFamily: MONO,
              },
            }, live?.chunk ? `分块摘要 · 容量 ${Math.round((live.chunk.scale ?? 1) * 100)}%` : '分块摘要未激活')),
          records.length === 0
            ? h('div', { style: { color: COLORS.muted, fontSize: 12, padding: '4px 14px 14px' } }, '本会话还没有压缩记录。')
            : h('table', { style: { width: '100%', borderCollapse: 'collapse' } },
              h('thead', null, h('tr', null,
                h('th', { style: TABLE_TH }, '时间'),
                h('th', { style: TABLE_TH }, '触发'),
                h('th', { style: TABLE_TH }, '折叠'),
                h('th', { style: TABLE_TH }, '节点'),
                h('th', { style: TABLE_TH }, '摘要'),
                h('th', { style: TABLE_TH }, '耗时'),
                h('th', { style: TABLE_TH }, '状态'))),
              h('tbody', null, ...rows.map((record, index) => h('tr', { key: record.compactionId ?? index },
                h('td', { style: MONO_TD }, when(record.startedAt)),
                h('td', { style: { ...TABLE_TD, color: COLORS.muted } }, triggerLabel(record, live?.triggers)),
                h('td', { style: MONO_TD }, tok(record.shadowedTokenCount)),
                h('td', { style: MONO_TD }, record.shadowedNodes === undefined ? '—' : String(record.shadowedNodes)),
                h('td', { style: MONO_TD }, record.summaryChars === undefined ? '—' : `${tok(record.summaryChars)} 字符`),
                h('td', { style: MONO_TD }, record.durationMs === null || record.durationMs === undefined ? '—' : `${(record.durationMs / 1000).toFixed(1)}s`),
                h('td', { style: TABLE_TD }, h(StatusPill, { status: record.status ?? 'running' }))))))))
    }

    /**
     * Left-sidebar overview: the whole session corpus, archived included.
     *
     * Root-scoped, so the host answers with durable per-session aggregates
     * (`/compaction-adaptive/overview`); live planning numbers ride along for the
     * sessions this process measured.
     */
    function Overview(props) {
      const [state, setState] = React.useState({ status: 'loading' })
      const [sort, setSort] = React.useState('folded')
      const load = React.useCallback(() => {
        setState({ status: 'loading' })
        fetchJson(OVERVIEW_ROUTE, {}, setState)
      }, [])
      React.useEffect(() => { load() }, [load])

      const kpi = state.data?.kpi
      const rows = state.data?.sessions ?? []
      const open = (id) => {
        try {
          props.ctxWorkspace?.openSession?.(id)
        } catch {
          // Navigation belongs to the shell; a failure leaves the page alone.
        }
      }

      const sorted = rows.slice().sort((left, right) => {
        if (sort === 'recent') return (right.lastAt ?? 0) - (left.lastAt ?? 0)
        if (sort === 'count') return (right.totals?.total ?? 0) - (left.totals?.total ?? 0)
        return (right.totals?.shadowedTokens ?? 0) - (left.totals?.shadowedTokens ?? 0)
      })
      const withRecords = sorted.filter((row) => (row.totals?.total ?? 0) > 0)
      const visible = withRecords.slice(0, 24)
      const liveCount = rows.filter((row) => row.live !== null && row.live !== undefined).length

      const sortButton = (key, label) => h('button', {
        key,
        type: 'button',
        onClick: () => setSort(key),
        style: {
          background: sort === key ? COLORS.track : 'transparent',
          color: sort === key ? COLORS.ink : COLORS.muted,
          border: `1px solid ${COLORS.line}`, borderRadius: 8, padding: '2px 9px', fontSize: 11, cursor: 'pointer',
        },
      }, label)

      return h('div', { style: { padding: '20px 26px', color: COLORS.ink, fontSize: 13 } },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 14 } },
          h('div', { style: { fontSize: 16, fontWeight: 650 } }, '压缩洞察'),
          h('span', { style: { color: COLORS.dim, fontSize: 11, letterSpacing: '.04em' } }, 'OVERVIEW'),
          h('span', { style: { color: COLORS.muted, fontSize: 11.5 } },
            state.data === undefined
              ? ''
              : `扫描 ${rows.length} 个会话 · ${kpi?.compactedSessions ?? 0} 个有压缩记录${state.data.cached ? '（缓存）' : ''}`),
          h('button', {
            type: 'button',
            onClick: load,
            style: {
              marginLeft: 'auto', background: 'transparent', color: COLORS.muted, cursor: 'pointer',
              border: `1px solid ${COLORS.line}`, borderRadius: 8, padding: '3px 10px', fontSize: 11.5,
            },
          }, '刷新')),

        state.status === 'error'
          ? h('div', { style: { color: COLORS.bad, marginBottom: 10 } }, `读取失败：${state.message}`)
          : null,

        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10, marginBottom: 14 } },
          h(Kpi, { label: '压过的会话', value: kpi === undefined ? '—' : String(kpi.compactedSessions), unit: `/ ${kpi?.sessions ?? '—'}`, foot: '占全部会话' }),
          h(Kpi, { label: '压缩次数', value: kpi === undefined ? '—' : String(kpi.transactions), foot: kpi === undefined ? undefined : `自动 ${kpi.automatic} · 手动 ${kpi.manual}` }),
          h(Kpi, { label: '折叠总量', value: kpi === undefined ? '—' : tok(kpi.shadowedTokens), foot: kpi?.averageShadowedTokens == null ? undefined : `平均 ${tok(kpi.averageShadowedTokens)} / 次` }),
          h(Kpi, { label: '成功率', value: kpi?.successRate == null ? '—' : pct(kpi.successRate), foot: kpi === undefined ? undefined : `失败 ${kpi.failed} 次`, tone: kpi?.successRate != null && kpi.successRate < 0.9 ? COLORS.warn : COLORS.ok }),
          h(Kpi, { label: '本进程在管', value: String(liveCount), foot: '有实时规划的会话' })),

        h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1.25fr) minmax(0, 1fr)', gap: 12, marginBottom: 12 } },
          h(Section, {
            title: '折叠排行',
            note: '按会话累计的折叠 tokens',
          }, h(RankList, { rows, onOpen: open })),
          h(Section, { title: '压缩分布', note: '全部会话' },
            kpi === undefined ? null : h(Donut, { kpi }))),

        h('div', { style: { background: COLORS.card, border: `1px solid ${COLORS.line}`, borderRadius: 12, overflow: 'hidden' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '11px 14px 8px' } },
            h('span', { style: { fontSize: 12.5, fontWeight: 600 } }, '会话明细'),
            h('span', { style: { color: COLORS.dim, fontSize: 10.5 } }, '点任意一行打开该会话'),
            h('span', { style: { marginLeft: 'auto' } }),
            sortButton('folded', '按折叠量'),
            sortButton('count', '按次数'),
            sortButton('recent', '按时间')),
          withRecords.length === 0
            ? h('div', { style: { color: COLORS.muted, fontSize: 12, padding: '4px 14px 14px' } },
              state.status === 'ready' ? '还没有压缩记录：会话触发过一次压缩后才会出现在这里。' : '加载中…')
            : h('table', { style: { width: '100%', borderCollapse: 'collapse' } },
              h('thead', null, h('tr', null,
                h('th', { style: TABLE_TH }, '会话'),
                h('th', { style: TABLE_TH }, '模型'),
                h('th', { style: TABLE_TH }, '压缩'),
                h('th', { style: TABLE_TH }, '折叠'),
                h('th', { style: TABLE_TH }, '阈值'),
                h('th', { style: TABLE_TH }, '最近一次'))),
              h('tbody', null, ...visible.map((row) => h('tr', {
                key: row.sessionId,
                onClick: () => open(row.sessionId),
                style: { cursor: 'pointer' },
              },
              h('td', { style: TABLE_TD }, row.title),
              h('td', { style: { ...MONO_TD, color: COLORS.muted } }, row.live?.model ?? '—'),
              h('td', { style: MONO_TD }, String(row.totals?.total ?? 0)),
              h('td', { style: MONO_TD }, tok(row.totals?.shadowedTokens)),
              h('td', { style: MONO_TD }, row.live === null || row.live === undefined ? '—' : pct(row.live.thresholdShare, 0)),
              h('td', { style: { ...MONO_TD, color: COLORS.dim } }, when(row.lastAt))))))),
        withRecords.length > visible.length
          ? h('div', { style: { color: COLORS.dim, fontSize: 10.5, marginTop: 8 } }, `只显示前 ${visible.length} 个会话`)
          : null)
    }

    /** Left-sidebar list icon. */
    function PanelIcon({ size }) {
      const px = typeof size === 'number' ? size : 16
      return h('svg', {
        width: px, height: px, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round',
      },
      h('path', { d: 'M2.5 3.5h11M2.5 8h7M2.5 12.5h4' }),
      h('path', { d: 'M11 7.5v5M9 10l2 2 2-2', opacity: 0.85 }))
    }

    return {
      // Service injection, not module arrival: Cordis refuses to hand over a
      // property that is not declared here, and that failure took the whole
      // browser half down before it could register anything.
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
        const id = TYPE
        const step = (label, run) => {
          try {
            return run()
          } catch (error) {
            console.error(`[compaction-insight] ${label} failed:`, error)
            return undefined
          }
        }

        ctx.effect(() => step('sidebar entry', () => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id,
          order: 30,
          label: () => '压缩洞察',
        }, PanelIcon))), 'dsh-compaction-adaptive: sidebar entry')

        // Root-scoped overview page behind that entry.
        ctx.effect(() => step('overview page', () => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: id,
          inject: () => ({ ctxWorkspace: ctx.uiWorkspace }),
        }, Overview))), 'dsh-compaction-adaptive: overview page')

        // Session-scoped detail tab: the row above the conversation
        // (对话 / 轨迹 / 上下文 / 编队 …), which is the 'conversation.view' list
        // slot. Session scope means the tab receives sessionId.
        ctx.effect(() => step('conversation tab', () => ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id,
          order: 40,
          label: () => '压缩洞察',
          inject: (sessionId) => ({ sessionId }),
        }, (props) => h('div', { style: { padding: '16px 20px' } },
          h(Detail, { sessionId: props.sessionId }))))), 'dsh-compaction-adaptive: conversation tab')
      },
    }
  },
})
