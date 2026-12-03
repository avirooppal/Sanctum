# Bot Container Image (`container/bot-image`)

Rootless Linux container image for Sanctum Desktop per-bot computers (`REQ-007`, `REQ-008`, `T-03`).

## Stack
- Base: `node:22-bookworm-slim`
- Display & WM: `Xvfb` (`:99`, `1280x800x24`) + `openbox`
- Browser: System `chromium` + `playwright-core` DOM-first HTTP bridge (`bridge.mjs` on port `9223`)
- Live View: `x11vnc` (loopback `127.0.0.1:5900`) + `websockify`/noVNC (port `6080`, host-mapped strictly to `127.0.0.1`)

## Hardening
- Runs as non-root user `bot` (`UID 1000`, `GID 1000`, `HOME=/home/bot`)
- No `sudo`, all setuid/setgid bits stripped
- Read-only rootfs compatible (`--read-only` + writable `/home/bot` named volume + `/tmp` tmpfs)
- Outbound traffic routed through daemon's host `EgressProxy` via `HTTP_PROXY` / `HTTPS_PROXY`
- Launched with `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit=128`, `--memory=2g`, `--cpus=2`, zero host filesystem mounts

## Build Manually
```bash
podman build -t sanctum/bot-computer:latest container/bot-image
# or
docker build -t sanctum/bot-computer:latest container/bot-image
```
