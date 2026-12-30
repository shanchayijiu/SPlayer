# SPlayer Altare - Full source build with baked overrides for GitHub Container Registry
# Build context: repository root
# Target: ghcr.io/shanchayijiu/splayer:altare

# ========== Builder Stage ==========
FROM node:22-alpine AS builder

RUN apk add --no-cache git \
    && git config --global url."https://github.com/".insteadOf "git@github.com:" \
    && git config --global --add url."https://github.com/".insteadOf "ssh://git@github.com/" \
    && npm install -g pnpm@10.28.1

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches

RUN pnpm install --frozen-lockfile --ignore-scripts

COPY . .

RUN [ ! -e ".env" ] && cp .env.example .env || true

ENV SKIP_NATIVE_BUILD=true
RUN npx electron-vite build
RUN cp -LR node_modules/rusty-chromaprint-wasm /fingerprint-package

# ========== Runtime Stage with Altare Overrides ==========
FROM nginx:1.27-alpine-slim AS app

# Tinyauth v5 static Go binary from upstream image (runs as /usr/local/bin/tinyauth)
COPY --from=ghcr.io/tinyauthapp/tinyauth:v5 /tinyauth/tinyauth /usr/local/bin/tinyauth
# Magpie 网关静态二进制（hub 渠道用，supervisord 独立监管）
COPY --from=ghcr.io/yetone/magpie:stable /magpie /usr/local/bin/magpie
COPY altare/background.jpg.b64 /tmp/background.jpg.b64
RUN base64 -d /tmp/background.jpg.b64 > /usr/local/share/tinyauth-background.jpg && rm /tmp/background.jpg.b64

# Web renderer output
COPY --from=builder /app/out/renderer /usr/share/nginx/html

# Altare override files (replace originals)
COPY altare/nginx.override.conf /etc/nginx/conf.d/default.conf
# Empty auth gate snippet by default; entrypoint fills it when TINYAUTH_AUTH_USERS is set.
# Non-.conf extension keeps it out of nginx's default include conf.d/*.conf.
RUN : > /etc/nginx/conf.d/auth-gate.inc
COPY altare/entrypoint.altare.sh /docker-entrypoint.sh
COPY altare/docker-unblock-api.override.js /docker-unblock-api.js
COPY altare/docker-fingerprint.override.mjs /docker-fingerprint.mjs
COPY altare/ncm-request.override.js /tmp/ncm-request-override.js

# Original files needed by altare
COPY --from=builder /app/docker-auto-detect.js /docker-auto-detect.js
COPY --from=builder /fingerprint-package /node_modules/rusty-chromaprint-wasm
COPY --from=builder /app/electron/server/unblock/kwDES.js /electron/server/unblock/kwDES.js
COPY --from=builder /app/patches/@neteasecloudmusicapienhanced__api@4.34.3.patch /tmp/ncm.patch

# Install Node runtime and backend services
RUN apk add --no-cache npm python3 chromaprint patch supervisor tailscale dropbear \
    && npm install -g @unblockneteasemusic/server @neteasecloudmusicapienhanced/api@4.34.3 \
    && NCM_DIR="$(npm root -g)/@neteasecloudmusicapienhanced/api" \
    && UNM_DIR="$(npm root -g)/@unblockneteasemusic/server" \
    && (cd "$NCM_DIR" && patch -p1 < /tmp/ncm.patch) \
    && cp /tmp/ncm-request-override.js "$NCM_DIR/util/request.js" \
    && ln -s "$NCM_DIR" /opt/ncm-api \
    && ln -s "$UNM_DIR" /opt/unm-server \
    && rm -f /tmp/ncm.patch /tmp/ncm-request-override.js \
    && sed -i 's/\r$//' /docker-entrypoint.sh \
    && chmod +x /docker-entrypoint.sh

# SSH 登录用户（Tailscale SSH / dropbear 用，home 在 /data 持久卷）
RUN adduser -D -u 1000 -h /data/home -s /bin/sh altare 2>/dev/null || true

# Register custom splayer provider to UNM (kept for compatibility)
RUN UNM_DIR=$(npm root -g)/@unblockneteasemusic/server \
    && printf '%s\n' \
      'const http = require("http");' \
      'const UNBLOCK_API = process.env.UNBLOCK_API_URL || "http://127.0.0.1:3001";' \
      'const callApi = (path) => new Promise((resolve, reject) => {' \
      '  http.get(`${UNBLOCK_API}${path}`, { timeout: 10000 }, (res) => {' \
      '    let data = "";' \
      '    res.on("data", (chunk) => (data += chunk));' \
      '    res.on("end", () => { try { resolve(JSON.parse(data)); } catch { reject(new Error("Invalid JSON")); } });' \
      '  }).on("error", reject).on("timeout", function () { this.destroy(); reject(new Error("timeout")); });' \
      '});' \
      'const fetchUrlFromApi = async (info) => {' \
      '  for (const source of ["ikun", "huibq", "lx"]) {' \
      '    try {' \
      '      const params = new URLSearchParams({' \
      '        keyword: info.keyword || "",' \
      '        songName: info.name || "",' \
      '        artist: (info.artists || []).map((a) => a.name).join(" "),' \
      '        source: "kw",' \
      '      });' \
      '      const body = await callApi(`/${source}?${params.toString()}`);' \
      '      if (body && body.url) return body.url;' \
      '    } catch { continue; }' \
      '  }' \
      '  return Promise.reject();' \
      '};' \
      'const check = (info) => fetchUrlFromApi(info).then((url) => "sp:" + Buffer.from(url).toString("base64"));' \
      'const track = (id) => {' \
      '  if (id && id.startsWith("sp:")) {' \
      '    try { const url = Buffer.from(id.slice(3), "base64").toString("utf-8"); if (url.startsWith("http")) return Promise.resolve(url); } catch {}' \
      '  }' \
      '  return Promise.reject();' \
      '};' \
      'module.exports = { check, track };' \
      > "$UNM_DIR/src/provider/splayer.js"
RUN UNM_DIR=$(npm root -g)/@unblockneteasemusic/server \
    && grep -q "splayer:" "$UNM_DIR/src/consts.js" \
    || sed -i "s|pyncmd: require('./provider/pyncmd'),|pyncmd: require('./provider/pyncmd'),\n\tsplayer: require('./provider/splayer'),|" "$UNM_DIR/src/consts.js"

ENV PORT=25884

ENTRYPOINT ["/docker-entrypoint.sh"]
