#!/bin/sh

set -e

# 默认启用随机中国大陆 IP，避免海外服务器/反代访问网易云官方接口被地域拦截
export ENABLE_RANDOM_CN_IP="${ENABLE_RANDOM_CN_IP:-true}"
ENABLE_UNM_PROXY="${ENABLE_UNM_PROXY:-false}"
# 使用 '-' 而非 ':-'，允许用户显式传 NETEASE_SERVER_IP="" 回退系统默认 DNS
NETEASE_SERVER_IP="${NETEASE_SERVER_IP-220.197.30.65}"

# UNM 自动重启包装：仅在显式开启 ENABLE_UNM_PROXY=true 时启用
start_unm() {
  unm_count=0
  unm_max=5
  while [ "$unm_count" -lt "$unm_max" ]; do
    echo "[entrypoint] UNM 启动 (尝试 $((unm_count + 1))/$unm_max)"
    set -f
    # shellcheck disable=SC2086
    NODE_TLS_REJECT_UNAUTHORIZED=0 node /opt/unm-server/src/app.js \
      -p 80:443 -s -f "${NETEASE_SERVER_IP:-220.197.30.65}" \
      -o ${UNBLOCK_SOURCES:-kugou kuwo bodian migu splayer} 2>&1 || true
    set +f
    unm_count=$((unm_count + 1))
    echo "[entrypoint] UNM 退出 (${unm_count}/${unm_max})"
    if [ "$unm_count" -lt "$unm_max" ]; then
      sleep 2
    fi
  done
  echo "[entrypoint] UNM 已达最大重启次数，不再重启"
}

# 后台 Node 服务守护包装：异常退出后自动退避拉起，防止 502 常驻
start_supervised() {
  svc_name="$1"
  svc_script="$2"
  while true; do
    echo "[entrypoint] 启动 ${svc_name}"
    node "${svc_script}" 2>&1 || true
    echo "[entrypoint] ${svc_name} 异常退出，3 秒后重启..."
    sleep 3
  done
}

# 替换或写入 /etc/hosts 条目，确保容器重启或切换配置后不残留旧 IP
set_host_entry() {
  target_ip="$1"
  target_host="$2"
  tmp_hosts="/tmp/hosts.$$"
  awk -v h="$target_host" '{
    found = 0
    for (i = 2; i <= NF; i++) {
      if ($i == h) { found = 1; break }
    }
    if (!found) print $0
  }' /etc/hosts > "$tmp_hosts"
  printf '%s %s\n' "$target_ip" "$target_host" >> "$tmp_hosts"
  cat "$tmp_hosts" > /etc/hosts
  rm -f "$tmp_hosts"
}

# 快速探测目标 IP:443 是否可达，避免失效静态 IP 阻塞容器启动
probe_tcp_port() {
  node -e '
    const net = require("net");
    const [host, port, ms] = process.argv.slice(1);
    const deadline = Date.now() + Number(ms);
    const tryOnce = () => {
      const sock = net.connect({ host, port: Number(port) });
      sock.setTimeout(Math.min(3000, Math.max(500, deadline - Date.now())));
      sock.once("connect", () => { sock.destroy(); process.exit(0); });
      sock.once("timeout", () => { sock.destroy(); retry(); });
      sock.once("error", () => { sock.destroy(); retry(); });
    };
    const retry = () => {
      if (Date.now() >= deadline) process.exit(1);
      setTimeout(tryOnce, 250);
    };
    tryOnce();
  ' "$1" "$2" "$3"
}

# 限时执行一次 generateConfig，防止无超时的上游 axios 挂死启动流程
run_generate_config_once() {
  node -e '
    const timer = setTimeout(() => {
      console.error("[entrypoint] generateConfig 超时 (15s)");
      process.exit(1);
    }, 15000);
    timer.unref();
    require("/opt/ncm-api/generateConfig")()
      .then(() => process.exit(0))
      .catch((e) => {
        console.error("[entrypoint] generateConfig 异常:", e && e.message ? e.message : e);
        process.exit(1);
      });
  '
}

# 若启动瞬间未能拿到 xeapi_public_key，后台定期自愈，避免 /song/url/v1 永久 404
ensure_xeapi_key_background() {
  bg_attempt=0
  while [ ! -s /tmp/xeapi_public_key ] && [ "$bg_attempt" -lt 12 ]; do
    bg_attempt=$((bg_attempt + 1))
    sleep 10
    if [ -s /tmp/xeapi_public_key ]; then
      break
    fi
    echo "[entrypoint] 后台重试生成 xeapi_public_key (第 ${bg_attempt}/12 次)"
    run_generate_config_once || true
  done
  if [ -s /tmp/xeapi_public_key ]; then
    echo "[entrypoint] xeapi_public_key 后台自愈成功"
  fi
}

if [ "${ENABLE_UNM_PROXY}" = "true" ]; then
  # 仅在显式启用 UNM 代理时信任其本地 CA，并等待 443 端口就绪
  if [ -f /opt/unm-server/ca.crt ]; then
    export NODE_EXTRA_CA_CERTS=/opt/unm-server/ca.crt
  fi
  set_host_entry "127.0.0.1" "music.163.com"
  set_host_entry "127.0.0.1" "interface.music.163.com"
  set_host_entry "127.0.0.1" "interface3.music.163.com"
  set_host_entry "127.0.0.1" "interface.music.163.com.163jiasu.com"
  set_host_entry "127.0.0.1" "interface3.music.163.com.163jiasu.com"
  start_unm &
  if ! probe_tcp_port "127.0.0.1" 443 15000; then
    echo "[entrypoint] 警告：UNM 443 端口在 15s 内未就绪，继续启动服务"
  fi
elif [ -n "${NETEASE_SERVER_IP}" ]; then
  # 默认直连大陆网易云节点（先快速探活，失效则自动回退系统 DNS，避免启动黑洞）
  if probe_tcp_port "${NETEASE_SERVER_IP}" 443 5000; then
    set_host_entry "${NETEASE_SERVER_IP}" "music.163.com"
    set_host_entry "${NETEASE_SERVER_IP}" "interface.music.163.com"
    set_host_entry "${NETEASE_SERVER_IP}" "interface3.music.163.com"
  else
    echo "[entrypoint] 警告：NETEASE_SERVER_IP=${NETEASE_SERVER_IP}:443 不可达，回退系统 DNS"
  fi
fi

# 先启动 Nginx 与后台辅助服务，确保静态资源与 /api/unblock 立即可用
start_supervised "UnblockAPI" "/docker-unblock-api.js" &
start_supervised "AutoDetect" "/docker-auto-detect.js" &
nginx

# 限时预热 xeapi_public_key（最多 2 次，每次上限 15s），失败后交由后台自愈
for attempt in 1 2; do
  if [ -s /tmp/xeapi_public_key ]; then
    break
  fi
  echo "[entrypoint] 预热网易云 API 配置 (第 ${attempt}/2 次)"
  run_generate_config_once || true
  if [ -s /tmp/xeapi_public_key ]; then
    echo "[entrypoint] xeapi_public_key 已就绪"
    break
  fi
  sleep 2
done

if [ ! -s /tmp/xeapi_public_key ]; then
  echo "[entrypoint] 警告：启动预热未获取到 xeapi_public_key，已开启后台自愈重试"
  ensure_xeapi_key_background &
fi

# start the main process
exec "$@"

