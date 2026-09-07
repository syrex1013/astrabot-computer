# The Hugging Face Spaces (Docker) virtual computer image.
#
# HF runs containers as UID 1000 and gives them no persistent disk, so the
# linuxserver/webtop base used by the Render/Docker computers (s6-overlay
# must start as root) cannot boot here. This image is the same virtual
# computer from scratch on Alpine, running entirely as UID 1000:
#
#   - Xvfb :1 1280x800 + openbox (windows/panels) — the shared desktop
#   - x11vnc on 127.0.0.1:5900, noVNC on 127.0.0.1:3000 (the streamed UI the
#     agent reverse-proxies, same role the webtop UI plays on Render)
#   - chromium (CDP on 9222, socat bridge 9223), scrot, xdotool,
#     ImageMagick, xfce4-terminal, thunar — the bot's tools on that desktop
#   - render-agent.js on $PORT (7860 — the HF-exposed port) multiplexing
#     every channel, exactly like the Render image
#
# Set the repo's README `app_port` to 7860 as well (the HF default).
FROM alpine:3.20

# Desktop, streaming, and computer-use packages. `py3-xlib` powers the
# agent's window-maximize call, which invokes /lsiopy/bin/python3 (a path
# the webtop images provide) — linked below.
RUN apk add --no-cache \
    chromium socat imagemagick \
    xfce4-terminal thunar \
    xvfb x11vnc openbox xdotool scrot \
    novnc websockify \
    nodejs python3 py3-xlib \
    dbus ttf-dejavu ca-certificates \
  && mkdir -p /lsiopy/bin \
  && ln -s /usr/bin/python3 /lsiopy/bin/python3 \
  && ln -s /usr/bin/python3 /lsiopy/bin/python

# UID 1000 — the user HF runs containers as. Directories the agent needs at
# runtime (/config is where the CDP browser keeps its profile).
RUN adduser -D -u 1000 -s /bin/sh user \
  && mkdir -p /workspace /config /opt/astrabot \
  && chown -R user:user /workspace /config /opt/astrabot

# The desktop UI entry point (root redirects to the noVNC client).
COPY --chown=user:user hf-space-novnc-index.html /usr/share/novnc/index.html
COPY --chown=user:user render-agent.js /opt/astrabot/agent.js
COPY --chown=user:user hf-space-entrypoint.sh /opt/astrabot/entrypoint.sh
RUN chmod +x /opt/astrabot/entrypoint.sh

USER user
ENV PORT=7860 \
    HOME=/home/user \
    DISPLAY=:1 \
    ASTRA_AGENT_WORKSPACE=/workspace
EXPOSE 7860

ENTRYPOINT ["/opt/astrabot/entrypoint.sh"]
