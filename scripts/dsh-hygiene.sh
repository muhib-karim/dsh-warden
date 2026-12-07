#!/usr/bin/env bash
# dsh-hygiene.sh — reclaim disk from rebuildable development downloads/caches, but ONLY
# under real pressure. Never touches project sources, node_modules, sessions, accounts, memory.
# Usage: dsh-hygiene.sh [--check|--apply|--force]   (default --check = dry run)
set -uo pipefail
MODE="${1:---check}"
LOG=/var/log/dsh-hygiene.log
U=/home/ubuntu
log() { echo "$(date -Is) $*" >>"$LOG"; }
du_mb() { du -sm "$@" 2>/dev/null | awk '{s+=$1} END {print s+0}'; }

use_pct=$(df --output=pcent / | tail -1 | tr -dc '0-9')
avail_mb=$(( $(awk '/MemAvailable/{print $2}' /proc/meminfo) / 1024 ))
pressure=0
[ "$use_pct" -ge 80 ] && pressure=1
[ "$avail_mb" -lt 500 ] && pressure=1
[ "$MODE" = "--force" ] && pressure=1
log "mode=$MODE disk=${use_pct}% avail=${avail_mb}MB pressure=$pressure"
if [ "$pressure" -eq 0 ] 2>/dev/null || [ "$pressure" -eq 0 ]; then
  echo "no pressure: disk ${use_pct}%, available ${avail_mb}MB — nothing done"
  exit 0
fi

free_before=$(df --output=avail / | tail -1 | tr -d ' ')
total=0
take() { # take <label> <cmd-that-deletes>
  local label="$1"; shift
  if [ "$MODE" = "--check" ]; then echo "[check] would clean: $label"; return; fi
  local before after saved
  before=$(df --output=avail / | tail -1 | tr -d ' ')
  "$@" >/dev/null 2>&1 || true
  after=$(df --output=avail / | tail -1 | tr -d ' ')
  saved=$(( (after - before) / 1024 ))
  [ "$saved" -gt 0 ] && { total=$((total + saved)); log "cleaned $label → ${saved}MB"; echo "cleaned $label → ${saved}MB"; }
}

# 1) npm cache (rebuildable)
[ -d "$U/.npm/_cacache" ] && take "npm cache ($(du_mb "$U/.npm/_cacache")MB)" rm -rf "$U/.npm/_cacache"
# 2) pip cache
[ -d "$U/.cache/pip" ] && take "pip cache ($(du_mb "$U/.cache/pip")MB)" rm -rf "$U/.cache/pip"
# 3) pnpm store: drop unreferenced packages only
if [ -d "$U/.local/share/pnpm/store" ] || [ -d "$U/.pnpm-store" ]; then
  take "pnpm store prune" sudo -u ubuntu env HOME="$U" pnpm store prune
fi
# 4) agy session logs untouched for 7+ days (live sessions keep appending, so mtime protects them)
cnt=$(find "$U/.dsh/agy-link/logs" -name '*.log' -mtime +7 2>/dev/null | wc -l)
[ "$cnt" -gt 0 ] && take "agy logs ${cnt} files >7d" find "$U/.dsh/agy-link/logs" -name '*.log' -mtime +7 -delete
# 5) stale /tmp entries (>7d; DSH subprocess spill is short-lived)
cnt=$(find /tmp -maxdepth 1 -mindepth 1 -mtime +7 2>/dev/null | wc -l)
[ "$cnt" -gt 0 ] && take "/tmp entries ${cnt} >7d" find /tmp -maxdepth 1 -mindepth 1 -mtime +7 -exec rm -rf {} +
# 6) journal
take "journal vacuum 14d" journalctl --vacuum-time=14d
# 7) apt lists
take "apt clean" apt-get clean

if [ "$MODE" != "--check" ]; then
  free_after=$(df --output=avail / | tail -1 | tr -d ' ')
  log "done: reclaimed $(( (free_after - free_before) / 1024 ))MB; disk now $(df --output=pcent / | tail -1 | tr '%\n' ' ')"
  echo "reclaimed $(( (free_after - free_before) / 1024 ))MB — disk now $(df --output=pcent / | tail -1)"
fi
