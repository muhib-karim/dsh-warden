#!/usr/bin/env bash
# dsh-warden installer — lays down the survival layer (systemd unit, timers, scripts, sysctls).
# Idempotent: re-running replaces the managed files and leaves everything else alone.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DSH_USER="${DSH_USER:-${SUDO_USER:-$(id -un)}}"
USER_HOME="$(getent passwd "$DSH_USER" | cut -d: -f6)"; USER_HOME="${USER_HOME:-$HOME}"
DSH_HOME_DIR="${DSH_HOME:-$USER_HOME/.dsh}"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
PORT="${DSH_PORT:-43391}"
MEMHIGH_BYTES="${MEMHIGH_BYTES:-6442450944}"
BIN=/usr/local/bin

say() { printf '  %s\n' "$*"; }
need_root() { [ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }; }

echo "dsh-warden install"
say "user=$DSH_USER  dsh_home=$DSH_HOME_DIR  node=$NODE_BIN  port=$PORT"

# 1) scripts
install -m 0755 "$HERE/dsh-hygiene.sh"   "$BIN/dsh-hygiene.sh"
install -m 0755 "$HERE/dsh-idle-reap.sh" "$BIN/dsh-idle-reap.sh"
say "scripts → $BIN/dsh-{hygiene,idle-reap}.sh"

# 2) harness unit (autostart + restart + memory ceiling)
sed -e "s|^User=.*|User=$DSH_USER|" \
    -e "s|^Group=.*|Group=$DSH_USER|" \
    -e "s|^Environment=HOME=.*|Environment=HOME=$USER_HOME|" \
    -e "s|^Environment=DSH_HOME=.*|Environment=DSH_HOME=$DSH_HOME_DIR|" \
    -e "s|^ExecStart=.*|ExecStart=$NODE_BIN /usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js web --host 127.0.0.1 --port $PORT --no-open|" \
    -e "s|^MemoryHigh=.*|MemoryHigh=$MEMHIGH_BYTES|" \
    "$HERE/dsh-web.service" > /etc/systemd/system/dsh-web.service
say "unit → /etc/systemd/system/dsh-web.service"

# 3) reaper timer
cat > /etc/systemd/system/dsh-idle-reap.service <<'EOF'
[Unit]
Description=DSH warden: sweep pool-protected agy sessions idle beyond threshold
[Service]
Type=oneshot
Environment=IDLE_HOURS=3
ExecStart=/usr/local/bin/dsh-idle-reap.sh
EOF
cat > /etc/systemd/system/dsh-idle-reap.timer <<'EOF'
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
say "timer → every 30 min (enabled)"

# 4) sysctls for small-VM reclaim behaviour
cat > /etc/sysctl.d/99-dsh-warden.conf <<'EOF'
vm.swappiness=100
vm.watermark_scale_factor=125
vm.min_free_kbytes=65536
EOF
sysctl --system >/dev/null 2>&1 || true
say "sysctls → /etc/sysctl.d/99-dsh-warden.conf"

# 5) linger so the harness survives without a login session
loginctl enable-linger "$DSH_USER" 2>/dev/null && say "linger enabled for $DSH_USER"

echo
echo "done. next:"
echo "  1. dsh plugin --profile web add dsh-warden   (mounts the MCP tools)"
echo "  2. systemctl start dsh-web   (only if DSH is not already running under this unit)"
echo "  3. curl -sf http://127.0.0.1:$PORT >/dev/null && echo up"
