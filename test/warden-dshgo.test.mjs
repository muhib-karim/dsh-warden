import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildWardenPanelData, buildWardenView, formatWardenStrip } from '../lib/dshgo-view.mjs'
import { apply } from '../lib/plugin.mjs'
import { detectDshService } from '../lib/vm.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

test('cordis.patch.yml is portable with zero hardcoded user paths', () => {
  const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.doesNotMatch(patch, /\/home\/|\/Users\/|\/root\//)
  assert.match(patch, /name:\s*dsh-warden/)
})

test('formatWardenStrip stays within 24 chars and sets pressure tone', () => {
  const ok = formatWardenStrip(
    { telemetry: { memUsedPct: 48.2, diskUsedPct: 35, loadAvg: [0.34, 0.2, 0.1] } },
    { total: 3 },
    true,
  )
  assert.ok(ok.text.length <= 24, ok.text)
  assert.equal(ok.tone, 'good')

  const hot = formatWardenStrip(
    { telemetry: { memUsedPct: 92.4, diskUsedPct: 40, loadAvg: [3.1, 2.5, 1.9] } },
    { total: 0 },
    true,
  )
  assert.ok(hot.text.length <= 24, hot.text)
  assert.equal(hot.tone, 'bad')
})

test('buildWardenView renders both v2 and v1 fallback cleanly and panel data formats VM + Bus', () => {
  const v2 = buildWardenView({}, { locale: 'en-US', components: ['tabs', 'collapsible', 'stack', 'progress'] })
  assert.equal(v2.v, 2)
  assert.equal(v2.accent, 'teal')

  const v1 = buildWardenView({}, { locale: 'zh-CN', components: ['stack', 'list', 'metric'] })
  assert.equal(v1.v, undefined)
  assert.equal(v1.title, '主机与总线')

  const panel = buildWardenPanelData(
    {
      engine: 'js',
      dsh_web: 'active',
      service_unit: 'dsh-harness (user)',
      telemetry: {
        memTotalKb: 12000000,
        memAvailableKb: 6000000,
        memUsedPct: 50,
        swapTotalKb: 2000000,
        swapUsedKb: 100000,
        diskTotalBytes: 40 * 1024 ** 3,
        diskUsedBytes: 16 * 1024 ** 3,
        diskAvailBytes: 24 * 1024 ** 3,
        diskUsedPct: 40,
        loadAvg: [0.42, 0.3, 0.2],
        uptimeSecs: 7200,
        processCount: 120,
        topRss: [{ pid: 42, rssKb: 512000, state: 'S', comm: 'node' }],
      },
    },
    {
      total: 1,
      corruptFiles: [],
      messages: [{ id: 'msg1', from: 'agent-a', to: 'all', subject: 'Ping', replies: 0, integrityOk: true }],
    },
    {
      en: true,
      selectedMessage: { id: 'msg1', from: 'agent-a', to: 'all', subject: 'Ping', body: 'Hello', replies: [], integrityOk: true },
    },
  )

  assert.equal(panel.ramText, '50%')
  assert.equal(panel.busItems.length, 1)
  assert.equal(panel.procRows.length, 1)
  assert.equal(panel.msgHeader, 'Ping')
})

test('detectDshService falls back from system dsh-web to user dsh-harness', async () => {
  const res = await detectDshService({}, async (_cmd, args) => {
    if (args.includes('dsh-web')) return { ok: false, code: 3, out: 'inactive', err: '' }
    if (args.includes('--user') && args.includes('dsh-harness')) return { ok: true, code: 0, out: 'active', err: '' }
    return { ok: false, code: 1, out: '', err: '' }
  })
  assert.equal(res.unit, 'dsh-harness (user)')
  assert.equal(res.state, 'active')
})

test('apply(ctx) registers DSH Go strip and panel cleanly and cancels unconfirmed maintenance', () => {
  const panels = {}
  const strips = {}
  apply({
    inject(deps, fn) {
      if (deps.includes('dshGo')) {
        fn({
          dshGo: {
            strip: (id, handler) => { strips[id] = handler },
            panel: (id, def) => { panels[id] = def },
          },
        })
      }
    },
  })
  assert.ok(strips['warden-strip'])
  assert.ok(panels['warden-dash'])
  assert.deepEqual(panels['warden-dash'].actions.runHygiene({}, { locale: 'en-US', value: { confirmed: false } }), { toast: 'Cancelled' })
})
