// Declarative dsh-go view builder (v2 with automatic v1 fallback) & formatters for dsh-warden.
// Zero third-party dependencies.

const b = (key) => ({ $: `data.${key}` })

function hasV2Support(caps) {
  const c = caps?.components
  return Array.isArray(c) && c.includes('tabs') && c.includes('collapsible')
}

export function fmtKb(kb) {
  if (!Number.isFinite(Number(kb)) || Number(kb) < 0) return '—'
  const mb = Number(kb) / 1024
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`
  return `${Math.round(mb)} MB`
}

export function fmtBytes(bytes) {
  if (!Number.isFinite(Number(bytes)) || Number(bytes) < 0) return '—'
  const n = Number(bytes)
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${Math.round(n)} B`
}

export function fmtUptime(secs, en = true) {
  if (!Number.isFinite(Number(secs)) || Number(secs) < 0) return '—'
  const s = Math.floor(Number(secs))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return en ? `${d}d ${h}h` : `${d} 天 ${h} 小时`
  if (h > 0) return en ? `${h}h ${m}m` : `${h} 小时 ${m} 分`
  return en ? `${m}m` : `${m} 分钟`
}

export function pressureTone(pct) {
  if (!Number.isFinite(Number(pct))) return 'info'
  if (pct >= 88) return 'bad'
  if (pct >= 72) return 'warn'
  return 'good'
}

export function formatWardenStrip(status, busRes, en = true) {
  const t = status?.telemetry
  if (!t) {
    return { text: en ? 'Warden: no telemetry' : '守卫：无数据', tone: 'warn' }
  }
  const ramPct = Math.round(Number(t.memUsedPct || 0))
  const diskPct = Math.round(Number(t.diskUsedPct || 0))
  const load1 = Number(t.loadAvg?.[0] || 0).toFixed(1)
  const busCount = Number(busRes?.total || 0)
  const maxPct = Math.max(ramPct, diskPct)
  const tone = maxPct >= 88 ? 'bad' : maxPct >= 75 ? 'warn' : 'good'
  const raw = busCount > 0 ? `RAM ${ramPct}% · L${load1} · ${busCount} bus` : `RAM ${ramPct}% · L${load1} · D${diskPct}%`
  return {
    text: raw.length <= 24 ? raw : `R${ramPct}% L${load1} B${busCount}`.slice(0, 24),
    tone,
  }
}

export function buildWardenPanelData(status, busRes, opts = {}) {
  const { en = true, selectedMessage = null, engine = 'js' } = opts
  const t = (zh, enText) => (en ? enText : zh)
  const tel = status?.telemetry || {}

  const memTotalKb = Number(tel.memTotalKb || 0)
  const memAvailKb = Number(tel.memAvailableKb || 0)
  const memUsedKb = Math.max(0, memTotalKb - memAvailKb)
  const memPct = Number(tel.memUsedPct || 0)

  const swapTotalKb = Number(tel.swapTotalKb || 0)
  const swapUsedKb = Number(tel.swapUsedKb || 0)
  const swapPct = swapTotalKb > 0 ? Math.round((swapUsedKb / swapTotalKb) * 1000) / 10 : 0

  const diskTotal = Number(tel.diskTotalBytes || 0)
  const diskUsed = Number(tel.diskUsedBytes || 0)
  const diskAvail = Number(tel.diskAvailBytes || 0)
  const diskPct = Number(tel.diskUsedPct || 0)

  const load = Array.isArray(tel.loadAvg) ? tel.loadAvg : [0, 0, 0]
  const load1 = Number(load[0] || 0)
  const load5 = Number(load[1] || 0)
  const load15 = Number(load[2] || 0)

  const msgs = Array.isArray(busRes?.messages) ? busRes.messages : []
  const totalBus = Number(busRes?.total ?? msgs.length)
  const corruptCount = Array.isArray(busRes?.corruptFiles) ? busRes.corruptFiles.length : Number(busRes?.corruptFiles || 0)

  const vmFacts = [
    {
      label: t('DSH 服务', 'DSH Service'),
      value: `${status?.service_unit || 'dsh-web'}: ${status?.dsh_web || 'unknown'}`,
      tone: status?.dsh_web === 'active' ? 'good' : 'warn',
    },
    { label: t('加速引擎', 'Engine'), value: String(status?.engine || engine), tone: 'info' },
    { label: t('运行时间', 'Uptime'), value: fmtUptime(tel.uptimeSecs, en) },
    { label: t('进程数', 'Processes'), value: String(tel.processCount ?? '—') },
    { label: t('Swap 占用', 'Swap'), value: swapTotalKb > 0 ? `${fmtKb(swapUsedKb)} / ${fmtKb(swapTotalKb)} (${swapPct}%)` : t('无', 'None'), tone: pressureTone(swapPct) },
  ]

  const procRows = (Array.isArray(tel.topRss) ? tel.topRss : []).slice(0, 8).map((p) => [
    String(p.pid),
    fmtKb(p.rssKb),
    String(p.state || '—'),
    String(p.comm || '—'),
  ])

  const selectedId = selectedMessage?.id || msgs[msgs.length - 1]?.id || null
  const busItems = [...msgs].reverse().slice(0, 20).map((m) => ({
    title: `${m.subject || '(no subject)'}`,
    subtitle: `${m.from || '?'} → ${m.to || 'all'} · ${m.replies || 0} ${t('回复', 'replies')} · ${m.integrityOk ? 'SHA-OK' : 'TAMPERED'}`,
    trailing: m.id === selectedId ? `● ${m.id.slice(0, 8)}` : m.id.slice(0, 8),
    icon: m.integrityOk ? 'chat' : 'warning',
    tone: m.integrityOk ? (m.replies > 0 ? 'info' : 'good') : 'bad',
    action: { id: 'inspectMsg', args: { id: m.id } },
  }))

  const busSummary = [
    { label: t('消息总数', 'Total messages'), value: String(totalBus), tone: totalBus > 0 ? 'info' : 'good' },
    { label: t('损坏文件', 'Corrupt files'), value: String(corruptCount), tone: corruptCount > 0 ? 'bad' : 'good' },
  ]

  let msgHeader = t('总线暂无消息', 'No bus messages yet')
  let msgMeta = t('不同会话或代理可通过 bus_post 发信到此邮箱。', 'Sessions can coordinate via bus_post / bus_reply.')
  let msgBody = '—'
  let msgReplies = []

  if (selectedMessage) {
    msgHeader = selectedMessage.subject || selectedMessage.id
    msgMeta = `${selectedMessage.from} → ${selectedMessage.to || 'all'} · ${selectedMessage.integrityOk ? 'SHA-256 OK' : 'SHA-256 MISMATCH'}`
    msgBody = String(selectedMessage.body || '').slice(0, 1200) || '—'
    const reps = Array.isArray(selectedMessage.replies) ? selectedMessage.replies : []
    msgReplies = reps.slice(-10).map((r) => [
      String(r.from || '?'),
      String(r.body || '').slice(0, 120),
    ])
  }

  return {
    ramText: `${Math.round(memPct)}%`,
    ramSub: `${fmtKb(memUsedKb)} / ${fmtKb(memTotalKb)}`,
    ramTone: pressureTone(memPct),
    ramVal: Math.round(memPct),
    swapVal: Math.round(swapPct),
    swapCap: swapTotalKb > 0 ? `${fmtKb(swapUsedKb)} / ${fmtKb(swapTotalKb)} (${swapPct}%)` : t('无 Swap', 'No swap'),
    swapTone: pressureTone(swapPct),
    loadText: load1.toFixed(2),
    loadSub: `${load5.toFixed(2)} / ${load15.toFixed(2)}`,
    loadTone: load1 >= 4 ? 'bad' : load1 >= 2 ? 'warn' : 'good',
    diskText: `${Math.round(diskPct)}%`,
    diskSub: t(`剩 ${fmtBytes(diskAvail)}`, `${fmtBytes(diskAvail)} free`),
    diskTone: pressureTone(diskPct),
    diskVal: Math.round(diskPct),
    diskCap: `${fmtBytes(diskUsed)} / ${fmtBytes(diskTotal)} (${diskPct}%)`,
    vmFacts,
    procRows,
    busSummary,
    busItems,
    msgHeader,
    msgMeta,
    msgBody,
    msgReplies,
    updatedText: en
      ? `Updated ${new Date().toTimeString().slice(0, 8)} · ${status?.engine || engine}`
      : `更新于 ${new Date().toTimeString().slice(0, 8)} · ${status?.engine || engine}`,
  }
}

function buildV1View(t) {
  return {
    type: 'stack',
    title: t('主机与总线', 'VM & Bus'),
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: t('内存', 'RAM'), value: b('ramText'), tone: b('ramTone'), caption: b('ramSub') },
          { type: 'metric', label: t('负载', 'Load'), value: b('loadText'), tone: b('loadTone'), caption: b('loadSub') },
          { type: 'metric', label: t('磁盘', 'Disk'), value: b('diskText'), tone: b('diskTone'), caption: b('diskSub') },
        ],
      },
      { type: 'keyValue', items: b('vmFacts') },
      { type: 'table', columns: ['PID', 'RSS', 'S', t('进程', 'Command')], rows: b('procRows') },
      { type: 'list', items: b('busItems') },
      { type: 'actions', items: [{ label: t('刷新', 'Refresh'), action: 'refresh', icon: 'refresh' }] },
      { type: 'text', text: b('updatedText'), tone: 'muted' },
    ],
  }
}

export function buildWardenView(_scope, caps) {
  const en = String(caps?.locale || '').startsWith('en')
  const t = (zh, enText) => (en ? enText : zh)
  if (!hasV2Support(caps)) return buildV1View(t)

  return {
    v: 2,
    accent: 'teal',
    type: 'stack',
    title: t('主机与总线', 'VM & Bus'),
    style: { gap: 'M' },
    children: [
      {
        type: 'row',
        style: { columns: [1, 1, 1], gap: 'S' },
        children: [
          { type: 'metric', label: t('内存', 'RAM'), value: b('ramText'), tone: b('ramTone'), caption: b('ramSub') },
          { type: 'metric', label: t('负载', 'Load'), value: b('loadText'), tone: b('loadTone'), caption: b('loadSub') },
          { type: 'metric', label: t('磁盘', 'Disk'), value: b('diskText'), tone: b('diskTone'), caption: b('diskSub') },
        ],
      },
      {
        type: 'tabs',
        items: [
          {
            label: t('主机健康', 'VM Health'),
            children: [
              { type: 'progress', label: t('内存使用', 'Memory'), value: b('ramVal'), max: 100, caption: b('ramSub'), tone: b('ramTone') },
              { type: 'progress', label: 'Swap', value: b('swapVal'), max: 100, caption: b('swapCap'), tone: b('swapTone') },
              { type: 'progress', label: t('磁盘占用', 'Disk'), value: b('diskVal'), max: 100, caption: b('diskCap'), tone: b('diskTone') },
              { type: 'keyValue', items: b('vmFacts') },
              {
                type: 'collapsible',
                label: t('高内存进程 (Top RSS)', 'Top RSS processes'),
                expanded: true,
                children: [
                  {
                    type: 'table',
                    columns: [
                      { label: 'PID', align: 'end' },
                      { label: 'RSS', align: 'end' },
                      'S',
                      t('命令', 'Command'),
                    ],
                    rows: b('procRows'),
                  },
                ],
              },
              {
                type: 'actions',
                items: [
                  { label: t('刷新', 'Refresh'), action: 'refresh', icon: 'refresh' },
                ],
              },
              {
                type: 'collapsible',
                label: t('磁盘清理与休眠会话回收', 'Maintenance (Hygiene & Sweep)'),
                expanded: false,
                children: [
                  {
                    type: 'callout',
                    tone: 'info',
                    text: t(
                      '清理仅删除可重建缓存（npm/pip/pnpm/旧日志）；会话回收只清 3 小时以上无活动的进程。需主机已安装 survival 脚本。',
                      'Hygiene clears only rebuildable caches under pressure; Sweep reaps agy sessions idle >3h. Requires host survival scripts.',
                    ),
                  },
                  {
                    type: 'confirm',
                    id: 'runHygiene',
                    confirmLabel: t('执行磁盘清理', 'Run Hygiene'),
                    cancelLabel: t('取消', 'Cancel'),
                  },
                  {
                    type: 'confirm',
                    id: 'runSweep',
                    confirmLabel: t('回收空闲会话', 'Sweep Idle'),
                    cancelLabel: t('取消', 'Cancel'),
                  },
                ],
              },
            ],
          },
          {
            label: t('跨会话总线', 'Bus'),
            children: [
              { type: 'keyValue', items: b('busSummary') },
              { type: 'list', items: b('busItems') },
              {
                type: 'stack',
                style: { card: 'surface', padding: 'M', gap: 'S' },
                children: [
                  { type: 'text', text: b('msgHeader'), style: { size: 'subtitle', weight: 'semibold' } },
                  { type: 'text', text: b('msgMeta'), tone: 'muted', style: { size: 'caption' } },
                  { type: 'text', text: b('msgBody') },
                  {
                    type: 'table',
                    columns: [t('发送者', 'From'), t('回复', 'Reply')],
                    rows: b('msgReplies'),
                  },
                ],
              },
              {
                type: 'actions',
                items: [
                  { label: t('刷新', 'Refresh'), action: 'refresh', icon: 'refresh' },
                  { label: t('校验并压缩', 'Verify & Compact'), action: 'verifyBus', icon: 'check' },
                ],
              },
            ],
          },
        ],
      },
      { type: 'text', text: b('updatedText'), tone: 'muted', style: { size: 'caption' } },
    ],
  }
}
