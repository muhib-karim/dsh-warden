#!/usr/bin/env bash
# dsh-hygiene.sh — reclaim disk from rebuildable development downloads/caches, but ONLY
# under real pressure. Never touches project sources, node_modules, sessions, accounts, memory.
# Usage: dsh-hygiene.sh [--check|--apply|--force]   (default --check = dry run)
set -euo pipefail

MODE="${1:---check}"
case "$MODE" in
  --check|--apply|--force) ;;
  *)
    printf 'ERROR: unsupported mode %q (expected --check, --apply, or --force)\n' "$MODE" >&2
    exit 2
    ;;
esac

DSH_USER="${DSH_USER:-${SUDO_USER:-$(id -un)}}"
[[ "$DSH_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || { echo "ERROR: invalid DSH_USER" >&2; exit 2; }
U="$(getent passwd "$DSH_USER" | cut -d: -f6 || true)"
U="${U:-$HOME}"
[ -n "$U" ] && [ -d "$U" ] || { echo "ERROR: cannot resolve home for $DSH_USER" >&2; exit 1; }

LOG="${DSH_HYGIENE_LOG:-/var/log/dsh-hygiene.log}"
log() {
  if [ -w "$LOG" ] || { [ ! -e "$LOG" ] && [ -w "$(dirname "$LOG")" ]; }; then
    printf '%s %s\n' "$(date -Is)" "$*" >>"$LOG" || true
  fi
}
du_mb() { du -sm "$@" 2>/dev/null | awk '{s+=$1} END {print s+0}'; }

use_pct=$(df --output=pcent / | tail -1 | tr -dc '0-9')
avail_mb=$(( $(awk '/MemAvailable/{print $2}' /proc/meminfo) / 1024 ))
pressure=0
[ "${use_pct:-0}" -ge 80 ] && pressure=1
[ "${avail_mb:-0}" -lt 500 ] && pressure=1
[ "$MODE" = "--force" ] && pressure=1
log "mode=$MODE user=$DSH_USER disk=${use_pct}% avail=${avail_mb}MB pressure=$pressure"

if [ "$pressure" -eq 0 ]; then
  echo "no pressure: disk ${use_pct}%, available ${avail_mb}MB — nothing done"
  exit 0
fi

free_before=$(df --output=avail / | tail -1 | tr -d ' ')
total=0
take() {
  local label="$1"; shift
  if [ "$MODE" = "--check" ]; then echo "[check] would clean: $label"; return; fi
  local before after saved
  before=$(df --output=avail / | tail -1 | tr -d ' ')
  "$@" >/dev/null 2>&1 || true
  after=$(df --output=avail / | tail -1 | tr -d ' ')
  saved=$(( (after - before) / 1024 ))
  if [ "$saved" -gt 0 ]; then
    total=$((total + saved))
    log "cleaned $label -> ${saved}MB"
    echo "cleaned $label -> ${saved}MB"
  fi
}

# 1) npm cache (rebuildable)
[ -d "$U/.npm/_cacache" ] && [ ! -L "$U/.npm/_cacache" ] && take "npm cache ($(du_mb "$U/.npm/_cacache")MB)" rm -rf -- "$U/.npm/_cacache"
# 2) pip cache
[ -d "$U/.cache/pip" ] && [ ! -L "$U/.cache/pip" ] && take "pip cache ($(du_mb "$U/.cache/pip")MB)" rm -rf -- "$U/.cache/pip"
# 3) pnpm store: drop unreferenced packages only
if [ -d "$U/.local/share/pnpm/store" ] || [ -d "$U/.pnpm-store" ]; then
  if command -v pnpm >/dev/null 2>&1; then
    take "pnpm store prune" sudo -n -u "$DSH_USER" env HOME="$U" pnpm store prune
  fi
fi
# 4) agy session logs untouched for 7+ days (live sessions keep appending, so mtime protects them)
if [ -d "$U/.dsh/agy-link/logs" ] && [ ! -L "$U/.dsh/agy-link/logs" ]; then
  cnt=$(find "$U/.dsh/agy-link/logs" -xdev -type f -name '*.log' -mtime +7 2>/dev/null | wc -l)
  [ "$cnt" -gt 0 ] && take "agy logs ${cnt} files >7d" find "$U/.dsh/agy-link/logs" -xdev -type f -name '*.log' -mtime +7 -delete
fi
# 5) stale user-owned /tmp entries (>7d; excludes hidden/system dirs like .X11-unix & systemd-private-*)
cnt=$(find /tmp -xdev -maxdepth 1 -mindepth 1 -user "$DSH_USER" ! -name '.*' ! -name 'systemd-private-*' -mtime +7 2>/dev/null | wc -l)
[ "$cnt" -gt 0 ] && take "/tmp user entries ${cnt} >7d" find /tmp -xdev -maxdepth 1 -mindepth 1 -user "$DSH_USER" ! -name '.*' ! -name 'systemd-private-*' -mtime +7 -exec rm -rf -- {} +
# 6) journal
command -v journalctl >/dev/null 2>&1 && take "journal vacuum 14d" journalctl --vacuum-time=14d
# 7) apt cache
command -v apt-get >/dev/null 2>&1 && take "apt clean" apt-get clean

if [ "$MODE" != "--check" ]; then
  free_after=$(df --output=avail / | tail -1 | tr -d ' ')
  log "done: reclaimed $(( (free_after - free_before) / 1024 ))MB; disk now $(df --output=pcent / | tail -1 | tr '%\n' ' ')"
  echo "reclaimed $(( (free_after - free_before) / 1024 ))MB — disk now $(df --output=pcent / | tail -1)"
fi
