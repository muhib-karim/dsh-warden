# dsh-warden

**Keeps your self-hosted [DeepSeek Harness](https://github.com/deepseek-ai) alive, lean, and connected.**

Self-hosting DSH on a small VPS works until it doesn't. Sessions leak memory, the harness dies on reboot,
the box swaps itself to death, dev caches eat the disk, and nothing can talk to anything else.
`dsh-warden` is the missing operations layer: one bundle, eight tools, one installer.

| Problem you have hit | What warden does |
|---|---|
| Harness dies on reboot / OOM and never comes back | systemd unit with `Restart=always`, boot autostart, and a memory ceiling |
| Idle sessions pile up, hundreds of MB each | Timer sweeps sessions with no LLM activity by log evidence (pool-protected ones included) |
| Disk fills with rebuildable dev downloads | Self-gated hygiene: cleans npm/pip caches, pnpm store, old logs/tmp, journal — only under real pressure |
| Kernel reclaim stalls make the box feel dead | sysctls tuned for small VMs (swappiness, reclaim watermarks, min free) |
| Sessions can't talk to each other or to an ops agent | `bus_*` tools: a file-backed mailbox every session can post to and wait on |
| You can't see the VM health from inside a chat | `vm_*` tools: status, hygiene trigger, session sweep |

## Install

```bash
# 1. survival layer (systemd unit, timers, scripts, sysctls)
sudo DSH_USER=$USER scripts/install.sh

# 2. the MCP tools (bus + vm_*)
dsh plugin --profile web add dsh-warden
```

Then restart the harness once, and every session gets:

```
bus_post  bus_read  bus_open  bus_reply  bus_wait
vm_status  vm_hygiene  vm_reap
```

## Using the bus

Post from any thread, read from any other — no shared context required:

```
bus_post {from: "laptop-thread", subject: "rebuild failed", body: "...", to: "manager"}
bus_read {}
bus_open {id: "..."}
bus_reply {id: "...", from: "manager", body: "fixed: ..."}
bus_wait {maxSeconds: 60}   # long-poll for replies
```

Messages are plain JSON in `~/.dsh/bus/` — inspectable with `cat`, greppable, backup-able. Pair it with any
scheduled turn (a "manager") that drains the bus and answers requests.

## Design rules (why it behaves)

- **Survival lives in systemd, judgment lives in the agent.** A plugin cannot supervise its own host;
  the unit and timers are the only things that work when the harness is down.
- **Nothing is deleted that isn't rebuildable.** The hygiene script refuses to run below 80% disk /
  500MB available, and never touches sources, `node_modules` in use, sessions, accounts or memory.
- **Sweeps are evidence-based.** A session is only killed when its log shows no `generateContent`
  activity for the threshold — not because it looks old.
- **The pool keeps its own house.** `dsh-agy-link` already evicts unprotected idles and reaps strays;
  warden only handles sessions the pool protects, which is why nothing fights over the same processes.

## Files it installs

```
/usr/local/bin/dsh-hygiene.sh          self-gated cache cleaner
/usr/local/bin/dsh-idle-reap.sh        evidence-based session sweeper
/etc/systemd/system/dsh-web.service    harness supervision + memory ceiling
/etc/systemd/system/dsh-idle-reap.*    ﻿30-minute sweep timer
/etc/sysctl.d/99-dsh-warden.conf       small-VM reclaim tuning
```

Logs: `/var/log/dsh-hygiene.log`, `/var/log/dsh-idle-reap.log`.

## Requirements

Linux with systemd, Node 20+, DSH installed globally (`/usr/lib/node_modules/@deepseek-ai/dsh`),
passwordless `sudo` for the tool triggers (or run sweeps manually from cron instead).

MIT.
