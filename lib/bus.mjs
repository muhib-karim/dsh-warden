import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { loadNativeEngine } from './native.mjs'

export const ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/
export const MAX_SUBJECT_CHARS = 512
export const MAX_LABEL_CHARS = 128
export const MAX_BODY_BYTES = 256 * 1024
export const MAX_FILE_BYTES = 2 * 1024 * 1024
export const MAX_REPLIES_PER_MESSAGE = 500
export const DEFAULT_MAX_MESSAGES = 500
export const DEFAULT_MAX_BUS_BYTES = 32 * 1024 * 1024
const LOCK_STALE_MS = 10_000
const LOCK_RETRY_MS = 10
const LOCK_MAX_WAIT_MS = 5_000
const CORRUPT_DIR = '.corrupt'

export function defaultBusDir() {
  return process.env.DSH_BUS_DIR || join(homedir(), '.dsh', 'bus')
}

export function ensureBusDir(busDir = defaultBusDir()) {
  mkdirSync(busDir, { recursive: true, mode: 0o700 })
  return realpathSync(busDir)
}

export function isValidMessageId(id) {
  return typeof id === 'string' && ID_REGEX.test(id)
}

export function newMessageId() {
  return `${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`
}

export function isoTimestamp(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
}

function u64LE(n) {
  const b = Buffer.allocUnsafe(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}

function i64LE(n) {
  const b = Buffer.allocUnsafe(8)
  b.writeBigInt64LE(BigInt(Math.trunc(Number.isFinite(n) ? n : 0)))
  return b
}

/**
 * Deterministic SHA-256 content hash over canonical message fields.
 * Bit-for-bit identical to rust/warden-fast `message_content_hash`.
 */
export function computeMessageHash(msg) {
  const h = createHash('sha256')
  const feed = (s) => {
    const buf = Buffer.from(String(s ?? ''), 'utf8')
    h.update(u64LE(buf.length))
    h.update(buf)
  }
  feed(msg.id)
  feed(msg.from)
  feed(msg.to ?? '')
  feed(msg.subject)
  feed(msg.body ?? '')
  h.update(i64LE(msg.createdAt ?? 0))
  const replies = Array.isArray(msg.replies) ? msg.replies : []
  h.update(u64LE(replies.length))
  for (const r of replies) {
    feed(r.from)
    feed(r.body)
    h.update(i64LE(r.at ?? 0))
  }
  return h.digest('hex')
}

export function verifyMessageIntegrity(msg) {
  if (!msg || typeof msg !== 'object') return false
  if (typeof msg.sha256 !== 'string' || msg.sha256.length === 0) return true
  return msg.sha256.toLowerCase() === computeMessageHash(msg)
}

function sanitizeLabel(value, fallback) {
  const s = String(value ?? '').replace(/[\r\n\0]/g, ' ').trim()
  if (!s) return fallback
  return s.slice(0, MAX_LABEL_CHARS)
}

function sanitizeSubject(value) {
  const s = String(value ?? '').replace(/[\r\n\0]/g, ' ').trim()
  if (!s) return '(no subject)'
  return s.slice(0, MAX_SUBJECT_CHARS)
}

function validateBody(value) {
  const s = String(value ?? '')
  if (Buffer.byteLength(s, 'utf8') > MAX_BODY_BYTES) {
    throw new Error(`body exceeds limit (${MAX_BODY_BYTES} bytes)`)
  }
  return s
}

function safeMessagePath(busDir, id) {
  if (!isValidMessageId(id)) {
    throw new Error(`invalid message id: ${String(id).slice(0, 64)}`)
  }
  const canonicalDir = ensureBusDir(busDir)
  const target = resolve(canonicalDir, `${id}.json`)
  if (!target.startsWith(canonicalDir + sep)) {
    throw new Error('path traversal rejected')
  }
  return { canonicalDir, target }
}

/**
 * Atomic write with unique O_EXCL temp file, fsync, and rename.
 */
export function atomicWriteJson(targetPath, obj) {
  const payload = Buffer.from(JSON.stringify(obj, null, 2), 'utf8')
  if (payload.length > MAX_FILE_BYTES) {
    throw new Error(`serialized message exceeds max size (${MAX_FILE_BYTES} bytes)`)
  }
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let fd
  try {
    fd = openSync(tmpPath, 'wx', 0o600)
    writeSync(fd, payload, 0, payload.length, 0)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmpPath, targetPath)
  } catch (e) {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
    try { unlinkSync(tmpPath) } catch {}
    throw e
  }
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms))
}

/**
 * Exclusive lockfile with stale-lock recovery to prevent lost updates on concurrent bus_reply.
 */
export async function withFileLock(targetPath, fn) {
  const lockPath = `${targetPath}.lock`
  const deadline = Date.now() + LOCK_MAX_WAIT_MS
  let fd
  while (true) {
    try {
      fd = openSync(lockPath, 'wx', 0o600)
      writeSync(fd, `${process.pid}:${Date.now()}\n`)
      closeSync(fd)
      fd = undefined
      break
    } catch (e) {
      if (e && e.code === 'EEXIST') {
        try {
          const st = statSync(lockPath)
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            try { unlinkSync(lockPath) } catch {}
            continue
          }
        } catch {
          continue
        }
        if (Date.now() >= deadline) {
          throw new Error(`timed out acquiring lock for ${targetPath}`)
        }
        await sleep(LOCK_RETRY_MS)
        continue
      }
      throw e
    }
  }
  try {
    return await fn()
  } finally {
    try { unlinkSync(lockPath) } catch {}
  }
}

export function briefMessage(m, integrityOk = verifyMessageIntegrity(m)) {
  const replies = Array.isArray(m.replies) ? m.replies : []
  const lastReplyAt = replies.length ? replies[replies.length - 1]?.at : null
  return {
    id: m.id,
    from: m.from,
    to: m.to ?? null,
    subject: m.subject,
    createdAt: isoTimestamp(m.createdAt),
    replies: replies.length,
    lastReplyAt: isoTimestamp(lastReplyAt),
    integrityOk: Boolean(integrityOk),
  }
}

export function parseSignature(sig) {
  const map = new Map()
  if (typeof sig !== 'string' || !sig) return map
  for (const token of sig.split('|')) {
    const idx = token.lastIndexOf(':')
    if (idx <= 0) continue
    const id = token.slice(0, idx)
    const count = Number(token.slice(idx + 1))
    if (isValidMessageId(id) && Number.isInteger(count) && count >= 0) {
      map.set(id, count)
    }
  }
  return map
}

export function diffSignature(baseSig, currentBriefs) {
  const baseMap = parseSignature(baseSig)
  return currentBriefs.filter((m) => baseMap.get(m.id) !== m.replies)
}

/**
 * O(1) direct message lookup with symlink & integrity verification.
 */
export function openMessage(id, busDir = defaultBusDir()) {
  const { target } = safeMessagePath(busDir, id)
  let lst
  try {
    lst = lstatSync(target)
  } catch {
    return null
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`refusing to read non-regular or symlinked bus entry: ${id}`)
  }
  if (lst.size === 0 || lst.size > MAX_FILE_BYTES) {
    throw new Error(`bus message ${id} has invalid size (${lst.size} bytes)`)
  }
  const raw = readFileSync(target, 'utf8')
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || parsed.id !== id) {
    throw new Error(`corrupt message payload for ${id}`)
  }
  return {
    ...parsed,
    integrityOk: verifyMessageIntegrity(parsed),
  }
}

function scanBusJs(busDir, { sinceMs = null, limit = 50, recipient = null } = {}) {
  const canonicalDir = ensureBusDir(busDir)
  let names = []
  try {
    names = readdirSync(canonicalDir)
  } catch {
    return { total: 0, scannedFiles: 0, corruptFiles: [], skippedSymlinks: 0, signature: '', messages: [] }
  }

  const valid = []
  const corruptFiles = []
  let skippedSymlinks = 0
  let scannedFiles = 0

  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue
    const stem = name.slice(0, -5)
    if (!isValidMessageId(stem)) continue
    scannedFiles++
    const full = join(canonicalDir, name)
    let lst
    try {
      lst = lstatSync(full)
    } catch {
      corruptFiles.push(name)
      continue
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      skippedSymlinks++
      continue
    }
    if (lst.size === 0 || lst.size > MAX_FILE_BYTES) {
      corruptFiles.push(name)
      continue
    }
    try {
      const m = JSON.parse(readFileSync(full, 'utf8'))
      if (!m || typeof m !== 'object' || !isValidMessageId(m.id) || m.id !== stem) {
        corruptFiles.push(name)
        continue
      }
      valid.push({ msg: m, integrityOk: verifyMessageIntegrity(m) })
    } catch {
      corruptFiles.push(name)
    }
  }

  corruptFiles.sort()
  valid.sort((a, b) => (a.msg.createdAt ?? 0) - (b.msg.createdAt ?? 0) || a.msg.id.localeCompare(b.msg.id))
  const signature = valid.map(({ msg }) => `${msg.id}:${Array.isArray(msg.replies) ? msg.replies.length : 0}`).join('|')

  const filtered = valid.filter(({ msg }) => {
    if (recipient && msg.to !== recipient) return false
    if (sinceMs !== null) {
      const replies = Array.isArray(msg.replies) ? msg.replies : []
      const lastReply = replies.length ? (replies[replies.length - 1]?.at ?? 0) : 0
      if ((msg.createdAt ?? 0) < sinceMs && lastReply < sinceMs) return false
    }
    return true
  })

  const clampedLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)))
  const messages = filtered.slice(-clampedLimit).map(({ msg, integrityOk }) => briefMessage(msg, integrityOk))

  return {
    total: filtered.length,
    scannedFiles,
    corruptFiles,
    skippedSymlinks,
    signature,
    messages,
  }
}

export function scanBus(busDir = defaultBusDir(), opts = {}) {
  const canonicalDir = ensureBusDir(busDir)
  const limit = Math.max(1, Math.min(200, Math.trunc(Number(opts.limit) || 50)))
  const sinceMinutes = Number(opts.sinceMinutes)
  const sinceMs = Number.isFinite(sinceMinutes) && sinceMinutes > 0
    ? Date.now() - sinceMinutes * 60_000
    : (Number.isFinite(opts.sinceMs) && opts.sinceMs > 0 ? opts.sinceMs : null)
  const recipient = typeof opts.recipient === 'string' && opts.recipient.trim() ? opts.recipient.trim() : null

  const native = loadNativeEngine()
  if (native) {
    const raw = native.busScanSummary(canonicalDir, sinceMs, limit, recipient)
    const res = JSON.parse(raw)
    return {
      total: res.total,
      scannedFiles: res.scannedFiles,
      corruptFiles: res.corruptFiles,
      skippedSymlinks: res.skippedSymlinks,
      signature: res.signature,
      messages: res.messages.map((m) => ({
        id: m.id,
        from: m.from,
        to: m.to ?? null,
        subject: m.subject,
        createdAt: isoTimestamp(m.createdAt),
        replies: m.replies,
        lastReplyAt: isoTimestamp(m.lastReplyAt),
        integrityOk: Boolean(m.integrityOk),
      })),
    }
  }
  return scanBusJs(canonicalDir, { sinceMs, limit, recipient })
}

function compactBusJs(busDir, { maxMessages = DEFAULT_MAX_MESSAGES, maxBytes = DEFAULT_MAX_BUS_BYTES, dryRun = false } = {}) {
  const canonicalDir = ensureBusDir(busDir)
  const names = readdirSync(canonicalDir)
  const valid = []
  const corrupt = []
  let scannedFiles = 0

  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue
    const stem = name.slice(0, -5)
    if (!isValidMessageId(stem)) continue
    scannedFiles++
    const full = join(canonicalDir, name)
    let lst
    try { lst = lstatSync(full) } catch { corrupt.push({ name, full }); continue }
    if (lst.isSymbolicLink() || !lst.isFile()) continue
    if (lst.size === 0 || lst.size > MAX_FILE_BYTES) {
      corrupt.push({ name, full })
      continue
    }
    try {
      const m = JSON.parse(readFileSync(full, 'utf8'))
      if (!m || typeof m !== 'object' || !isValidMessageId(m.id) || m.id !== stem) {
        corrupt.push({ name, full })
        continue
      }
      valid.push({ full, size: lst.size, msg: m, integrityOk: verifyMessageIntegrity(m) })
    } catch {
      corrupt.push({ name, full })
    }
  }

  corrupt.sort((a, b) => a.name.localeCompare(b.name))
  let quarantined = 0
  if (!dryRun && corrupt.length > 0) {
    const qdir = join(canonicalDir, CORRUPT_DIR)
    mkdirSync(qdir, { recursive: true, mode: 0o700 })
    const ts = Date.now()
    for (const c of corrupt) {
      try {
        renameSync(c.full, join(qdir, `${ts}-${c.name}`))
        quarantined++
      } catch {}
    }
  }

  valid.sort((a, b) => (a.msg.createdAt ?? 0) - (b.msg.createdAt ?? 0) || a.msg.id.localeCompare(b.msg.id))
  const integrityMismatches = valid.filter((v) => !v.integrityOk).map((v) => v.msg.id)

  let totalBytes = valid.reduce((acc, v) => acc + v.size, 0)
  let keepCount = valid.length
  let prunedMessages = 0
  let reclaimedBytes = 0
  const toRemove = []

  for (const item of valid) {
    const overCount = maxMessages > 0 && keepCount > maxMessages
    const overBytes = maxBytes > 0 && totalBytes > maxBytes && keepCount > 1
    if (overCount || overBytes) {
      toRemove.push(item.full)
      keepCount--
      totalBytes -= item.size
      prunedMessages++
      reclaimedBytes += item.size
    } else {
      break
    }
  }

  if (!dryRun) {
    for (const p of toRemove) {
      try { unlinkSync(p) } catch {}
    }
  }

  return {
    scannedFiles,
    validMessages: valid.length,
    corruptFiles: corrupt.map((c) => c.name),
    quarantined,
    integrityMismatches,
    prunedMessages,
    reclaimedBytes,
    remainingBytes: totalBytes,
    dryRun: Boolean(dryRun),
  }
}

export function verifyAndCompactBus(busDir = defaultBusDir(), opts = {}) {
  const canonicalDir = ensureBusDir(busDir)
  const maxMessages = Number.isFinite(opts.maxMessages)
    ? Math.max(0, Math.trunc(opts.maxMessages))
    : Math.max(0, Math.trunc(Number(process.env.DSH_BUS_MAX_MESSAGES) || DEFAULT_MAX_MESSAGES))
  const maxBytes = Number.isFinite(opts.maxBytes)
    ? Math.max(0, Math.trunc(opts.maxBytes))
    : Math.max(0, Math.trunc(Number(process.env.DSH_BUS_MAX_BYTES) || DEFAULT_MAX_BUS_BYTES))
  const dryRun = Boolean(opts.dryRun)

  const native = loadNativeEngine()
  if (native) {
    const raw = native.busVerifyAndCompact(canonicalDir, maxMessages, maxBytes, dryRun)
    return JSON.parse(raw)
  }
  return compactBusJs(canonicalDir, { maxMessages, maxBytes, dryRun })
}

export function postMessage(args, busDir = defaultBusDir(), opts = {}) {
  const id = newMessageId()
  const { target, canonicalDir } = safeMessagePath(busDir, id)
  const msg = {
    id,
    from: sanitizeLabel(args.from, 'unknown'),
    to: args.to ? sanitizeLabel(args.to, null) : null,
    subject: sanitizeSubject(args.subject),
    body: validateBody(args.body),
    createdAt: Date.now(),
    replies: [],
  }
  msg.sha256 = computeMessageHash(msg)
  atomicWriteJson(target, msg)

  const maxMessages = Number.isFinite(opts.maxMessages)
    ? opts.maxMessages
    : Number(process.env.DSH_BUS_MAX_MESSAGES || DEFAULT_MAX_MESSAGES)
  if (maxMessages > 0 && opts.autoCompact !== false) {
    try {
      const jsonCount = readdirSync(canonicalDir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).length
      if (jsonCount > maxMessages) {
        verifyAndCompactBus(canonicalDir, { maxMessages, dryRun: false })
      }
    } catch {}
  }

  return briefMessage(msg, true)
}

export async function replyMessage(args, busDir = defaultBusDir()) {
  const id = String(args.id ?? '')
  const { target } = safeMessagePath(busDir, id)
  return withFileLock(target, async () => {
    const existing = openMessage(id, busDir)
    if (!existing) return null
    const replies = Array.isArray(existing.replies) ? [...existing.replies] : []
    if (replies.length >= MAX_REPLIES_PER_MESSAGE) {
      throw new Error(`reply limit reached (${MAX_REPLIES_PER_MESSAGE}) for message ${id}`)
    }
    replies.push({
      from: sanitizeLabel(args.from, 'unknown'),
      body: validateBody(args.body),
      at: Date.now(),
    })
    const updated = {
      id: existing.id,
      from: existing.from,
      to: existing.to ?? null,
      subject: existing.subject,
      body: existing.body ?? '',
      createdAt: existing.createdAt,
      replies,
    }
    updated.sha256 = computeMessageHash(updated)
    atomicWriteJson(target, updated)
    return briefMessage(updated, true)
  })
}

export async function waitForBusChange(args = {}, busDir = defaultBusDir(), signal = undefined) {
  const canonicalDir = ensureBusDir(busDir)
  const rawSecs = Number(args.maxSeconds)
  const secs = Number.isFinite(rawSecs) && rawSecs > 0 ? Math.min(120, Math.max(0.05, rawSecs)) : 30
  const deadline = Date.now() + secs * 1000
  const initialScan = scanBus(canonicalDir, { limit: 200 })
  const base = typeof args.baseline === 'string' && args.baseline !== '' ? args.baseline : initialScan.signature

  const checkNow = () => {
    const scan = scanBus(canonicalDir, { limit: 200 })
    if (scan.signature !== base) {
      return {
        changed: true,
        signature: scan.signature,
        messages: diffSignature(base, scan.messages),
      }
    }
    return null
  }

  const immediate = checkNow()
  if (immediate) return immediate

  return new Promise((resolveWait) => {
    let settled = false
    let watcher = null
    let pollTimer = null
    let deadlineTimer = null

    const finish = (result) => {
      if (settled) return
      settled = true
      if (watcher) { try { watcher.close() } catch {} }
      if (pollTimer) clearInterval(pollTimer)
      if (deadlineTimer) clearTimeout(deadlineTimer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolveWait(result)
    }

    const onAbort = () => finish({ changed: false, aborted: true, signature: base, messages: [] })
    if (signal?.aborted) return onAbort()
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    const probe = () => {
      const hit = checkNow()
      if (hit) finish(hit)
    }

    try {
      watcher = watch(canonicalDir, { persistent: false }, (_eventType, filename) => {
        if (!filename || String(filename).endsWith('.json')) {
          probe()
        }
      })
      watcher.on('error', () => {
        if (watcher) { try { watcher.close() } catch {} watcher = null }
      })
    } catch {
      watcher = null
    }

    const pollMs = Math.min(250, Math.max(25, Math.floor((deadline - Date.now()) / 4) || 25))
    pollTimer = setInterval(probe, pollMs)
    if (typeof pollTimer.unref === 'function') pollTimer.unref()

    const remaining = Math.max(1, deadline - Date.now())
    deadlineTimer = setTimeout(() => {
      const hit = checkNow()
      finish(hit || { changed: false, timedOut: true, signature: base, messages: [] })
    }, remaining)
    // Keep deadlineTimer ref'd while waiting; cleared in finish()
  })
}

export function getBusDirectoryStat(busDir = defaultBusDir()) {
  return existsSync(busDir) ? ensureBusDir(busDir) : busDir
}
