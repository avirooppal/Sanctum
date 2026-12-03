#!/usr/bin/env bash
set -euo pipefail

export HOME="${HOME:-/home/bot}"
export DISPLAY="${DISPLAY:-:99}"
SCREEN_WIDTH="${SCREEN_WIDTH:-1280}"
SCREEN_HEIGHT="${SCREEN_HEIGHT:-800}"
SCREEN_DEPTH="${SCREEN_DEPTH:-24}"
VNC_PORT="${VNC_PORT:-5900}"
NOVNC_PORT="${NOVNC_PORT:-6080}"

mkdir -p /tmp/.X11-unix "$HOME/.chromium-profile"

# 1. Start virtual framebuffer
Xvfb "$DISPLAY" -screen 0 "${SCREEN_WIDTH}x${SCREEN_HEIGHT}x${SCREEN_DEPTH}" -nolisten tcp &
XVFB_PID=$!

# Wait for X display socket
for _ in $(seq 1 50); do
  if [ -S "/tmp/.X11-unix/X${DISPLAY#:}" ]; then
    break
  fi
  sleep 0.1
done

# 2. Start lightweight window manager
openbox &
OPENBOX_PID=$!

# 3. Start x11vnc bound strictly to loopback inside the container
x11vnc -display "$DISPLAY" -localhost -rfbport "$VNC_PORT" -nopw -forever -shared -quiet &
VNC_PID=$!

# 4. Start noVNC / websockify bridge (host binds 127.0.0.1:<hostPort>:6080)
websockify --web=/usr/share/novnc/ "0.0.0.0:${NOVNC_PORT}" "127.0.0.1:${VNC_PORT}" &
NOVNC_PID=$!

cleanup() {
  kill -TERM "$NOVNC_PID" "$VNC_PID" "$OPENBOX_PID" "$XVFB_PID" 2>/dev/null || true
}
trap cleanup SIGTERM SIGINT

# 5. Start Playwright DOM-first HTTP bridge in foreground
exec node /opt/sanctum-bridge/bridge.mjs
