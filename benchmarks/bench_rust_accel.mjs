#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { computeMessageHash, openMessage, scanBus, verifyAndCompactBus } from '../lib/bus.mjs'
import { loadNativeEngine, resetNativeEngineCache } from '../lib/native.mjs'
import { readVmTelemetry, readVmTelemetryJs } from '../lib/vm.mjs'

function runBashVmStatusLegacy() {
  return new Promise((resolve) => {
    execFile(
      'bash',
      [
        '-c',
        "awk '/MemTotal|MemAvailable/{print $1, $2}' /proc/meminfo; swapon --show --noheadings | awk '{s+=$3} END {print \"SWAP_TOTAL\", s+0}'; df --output=used,avail,pcent -h / | tail -1; ps -eo pid,rss,etime,comm --sort=-rss | head -6",
      ],
      { maxBuffer: 8 << 20 },
      (_e, out) => resolve(out || '')
    )
  })
}

function legacyBusAll(dir) {
  const names = readdirSync(dir).filter((f) => f.endsWith('.json'))
  const out = []
  for (const n of names) {
    try {
      out.push(JSON.parse(readFileSync(join(dir, n), 'utf8')))
    } catch {}
  }
  return out.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
}

function legacyBusOpen(dir, id) {
  return legacyBusAll(dir).find((m) => m.id === id)
}

async function benchAsync(label, iters, fn) {
  // Warmup
  for (let i = 0; i < Math.min(3, iters); i++) await fn()
  const t0 = performance.now()
  for (let i = 0; i < iters; i++) await fn()
  const ms = performance.now() - t0
  return { label, iters, totalMs: ms, avgMs: ms / iters }
}

function benchSync(label, iters, fn) {
  for (let i = 0; i < Math.min(3, iters); i++) fn()
  const t0 = performance.now()
  for (let i = 0; i < iters; i++) fn()
  const ms = performance.now() - t0
  return { label, iters, totalMs: ms, avgMs: ms / iters }
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'warden-bench-'))
  const MSG_COUNT = 2000
  const baseTs = Date.now() - MSG_COUNT * 1000
  let targetId = ''

  for (let i = 0; i < MSG_COUNT; i++) {
    const id = `bench-${i.toString(36).padStart(4, '0')}`
    if (i === MSG_COUNT - 1) targetId = id
    const msg = {
      id,
      from: `session-${i % 16}`,
      to: i % 3 === 0 ? 'manager' : null,
      subject: `Optimization benchmark task #${i}`,
      body: 'x'.repeat(2048) + ` #${i}`,
      createdAt: baseTs + i * 1000,
      replies: i % 4 === 0 ? [{ from: 'manager', body: 'acknowledged ' + i, at: baseTs + i * 1000 + 500 }] : [],
    }
    msg.sha256 = computeMessageHash(msg)
    writeFileSync(join(dir, `${id}.json`), JSON.stringify(msg))
  }

  try {
    process.env.DSH_WARDEN_ENGINE = 'auto'
    resetNativeEngineCache()
    const native = loadNativeEngine()
    if (!native) {
      console.error('Rust native engine not built. Run `npm run build:rust` first.')
      process.exit(1)
    }

    // 1. vm_status telemetry benchmark
    const vmLegacy = await benchAsync('vm_status BEFORE (bash+awk+ps+df)', 20, runBashVmStatusLegacy)
    const vmOptJs = benchSync('vm_status OPT-JS (direct /proc)', 50, () => readVmTelemetryJs(5, '/'))
    process.env.DSH_WARDEN_ENGINE = 'rust'
    resetNativeEngineCache()
    const vmRust = benchSync('vm_status RUST (warden-fast N-API)', 100, () => readVmTelemetry(5, '/'))

    // 2. bus_read (2,000 messages with SHA-256 integrity verification)
    const scanLegacy = benchSync('bus_read BEFORE (legacy O(N) unverified)', 10, () => legacyBusAll(dir))
    process.env.DSH_WARDEN_ENGINE = 'js'
    resetNativeEngineCache()
    const scanJs = benchSync('bus_read OPT-JS (verified)', 10, () => scanBus(dir, { limit: 50, recipient: 'manager' }))
    process.env.DSH_WARDEN_ENGINE = 'rust'
    resetNativeEngineCache()
    const scanRust = benchSync('bus_read RUST (parallel verified)', 20, () => scanBus(dir, { limit: 50, recipient: 'manager' }))

    // 3. bus_open single message lookup in 2,000-message mailbox
    const openLegacy = benchSync('bus_open BEFORE (full scan find)', 10, () => legacyBusOpen(dir, targetId))
    const openOpt = benchSync('bus_open AFTER (O(1) direct + SHA-256)', 1000, () => openMessage(targetId, dir))

    // 4. bus_verify_and_compact (2,000 messages SHA-256 integrity audit)
    process.env.DSH_WARDEN_ENGINE = 'js'
    resetNativeEngineCache()
    const verifyJs = benchSync('bus_verify OPT-JS (2000 msgs SHA-256)', 10, () => verifyAndCompactBus(dir, { maxMessages: 500, dryRun: true }))
    process.env.DSH_WARDEN_ENGINE = 'rust'
    resetNativeEngineCache()
    const verifyRust = benchSync('bus_verify RUST (2000 msgs parallel SHA-256)', 20, () => verifyAndCompactBus(dir, { maxMessages: 500, dryRun: true }))

    const rows = [
      {
        workload: 'vm_status (Linux /proc + disk + top RSS)',
        beforeMs: vmLegacy.avgMs,
        optJsMs: vmOptJs.avgMs,
        rustMs: vmRust.avgMs,
        speedupVsBefore: vmLegacy.avgMs / vmRust.avgMs,
        speedupVsJs: vmOptJs.avgMs / vmRust.avgMs,
      },
      {
        workload: `bus_read (${MSG_COUNT} msgs, ~4.5 MB, SHA-256 verified)`,
        beforeMs: scanLegacy.avgMs,
        optJsMs: scanJs.avgMs,
        rustMs: scanRust.avgMs,
        speedupVsBefore: scanLegacy.avgMs / scanRust.avgMs,
        speedupVsJs: scanJs.avgMs / scanRust.avgMs,
      },
      {
        workload: `bus_open (1 msg in ${MSG_COUNT}-msg mailbox)`,
        beforeMs: openLegacy.avgMs,
        optJsMs: openOpt.avgMs,
        rustMs: openOpt.avgMs,
        speedupVsBefore: openLegacy.avgMs / openOpt.avgMs,
        speedupVsJs: 1.0,
      },
      {
        workload: `bus_verify (${MSG_COUNT} msgs parallel SHA-256 audit)`,
        beforeMs: verifyJs.avgMs,
        optJsMs: verifyJs.avgMs,
        rustMs: verifyRust.avgMs,
        speedupVsBefore: verifyJs.avgMs / verifyRust.avgMs,
        speedupVsJs: verifyJs.avgMs / verifyRust.avgMs,
      },
    ]

    console.log(JSON.stringify({ msgCount: MSG_COUNT, rows }, null, 2))
    console.log('\n| Workload | Legacy JS (ms) | Opt JS (ms) | Rust N-API (ms) | Speedup vs Legacy | Speedup vs Opt JS |')
    console.log('|---|---:|---:|---:|---:|---:|')
    for (const r of rows) {
      console.log(
        `| ${r.workload} | ${r.beforeMs.toFixed(3)} | ${r.optJsMs.toFixed(3)} | ${r.rustMs.toFixed(3)} | ${r.speedupVsBefore.toFixed(1)}x | ${r.speedupVsJs.toFixed(1)}x |`
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
