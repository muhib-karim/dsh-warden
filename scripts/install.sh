#!/usr/bin/env bash
# dsh-warden installer — lays down the survival layer (systemd unit, timers, scripts, sysctls).
# Idempotent: re-running replaces the managed files and leaves everything else alone.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DSH_USER="${DSH_USER:-${SUDO_USER:-$(id -un)}}"
PORT="${DSH_PORT:-43391}"
MEMHIGH_BYTES="${MEMHIGH_BYTES:-6442450944}"
BIN=/usr/local/bin

say() { printf '  %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
need_root() { [ "$(id -u)" -eq 0 ] || die "run with sudo"; }

# Strict validation to prevent injection into root-owned systemd unit files
[[ "$DSH_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "invalid DSH_USER: $DSH_USER"
[[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] || die "invalid DSH_PORT (1024..65535): $PORT"
[[ "$MEMHIGH_BYTES" =~ ^[0-9]+$ ]] && [ "$MEMHIGH_BYTES" -ge 268435456 ] || die "invalid MEMHIGH_BYTES (>=256MiB): $MEMHIGH_BYTES"

PASSWD_LINE="$(getent passwd "$DSH_USER" || true)"
[ -n "$PASSWD_LINE" ] || die "unknown system user: $DSH_USER"
USER_UID="$(printf '%s' "$PASSWD_LINE" | cut -d: -f3)"
USER_GID="$(printf '%s' "$PASSWD_LINE" | cut -d: -f4)"
USER_GROUP="$(getent group "$USER_GID" | cut -d: -f1 || printf '%s' "$DSH_USER")"
USER_HOME="$(printf '%s' "$PASSWD_LINE" | cut -d: -f6)"
[ -n "$USER_HOME" ] && [[ "$USER_HOME" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "invalid USER_HOME: $USER_HOME"

DSH_HOME_DIR="${DSH_HOME:-$USER_HOME/.dsh}"
[[ "$DSH_HOME_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "invalid DSH_HOME: $DSH_HOME_DIR"

NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] && [[ "$NODE_BIN" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "invalid NODE_BIN: $NODE_BIN"

need_root

atomic_write() {
  local dest="$1" mode="$2"
  local tmp
  tmp="$(mktemp "${dest}.XXXXXX")"
  cat >"$tmp"
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$dest"
}

echo "dsh-warden install"
say "user=$DSH_USER (uid=$USER_UID group=$USER_GROUP)  dsh_home=$DSH_HOME_DIR  node=$NODE_BIN  port=$PORT"

# 1) scripts
install -m 0755 "$HERE/dsh-hygiene.sh"   "$BIN/dsh-hygiene.sh"
install -m 0755 "$HERE/dsh-idle-reap.sh" "$BIN/dsh-idle-reap.sh"
say "scripts -> $BIN/dsh-{hygiene,idle-reap}.sh"

# 2) harness unit (autostart + restart + memory ceiling) via safe literal replacement + atomic swap
UNIT_CONTENT="$(cat "$HERE/dsh-web.service")"
UNIT_CONTENT="${UNIT_CONTENT//__DSH_USER__/$DSH_USER}"
UNIT_CONTENT="${UNIT_CONTENT//__DSH_GROUP__/$USER_GROUP}"
UNIT_CONTENT="${UNIT_CONTENT//__USER_HOME__/$USER_HOME}"
UNIT_CONTENT="${UNIT_CONTENT//__USER_UID__/$USER_UID}"
UNIT_CONTENT="${UNIT_CONTENT//__DSH_HOME__/$DSH_HOME_DIR}"
UNIT_CONTENT="${UNIT_CONTENT//__NODE_BIN__/$NODE_BIN}"
UNIT_CONTENT="${UNIT_CONTENT//__DSH_PORT__/$PORT}"
UNIT_CONTENT="${UNIT_CONTENT//__MEMHIGH_BYTES__/$MEMHIGH_BYTES}"
printf '%s\n' "$UNIT_CONTENT" | atomic_write /etc/systemd/system/dsh-web.service 0644
say "unit -> /etc/systemd/system/dsh-web.service"

# 3) reaper timer
atomic_write /etc/systemd/system/dsh-idle-reap.service 0644 <<'EOF'
[Unit]
Description=DSH warden: sweep pool-protected agy sessions idle beyond threshold
[Service]
Type=oneshot
Environment=IDLE_HOURS=3
ExecStart=/usr/local/bin/dsh-idle-reap.sh
EOF

atomic_write /etc/systemd/system/dsh-idle-reap.timer 0644 <<'EOF'
[Unit]
Description=Run DSH warden session sweeper every 30 minutes
[Timer]
OnBootSec=10min
OnCalendar=*:0/30
Persistent=true
[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable dsh-web.service dsh-idle-reap.timer >/dev/null
systemctl restart dsh-idle-reap.timer
say "timer -> every 30 min (enabled)"

# 4) sysctls for small-VM reclaim behaviour
atomic_write /etc/sysctl.d/99-dsh-warden.conf 0644 <<'EOF'
vm.swappiness=100
vm.watermark_scale_factor=125
vm.min_free_kbytes=65536
EOF
sysctl --system >/dev/null 2>&1 || true
say "sysctls -> /etc/sysctl.d/99-dsh-warden.conf"

# 5) linger so the harness survives without a login session
loginctl enable-linger "$DSH_USER" 2>/dev/null && say "linger enabled for $DSH_USER" || true

echo
echo "done. next:"
echo "  1. dsh plugin --profile web add dsh-warden   (mounts the MCP tools)"
echo "  2. systemctl start dsh-web   (only if DSH is not already running under this unit)"
echo "  3. curl -sf http://127.0.0.1:$PORT >/dev/null && echo up"
