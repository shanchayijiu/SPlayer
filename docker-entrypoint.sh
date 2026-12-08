#!/bin/sh

set -e

# 信任容器内 UNM 本地代理 CA，确保 ncm-api 访问被 /etc/hosts 指向的网易云域名时无需关闭全局 TLS 校验
if [ -f /opt/unm-server/ca.crt ]; then
  export NODE_EXTRA_CA_CERTS=/opt/unm-server/ca.crt
fi

# UNM 自动重启包装：仅对 UNM 进程关闭上游证书校验，崩溃后最多重启 5 次
start_unm() {
  local count=0
  local max=5
  while [ $count -lt $max ]; do
    echo "[entrypoint] UNM 启动 (尝试 $((count+1))/$max)"
    NODE_TLS_REJECT_UNAUTHORIZED=0 node /opt/unm-server/src/app.js \
      -p 80:443 -s -f ${NETEASE_SERVER_IP:-220.197.30.65} \
      -o ${UNBLOCK_SOURCES:-kugou kuwo bodian migu splayer} 2>&1 || true
    count=$((count+1))
    echo "[entrypoint] UNM 退出 (${count}/${max})"
    if [ $count -lt $max ]; then
      sleep 2
    fi
  done
  echo "[entrypoint] UNM 已达最大重启次数，不再重启"
}

# 后台 Node 服务守护包装：异常退出后自动退避拉起，防止 502 常驻
start_supervised() {
  local name="$1"
  local script="$2"
  while true; do
    echo "[entrypoint] 启动 ${name}"
    node "${script}" 2>&1 || true
    echo "[entrypoint] ${name} 异常退出，3 秒后重启..."
    sleep 3
  done
}

start_unm &
start_supervised "UnblockAPI" "/docker-unblock-api.js" &
start_supervised "AutoDetect" "/docker-auto-detect.js" &

# point the neteasemusic address to the unblock service
if ! grep -q "music.163.com" /etc/hosts; then
    echo "127.0.0.1 music.163.com" >> /etc/hosts
fi
if ! grep -q "interface.music.163.com" /etc/hosts; then
    echo "127.0.0.1 interface.music.163.com" >> /etc/hosts
fi
if ! grep -q "interface3.music.163.com" /etc/hosts; then
    echo "127.0.0.1 interface3.music.163.com" >> /etc/hosts
fi
if ! grep -q "interface.music.163.com.163jiasu.com" /etc/hosts; then
    echo "127.0.0.1 interface.music.163.com.163jiasu.com" >> /etc/hosts
fi
if ! grep -q "interface3.music.163.com.163jiasu.com" /etc/hosts; then
    echo "127.0.0.1 interface3.music.163.com.163jiasu.com" >> /etc/hosts
fi

# start the nginx daemon
nginx

# start the main process
exec "$@"
