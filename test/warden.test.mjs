import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  computeMessageHash,
  diffSignature,
  isValidMessageId,
  openMessage,
  parseSignature,
  postMessage,
  replyMessage,
  scanBus,
  verifyAndCompactBus,
  waitForBusChange,
} from '../lib/bus.mjs'
import { activeEngineName, loadNativeEngine, resetNativeEngineCache } from '../lib/native.mjs'
import { readVmTelemetry, readVmTelemetryJs, resolveSafeScript, validateIdleHours } from '../lib/vm.mjs'
import { callTool, handleJsonRpcLine } from '../server.mjs'

function makeTmpDir(prefix = 'warden-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('message id validation blocks path traversal and malformed ids', () => {
  assert.equal(isValidMessageId('abc-123_Z'), true)
  assert.equal(isValidMessageId('../etc/passwd'), false)
  assert.equal(isValidMessageId('a/b'), false)
  assert.equal(isValidMessageId('.hidden'), false)
  assert.equal(isValidMessageId('x'), false)
  assert.equal(isValidMessageId('a'.repeat(65)), false)
  assert.equal(isValidMessageId('id\0null'), false)
})

test('bus_post, bus_open (O(1)), bus_reply, and SHA-256 integrity verification', async () => {
  const dir = makeTmpDir()
  try {
    const posted = postMessage({ from: 'alpha', to: 'manager', subject: 'hello', body: 'payload' }, dir)
    assert.equal(posted.integrityOk, true)
    assert.equal(posted.replies, 0)

    const full = openMessage(posted.id, dir)
    assert.equal(full.body, 'payload')
    assert.equal(full.integrityOk, true)
    assert.equal(full.sha256, computeMessageHash(full))

    const replied = await replyMessage({ id: posted.id, from: 'manager', body: 'ack' }, dir)
    assert.equal(replied.replies, 1)
    assert.equal(replied.integrityOk, true)

    // Tamper detection
    const rawPath = join(dir, `${posted.id}.json`)
    const tampered = { ...openMessage(posted.id, dir), body: 'tampered!' }
    delete tampered.integrityOk
    writeFileSync(rawPath, JSON.stringify(tampered))
    const reopened = openMessage(posted.id, dir)
    assert.equal(reopened.integrityOk, false)

    const verifyRes = verifyAndCompactBus(dir, { dryRun: true })
    assert.deepEqual(verifyRes.integrityMismatches, [posted.id])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('concurrent bus_reply calls do not lose updates (lockfile protection)', async () => {
  const dir = makeTmpDir()
  try {
    const posted = postMessage({ from: 'sender', subject: 'race', body: 'start' }, dir)
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        replyMessage({ id: posted.id, from: `worker-${i}`, body: `reply-${i}` }, dir)
      )
    )
    const full = openMessage(posted.id, dir)
    assert.equal(full.replies.length, 12)
    assert.equal(full.integrityOk, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('symlink rejection, corrupt JSON quarantine, and bounded retention compaction', () => {
  const dir = makeTmpDir()
  const outside = makeTmpDir('warden-outside-')
  try {
    const secretFile = join(outside, 'secret.json')
    writeFileSync(secretFile, JSON.stringify({ id: 'sym1', from: 'evil', subject: 'x', body: 'leak', createdAt: 1, replies: [] }))
    symlinkSync(secretFile, join(dir, 'sym1.json'))
    writeFileSync(join(dir, 'corrupt1.json'), '{truncated json')

    assert.throws(() => openMessage('sym1', dir), /symlink/i)
    assert.throws(() => openMessage('../secret', dir), /invalid message id/i)

    for (let i = 0; i < 15; i++) {
      postMessage({ from: 'bot', subject: `msg-${i}`, body: 'x'.repeat(100) }, dir, { autoCompact: false })
    }

    const scan = scanBus(dir, { limit: 50 })
    assert.equal(scan.total, 15)
    assert.equal(scan.skippedSymlinks, 1)
    assert.deepEqual(scan.corruptFiles, ['corrupt1.json'])

    const compact = verifyAndCompactBus(dir, { maxMessages: 5, maxBytes: 0, dryRun: false })
    assert.equal(compact.quarantined, 1)
    assert.equal(compact.prunedMessages, 10)
    assert.equal(existsSync(join(dir, '.corrupt')), true)
    assert.equal(readdirSync(join(dir, '.corrupt')).length, 1)

    const after = scanBus(dir, { limit: 50 })
    assert.equal(after.total, 5)
    assert.equal(after.corruptFiles.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('exact signature diffing fixes substring collision bug (abc:1 vs xabc:10)', () => {
  const base = 'xabc:10|other:2'
  const parsed = parseSignature(base)
  assert.equal(parsed.get('xabc'), 10)
  assert.equal(parsed.get('abc'), undefined)

  const changed = diffSignature(base, [
    { id: 'xabc', replies: 10 },
    { id: 'abc', replies: 1 },
    { id: 'other', replies: 2 },
  ])
  assert.deepEqual(changed.map((m) => m.id), ['abc'])
})

test('bus_wait wakes promptly on new post and aborts cleanly on AbortSignal', async () => {
  const dir = makeTmpDir()
  try {
    const initial = scanBus(dir)
    const waitPromise = waitForBusChange({ maxSeconds: 5, baseline: initial.signature }, dir)
    setTimeout(() => {
      postMessage({ from: 'ping', subject: 'wake', body: 'now' }, dir)
    }, 60)
    const res = await waitPromise
    assert.equal(res.changed, true)
    assert.equal(res.messages.length, 1)
    assert.equal(res.messages[0].subject, 'wake')

    const ac = new AbortController()
    const abortWait = waitForBusChange({ maxSeconds: 30 }, dir, ac.signal)
    setTimeout(() => ac.abort(), 40)
    const aborted = await abortWait
    assert.equal(aborted.changed, false)
    assert.equal(aborted.aborted, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MCP JSON-RPC handler handles null arguments, parse errors, and all bus/vm tools', async () => {
  const dir = makeTmpDir()
  try {
    const parseErr = await handleJsonRpcLine('{bad json', { busDir: dir })
    assert.equal(parseErr.error.code, -32700)

    const init = await handleJsonRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }), { busDir: dir })
    assert.equal(init.result.serverInfo.name, 'dsh-warden')

    // Explicitly pass null arguments (regression test for default parameter pitfall)
    const readRes = await handleJsonRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bus_read', arguments: null } }),
      { busDir: dir }
    )
    assert.equal(readRes.result.isError, undefined)

    const statusRes = await callTool('vm_status', {}, { busDir: dir, checkService: false })
    const parsedStatus = JSON.parse(statusRes.content[0].text)
    assert.ok(parsedStatus.telemetry.memTotalKb > 0)
    assert.ok(parsedStatus.telemetry.processCount > 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('vm_reap idleHours validation blocks injection and out-of-range values', () => {
  assert.equal(validateIdleHours(undefined), 3)
  assert.equal(validateIdleHours(6), 6)
  assert.throws(() => validateIdleHours(0), /idleHours/)
  assert.throws(() => validateIdleHours(-5), /idleHours/)
  assert.throws(() => validateIdleHours(9999), /idleHours/)
  assert.throws(() => validateIdleHours('a[$(id)]'), /idleHours/)
  assert.throws(() => resolveSafeScript('/tmp', '../etc/passwd'), /invalid script name/)
})

test('shell scripts pass bash syntax check and reject unsafe inputs', () => {
  for (const script of ['scripts/install.sh', 'scripts/dsh-hygiene.sh', 'scripts/dsh-idle-reap.sh']) {
    const r = spawnSync('bash', ['-n', script], { encoding: 'utf8' })
    assert.equal(r.status, 0, `${script} failed bash -n: ${r.stderr}`)
  }
  // Reject bad mode in dsh-hygiene.sh (must not silently run --apply)
  const badMode = spawnSync('bash', ['scripts/dsh-hygiene.sh', '--typo'], { encoding: 'utf8' })
  assert.equal(badMode.status, 2)
  // Reject arithmetic injection in dsh-idle-reap.sh
  const badHours = spawnSync('bash', ['scripts/dsh-idle-reap.sh'], {
    encoding: 'utf8',
    env: { ...process.env, IDLE_HOURS: 'a[$(echo PWNED)]', DSH_REAP_LOG: '/tmp/nonexistent-dir/log' },
  })
  assert.equal(badHours.status, 2)
  assert.ok(!badHours.stdout.includes('PWNED'))
})

test('Rust N-API vs JS fallback 100% parity on bus scan, compact, SHA-256, and /proc telemetry', () => {
  const prevEngine = process.env.DSH_WARDEN_ENGINE
  const dir = makeTmpDir('warden-parity-')
  try {
    process.env.DSH_WARDEN_ENGINE = 'auto'
    resetNativeEngineCache()
    const native = loadNativeEngine()
    if (!native) {
      // Running in JS-only mode (e.g. CI without Rust build); verify JS path cleanly
      assert.equal(activeEngineName(), 'js-fallback')
      return
    }
    assert.equal(activeEngineName(), 'rust-napi')

    for (let i = 0; i < 80; i++) {
      postMessage(
        {
          from: `agent-${i % 5}`,
          to: i % 2 === 0 ? 'manager' : undefined,
          subject: `task-${i}`,
          body: `deterministic payload ${i}`,
        },
        dir,
        { autoCompact: false }
      )
    }
    writeFileSync(join(dir, 'broken.json'), '{bad')

    // Compare Rust scan vs JS scan
    process.env.DSH_WARDEN_ENGINE = 'rust'
    resetNativeEngineCache()
    const rustScan = scanBus(dir, { limit: 30, recipient: 'manager' })
    const rustDryCompact = verifyAndCompactBus(dir, { maxMessages: 25, maxBytes: 0, dryRun: true })
    const rustTelemetry = readVmTelemetry(5, '/')

    process.env.DSH_WARDEN_ENGINE = 'js'
    resetNativeEngineCache()
    const jsScan = scanBus(dir, { limit: 30, recipient: 'manager' })
    const jsDryCompact = verifyAndCompactBus(dir, { maxMessages: 25, maxBytes: 0, dryRun: true })
    const jsTelemetry = readVmTelemetryJs(5, '/')

    assert.deepEqual(rustScan, jsScan)
    assert.deepEqual(rustDryCompact, jsDryCompact)

    // Telemetry parity checks (live numbers may drift slightly between snapshots, verify shape & close agreement)
    assert.equal(rustTelemetry.memTotalKb, jsTelemetry.memTotalKb)
    assert.equal(rustTelemetry.diskTotalBytes, jsTelemetry.diskTotalBytes)
    assert.equal(rustTelemetry.topRss.length, jsTelemetry.topRss.length)

    // SHA-256 parity
    const sample = openMessage(rustScan.messages[0].id, dir)
    delete sample.integrityOk
    assert.equal(native.busMessageHash(JSON.stringify(sample)), computeMessageHash(sample))
  } finally {
    if (prevEngine === undefined) delete process.env.DSH_WARDEN_ENGINE
    else process.env.DSH_WARDEN_ENGINE = prevEngine
    resetNativeEngineCache()
    rmSync(dir, { recursive: true, force: true })
  }
})
