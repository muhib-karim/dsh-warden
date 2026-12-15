import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ADDON_CANDIDATES = [
  join(HERE, '..', 'rust', 'warden-fast', 'warden_fast.node'),
  join(HERE, '..', 'rust', 'warden-fast', 'target', 'release', 'libwarden_fast.so'),
]

let cached = undefined

export function getEngineMode() {
  const raw = (process.env.DSH_WARDEN_ENGINE || 'auto').toLowerCase()
  if (raw === 'js' || raw === 'rust' || raw === 'auto') return raw
  return 'auto'
}

export function loadNativeEngine() {
  const mode = getEngineMode()
  if (mode === 'js') return null
  if (cached !== undefined) return cached

  const req = createRequire(import.meta.url)
  for (const candidate of ADDON_CANDIDATES) {
    if (!existsSync(candidate)) continue
    try {
      const mod = req(candidate)
      if (mod && typeof mod.busScanSummary === 'function' && typeof mod.vmTelemetryLinux === 'function') {
        cached = mod
        return cached
      }
    } catch {
      // Try next candidate or fall back cleanly to JS
    }
  }
  cached = null
  if (mode === 'rust') {
    throw new Error('DSH_WARDEN_ENGINE=rust requested, but rust/warden-fast native addon is not built')
  }
  return null
}

export function resetNativeEngineCache() {
  cached = undefined
}

export function activeEngineName() {
  return loadNativeEngine() ? 'rust-napi' : 'js-fallback'
}
