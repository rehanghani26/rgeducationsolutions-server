#!/usr/bin/env bash
set -euo pipefail

export NVM_DIR="$HOME/.nvm"
if [ -s "$NVM_DIR/nvm.sh" ]; then
  set +u
  # shellcheck source=/dev/null
  . "$NVM_DIR/nvm.sh"
  set -u
fi

SHARED_DIR="$HOME/rges-shared"
DEPLOY_ROOT="$HOME/deployments"
REPO_DIR="$DEPLOY_ROOT/repo"
UPSTREAM_CONF="/etc/nginx/conf.d/rges-upstream.conf"
ACTIVE_SLOT_FILE="$SHARED_DIR/active_slot"
ACTIVE_SHA_FILE="$SHARED_DIR/active_sha"
LOCK_FILE="$SHARED_DIR/deploy.lock"
DOMAIN="api.rgeducationsolutions.in"
DEPLOY_BRANCH="${DEPLOY_BRANCH:-dev}"
DEPLOY_SHA="${DEPLOY_SHA:-}"
ALLOW_ROLLBACK="${ALLOW_ROLLBACK:-false}"
GITHUB_EVENT_NAME="${GITHUB_EVENT_NAME:-}"
GITHUB_RUN_ATTEMPT="${GITHUB_RUN_ATTEMPT:-1}"

mkdir -p "$SHARED_DIR" "$SHARED_DIR/uploads" "$DEPLOY_ROOT"

# Serialize concurrent deployments
exec 9>"$LOCK_FILE"
flock -w 300 9

echo "=== Detecting active Blue/Green slot ==="
ACTIVE_PORT="5001"
ACTIVE_SLOT="blue"
if [ -f "$UPSTREAM_CONF" ] && grep -Eq '^[[:space:]]*server[[:space:]]+127\.0\.0\.1:5002\b' "$UPSTREAM_CONF"; then
  ACTIVE_SLOT="green"
  ACTIVE_PORT="5002"
elif [ -f "$UPSTREAM_CONF" ] && grep -Eq '^[[:space:]]*server[[:space:]]+127\.0\.0\.1:5001\b' "$UPSTREAM_CONF"; then
  ACTIVE_SLOT="blue"
  ACTIVE_PORT="5001"
elif [ -f "$ACTIVE_SLOT_FILE" ] && [ "$(tr -d ' \t\r\n' < "$ACTIVE_SLOT_FILE")" = "green" ]; then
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

git -C "$REPO_DIR" fetch --prune origin "+refs/heads/${DEPLOY_BRANCH}:refs/remotes/origin/${DEPLOY_BRANCH}"
BRANCH_HEAD=$(git -C "$REPO_DIR" rev-parse "origin/${DEPLOY_BRANCH}")

CURRENT_LIVE_SHA=""
LIVE_HEALTH=$(curl -sS -m 2 "http://127.0.0.1:${ACTIVE_PORT}/api/health" 2>/dev/null || true)
if [ -n "$LIVE_HEALTH" ]; then
  CURRENT_LIVE_SHA=$(printf '%s' "$LIVE_HEALTH" | python3 -c 'import json,sys; d=json.load(sys.stdin); print((d.get("deploy") or {}).get("commit") or "")' 2>/dev/null || true)
fi
if [ -z "$CURRENT_LIVE_SHA" ] && [ -f "$ACTIVE_SHA_FILE" ]; then
  CURRENT_LIVE_SHA=$(tr -d ' \t\r\n' < "$ACTIVE_SHA_FILE" || true)
fi

TARGET_COMMIT="$BRANCH_HEAD"
if [ -n "$DEPLOY_SHA" ]; then
  if ! git -C "$REPO_DIR" cat-file -e "${DEPLOY_SHA}^{commit}" 2>/dev/null; then
    git -C "$REPO_DIR" fetch --prune origin "$DEPLOY_SHA" 2>/dev/null || true
  fi
  if ! git -C "$REPO_DIR" cat-file -e "${DEPLOY_SHA}^{commit}" 2>/dev/null; then
    echo "ERROR: Requested DEPLOY_SHA ($DEPLOY_SHA) does not exist in repository."
    exit 1
  fi
  TARGET_COMMIT=$(git -C "$REPO_DIR" rev-parse "${DEPLOY_SHA}^{commit}")
fi

if [ "$ALLOW_ROLLBACK" != "true" ]; then
  if [ -n "$CURRENT_LIVE_SHA" ] && git -C "$REPO_DIR" cat-file -e "${CURRENT_LIVE_SHA}^{commit}" 2>/dev/null; then
    if [ "$TARGET_COMMIT" != "$CURRENT_LIVE_SHA" ] && git -C "$REPO_DIR" merge-base --is-ancestor "$TARGET_COMMIT" "$CURRENT_LIVE_SHA"; then
      echo "ERROR: Refusing to downgrade live commit $CURRENT_LIVE_SHA to older commit $TARGET_COMMIT."
      echo "Tip: Trigger workflow_dispatch with allow_rollback=true to roll back intentionally."
      exit 1
    fi
  fi
  if [ "${GITHUB_RUN_ATTEMPT:-1}" -gt 1 ] && [ "$TARGET_COMMIT" != "$BRANCH_HEAD" ]; then
    echo "ERROR: Refusing to re-run stale workflow attempt for commit $TARGET_COMMIT while origin/$DEPLOY_BRANCH is at $BRANCH_HEAD."
    echo "Tip: Re-run the latest workflow run or trigger workflow_dispatch on $DEPLOY_BRANCH."
    exit 1
  fi
fi

git -C "$REPO_DIR" checkout -f "$TARGET_COMMIT"
git -C "$REPO_DIR" clean -fdx
DEPLOYED_FULL_SHA=$(git -C "$REPO_DIR" rev-parse HEAD)
DEPLOYED_SHORT_SHA=$(git -C "$REPO_DIR" rev-parse --short HEAD)
echo "Deploying commit: $DEPLOYED_SHORT_SHA ($DEPLOYED_FULL_SHA) - $(git -C "$REPO_DIR" log -1 --pretty=%s)"

if [ ! -f "$SHARED_DIR/.env" ]; then
  echo "ERROR: Missing shared environment file $SHARED_DIR/.env"
  exit 1
fi

echo "=== Syncing code to $TARGET_DIR ==="
mkdir -p "$TARGET_DIR"
rsync -a --delete \
  --exclude='.git' \
  --exclude='.env' \
  --exclude='uploads' \
  --exclude='node_modules' \
  --exclude='.deploy-meta.json' \
  --exclude='.deps-hash' \
  "$REPO_DIR/" "$TARGET_DIR/"

ln -sfn "$SHARED_DIR/.env" "$TARGET_DIR/.env"

if [ -e "$TARGET_DIR/uploads" ] && [ ! -L "$TARGET_DIR/uploads" ]; then
  if [ -d "$TARGET_DIR/uploads" ]; then
    cp -an "$TARGET_DIR/uploads/." "$SHARED_DIR/uploads/" 2>/dev/null || true
  fi
  rm -rf "$TARGET_DIR/uploads"
fi
ln -sfn "$SHARED_DIR/uploads" "$TARGET_DIR/uploads"

if [ -f "$REPO_DIR/uploads/fallback_db.json" ] && [ ! -f "$SHARED_DIR/uploads/fallback_db.json" ]; then
  cp "$REPO_DIR/uploads/fallback_db.json" "$SHARED_DIR/uploads/fallback_db.json"
fi

python3 -c '
import datetime, json, sys
out_path, commit, short_commit, branch, slot, port = sys.argv[1:7]
with open(out_path, "w", encoding="utf-8") as f:
    json.dump({
        "commit": commit,
        "shortCommit": short_commit,
        "branch": branch,
        "slot": slot,
        "port": int(port),
        "deployedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }, f, indent=2)
' "$TARGET_DIR/.deploy-meta.json" "$DEPLOYED_FULL_SHA" "$DEPLOYED_SHORT_SHA" "$DEPLOY_BRANCH" "$TARGET_SLOT" "$TARGET_PORT"

if [ ! -d "$TARGET_DIR/node_modules" ] && [ -d "$ACTIVE_DIR/node_modules" ]; then
  echo "Seeding node_modules from active slot..."
  cp -a "$ACTIVE_DIR/node_modules" "$TARGET_DIR/node_modules"
fi

cd "$TARGET_DIR"
echo "=== Installing dependencies and validating modules ==="
LOCK_HASH=$(python3 -c '
import hashlib, pathlib
h = hashlib.sha256()
for name in ("package.json", "package-lock.json"):
    p = pathlib.Path(name)
    if p.exists():
        h.update(p.read_bytes())
print(h.hexdigest())
')
PREV_HASH=$(cat "$TARGET_DIR/.deps-hash" 2>/dev/null || true)
if [ ! -d "$TARGET_DIR/node_modules" ] || [ "$LOCK_HASH" != "$PREV_HASH" ]; then
  if [ -f package-lock.json ]; then
    npm ci --no-audit --no-fund || npm install --no-audit --no-fund
  else
    npm install --no-audit --no-fund
  fi
  printf '%s\n' "$LOCK_HASH" > "$TARGET_DIR/.deps-hash"
else
  echo "Dependencies unchanged (hash $LOCK_HASH); skipping npm install."
fi

find . -maxdepth 4 -name '*.js' \
  -not -path './node_modules/*' \
  -not -path './uploads/*' \
  -print0 | xargs -0 -P 4 -n 1 node --check

echo "=== Preparing $TARGET_PM2 on port $TARGET_PORT ==="
pm2 delete "$TARGET_PM2" >/dev/null 2>&1 || true

PORT_FREE=0
for _ in $(seq 1 10); do
  if python3 -c "import socket,sys; s=socket.socket(); s.settimeout(1); rc=s.connect_ex(('127.0.0.1', int(sys.argv[1]))); s.close(); sys.exit(0 if rc != 0 else 1)" "$TARGET_PORT"; then
    PORT_FREE=1
    break
  fi
  sleep 0.5
done
if [ "$PORT_FREE" -ne 1 ]; then
  echo "ERROR: Port $TARGET_PORT is still occupied before starting $TARGET_PM2!"
  exit 1
fi

echo "=== Starting $TARGET_PM2 on port $TARGET_PORT ==="
PORT="$TARGET_PORT" DEPLOY_SLOT="$TARGET_SLOT" DEPLOY_SHA="$DEPLOYED_FULL_SHA" \
  pm2 start "$TARGET_DIR/server.js" \
    --name "$TARGET_PM2" \
    --cwd "$TARGET_DIR" \
    --update-env

check_health_json() {
  python3 -c '
import json, sys
expected_commit, expected_slot, expected_port = sys.argv[1:4]
d = json.load(sys.stdin)
deploy = d.get("deploy") or {}
ok = (
    d.get("status") == "healthy"
    and d.get("dbDetail", {}).get("isConnected") is True
    and deploy.get("commit") == expected_commit
    and deploy.get("slot") == expected_slot
    and (not expected_port or str(deploy.get("port")) == str(expected_port))
)
sys.exit(0 if ok else 1)
' "$DEPLOYED_FULL_SHA" "$TARGET_SLOT" "$1"
}

echo "=== Waiting for $TARGET_PM2 health check on 127.0.0.1:$TARGET_PORT ==="
TARGET_HEALTHY=0
for i in $(seq 1 45); do
  BODY=$(curl -sS -m 3 "http://127.0.0.1:${TARGET_PORT}/api/health" 2>/dev/null || true)
  if [ -n "$BODY" ] && echo "$BODY" | check_health_json "$TARGET_PORT" 2>/dev/null; then
    echo "Target slot $TARGET_SLOT healthy on attempt $i: $BODY"
    TARGET_HEALTHY=1
    break
  fi
  RESTARTS=$(pm2 jlist 2>/dev/null | python3 -c '
import json, sys
try:
    procs = json.load(sys.stdin)
    m = [p for p in procs if p.get("name") == sys.argv[1]]
    print(m[0].get("pm2_env", {}).get("restart_time", 0) if m else 0)
except Exception:
    print(0)
' "$TARGET_PM2" 2>/dev/null || echo 0)
  if [ "${RESTARTS:-0}" -ge 3 ]; then
    echo "ERROR: $TARGET_PM2 restarted $RESTARTS times during boot."
    break
  fi
  sleep 1
done

if [ "$TARGET_HEALTHY" -ne 1 ]; then
  echo "ERROR: Target slot $TARGET_SLOT failed health/version check! Rolling back (live slot $ACTIVE_SLOT untouched)."
  pm2 logs "$TARGET_PM2" --lines 40 --nostream || true
  pm2 delete "$TARGET_PM2" >/dev/null 2>&1 || true
  exit 1
fi

echo "=== Verifying route registration on $TARGET_PM2 ==="
ROLES_CODE=$(curl -sS -o /dev/null -w "%{http_code}" -m 5 "http://127.0.0.1:${TARGET_PORT}/api/v1/notices/roles" || true)
LIB_CODE=$(curl -sS -o /dev/null -w "%{http_code}" -m 5 "http://127.0.0.1:${TARGET_PORT}/api/v1/erp/library/workspace" || true)
if [ "$ROLES_CODE" != "401" ] || [ "$LIB_CODE" != "401" ]; then
  echo "ERROR: Route verification failed on $TARGET_PM2 (notices/roles=$ROLES_CODE, library/workspace=$LIB_CODE; expected 401)"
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

printf "upstream rges_backend {\n    server 127.0.0.1:%s fail_timeout=0;\n    keepalive 32;\n}\n" "$TARGET_PORT" | sudo tee "$UPSTREAM_CONF" >/dev/null

if ! sudo nginx -t || ! sudo systemctl reload nginx; then
  rollback_nginx
  exit 1
fi

sleep 1

echo "=== Verifying health and commit through Nginx gateway ==="
GW_OK=0
for i in $(seq 1 10); do
  GW_BODY=$(curl -k -sS -m 5 --resolve "${DOMAIN}:443:127.0.0.1" "https://${DOMAIN}/health" 2>/dev/null || true)
  if [ -n "$GW_BODY" ] && echo "$GW_BODY" | check_health_json "" 2>/dev/null; then
    GW_ROLES_CODE=$(curl -k -sS -o /dev/null -w "%{http_code}" -m 5 --resolve "${DOMAIN}:443:127.0.0.1" "https://${DOMAIN}/api/v1/notices/roles" || true)
    if [ "$GW_ROLES_CODE" = "401" ]; then
      echo "Gateway HTTPS health & route check passed on attempt $i: $GW_BODY"
      GW_OK=1
      break
    fi
  fi
  sleep 1
done

if [ "$GW_OK" -ne 1 ]; then
  echo "ERROR: Gateway health/version check failed after switch!"
  rollback_nginx
  exit 1
fi

echo "=== Finalizing cutover ==="
echo "$TARGET_SLOT" > "$ACTIVE_SLOT_FILE"
echo "$DEPLOYED_FULL_SHA" > "$ACTIVE_SHA_FILE"
sleep 2
pm2 delete "$ACTIVE_PM2" >/dev/null 2>&1 || true
pm2 delete rges-server >/dev/null 2>&1 || true
pm2 save
pm2 list
echo "Blue-Green deployment complete: $TARGET_SLOT (port $TARGET_PORT, commit $DEPLOYED_SHORT_SHA) is now LIVE."
