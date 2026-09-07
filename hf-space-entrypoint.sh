#!/bin/sh
# hf-space-entrypoint.sh — start the AstraBot virtual computer inside a HF
# Spaces Docker container (runs as UID 1000, no root init available):
#
#   1. Xvfb on :1 + openbox        — the shared desktop
#   2. x11vnc → noVNC (port 3000)  — the streamed, interactive UI
#   3. render-agent.js on $PORT    — HF-exposed multiplexing agent
#
# The agent's HTTP server proxies / to 127.0.0.1:3000, so the noVNC UI is
# what the viewer iframes (same role the webtop UI plays on Render).
set -e

export HOME="${HOME:-/home/user}"
export DISPLAY="${DISPLAY:-:1}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/xdg-user}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/tmp/xdg-user/bus}"

mkdir -p "${XDG_RUNTIME_DIR}" /workspace /config/chromium-profile
chmod 700 "${XDG_RUNTIME_DIR}" 2>/dev/null || true

# Cleanup on container stop.
cleanup() {
  trap - TERM INT EXIT
  kill 0 2>/dev/null || true
  exit 0
}
trap cleanup TERM INT EXIT

# Session D-Bus (gtk/xfce apps want one).
if command -v dbus-daemon >/dev/null 2>&1; then
  dbus-daemon --session --address="${DBUS_SESSION_BUS_ADDRESS}" --fork >/dev/null 2>&1 || true
fi

# The desktop. A plain black background keeps the stream cheap.
Xvfb :1 -screen 0 1280x800x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
for _ in 1 2 3 4 5 6 7 8 9 10; do
  xdotool getdisplaygeometry >/dev/null 2>&1 && break
  sleep 0.5
done
openbox >/tmp/openbox.log 2>&1 &

# VNC + noVNC: websockify serves the noVNC client on 3000 and tunnels
# WebSocket → x11vnc on loopback 5900 (never bound publicly).
x11vnc -display :1 -nopw -shared -forever -rfbport 5900 -quiet >/tmp/x11vnc.log 2>&1 &
websockify --web=/usr/share/novnc 3000 127.0.0.1:5900 >/tmp/websockify.log 2>&1 &

# The multiplexing agent (blocks; the container's exposed port).
exec node /opt/astrabot/agent.js
