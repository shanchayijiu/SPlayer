#!/bin/sh

echo "[entrypoint] SPlayer Altare starting (uid $(id -u))..."

LISTEN_PORT="${PORT:-25884}"
echo "[entrypoint] Listening on port ${LISTEN_PORT}"

start_supervised() {
  name="$1"
  script="$2"
  while true; do
    echo "[entrypoint] Starting ${name}"
    NODE_USE_ENV_PROXY=1 PORT="${SVC_PORT:-}" node "${script}" 2>&1 || true
    echo "[entrypoint] ${name} exited, restarting in 3s..."
    sleep 3
  done
}

start_supervised_binary() {
  name="$1"
  binary="$2"
  while true; do
    echo "[entrypoint] Starting ${name}"
    "${binary}" 2>&1 || true
    echo "[entrypoint] ${name} exited, restarting in 3s..."
    sleep 3
  done
}

SVC_PORT=3000 start_supervised "NeteaseCloudMusicAPI" "/opt/ncm-api/app.js" &
start_supervised "UnblockAPI" "/docker-unblock-api.js" &
start_supervised "AutoDetect" "/docker-auto-detect.js" &

# Altare 非 root 写不了 /etc，片段写 /tmp，生成 server.conf 时替换 include 路径
AUTH_GATE_INC=/tmp/auth-gate.inc

if [ -n "${TINYAUTH_AUTH_USERS:-}" ]; then
  echo "[entrypoint] Tinyauth enabled on port 3004"
  # sqlite 数据目录：NAS 有 /data 卷；Altare 无卷时目录不存在，mkdir -p 兜底
  TINYAUTH_DATA_DIR="${TINYAUTH_DATA_DIR:-/data/tinyauth}"
  mkdir -p "$TINYAUTH_DATA_DIR"
  export TINYAUTH_DATABASE_PATH="$TINYAUTH_DATA_DIR/tinyauth.db"
  export TINYAUTH_RESOURCES_PATH="$TINYAUTH_DATA_DIR/resources"
  mkdir -p "$TINYAUTH_RESOURCES_PATH"
  cp /usr/local/share/tinyauth-background.jpg "$TINYAUTH_RESOURCES_PATH/background-v2.jpg" 2>/dev/null || true
  export TINYAUTH_UI_BACKGROUNDIMAGE="${TINYAUTH_UI_BACKGROUNDIMAGE:-/resources/background-v2.jpg}"
  export TINYAUTH_SERVER_PORT=3004
  export TINYAUTH_AUTH_TRUSTEDPROXIES=127.0.0.1/32
  export TINYAUTH_AUTH_SESSIONEXPIRY="${TINYAUTH_AUTH_SESSIONEXPIRY:-2592000}"
  # TINYAUTH_APPURL 由部署环境传入，此处不覆盖
  start_supervised_binary "Tinyauth" "/usr/local/bin/tinyauth" &

  cat > "$AUTH_GATE_INC" <<'EOF'
auth_request /tinyauth;
auth_request_set $redirection_url $upstream_http_x_tinyauth_location;
error_page 401 403 =302 $redirection_url;
EOF
else
  echo "[entrypoint] Tinyauth disabled (TINYAUTH_AUTH_USERS is empty)"
  : > "$AUTH_GATE_INC"
fi

# Best-effort hosts pinning; non-root on Altare cannot write /etc/hosts.
for h in music.163.com interface.music.163.com interface3.music.163.com; do
  ip=$(nslookup "$h" 2>/dev/null | awk '/^Address: /{a=$2} END{print a}')
  if [ -n "$ip" ] && ! grep -q "$h" /etc/hosts 2>/dev/null; then
    echo "$ip $h" >> /etc/hosts 2>/dev/null || echo "[entrypoint] /etc/hosts not writable, skipping pin for $h"
  fi
done

# Build a self-contained nginx config under /tmp so non-root can run it:
# pid, logs and temp dirs all live in writable space.
NGINX_DIR=/tmp/splayer-nginx
mkdir -p "$NGINX_DIR/client_body" "$NGINX_DIR/proxy" "$NGINX_DIR/fastcgi" "$NGINX_DIR/uwsgi" "$NGINX_DIR/scgi"

sed "s/listen[[:space:]]\+[0-9]\+;/listen       ${LISTEN_PORT};/; s/listen[[:space:]]\+\[::\]:[0-9]\+;/listen  [::]:${LISTEN_PORT};/; s|/etc/nginx/conf.d/auth-gate.inc|/tmp/auth-gate.inc|" \
  /etc/nginx/conf.d/default.conf > "$NGINX_DIR/server.conf"

cat > "$NGINX_DIR/nginx.conf" <<EOF
pid $NGINX_DIR/nginx.pid;
error_log /dev/stderr warn;
worker_processes 1;
events { worker_connections 1024; }
http {
  include /etc/nginx/mime.types;
  default_type application/octet-stream;
  access_log /dev/stdout;
  sendfile on;
  client_body_temp_path $NGINX_DIR/client_body;
  proxy_temp_path $NGINX_DIR/proxy;
  fastcgi_temp_path $NGINX_DIR/fastcgi;
  uwsgi_temp_path $NGINX_DIR/uwsgi;
  scgi_temp_path $NGINX_DIR/scgi;
  include $NGINX_DIR/server.conf;
}
EOF

echo "[entrypoint] Starting nginx on port ${LISTEN_PORT}"
exec nginx -c "$NGINX_DIR/nginx.conf" -p "$NGINX_DIR" -g 'daemon off;'
