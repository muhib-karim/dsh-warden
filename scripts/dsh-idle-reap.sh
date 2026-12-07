#!/usr/bin/env bash
# dsh-idle-reap.sh — last-resort sweeper for agy sessions the dsh-agy-link pool will NOT evict.
# Division of labor (verified 2026-12-07): the agy-link pool already evicts unprotected idle
# processes at agyIdleKillMs (default 20 min), reaps strays (reapStrayAcp) and orphan MCP
# children (reapOrphanMcp). What the pool never evicts: processes PROTECTED by a retained
# open session. Those accumulate (500MB+ each) while the user's app tab sits idle — that is
# the only case this script fires on: no real LLM work for IDLE_HOURS by log evidence.
set -uo pipefail
IDLE_HOURS="${IDLE_HOURS:-3}"
LOG=/var/log/dsh-idle-reap.log
now=$(date +%s)
exec >>"$LOG" 2>&1
for pid in $(pgrep -f '/usr/local/bin/agy acp' 2>/dev/null); do
  age=$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d ' ')
  [ -n "${age:-}" ] || continue
  [ "$age" -ge $(( IDLE_HOURS * 3600 )) ] || continue
  logf=$(tr "\0" "\n" <"/proc/$pid/cmdline" 2>/dev/null | awk 'p{print;exit} /^--log-file=/{print substr($0,12);exit} /^--log-file$/{p=1}')
  [ -n "${logf:-}" ] && [ -r "$logf" ] || continue
  stamp=$(grep -E 'streamGenerateContent|generateContent' "$logf" 2>/dev/null | tail -1 \
          | grep -oE '[0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2}' | head -1)
  [ -n "$stamp" ] || continue
  last=$(date -d "$(date +%Y)-${stamp:0:2}-${stamp:2:2} ${stamp:5}" +%s 2>/dev/null) || continue
  idle=$(( (now - last) / 60 ))
  if [ "$idle" -ge $(( IDLE_HOURS * 60 )) ]; then
    echo "$(date -Is) reap pid=$pid idle=${idle}m age=$((age/3600))h log=$(basename "$logf")"
    kill -TERM "$pid" 2>/dev/null
  else
    echo "$(date -Is) keep pid=$pid idle=${idle}m"
  fi
done
