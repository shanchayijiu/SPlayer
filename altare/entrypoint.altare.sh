#!/bin/sh

set -e

echo "[entrypoint] SPlayer Altare starting..."

# Respect PORT environment variable for Altare
LISTEN_PORT="${PORT:-25884}"
echo "[entrypoint] Listening on port ${LISTEN_PORT}"

# Update nginx port dynamically
sed -i "s/listen\s\+[0-9]\+;/listen       ${LISTEN_PORT};/" /etc/nginx/conf.d/default.conf
sed -i "s/listen\s\+\[::\]:[0-9]\+;/listen  [::]:${LISTEN_PORT};/" /etc/nginx/conf.d/default.conf

# Backend Node services with supervision and restart
start_supervised() {
  local name="$1"
  local script="$2"
  while true; do
    echo "[entrypoint] Starting ${name}"
    NODE_USE_ENV_PROXY=1 node "${script}" 2>&1 || true
    echo "[entrypoint] ${name} exited, restarting in 3s..."
    sleep 3
  done
}

# Start backend services in background
start_supervised "NeteaseCloudMusicAPI" "/opt/ncm-api/app.js" &
start_supervised "UnblockAPI" "/docker-unblock-api.js" &
start_supervised "AutoDetect" "/docker-auto-detect.js" &

# Pin music.163.com to resolved address for nginx upstream
# (Altare has normal DNS, but keep for consistency with local setup)
for h in music.163.com interface.music.163.com interface3.music.163.com; do
  ip=$(nslookup "$h" 2>/dev/null | awk '/^Address: /{a=$2} END{print a}')
  if [ -n "$ip" ] && ! grep -q "$h" /etc/hosts; then
    echo "$ip $h" >> /etc/hosts
  fi
done

# Start nginx in foreground
echo "[entrypoint] Starting nginx on port ${LISTEN_PORT}"
exec nginx -g 'daemon off;'
