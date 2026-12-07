#!/usr/bin/env bash
set -euo pipefail

export NVM_DIR="$HOME/.nvm"
# shellcheck source=/dev/null
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

SHARED_DIR="$HOME/rges-shared"
DEPLOY_ROOT="$HOME/deployments"
REPO_DIR="$DEPLOY_ROOT/repo"
UPSTREAM_CONF="/etc/nginx/conf.d/rges-upstream.conf"
ACTIVE_SLOT_FILE="$SHARED_DIR/active_slot"
LOCK_FILE="$SHARED_DIR/deploy.lock"
DOMAIN="api.rgeducationsolutions.in"
DEPLOY_BRANCH="${DEPLOY_BRANCH:-dev}"
DEPLOY_SHA="${DEPLOY_SHA:-}"

mkdir -p "$SHARED_DIR" "$DEPLOY_ROOT"

# Serialize concurrent deployments
exec 9>"$LOCK_FILE"
flock -w 300 9

echo "=== Detecting active Blue/Green slot ==="
ACTIVE_PORT="5001"
ACTIVE_SLOT="blue"
if [ -f "$UPSTREAM_CONF" ] && grep -q "127\.0\.0\.1:5002" "$UPSTREAM_CONF"; then
  ACTIVE_SLOT="green"
  ACTIVE_PORT="5002"
elif [ -f "$UPSTREAM_CONF" ] && grep -q "127\.0\.0\.1:5001" "$UPSTREAM_CONF"; then
  ACTIVE_SLOT="blue"
  ACTIVE_PORT="5001"
elif [ -f "$ACTIVE_SLOT_FILE" ] && [ "$(cat "$ACTIVE_SLOT_FILE")" = "green" ]; then
  ACTIVE_SLOT="green"
  ACTIVE_PORT="5002"
fi

if [ "$ACTIVE_SLOT" = "blue" ]; then
  TARGET_SLOT="green"
  TARGET_PORT="5002"
else
  TARGET_SLOT="blue"
  TARGET_PORT="5001"
fi

TARGET_DIR="$DEPLOY_ROOT/$TARGET_SLOT"
ACTIVE_DIR="$DEPLOY_ROOT/$ACTIVE_SLOT"
TARGET_PM2="rges-$TARGET_SLOT"
ACTIVE_PM2="rges-$ACTIVE_SLOT"

echo "Active slot: $ACTIVE_SLOT (port $ACTIVE_PORT)"
echo "Target slot: $TARGET_SLOT (port $TARGET_PORT)"

echo "=== Updating repository mirror ($DEPLOY_BRANCH) ==="
if [ ! -d "$REPO_DIR/.git" ]; then
  git clone --branch "$DEPLOY_BRANCH" https://github.com/rehanghani26/rgeducationsolutions-server.git "$REPO_DIR"
fi

git -C "$REPO_DIR" fetch origin "$DEPLOY_BRANCH"
if [ -n "$DEPLOY_SHA" ] && git -C "$REPO_DIR" cat-file -e "${DEPLOY_SHA}^{commit}" 2>/dev/null; then
  git -C "$REPO_DIR" checkout -f "$DEPLOY_SHA"
else
  git -C "$REPO_DIR" checkout -f "$DEPLOY_BRANCH"
  git -C "$REPO_DIR" reset --hard "origin/$DEPLOY_BRANCH"
fi
echo "Deploying commit: $(git -C "$REPO_DIR" rev-parse --short HEAD) - $(git -C "$REPO_DIR" log -1 --pretty=%s)"

echo "=== Syncing code to $TARGET_DIR ==="
mkdir -p "$TARGET_DIR"
rsync -a --delete \
  --exclude='.git' \
  --exclude='.env' \
  --exclude='uploads' \
  --exclude='node_modules' \
  "$REPO_DIR/" "$TARGET_DIR/"

ln -sfn "$SHARED_DIR/.env" "$TARGET_DIR/.env"
ln -sfn "$SHARED_DIR/uploads" "$TARGET_DIR/uploads"

if [ ! -d "$TARGET_DIR/node_modules" ] && [ -d "$ACTIVE_DIR/node_modules" ]; then
  echo "Seeding node_modules from active slot..."
  cp -a "$ACTIVE_DIR/node_modules" "$TARGET_DIR/node_modules"
fi

cd "$TARGET_DIR"
echo "=== Installing dependencies and checking syntax ==="
npm install --no-audit --no-fund
node --check server.js

echo "=== Starting $TARGET_PM2 on port $TARGET_PORT ==="
pm2 delete "$TARGET_PM2" >/dev/null 2>&1 || true
PORT="$TARGET_PORT" pm2 start "$TARGET_DIR/server.js" \
  --name "$TARGET_PM2" \
  --cwd "$TARGET_DIR" \
  --update-env \
  --max-memory-restart 350M

check_health_json() {
  python3 -c '
import json, sys
d = json.load(sys.stdin)
ok = d.get("status") == "healthy" and d.get("dbDetail", {}).get("isConnected") is True
sys.exit(0 if ok else 1)
'
}

echo "=== Waiting for $TARGET_PM2 health check on 127.0.0.1:$TARGET_PORT ==="
TARGET_HEALTHY=0
for i in $(seq 1 35); do
  BODY=$(curl -sS -m 3 "http://127.0.0.1:${TARGET_PORT}/api/health" 2>/dev/null || true)
  if [ -n "$BODY" ] && echo "$BODY" | check_health_json 2>/dev/null; then
    echo "Target slot $TARGET_SLOT healthy on attempt $i: $BODY"
    TARGET_HEALTHY=1
    break
  fi
  sleep 1
done

if [ "$TARGET_HEALTHY" -ne 1 ]; then
  echo "ERROR: Target slot $TARGET_SLOT failed health check! Rolling back (live slot $ACTIVE_SLOT untouched)."
  pm2 logs "$TARGET_PM2" --lines 40 --nostream || true
  pm2 delete "$TARGET_PM2" >/dev/null 2>&1 || true
  exit 1
fi

echo "=== Switching Nginx upstream to 127.0.0.1:$TARGET_PORT ==="
PREV_UPSTREAM=$(sudo cat "$UPSTREAM_CONF" 2>/dev/null || printf "upstream rges_backend {\n    server 127.0.0.1:%s fail_timeout=0;\n    keepalive 32;\n}\n" "$ACTIVE_PORT")

rollback_nginx() {
  echo "ROLLBACK: Restoring Nginx upstream to 127.0.0.1:$ACTIVE_PORT"
  printf '%s\n' "$PREV_UPSTREAM" | sudo tee "$UPSTREAM_CONF" >/dev/null
  sudo nginx -t && sudo systemctl reload nginx || true
  pm2 delete "$TARGET_PM2" >/dev/null 2>&1 || true
}

cat <<EOF | sudo tee "$UPSTREAM_CONF" >/dev/null
upstream rges_backend {
    server 127.0.0.1:${TARGET_PORT} fail_timeout=0;
    keepalive 32;
}
EOF

if ! sudo nginx -t || ! sudo systemctl reload nginx; then
  rollback_nginx
  exit 1
fi

sleep 1

echo "=== Verifying health through Nginx gateway ==="
GW_OK=0
for i in $(seq 1 10); do
  GW_BODY=$(curl -k -sS -m 5 --resolve "${DOMAIN}:443:127.0.0.1" "https://${DOMAIN}/health" 2>/dev/null || true)
  if [ -n "$GW_BODY" ] && echo "$GW_BODY" | check_health_json 2>/dev/null; then
    echo "Gateway HTTPS health check passed: $GW_BODY"
    GW_OK=1
    break
  fi
  sleep 1
done

if [ "$GW_OK" -ne 1 ]; then
  echo "ERROR: Gateway health check failed after switch!"
  rollback_nginx
  exit 1
fi

echo "=== Finalizing cutover ==="
echo "$TARGET_SLOT" > "$ACTIVE_SLOT_FILE"
sleep 2
pm2 delete "$ACTIVE_PM2" >/dev/null 2>&1 || true
pm2 delete rges-server >/dev/null 2>&1 || true
pm2 save
pm2 list
echo "Blue-Green deployment complete: $TARGET_SLOT (port $TARGET_PORT) is now LIVE."
