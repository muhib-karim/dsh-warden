# Changelog

## 0.3.0 — 2026-12-16

### Added
- **Portable native DSH / DSH Go 2.0 plugin (`lib/plugin.mjs`, `lib/dshgo-view.mjs`)**: installs cleanly via `dsh plugin --profile web add github:muhib-karim/dsh-warden` and adds a live **VM Warden** strip (`RAM % · Load · Bus count`) plus a two-tab **VM & Bus** DSH Go dashboard (`VM Health` + interactive `Bus` message inspector) alongside in-process DSH tool registration (`bus_*` and `vm_*`).
- **Rootless user-systemd support (`lib/vm.mjs`)**: `detectDshService()` checks `dsh-web` and automatically falls back to `systemctl --user is-active dsh-harness` (or `$DSH_WARDEN_SERVICE`).

### Fixed
- **Portable `cordis.patch.yml` & public npm metadata**: removed hardcoded user-home absolute paths and `"private": true` so any self-hosted DSH / DSH Go operator can install directly from GitHub on DSH `>=0.2.2-rc.1 <0.4.0-0`.

## 0.2.0 — 2026-12-15

- Hardened bus/VM operations and added optional Rust N-API `warden-fast` engine.
