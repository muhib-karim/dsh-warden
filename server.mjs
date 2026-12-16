#!/usr/bin/env node
// dsh-warden — MCP server: cross-session bus + VM ops for self-hosted DSH.
// Zero runtime npm dependencies with optional Rust N-API accelerator (rust/warden-fast).
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  defaultBusDir,
  ensureBusDir,
  openMessage,
  postMessage,
  replyMessage,
  scanBus,
  verifyAndCompactBus,
  waitForBusChange,
} from './lib/bus.mjs'
import { activeEngineName } from './lib/native.mjs'
import { getVmStatus, resolveSafeScript, runFile, validateIdleHours } from './lib/vm.mjs'

export const PROTOCOL = '2024-11-05'
export const VERSION = '0.3.0'

export const TOOLS = [
  {
    name: 'bus_post',
    description: 'Post a message to the shared DSH bus (any session, including the VM manager, can read it).',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string' },
        subject: { type: 'string' },
        body: { type: 'string' },
        to: { type: 'string', description: 'Recipient label; omit to broadcast.' },
      },
      required: ['from', 'subject', 'body'],
    },
  },
  {
    name: 'bus_read',
    description: 'List bus messages as summaries, newest last.',
    inputSchema: {
      type: 'object',
      properties: {
        sinceMinutes: { type: 'number' },
        limit: { type: 'number' },
        to: { type: 'string', description: 'Optional recipient filter.' },
      },
    },
  },
  {
    name: 'bus_open',
    description: 'Open one bus message in full, with all replies and SHA-256 integrity status.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
  {
    name: 'bus_reply',
    description: 'Append a reply to a bus message (lock-protected atomic write).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        from: { type: 'string' },
        body: { type: 'string' },
      },
      required: ['id', 'from', 'body'],
    },
  },
  {
    name: 'bus_wait',
    description: 'Wait until a new message or reply appears (max 120s). Returns changed messages and new signature.',
    inputSchema: {
      type: 'object',
      properties: {
        maxSeconds: { type: 'number' },
        baseline: { type: 'string' },
      },
    },
  },
  {
    name: 'bus_verify',
    description: 'Verify SHA-256 integrity of bus messages, quarantine corrupt files, and optionally compact retention.',
    inputSchema: {
      type: 'object',
      properties: {
        maxMessages: { type: 'number' },
        maxBytes: { type: 'number' },
        apply: { type: 'boolean', description: 'true = quarantine corrupt files and prune overflow; false/omitted = dry run.' },
      },
    },
  },
  {
    name: 'vm_status',
    description: 'One-shot VM health via zero-fork Linux /proc telemetry: memory pressure, swap, disk, top RSS processes, DSH service state.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'vm_hygiene',
    description: 'Run the self-gated disk hygiene script (only cleans rebuildable caches, only under pressure).',
    inputSchema: {
      type: 'object',
      properties: {
        apply: { type: 'boolean', description: 'true = actually clean; false/omitted = dry run.' },
        force: { type: 'boolean', description: 'Ignore pressure gate (use deliberately).' },
      },
    },
  },
  {
    name: 'vm_reap',
    description: 'Sweep agy sessions idle beyond N hours by log evidence (default 3h).',
    inputSchema: {
      type: 'object',
      properties: { idleHours: { type: 'number' } },
    },
  },
]

const text = (s) => ({
  content: [{ type: 'text', text: typeof s === 'string' ? s : JSON.stringify(s, null, 2) }],
})
const err = (s) => ({ content: [{ type: 'text', text: 'ERROR: ' + s }], isError: true })

export async function callTool(name, rawArgs = {}, ctx = {}) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}
  const busDir = ctx.busDir || defaultBusDir()
  const binDir = ctx.binDir || process.env.DSH_WARDEN_BIN || '/usr/local/bin'

  if (name === 'bus_post') {
    const posted = postMessage(args, busDir)
    return text({ posted, engine: activeEngineName() })
  }
  if (name === 'bus_read') {
    const res = scanBus(busDir, {
      sinceMinutes: args.sinceMinutes,
      limit: args.limit,
      recipient: args.to,
    })
    return text({
      total: res.total,
      signature: res.signature,
      corruptFiles: res.corruptFiles.length,
      engine: activeEngineName(),
      messages: res.messages,
    })
  }
  if (name === 'bus_open') {
    const m = openMessage(String(args.id ?? ''), busDir)
    return m ? text(m) : err(`no message ${args.id}`)
  }
  if (name === 'bus_reply') {
    const replied = await replyMessage(args, busDir)
    return replied ? text({ replied }) : err(`no message ${args.id}`)
  }
  if (name === 'bus_wait') {
    const res = await waitForBusChange(args, busDir, ctx.signal)
    return text(res)
  }
  if (name === 'bus_verify') {
    const res = verifyAndCompactBus(busDir, {
      maxMessages: args.maxMessages,
      maxBytes: args.maxBytes,
      dryRun: args.apply !== true,
    })
    return text({ engine: activeEngineName(), ...res })
  }
  if (name === 'vm_status') {
    const status = await getVmStatus({ checkService: ctx.checkService })
    return text(status)
  }
  if (name === 'vm_hygiene') {
    let script
    try {
      script = resolveSafeScript(binDir, 'dsh-hygiene.sh')
    } catch (e) {
      return err(`missing or unsafe dsh-hygiene.sh in ${binDir} (${e.message}) — run scripts/install.sh from dsh-warden`)
    }
    const mode = args.force === true ? '--force' : args.apply === true ? '--apply' : '--check'
    const r = await runFile('sudo', ['-n', script, mode], 300_000)
    return text({ mode, ...r })
  }
  if (name === 'vm_reap') {
    let script
    try {
      script = resolveSafeScript(binDir, 'dsh-idle-reap.sh')
    } catch (e) {
      return err(`missing or unsafe dsh-idle-reap.sh in ${binDir} (${e.message}) — run scripts/install.sh from dsh-warden`)
    }
    const idleHours = validateIdleHours(args.idleHours)
    const r = await runFile('sudo', ['-n', 'env', `IDLE_HOURS=${idleHours}`, script], 120_000)
    return text({ idleHours, ...r })
  }
  return err(`unknown tool ${name}`)
}

export async function handleJsonRpcLine(line, ctx = {}) {
  const t = String(line ?? '').trim()
  if (!t) return null
  let msg
  try {
    msg = JSON.parse(t)
  } catch {
    return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }
  }
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return null
  }
  if (msg.method.startsWith('notifications/')) return null
  const reply = (payload) => ({ jsonrpc: '2.0', id: msg.id ?? null, ...payload })

  if (msg.method === 'initialize') {
    return reply({
      result: {
        protocolVersion: PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-warden', version: VERSION },
      },
    })
  }
  if (msg.method === 'tools/list') return reply({ result: { tools: TOOLS } })
  if (msg.method === 'ping') return reply({ result: {} })
  if (msg.method === 'tools/call') {
    try {
      const r = await callTool(msg.params?.name, msg.params?.arguments, ctx)
      return reply({ result: r })
    } catch (e) {
      return reply({ result: err(e instanceof Error ? e.message : String(e)) })
    }
  }
  return reply({ error: { code: -32601, message: `method not found: ${msg.method}` } })
}

export function startStdioServer(ctx = {}) {
  ensureBusDir(ctx.busDir || defaultBusDir())
  const abortController = new AbortController()
  const rl = createInterface({ input: process.stdin, terminal: false })
  const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')

  rl.on('close', () => abortController.abort())
  rl.on('line', (line) => {
    handleJsonRpcLine(line, { ...ctx, signal: abortController.signal }).then((res) => {
      if (res) send(res)
    })
  })
  return { rl, abortController }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  startStdioServer()
}
