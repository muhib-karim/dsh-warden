# dsh-warden

<p align="center">
  <a href="https://github.com/muhib-karim/dsh-warden/releases"><img src="https://img.shields.io/github/downloads/muhib-karim/dsh-warden/total?style=for-the-badge&color=22C55E&label=Total%20Downloads" alt="Total Downloads"></a>
  <a href="https://github.com/muhib-karim/dsh-warden/releases/latest"><img src="https://img.shields.io/github/v/release/muhib-karim/dsh-warden?style=for-the-badge&color=F6B13E&label=Release" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/muhib-karim/dsh-warden?style=for-the-badge&color=A78BFA&label=License" alt="License: MIT"></a>
  <a href="https://github.com/muhib-karim/dsh-warden/stargazers"><img src="https://img.shields.io/github/stars/muhib-karim/dsh-warden?style=for-the-badge&color=FBBF24&label=Stars" alt="GitHub Stars"></a>
  <a href="https://github.com/muhib-karim/dsh-warden/network/members"><img src="https://img.shields.io/github/forks/muhib-karim/dsh-warden?style=for-the-badge&color=38BDF8&label=Forks" alt="GitHub Forks"></a>
  <a href="https://buymeacoffee.com/muhib.karim"><img src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-Support-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=071222&labelColor=0B192E" alt="Buy Me a Coffee"></a>
</p>

**Keeps your self-hosted [DeepSeek Harness](https://github.com/deepseek-ai) alive, lean, and connected.**

Self-hosting DSH on a small VPS works until it doesn't. Sessions leak memory, the harness dies on reboot,
the box swaps itself to death, dev caches eat the disk, and nothing can talk to anything else.
`dsh-warden` is the missing operations layer: one bundle, nine MCP tools, optional Rust N-API acceleration, and one hardened survival installer.

| Problem you have hit | What warden does |
|---|---|
| Harness dies on reboot / OOM and never comes back | systemd unit with `Restart=always`, boot autostart, and a memory ceiling |
| Idle sessions pile up, hundreds of MB each | Timer sweeps sessions with no LLM activity by log evidence (pool-protected ones included) |
| Disk fills with rebuildable dev downloads | Self-gated hygiene: cleans npm/pip caches, pnpm store, old logs/tmp, journal — only under real pressure |
| Kernel reclaim stalls make the box feel dead | sysctls tuned for small VMs (swappiness, reclaim watermarks, min free) |
| Sessions can't talk to each other or to an ops agent | `bus_*` tools: a lock-protected, SHA-256 verified file-backed mailbox every session can post to and wait on |
| You can't see the VM health from inside a chat | `vm_*` tools: zero-fork `/proc` status, hygiene trigger, session sweep |

## Install

```bash
# 1. survival layer (systemd unit, timers, scripts, sysctls)
sudo DSH_USER=$USER scripts/install.sh

# 2. Install as a native DSH / DSH Go 2.0 plugin (registers tools + mobile VM/Bus dashboard)
dsh plugin --profile web add github:muhib-karim/dsh-warden

# 3. optional: build native Rust N-API accelerator (falls back transparently to pure Node.js)
npm run build:rust
```

Then restart the harness once, and every session gets:

```
bus_post  bus_read  bus_open  bus_reply  bus_wait  bus_verify
vm_status  vm_hygiene  vm_reap
```

## Rust Native Engine (`rust/warden-fast`)

`dsh-warden` ships with an optional Rust N-API v3 cdylib crate (`rust/warden-fast`, compiled with `opt-level = 3`, `lto = "fat"`, `codegen-units = 1`, `strip = "symbols"`) and a zero-dependency Node.js fallback with 100% behavioral parity (`DSH_WARDEN_ENGINE=auto|rust|js`):

- **Zero-fork Linux `/proc` + `statvfs` telemetry (`vm_telemetry_linux`)**: reads `/proc/meminfo`, `/proc/loadavg`, `/proc/uptime`, `/proc/<pid>/stat`, and filesystem capacity directly in-process without spawning `bash`, `awk`, `ps`, `df`, or `swapon`.
- **Multi-threaded mailbox scan & filter (`bus_scan_summary`)**: parallel `std::thread::scope` scan with strict ID validation, symlink rejection, chronological sorting, exact signature computation, and per-message SHA-256 integrity checks.
- **Parallel integrity audit & compaction (`bus_verify_and_compact`)**: detects tampered messages, quarantines corrupt JSON files into `.corrupt/`, and enforces bounded message-count and byte-size retention.

### Measured Benchmarks (`benchmarks/bench_rust_accel.mjs`)

Measured on Linux x86_64 (12 vCPU, Node v22.23.5, `rustc 1.100.1`, 2,000-message / ~4.5 MB mailbox):

| Workload | Legacy JS (ms) | Optimized JS (ms) | Rust N-API (ms) | Speedup vs Legacy | Speedup vs Opt JS |
|---|---:|---:|---:|---:|---:|
| `vm_status` (Linux `/proc` + disk + top RSS) | 10.970 | 0.397 | **0.197** | **55.7x** | **2.0x** |
| `bus_read` (2,000 msgs, SHA-256 verified) | 24.559 *(unverified)* | 63.519 | **13.710** | **1.8x** | **4.6x** |
| `bus_open` (1 msg in 2,000-msg mailbox) | 23.036 | **0.044** | **0.044** | **527.1x** | 1.0x |
| `bus_verify` (2,000 msgs parallel SHA-256 audit) | 62.778 | 62.778 | **13.621** | **4.6x** | **4.6x** |

Run locally with `npm run build:rust && npm run bench`.

## Security & Reliability Hardening

- **Atomic writes + lockfile RMW protection**: `bus_post` and `bus_reply` write via unique `O_EXCL` (`0600`) temp files + `fsync` + atomic `rename`, with stale-recovering lockfiles around `bus_reply` to eliminate lost updates under concurrent writers.
- **Path traversal & symlink guards**: strict message ID validation (`^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$`), canonical containment checks, and `lstat` symlink rejection on both bus files and operational scripts.
- **Bounded retention & corruption recovery**: enforced caps on subject, labels, body size (256 KiB), replies/message (500), total messages (`DSH_BUS_MAX_MESSAGES=500`), and bus bytes (`DSH_BUS_MAX_BYTES=32MiB`), with automatic quarantine of corrupt JSON files.
- **Exact `bus_wait` diffing & clean shutdown**: replaced substring signature matching (which could suppress changes on ID suffixes) with exact `Map` diffing, `fs.watch` + low-latency fallback, and `AbortSignal` cleanup on stdin EOF.
- **Hardened shell scripts**: `scripts/install.sh` enforces `need_root`, strictly validates all inputs, avoids `sed` delimiter injection, computes `XDG_RUNTIME_DIR` from the resolved UID, and writes unit files atomically. `scripts/dsh-hygiene.sh` resolves `DSH_USER` dynamically, rejects unknown flags instead of falling through to `--apply`, and restricts `/tmp` cleanup to non-hidden user-owned entries. `scripts/dsh-idle-reap.sh` blocks bash arithmetic injection on `IDLE_HOURS`, rejects symlinks/FIFOs on log paths, fixes Dec 31 -> Jan 1 year rollover, and re-verifies `/proc/<pid>/cmdline` before signaling.

## Using the bus

Post from any thread, read from any other — no shared context required:

```
bus_post {from: "laptop-thread", subject: "rebuild failed", body: "...", to: "manager"}
bus_read {}
bus_open {id: "..."}
bus_reply {id: "...", from: "manager", body: "fixed: ..."}
bus_wait {maxSeconds: 60}   # long-poll for replies
bus_verify {apply: false}   # SHA-256 integrity & retention check
```

Messages are plain JSON in `~/.dsh/bus/` — inspectable with `cat`, greppable, backup-able. Pair it with any
scheduled turn (a "manager") that drains the bus and answers requests.

## Testing

```bash
npm test            # runs with Rust N-API engine if built, plus Rust-vs-JS parity suite
npm run test:js     # verifies pure-JS fallback mode
npm run test:rust   # cargo test --release + cargo clippy --all-targets -- -D warnings
```

## Files it installs

```
/usr/local/bin/dsh-hygiene.sh          self-gated cache cleaner
/usr/local/bin/dsh-idle-reap.sh        evidence-based session sweeper
/etc/systemd/system/dsh-web.service    harness supervision + memory ceiling
/etc/systemd/system/dsh-idle-reap.*    30-minute sweep timer
/etc/sysctl.d/99-dsh-warden.conf       small-VM reclaim tuning
```

Logs: `/var/log/dsh-hygiene.log`, `/var/log/dsh-idle-reap.log`.

<p align="center">
  <a href="https://buymeacoffee.com/muhib.karim" target="_blank" rel="noopener noreferrer">
    <img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" height="48">
  </a>
</p>
## Requirements

Linux with systemd, Node 20+, DSH installed globally (`/usr/lib/node_modules/@deepseek-ai/dsh`),
passwordless `sudo` for the tool triggers (or run sweeps manually from cron instead). Optional Rust 1.75+ toolchain to compile `rust/warden-fast`.

## Support

<p align="center">
  If <strong>dsh-warden</strong> saves you time, consider supporting ongoing development:
</p>
<p align="center">
  <a href="https://buymeacoffee.com/muhib.karim" target="_blank" rel="noopener noreferrer">
    <img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" height="48">
  </a>
</p>

## License

MIT © 2026 muhib-karim
