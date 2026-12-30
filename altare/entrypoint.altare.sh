#!/bin/sh
# 单容器多应用：supervisord 统一监管，每个应用独立重启/日志，
# 单个应用崩溃或单独重启不影响其他应用。
# 应用清单：nginx(25884) / ncm-api(3000) / unblock(3001) / auto-detect(3002)
#           tinyauth(3004, 设 TINYAUTH_AUTH_USERS 时) / magpie(3425, 设 MAGPIE_UPSTREAM_KEY 时)

echo "[entrypoint] SPlayer Altare starting (uid $(id -u))..."

LISTEN_PORT="${PORT:-25884}"
echo "[entrypoint] Listening on port ${LISTEN_PORT}"

# ---- Tinyauth 准备 ----
AUTH_GATE_INC=/tmp/auth-gate.inc
if [ -n "${TINYAUTH_AUTH_USERS:-}" ]; then
  echo "[entrypoint] Tinyauth enabled on port 3004"
  TINYAUTH_DATA_DIR="${TINYAUTH_DATA_DIR:-/data/tinyauth}"
  mkdir -p "$TINYAUTH_DATA_DIR"
  export TINYAUTH_DATABASE_PATH="$TINYAUTH_DATA_DIR/tinyauth.db"
  export TINYAUTH_RESOURCES_PATH="$TINYAUTH_DATA_DIR/resources"
  mkdir -p "$TINYAUTH_RESOURCES_PATH"
  cp /usr/local/share/tinyauth-background.jpg "$TINYAUTH_RESOURCES_PATH/background-v3.jpg" 2>/dev/null || true
  export TINYAUTH_UI_BACKGROUNDIMAGE="${TINYAUTH_UI_BACKGROUNDIMAGE:-/resources/background-v3.jpg}"
  export TINYAUTH_SERVER_PORT=3004
  export TINYAUTH_AUTH_TRUSTEDPROXIES=127.0.0.1/32
  export TINYAUTH_AUTH_SESSIONEXPIRY="${TINYAUTH_AUTH_SESSIONEXPIRY:-2592000}"
  cat > "$AUTH_GATE_INC" <<'EOF'
auth_request /tinyauth;
auth_request_set $redirection_url $upstream_http_x_tinyauth_location;
error_page 401 403 =302 $redirection_url;
EOF
else
  echo "[entrypoint] Tinyauth disabled (TINYAUTH_AUTH_USERS is empty)"
  : > "$AUTH_GATE_INC"
fi

# ---- Magpie 准备（hub 渠道网关）----
# 数据放 /data/magpie 持久化；程序可用 /data/magpie/magpie 覆盖镜像内版本，
# 更新 Magpie 只换该文件后 supervisorctl restart magpie，不重建容器。
MAGPIE_ENABLED=0
if [ -n "${MAGPIE_UPSTREAM_KEY:-}" ] || [ -n "${MAGPIE_WEB_KEY:-}" ]; then
  MAGPIE_ENABLED=1
  MAGPIE_DIR="${MAGPIE_DIR:-/data/magpie}"
  mkdir -p "$MAGPIE_DIR/home" "$MAGPIE_DIR/config" "$MAGPIE_DIR/cache" "$MAGPIE_DIR/data" "$MAGPIE_DIR/state"
  export HOME="$MAGPIE_DIR/home"
  export XDG_CONFIG_HOME="$MAGPIE_DIR/config"
  export XDG_CACHE_HOME="$MAGPIE_DIR/cache"
  export XDG_DATA_HOME="$MAGPIE_DIR/data"
  export XDG_STATE_HOME="$MAGPIE_DIR/state"
  MAGPIE_BIN=/usr/local/bin/magpie
  [ -x "$MAGPIE_DIR/magpie" ] && MAGPIE_BIN="$MAGPIE_DIR/magpie"
  echo "[entrypoint] Magpie enabled on port 3425 (bin: $MAGPIE_BIN)"
  if [ -n "${MAGPIE_UPSTREAM_KEY:-}" ] && [ ! -f "$MAGPIE_DIR/data/providers.json" ]; then
    echo "[entrypoint] Magpie first init: provider ${MAGPIE_UPSTREAM_URL:-https://api.tsu0.com/v1}"
    "$MAGPIE_BIN" provider add hubupstream \
      "url=${MAGPIE_UPSTREAM_URL:-https://api.tsu0.com/v1}" \
      "key=$MAGPIE_UPSTREAM_KEY" \
      "models=${MAGPIE_MODELS:-hy4.1-flash}" || echo "[entrypoint] Magpie provider init FAILED"
  fi
  if [ ! -f "$MAGPIE_DIR/data/caller-keys.json" ]; then
    "$MAGPIE_BIN" gateway-key add hub > "$MAGPIE_DIR/gateway-key.txt" 2>&1 \
      && chmod 600 "$MAGPIE_DIR/gateway-key.txt" \
      && echo "[entrypoint] Magpie gateway key created (saved in $MAGPIE_DIR/gateway-key.txt)"
  fi
  unset MAGPIE_UPSTREAM_KEY
else
  echo "[entrypoint] Magpie disabled (MAGPIE_UPSTREAM_KEY and MAGPIE_WEB_KEY empty)"
fi

# Best-effort hosts pinning; non-root on Altare cannot write /etc/hosts.
for h in music.163.com interface.music.163.com interface3.music.163.com; do
  ip=$(nslookup "$h" 2>/dev/null | awk '/^Address: /{a=$2} END{print a}')
  if [ -n "$ip" ] && ! grep -q "$h" /etc/hosts 2>/dev/null; then
    echo "$ip $h" >> /etc/hosts 2>/dev/null || echo "[entrypoint] /etc/hosts not writable, skipping pin for $h"
  fi
done

# ---- nginx 配置（/tmp 下，非 root 可跑）----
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

# ---- supervisord 配置 ----
SUP_DIR=/tmp/supervisor
mkdir -p "$SUP_DIR/logs"
cat > "$SUP_DIR/supervisord.conf" <<EOF
[unix_http_server]
file=$SUP_DIR/supervisor.sock

[supervisord]
logfile=$SUP_DIR/logs/supervisord.log
pidfile=$SUP_DIR/supervisord.pid
nodaemon=true
childlogdir=$SUP_DIR/logs

[rpcinterface:supervisor]
supervisor.rpcinterface_factory = supervisor.rpcinterface:make_main_rpcinterface

[supervisorctl]
serverurl=unix://$SUP_DIR/supervisor.sock

[program:nginx]
command=nginx -c $NGINX_DIR/nginx.conf -p $NGINX_DIR -g "daemon off;"
autostart=true
autorestart=true
startsecs=2
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0

[program:ncm-api]
command=node /opt/ncm-api/app.js
environment=NODE_USE_ENV_PROXY="1",PORT="3000"
autostart=true
autorestart=true
startsecs=3
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0

[program:unblock]
command=node /docker-unblock-api.js
environment=NODE_USE_ENV_PROXY="1"
autostart=true
autorestart=true
startsecs=3
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile_maxbytes=0

[program:auto-detect]
command=node /docker-auto-detect.js
environment=NODE_USE_ENV_PROXY="1"
autostart=true
autorestart=true
startsecs=3
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile_maxbytes=0
EOF

if [ -n "${TINYAUTH_AUTH_USERS:-}" ]; then
  cat >> "$SUP_DIR/supervisord.conf" <<EOF

[program:tinyauth]
command=/usr/local/bin/tinyauth
autostart=true
autorestart=true
startsecs=2
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0
EOF
fi

if [ "$MAGPIE_ENABLED" = "1" ]; then
  export MAGPIE_WEB_KEY="${MAGPIE_WEB_KEY:-}"
  cat >> "$SUP_DIR/supervisord.conf" <<EOF

[program:magpie]
command=$MAGPIE_BIN serve --web=127.0.0.1:3430
environment=MAGPIE_ADDR="0.0.0.0:3425",GOMEMLIMIT="512MiB",MAGPIE_WEB_KEY="%(ENV_MAGPIE_WEB_KEY)s",MAGPIE_WEB_URL="https://hub.831260.xyz/"
autostart=true
autorestart=true
startsecs=3
stopwaitsecs=10
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0
EOF
fi

# ---- Tailscale + SSH（内网控制入口，状态存 /data）----
echo "[entrypoint] tailscale diag: $(id) home=$HOME"
mkdir -p /data/tailscale /data/ssh /data/home/.ssh
chmod 700 /data/home/.ssh 2>/dev/null || true
if [ -n "${SSH_AUTHORIZED_KEY:-}" ]; then
  grep -qxF "$SSH_AUTHORIZED_KEY" /data/home/.ssh/authorized_keys 2>/dev/null || echo "$SSH_AUTHORIZED_KEY" >> /data/home/.ssh/authorized_keys
  chmod 600 /data/home/.ssh/authorized_keys 2>/dev/null || true
fi
[ -f /data/ssh/dropbear_ed25519_host_key ] || dropbearkey -t ed25519 -f /data/ssh/dropbear_ed25519_host_key >/dev/null 2>&1 || true
cat >> "$SUP_DIR/supervisord.conf" <<EOF

[program:tailscaled]
command=tailscaled --tun=userspace-networking --state=/data/tailscale/tailscaled.state --socket=/tmp/tailscaled.sock --socks5-server=127.0.0.1:1055
autostart=true
autorestart=true
startsecs=3
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0

[program:tailscale-up]
command=sh -c "sleep 3; echo TSUP-DIAG $(id); ls -l /tmp/tailscaled.sock; ps aux | grep -E 'tailscale|supervisord' | grep -v grep; exec tailscale --socket=/tmp/tailscaled.sock up --hostname=altare --operator=altare --ssh --accept-dns=false"
autostart=true
autorestart=false
startsecs=0
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0

[program:dropbear]
command=dropbear -F -E -p 127.0.0.1:2222 -r /data/ssh/dropbear_ed25519_host_key -s -g
autostart=true
autorestart=true
startsecs=2
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0
EOF

echo "[entrypoint] Starting supervisord (nginx + services)..."
exec supervisord -c "$SUP_DIR/supervisord.conf"
