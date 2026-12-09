# build
FROM node:22-alpine AS builder

# install git and pnpm (rewrite github ssh urls to https for container build)
RUN apk add --no-cache git \
    && git config --system --add url."https://github.com/".insteadOf "git@github.com:" \
    && git config --system --add url."https://github.com/".insteadOf "ssh://git@github.com/" \
    && git config --global --add url."https://github.com/".insteadOf "git@github.com:" \
    && git config --global --add url."https://github.com/".insteadOf "ssh://git@github.com/" \
    && npm install -g pnpm@10.28.1

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches

# skip postinstall
RUN pnpm install --frozen-lockfile --ignore-scripts

COPY . .

# 始终基于 .env.example 生成构建期配置，防止宿主机运行期 .env 覆盖 VITE_API_URL
RUN cp .env.example .env

# skip native build for web deployment
ENV SKIP_NATIVE_BUILD=true
ENV VITE_API_URL=/api/netease
RUN npx electron-vite build
# 将 pnpm 链接解析为真实目录，确保运行镜像能独立加载 WASM
RUN cp -LR node_modules/rusty-chromaprint-wasm /fingerprint-package

# nginx
FROM nginx:1.27-alpine-slim AS app

COPY --from=builder /app/out/renderer /usr/share/nginx/html

COPY --from=builder /app/nginx.conf /etc/nginx/conf.d/default.conf

COPY --from=builder /app/docker-entrypoint.sh /docker-entrypoint.sh
COPY --from=builder /app/docker-unblock-api.js /docker-unblock-api.js
COPY --from=builder /app/docker-auto-detect.js /docker-auto-detect.js
COPY --from=builder /app/docker-fingerprint.mjs /docker-fingerprint.mjs
COPY --from=builder /fingerprint-package /node_modules/rusty-chromaprint-wasm
COPY --from=builder /app/electron/server/unblock/kwDES.js /electron/server/unblock/kwDES.js
COPY --from=builder /app/patches/@neteasecloudmusicapienhanced__api@4.34.3.patch /tmp/ncm.patch

RUN apk add --no-cache npm python3 chromaprint patch \
    && npm install -g @unblockneteasemusic/server @neteasecloudmusicapienhanced/api@4.34.3 \
    && NCM_DIR="$(npm root -g)/@neteasecloudmusicapienhanced/api" \
    && UNM_DIR="$(npm root -g)/@unblockneteasemusic/server" \
    && (cd "$NCM_DIR" && patch -p1 < /tmp/ncm.patch) \
    && ln -s "$NCM_DIR" /opt/ncm-api \
    && ln -s "$UNM_DIR" /opt/unm-server \
    && rm -f /tmp/ncm.patch \
    && sed -i 's/\r$//' /docker-entrypoint.sh \
    && chmod +x /docker-entrypoint.sh

# 注册自定义 splayer 音源到 UNM（在 npm install 之后）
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

ENV ENABLE_RANDOM_CN_IP=true

ENTRYPOINT ["/docker-entrypoint.sh"]

CMD ["node", "/opt/ncm-api/app.js"]
