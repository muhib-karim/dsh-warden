import { execFile } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, realpathSync, statfsSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { activeEngineName, loadNativeEngine } from './native.mjs'

export const MIN_IDLE_HOURS = 0.5
export const MAX_IDLE_HOURS = 720
const PAGE_SIZE_KB = 4

export function runFile(cmd, args, timeoutMs = 120_000) {
  return new Promise((resolveRun) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 << 20 }, (e, out, errOut) => {
      resolveRun({
        ok: !e,
        code: e && typeof e.code === 'number' ? e.code : (e ? 1 : 0),
        out: (out || '').trim(),
        err: (errOut || '').trim(),
      })
    })
  })
}

function parseMeminfoJs(raw) {
  let memTotalKb = 0
  let memAvailableKb = 0
  let swapTotalKb = 0
  let swapFreeKb = 0
  for (const line of raw.split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 2) continue
    const val = Number(parts[1])
    if (!Number.isFinite(val)) continue
    if (parts[0] === 'MemTotal:') memTotalKb = val
    else if (parts[0] === 'MemAvailable:') memAvailableKb = val
    else if (parts[0] === 'SwapTotal:') swapTotalKb = val
    else if (parts[0] === 'SwapFree:') swapFreeKb = val
  }
  return { memTotalKb, memAvailableKb, swapTotalKb, swapFreeKb }
}

function parseProcStatJs(raw) {
  const open = raw.indexOf('(')
  const close = raw.lastIndexOf(')')
  if (open < 0 || close <= open) return null
  const comm = raw.slice(open + 1, close)
  const fields = raw.slice(close + 2).trim().split(/\s+/)
  if (fields.length <= 21) return null
  const state = fields[0]
  const rssPages = Number(fields[21])
  if (!Number.isFinite(rssPages) || rssPages < 0) return null
  return { comm, state, rssKb: rssPages * PAGE_SIZE_KB }
}

/**
 * Zero-fork Linux /proc + statfs telemetry reader (JS fallback).
 */
export function readVmTelemetryJs(topN = 5, mountPath = '/') {
  const mount = typeof mountPath === 'string' && mountPath.startsWith('/') ? mountPath : '/'
  let mem = { memTotalKb: 0, memAvailableKb: 0, swapTotalKb: 0, swapFreeKb: 0 }
  try {
    mem = parseMeminfoJs(readFileSync('/proc/meminfo', 'utf8'))
  } catch {}
  const memUsedPct = mem.memTotalKb > 0
    ? Math.round(((mem.memTotalKb - mem.memAvailableKb) * 1000) / mem.memTotalKb) / 10
    : 0
  const swapUsedKb = Math.max(0, mem.swapTotalKb - mem.swapFreeKb)

  let loadAvg = [0, 0, 0]
  try {
    const parts = readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/)
    loadAvg = [Number(parts[0]) || 0, Number(parts[1]) || 0, Number(parts[2]) || 0]
  } catch {}

  let uptimeSecs = 0
  try {
    uptimeSecs = Number(readFileSync('/proc/uptime', 'utf8').trim().split(/\s+/)[0]) || 0
  } catch {}

  let diskTotalBytes = 0
  let diskAvailBytes = 0
  let diskUsedBytes = 0
  let diskUsedPct = 0
  try {
    const st = statfsSync(mount)
    const bsize = Number(st.bsize || st.frsize || 4096)
    diskTotalBytes = Number(st.blocks) * bsize
    diskAvailBytes = Number(st.bavail) * bsize
    const freeBytes = Number(st.bfree) * bsize
    diskUsedBytes = Math.max(0, diskTotalBytes - freeBytes)
    const denom = diskUsedBytes + diskAvailBytes
    diskUsedPct = denom > 0 ? Math.round((diskUsedBytes * 1000) / denom) / 10 : 0
  } catch {}

  const procs = []
  try {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue
      const pid = Number(name)
      try {
        const parsed = parseProcStatJs(readFileSync(`/proc/${name}/stat`, 'utf8'))
        if (parsed) {
          procs.push({ pid, rssKb: parsed.rssKb, comm: parsed.comm, state: parsed.state })
        }
      } catch {
        // Process exited between readdir and readFile
      }
    }
  } catch {}

  const keep = Math.max(1, Math.min(50, Math.trunc(Number(topN) || 5)))
  procs.sort((a, b) => b.rssKb - a.rssKb || a.pid - b.pid)

  return {
    memTotalKb: mem.memTotalKb,
    memAvailableKb: mem.memAvailableKb,
    memUsedPct,
    swapTotalKb: mem.swapTotalKb,
    swapUsedKb,
    loadAvg,
    uptimeSecs,
    diskMount: mount,
    diskTotalBytes,
    diskAvailBytes,
    diskUsedBytes,
    diskUsedPct,
    processCount: procs.length,
    topRss: procs.slice(0, keep),
  }
}

export function readVmTelemetry(topN = 5, mountPath = '/') {
  const keep = Math.max(1, Math.min(50, Math.trunc(Number(topN) || 5)))
  const mount = typeof mountPath === 'string' && mountPath.startsWith('/') ? mountPath : '/'
  const native = loadNativeEngine()
  if (native) {
    return JSON.parse(native.vmTelemetryLinux(keep, mount))
  }
  return readVmTelemetryJs(keep, mount)
}

export async function detectDshService(opts = {}, runner = runFile) {
  const explicit = opts.serviceName || process.env.DSH_WARDEN_SERVICE
  if (explicit) {
    const sysSvc = await runner('systemctl', ['is-active', explicit], 5_000)
    if (sysSvc.ok || sysSvc.out === 'active' || sysSvc.out === 'activating') {
      return { unit: explicit, state: sysSvc.out || 'active' }
    }
    const usrSvc = await runner('systemctl', ['--user', 'is-active', explicit], 5_000)
    if (usrSvc.ok || usrSvc.out) {
      return { unit: `${explicit} (user)`, state: usrSvc.out || usrSvc.err || 'unknown' }
    }
    return { unit: explicit, state: sysSvc.out || sysSvc.err || 'unavailable' }
  }

  const sysWeb = await runner('systemctl', ['is-active', 'dsh-web'], 5_000)
  if (sysWeb.ok || sysWeb.out === 'active') {
    return { unit: 'dsh-web', state: sysWeb.out || 'active' }
  }
  const userHarness = await runner('systemctl', ['--user', 'is-active', 'dsh-harness'], 5_000)
  if (userHarness.ok || userHarness.out === 'active') {
    return { unit: 'dsh-harness (user)', state: userHarness.out || 'active' }
  }
  return {
    unit: 'dsh-web',
    state: sysWeb.out || userHarness.out || sysWeb.err || 'unavailable',
  }
}

export async function getVmStatus(opts = {}) {
  const telemetry = readVmTelemetry(opts.topN ?? 5, opts.mountPath ?? '/')
  let dshWeb = 'unknown'
  let serviceUnit = 'dsh-web'
  if (opts.checkService !== false) {
    const detected = await detectDshService(opts, opts.runner || runFile)
    dshWeb = detected.state
    serviceUnit = detected.unit
  }
  return {
    engine: activeEngineName(),
    dsh_web: dshWeb,
    service_unit: serviceUnit,
    telemetry,
  }
}

export function resolveSafeScript(binDir, scriptName) {
  if (!/^[a-z0-9._-]+\.sh$/i.test(scriptName)) {
    throw new Error(`invalid script name: ${scriptName}`)
  }
  const canonicalBin = realpathSync(binDir)
  const target = resolve(canonicalBin, scriptName)
  if (!target.startsWith(canonicalBin + sep)) {
    throw new Error('script path traversal rejected')
  }
  const lst = lstatSync(target)
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`refusing to execute symlink or non-file script: ${target}`)
  }
  return target
}

export function validateIdleHours(raw) {
  if (raw === undefined || raw === null || raw === '') return 3
  const n = Number(raw)
  if (!Number.isFinite(n) || n < MIN_IDLE_HOURS || n > MAX_IDLE_HOURS) {
    throw new Error(`idleHours must be a finite number between ${MIN_IDLE_HOURS} and ${MAX_IDLE_HOURS}`)
  }
  return Math.max(1, Math.round(n))
}
