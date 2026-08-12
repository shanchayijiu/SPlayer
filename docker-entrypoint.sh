#!/bin/sh

set -e

# UNM 自动重启包装：崩溃后自动重启，最多 5 次
start_unm() {
  local count=0
  local max=5
  while [ $count -lt $max ]; do
    echo "[entrypoint] UNM 启动 (尝试 $((count+1))/$max)"
    node /usr/local/lib/node_modules/@unblockneteasemusic/server/src/app.js \
      -p 80:443 -s -f ${NETEASE_SERVER_IP:-220.197.30.65} \
      -o ${UNBLOCK_SOURCES:-kugou kuwo bodian migu splayer} 2>&1
    exit_code=$?
    count=$((count+1))
    echo "[entrypoint] UNM 退出 (code=$exit_code)，${count}/${max}"
    if [ $count -lt $max ]; then
      sleep 2
    fi
  done
  echo "[entrypoint] UNM 已达最大重启次数，不再重启"
}

start_unm &

# start unblock proxy and REST API services in the background
node /docker-unblock-api.js 2>&1 &
node /docker-auto-detect.js 2>&1 &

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
