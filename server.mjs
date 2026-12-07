#!/usr/bin/env node
// dsh-warden — MCP server: cross-session bus + VM ops for self-hosted DSH.
// Zero dependencies. Tools: bus_* (talk to other sessions) and vm_* (status, hygiene, reap).
import { createInterface } from 'node:readline'
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { execFile } from 'node:child_process'

const BUS = process.env.DSH_BUS_DIR || `${process.env.HOME || '/home/ubuntu'}/.dsh/bus`
const BIN = process.env.DSH_WARDEN_BIN || '/usr/local/bin'
const PROTOCOL = '2024-11-05'
mkdirSync(BUS, { recursive: true })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const nid = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
const iso = (ms) => (typeof ms === 'number' ? new Date(ms).toISOString() : null)
const text = (s) => ({ content: [{ type: 'text', text: typeof s === 'string' ? s : JSON.stringify(s, null, 2) }] })
const err = (s) => ({ content: [{ type: 'text', text: 'ERROR: ' + s }], isError: true })

const run = (cmd, args, timeoutMs = 120_000) =>
  new Promise((resolve) => execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 << 20 }, (e, out, errOut) =>
    resolve({ ok: !e, out: (out || '').trim(), err: (errOut || '').trim() })))

// ---- bus store: one JSON file per message, replies embedded, atomic swap ----
function all() {
  let names = []
  try { names = readdirSync(BUS).filter((f) => f.endsWith('.json')) } catch { return [] }
  const out = []
  for (const n of names) { try { out.push(JSON.parse(readFileSync(join(BUS, n), 'utf8'))) } catch { /* partial */ } }
  return out.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
}
function save(m) {
  const p = join(BUS, `${m.id}.json`), t = `${p}.tmp`
  writeFileSync(t, JSON.stringify(m, null, 2)); renameSync(t, p)
}
const brief = (m) => ({ id: m.id, from: m.from, to: m.to ?? null, subject: m.subject, createdAt: iso(m.createdAt),
  replies: m.replies?.length ?? 0, lastReplyAt: iso(m.replies?.length ? m.replies[m.replies.length - 1].at : null) })
const sig = (ms) => ms.map((m) => `${m.id}:${m.replies?.length ?? 0}`).join('|')

const TOOLS = [
  { name: 'bus_post', description: 'Post a message to the shared DSH bus (any session, including the VM manager, can read it).',
    inputSchema: { type: 'object', properties: { from: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' }, to: { type: 'string', description: 'Recipient label; omit to broadcast.' } }, required: ['from', 'subject', 'body'] } },
  { name: 'bus_read', description: 'List bus messages as summaries, newest last.',
    inputSchema: { type: 'object', properties: { sinceMinutes: { type: 'number' }, limit: { type: 'number' } } } },
  { name: 'bus_open', description: 'Open one bus message in full, with all replies.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'bus_reply', description: 'Append a reply to a bus message (answer a request, post a result).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, from: { type: 'string' }, body: { type: 'string' } }, required: ['id', 'from', 'body'] } },
  { name: 'bus_wait', description: 'Wait until a new message or reply appears (max 120s). Returns changed messages.',
    inputSchema: { type: 'object', properties: { maxSeconds: { type: 'number' }, baseline: { type: 'string' } } } },
  { name: 'vm_status', description: 'One-shot VM health: memory pressure, swap, disk, top RSS processes, DSH service state.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'vm_hygiene', description: 'Run the self-gated disk hygiene script (only cleans rebuildable caches, only under pressure).',
    inputSchema: { type: 'object', properties: { apply: { type: 'boolean', description: 'true = actually clean; false/omitted = dry run.' }, force: { type: 'boolean', description: 'Ignore pressure gate (use deliberately).' } } } },
  { name: 'vm_reap', description: 'Sweep agy sessions idle beyond N hours by log evidence (default 3h).',
    inputSchema: { type: 'object', properties: { idleHours: { type: 'number' } } } },
]

async function call(name, args = {}) {
  if (name === 'bus_post') {
    const m = { id: nid(), from: String(args.from || 'unknown'), to: args.to ? String(args.to) : null,
      subject: String(args.subject || '(no subject)'), body: String(args.body || ''), createdAt: Date.now(), replies: [] }
    save(m); return text({ posted: brief(m) })
  }
  if (name === 'bus_read') {
    let msgs = all()
    if (Number(args.sinceMinutes) > 0) {
      const cut = Date.now() - Number(args.sinceMinutes) * 60_000
      msgs = msgs.filter((m) => (m.createdAt ?? 0) >= cut || (m.replies?.length ? m.replies[m.replies.length - 1].at >= cut : false))
    }
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 50))
    return text({ total: msgs.length, messages: msgs.slice(-limit).map(brief) })
  }
  if (name === 'bus_open') {
    const m = all().find((x) => x.id === String(args.id))
    return m ? text(m) : err(`no message ${args.id}`)
  }
  if (name === 'bus_reply') {
    const m = all().find((x) => x.id === String(args.id))
    if (!m) return err(`no message ${args.id}`)
    m.replies = [...(m.replies ?? []), { from: String(args.from || 'unknown'), body: String(args.body || ''), at: Date.now() }]
    save(m); return text({ replied: brief(m) })
  }
  if (name === 'bus_wait') {
    const secs = Math.max(1, Math.min(120, Number(args.maxSeconds) || 30)), deadline = Date.now() + secs * 1000
    const base = typeof args.baseline === 'string' && args.baseline !== '' ? args.baseline : sig(all())
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000))
      const msgs = all()
      if (sig(msgs) !== base) return text({ changed: true, messages: msgs.filter((m) => !base.includes(`${m.id}:${m.replies?.length ?? 0}`)).map(brief) })
    }
    return text({ changed: false, timedOut: true, messages: [] })
  }
  if (name === 'vm_status') {
    const free = await run('bash', ['-c', 'awk \'/MemTotal|MemAvailable/{print $1, $2}\' /proc/meminfo; swapon --show --noheadings | awk \'{s+=$3} END {print "SWAP_TOTAL", s+0}\'; df --output=used,avail,pcent -h / | tail -1; ps -eo pid,rss,etime,comm --sort=-rss | head -6'])
    const svc = await run('systemctl', ['is-active', 'dsh-web'])
    return text({ dsh_web: svc.out || svc.err, raw: free.out })
  }
  if (name === 'vm_hygiene') {
    const script = join(BIN, 'dsh-hygiene.sh')
    if (!existsSync(script)) return err(`missing ${script} — run scripts/install.sh from the dsh-warden package`)
    const mode = args.force === true ? '--force' : args.apply === true ? '--apply' : '--check'
    const r = await run('sudo', ['-n', script, mode], 300_000)
    return text({ mode, ...r })
  }
  if (name === 'vm_reap') {
    const script = join(BIN, 'dsh-idle-reap.sh')
    if (!existsSync(script)) return err(`missing ${script} — run scripts/install.sh from the dsh-warden package`)
    const r = await run('sudo', ['-n', 'env', `IDLE_HOURS=${Number(args.idleHours) || 3}`, script], 120_000)
    return text({ ...r })
  }
  return err(`unknown tool ${name}`)
}

createInterface({ input: process.stdin, terminal: false }).on('line', (line) => {
  const t = line.trim(); if (!t) return
  let msg; try { msg = JSON.parse(t) } catch { return }
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return
  const reply = (payload) => send({ jsonrpc: '2.0', id: msg.id, ...payload })
  if (msg.method === 'initialize') return reply({ result: { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'dsh-warden', version: '0.1.0' } } })
  if (msg.method.startsWith('notifications/')) return
  if (msg.method === 'tools/list') return reply({ result: { tools: TOOLS } })
  if (msg.method === 'ping') return reply({ result: {} })
  if (msg.method === 'tools/call') {
    return call(msg.params?.name, msg.params?.arguments).then((r) => reply({ result: r }), (e) => reply({ result: err(String(e)) }))
  }
  reply({ error: { code: -32601, message: `method not found: ${msg.method}` } })
})
