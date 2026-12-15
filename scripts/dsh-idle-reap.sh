#!/usr/bin/env bash
# dsh-idle-reap.sh — last-resort sweeper for agy sessions the dsh-agy-link pool will NOT evict.
# Only terminates processes with zero LLM activity for IDLE_HOURS by log evidence.
set -euo pipefail

IDLE_HOURS="${IDLE_HOURS:-3}"
# Strict numeric validation prevents bash arithmetic command injection
[[ "$IDLE_HOURS" =~ ^[0-9]+$ ]] && [ "$IDLE_HOURS" -ge 1 ] && [ "$IDLE_HOURS" -le 720 ] || {
  printf 'ERROR: invalid IDLE_HOURS %q (expected integer 1..720)\n' "$IDLE_HOURS" >&2
  exit 2
}

LOG="${DSH_REAP_LOG:-/var/log/dsh-idle-reap.log}"
if [ -w "$LOG" ] || { [ ! -e "$LOG" ] && [ -w "$(dirname "$LOG")" ]; }; then
  exec >>"$LOG" 2>&1
fi

now=$(date +%s)
cur_year=$(date +%Y)

while IFS= read -r pid; do
  [[ "$pid" =~ ^[0-9]+$ ]] || continue
  age=$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d ' ' || true)
  [[ "$age" =~ ^[0-9]+$ ]] || continue
  [ "$age" -ge $(( IDLE_HOURS * 3600 )) ] || continue

  cmdline_file="/proc/$pid/cmdline"
  [ -r "$cmdline_file" ] || continue
  logf=$(tr '\0' '\n' <"$cmdline_file" 2>/dev/null | awk 'p{print;exit} /^--log-file=/{print substr($0,12);exit} /^--log-file$/{p=1}')
  # Reject symlinks, FIFOs, and non-regular files to prevent hangs or traversal
  [ -n "${logf:-}" ] && [ -f "$logf" ] && [ ! -L "$logf" ] && [ -r "$logf" ] || continue

  stamp=$(grep -E 'streamGenerateContent|generateContent' "$logf" 2>/dev/null | tail -1 \
          | grep -oE '[0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2}' | head -1 || true)
  [ -n "$stamp" ] || continue

  last=$(date -d "${cur_year}-${stamp:0:2}-${stamp:2:2} ${stamp:5}" +%s 2>/dev/null || true)
  [[ "$last" =~ ^[0-9]+$ ]] || continue
  # Handle Dec 31 -> Jan 1 year boundary rollover
  if [ "$last" -gt $(( now + 86400 )) ]; then
    prev_year=$(( cur_year - 1 ))
    last=$(date -d "${prev_year}-${stamp:0:2}-${stamp:2:2} ${stamp:5}" +%s 2>/dev/null || continue)
  fi

  idle=$(( (now - last) / 60 ))
  if [ "$idle" -ge $(( IDLE_HOURS * 60 )) ]; then
    # Re-verify cmdline right before signaling to mitigate PID reuse races
    if [ -r "$cmdline_file" ] && tr '\0' ' ' <"$cmdline_file" 2>/dev/null | grep -q '/usr/local/bin/agy acp'; then
      echo "$(date -Is) reap pid=$pid idle=${idle}m age=$((age/3600))h log=$(basename -- "$logf")"
      kill -TERM "$pid" 2>/dev/null || true
    fi
  else
    echo "$(date -Is) keep pid=$pid idle=${idle}m"
  fi
done < <(pgrep -f '/usr/local/bin/agy acp' 2>/dev/null || true)
