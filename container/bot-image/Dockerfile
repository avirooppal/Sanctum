# Sanctum Desktop — Rootless Per-Bot Computer Image
# Debian Bookworm Slim + Node 22 + Xvfb + Openbox + Chromium + Playwright + x11vnc + noVNC
# Hardened: non-root user `bot` (UID 1000), no sudo, stripped setuid/setgid bits,
# read-only rootfs compatible (writes only to /home/bot, /tmp, /run).

FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

# Install lightweight desktop, Chromium, VNC/noVNC, and tini init
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    chromium \
    dbus-x11 \
    fonts-liberation \
    fonts-noto-core \
    novnc \
    openbox \
    python3 \
    tini \
    websockify \
    x11vnc \
    xvfb \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libcups2 \
    libdrm2 \
    libgbm1 \
    libnss3 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxkbcommon0 \
    libxrandr2 \
    && rm -rf /var/lib/apt/lists/* \
    && find / -xdev -perm /6000 -type f -exec chmod a-s {} + 2>/dev/null || true

# Replace default node user (UID 1000) with hardened non-root `bot` user (UID 1000)
RUN if id -u node >/dev/null 2>&1; then userdel -r node; fi \
    && groupadd --gid 1000 bot \
    && useradd --uid 1000 --gid 1000 --create-home --home-dir /home/bot --shell /bin/bash bot \
    && mkdir -p /home/bot/.chromium-profile /opt/sanctum-bridge \
    && chown -R 1000:1000 /home/bot

# Install playwright-core in read-only /opt/sanctum-bridge (uses system Chromium)
WORKDIR /opt/sanctum-bridge
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm init -y >/dev/null 2>&1 \
    && npm install --omit=dev playwright-core@1.51.1 \
    && npm cache clean --force

COPY bridge.mjs /opt/sanctum-bridge/bridge.mjs
COPY entrypoint.sh /opt/sanctum-bridge/entrypoint.sh
RUN sed -i 's/\r$//' /opt/sanctum-bridge/entrypoint.sh \
    && chmod 0755 /opt/sanctum-bridge/entrypoint.sh \
    && chmod 0644 /opt/sanctum-bridge/bridge.mjs

# Runtime environment (proxy vars overridden at container start by daemon)
ENV HOME=/home/bot \
    DISPLAY=:99 \
    SCREEN_WIDTH=1280 \
    SCREEN_HEIGHT=800 \
    SCREEN_DEPTH=24 \
    CHROMIUM_PATH=/usr/bin/chromium \
    BRIDGE_PORT=9223 \
    NOVNC_PORT=6080 \
    VNC_PORT=5900 \
    HTTP_PROXY="" \
    HTTPS_PROXY="" \
    NO_PROXY="localhost,127.0.0.1"

EXPOSE 6080 9223

USER bot
WORKDIR /home/bot

ENTRYPOINT ["/usr/bin/tini", "--", "/opt/sanctum-bridge/entrypoint.sh"]
