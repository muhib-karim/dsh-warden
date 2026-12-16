// Native DSH / DSH Go 2.0 plugin entry for dsh-warden.
// Provides the DSH Go mobile VM/Bus dashboard and optionally registers all 9 Warden tools in-process.
import { defaultBusDir, openMessage, scanBus, verifyAndCompactBus } from './bus.mjs'
import { buildWardenPanelData, buildWardenView, formatWardenStrip } from './dshgo-view.mjs'
import { activeEngineName } from './native.mjs'
import { getVmStatus } from './vm.mjs'
import { callTool } from '../server.mjs'

export const name = 'dsh-warden'

const POLL_MS = 30_000

const WARDEN_TOOL_SPECS = [
  {
    name: 'bus_post',
    description: 'Post a message to the shared DSH bus (any session can read it).',
    parameters: {
      from: { type: 'string', required: true },
      subject: { type: 'string', required: true },
      body: { type: 'string', required: true },
      to: { type: 'string', description: 'Recipient label; omit to broadcast.' },
    },
  },
  {
    name: 'bus_read',
    description: 'List bus messages as summaries, newest last.',
    parameters: {
      sinceMinutes: { type: 'number' },
      limit: { type: 'number' },
      to: { type: 'string', description: 'Optional recipient filter.' },
    },
  },
  {
    name: 'bus_open',
    description: 'Open one bus message in full, with all replies and SHA-256 integrity status.',
    parameters: { id: { type: 'string', required: true } },
  },
  {
    name: 'bus_reply',
    description: 'Append a reply to a bus message (lock-protected atomic write).',
    parameters: {
      id: { type: 'string', required: true },
      from: { type: 'string', required: true },
      body: { type: 'string', required: true },
    },
  },
  {
    name: 'bus_wait',
    description: 'Wait until a new message or reply appears (max 120s).',
    parameters: {
      maxSeconds: { type: 'number' },
      baseline: { type: 'string' },
    },
  },
  {
    name: 'bus_verify',
    description: 'Verify SHA-256 integrity of bus messages, quarantine corrupt files, and optionally compact retention.',
    parameters: {
      maxMessages: { type: 'number' },
      maxBytes: { type: 'number' },
      apply: { type: 'boolean' },
    },
  },
  {
    name: 'vm_status',
    description: 'One-shot VM health via zero-fork Linux /proc telemetry: memory pressure, swap, disk, top RSS processes, DSH service state.',
    parameters: {},
  },
  {
    name: 'vm_hygiene',
    description: 'Run the self-gated disk hygiene script (only cleans rebuildable caches under pressure).',
    parameters: { apply: { type: 'boolean' }, force: { type: 'boolean' } },
  },
  {
    name: 'vm_reap',
    description: 'Sweep agy sessions idle beyond N hours by log evidence (default 3h).',
    parameters: { idleHours: { type: 'number' } },
  },
]

export function apply(ctx) {
  let selectedMessageId = null

  async function collectSnapshot() {
    const busDir = defaultBusDir()
    const [status, busRes] = await Promise.all([
      getVmStatus(),
      Promise.resolve().then(() => {
        try {
          return scanBus(busDir, { limit: 30 })
        } catch {
          return { total: 0, corruptFiles: [], messages: [] }
        }
      }),
    ])
    const msgs = busRes?.messages || []
    if (!selectedMessageId || !msgs.some((m) => m.id === selectedMessageId)) {
      selectedMessageId = msgs[msgs.length - 1]?.id || null
    }
    let selectedMessage = null
    if (selectedMessageId) {
      try {
        selectedMessage = openMessage(selectedMessageId, busDir)
      } catch {
        selectedMessage = null
      }
    }
    return { status, busRes, selectedMessage }
  }

  ctx.inject(['dshGo'], (c) => {
    c.dshGo.strip('warden-strip', (_scope, emit, caps) => {
      const en = String(caps?.locale || '').startsWith('en')
      let alive = true
      const tick = async () => {
        try {
          const { status, busRes } = await collectSnapshot()
          if (alive) emit(formatWardenStrip(status, busRes, en))
        } catch {
          if (alive) emit({ text: en ? 'Warden: offline' : '守卫：离线', tone: 'warn' })
        }
      }
      tick()
      const timer = setInterval(tick, POLL_MS)
      return () => {
        alive = false
        clearInterval(timer)
      }
    })

    c.dshGo.panel('warden-dash', {
      view: buildWardenView,
      data: (_scope, emit, caps) => {
        const en = String(caps?.locale || '').startsWith('en')
        let alive = true
        const push = async () => {
          try {
            const snap = await collectSnapshot()
            if (!alive) return
            emit(
              buildWardenPanelData(snap.status, snap.busRes, {
                en,
                selectedMessage: snap.selectedMessage,
                engine: activeEngineName(),
              }),
            )
          } catch (err) {
            if (!alive) return
            emit({
              ramText: '—',
              ramSub: String(err?.message || err).slice(0, 60),
              ramTone: 'warn',
              ramVal: 0,
              swapVal: 0,
              swapCap: '—',
              swapTone: 'info',
              loadText: '—',
              loadSub: '—',
              loadTone: 'info',
              diskText: '—',
              diskSub: '—',
              diskTone: 'info',
              diskVal: 0,
              diskCap: '—',
              vmFacts: [],
              procRows: [],
              busSummary: [],
              busItems: [],
              msgHeader: en ? 'Warden error' : '守卫出错',
              msgMeta: String(err?.message || err).slice(0, 80),
              msgBody: '—',
              msgReplies: [],
              updatedText: '—',
            })
          }
        }
        push()
        const timer = setInterval(push, POLL_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      },
      actions: {
        refresh: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          return {
            pending: { label: en ? 'Refreshing…' : '正在刷新…', timeoutMs: 12_000 },
            result: async () => {
              const snap = await collectSnapshot()
              return {
                patch: buildWardenPanelData(snap.status, snap.busRes, {
                  en,
                  selectedMessage: snap.selectedMessage,
                  engine: activeEngineName(),
                }),
                toast: en ? 'Refreshed' : '已刷新',
              }
            },
          }
        },
        inspectMsg: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          const id = event?.value?.id
          if (!id) return { toast: en ? 'Unknown message' : '未知消息' }
          selectedMessageId = id
          return {
            pending: { label: en ? 'Loading…' : '读取中…', timeoutMs: 10_000 },
            result: async () => {
              const snap = await collectSnapshot()
              return {
                patch: buildWardenPanelData(snap.status, snap.busRes, {
                  en,
                  selectedMessage: snap.selectedMessage,
                  engine: activeEngineName(),
                }),
              }
            },
          }
        },
        verifyBus: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          return {
            pending: { label: en ? 'Verifying bus…' : '校验总线中…', timeoutMs: 15_000 },
            result: async () => {
              const res = verifyAndCompactBus(defaultBusDir(), { dryRun: false })
              const snap = await collectSnapshot()
              return {
                patch: buildWardenPanelData(snap.status, snap.busRes, {
                  en,
                  selectedMessage: snap.selectedMessage,
                  engine: activeEngineName(),
                }),
                toast: en
                  ? `Verified (${res.quarantined} quarantined, ${res.prunedMessages} pruned)`
                  : `校验完成（隔离 ${res.quarantined} · 清理 ${res.prunedMessages}）`,
              }
            },
          }
        },
        runHygiene: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          if (!event?.value?.confirmed) return { toast: en ? 'Cancelled' : '已取消' }
          return {
            pending: { label: en ? 'Running hygiene…' : '清理缓存中…', timeoutMs: 60_000 },
            result: async (signal) => {
              const res = await callTool('vm_hygiene', { apply: true }, { signal })
              const msg = res?.content?.[0]?.text || ''
              const snap = await collectSnapshot()
              return {
                patch: buildWardenPanelData(snap.status, snap.busRes, {
                  en,
                  selectedMessage: snap.selectedMessage,
                  engine: activeEngineName(),
                }),
                toast: res?.isError
                  ? String(msg).slice(0, 38)
                  : en ? 'Hygiene finished' : '磁盘清理完成',
              }
            },
          }
        },
        runSweep: (_scope, event) => {
          const en = String(event?.locale || '').startsWith('en')
          if (!event?.value?.confirmed) return { toast: en ? 'Cancelled' : '已取消' }
          return {
            pending: { label: en ? 'Sweeping idle…' : '回收会话中…', timeoutMs: 30_000 },
            result: async (signal) => {
              const res = await callTool('vm_reap', { idleHours: 3 }, { signal })
              const msg = res?.content?.[0]?.text || ''
              const snap = await collectSnapshot()
              return {
                patch: buildWardenPanelData(snap.status, snap.busRes, {
                  en,
                  selectedMessage: snap.selectedMessage,
                  engine: activeEngineName(),
                }),
                toast: res?.isError
                  ? String(msg).slice(0, 38)
                  : en ? 'Idle sweep finished' : '会话回收完成',
              }
            },
          }
        },
      },
    })
  })

  ctx.inject(['tools'], async (c) => {
    let defineTool
    try {
      ({ defineTool } = await import('@deepseek-ai/dsh-tools'))
    } catch {
      return
    }
    if (typeof defineTool !== 'function' || !c.tools?.register) return
    for (const spec of WARDEN_TOOL_SPECS) {
      c.tools.register(
        defineTool({
          name: spec.name,
          description: spec.description,
          parameters: spec.parameters,
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          async execute(args, exec) {
            const res = await callTool(spec.name, args, { signal: exec?.signal })
            const out = res?.content?.[0]?.text ?? ''
            if (res?.isError) throw new Error(out)
            return out
          },
        }),
      )
    }
  })
}
