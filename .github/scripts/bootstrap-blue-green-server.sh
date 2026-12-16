#!/usr/bin/env bash
# Idempotent setup script to provision an Ubuntu/Debian server (AWS Lightsail / EC2 / VPS)
# for zero-downtime Blue-Green Node.js deployments behind Nginx + PM2.
#
# Usage (run on target server as sudo-enabled user, e.g. ubuntu):
#   APP_DOMAIN=prod-api.rgeducationsolutions.in DEPLOY_ENV=production bash bootstrap-blue-green-server.sh
# Optional overrides:
#   BLUE_PORT=5001 GREEN_PORT=5002 SHARED_DIR=$HOME/rges-prod-shared DEPLOY_ROOT=$HOME/deployments-prod \
#   UPSTREAM_CONF=/etc/nginx/conf.d/rges-prod-upstream.conf UPSTREAM_NAME=rges_production_backend \
#   PM2_PREFIX=rges-production ENABLE_SSL=true CERTBOT_EMAIL=admin@rgeducationsolutions.in

set -euo pipefail

DEPLOY_ENV="${DEPLOY_ENV:-production}"
APP_DOMAIN="${APP_DOMAIN:-}"
if [ -z "$APP_DOMAIN" ]; then
  echo "ERROR: Set APP_DOMAIN (e.g. APP_DOMAIN=prod-api.rgeducationsolutions.in)."
  exit 1
fi

if [ "$DEPLOY_ENV" = "dev" ]; then
  DEFAULT_SHARED_DIR="$HOME/rges-shared"
  DEFAULT_DEPLOY_ROOT="$HOME/deployments"
  DEFAULT_UPSTREAM_CONF="/etc/nginx/conf.d/rges-upstream.conf"
  DEFAULT_UPSTREAM_NAME="rges_backend"
else
  DEFAULT_SHARED_DIR="$HOME/rges-${DEPLOY_ENV}-shared"
  DEFAULT_DEPLOY_ROOT="$HOME/deployments-${DEPLOY_ENV}"
  DEFAULT_UPSTREAM_CONF="/etc/nginx/conf.d/rges-${DEPLOY_ENV}-upstream.conf"
  DEFAULT_UPSTREAM_NAME="rges_${DEPLOY_ENV}_backend"
fi

BLUE_PORT="${BLUE_PORT:-5001}"
GREEN_PORT="${GREEN_PORT:-5002}"
SHARED_DIR="${SHARED_DIR:-$DEFAULT_SHARED_DIR}"
DEPLOY_ROOT="${DEPLOY_ROOT:-$DEFAULT_DEPLOY_ROOT}"
UPSTREAM_CONF="${UPSTREAM_CONF:-$DEFAULT_UPSTREAM_CONF}"
UPSTREAM_NAME="${UPSTREAM_NAME:-$DEFAULT_UPSTREAM_NAME}"
SITE_CONF="/etc/nginx/sites-available/${APP_DOMAIN}.conf"
SITE_LINK="/etc/nginx/sites-enabled/${APP_DOMAIN}.conf"
SUDOERS_FILE="/etc/sudoers.d/rges-deploy-${DEPLOY_ENV}"
ENABLE_SSL="${ENABLE_SSL:-false}"
CERTBOT_EMAIL="${CERTBOT_EMAIL:-}"
DEPLOY_USER="$(id -un)"

echo "=== 1. Installing base packages (Nginx, curl, rsync, git, python3) ==="
sudo apt-get update -y
sudo apt-get install -y curl git rsync nginx python3 gnupg ca-certificates

if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 20 ]; then
  echo "=== 2. Installing Node.js 20 LTS ==="
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

if ! command -v pm2 >/dev/null 2>&1; then
  echo "=== 3. Installing PM2 globally ==="
  sudo npm install -g pm2
  sudo env PATH="$PATH" pm2 startup systemd -u "$DEPLOY_USER" --hp "$HOME" || true
fi

echo "=== 4. Creating Blue-Green shared & deployment directories ($DEPLOY_ENV) ==="
mkdir -p "$SHARED_DIR" "$SHARED_DIR/uploads" "$DEPLOY_ROOT"
if [ ! -f "$SHARED_DIR/.env" ]; then
  touch "$SHARED_DIR/.env"
  chmod 600 "$SHARED_DIR/.env"
  echo "Created placeholder $SHARED_DIR/.env (chmod 600). Populate it or let GitHub ENV_FILE sync fill it."
else
  chmod 600 "$SHARED_DIR/.env"
fi

echo "=== 5. Writing Nginx Blue-Green upstream file: $UPSTREAM_CONF ==="
if [ ! -f "$UPSTREAM_CONF" ]; then
  printf "upstream %s {\n    server 127.0.0.1:%s fail_timeout=0;\n    keepalive 32;\n}\n" "$UPSTREAM_NAME" "$BLUE_PORT" \
    | sudo tee "$UPSTREAM_CONF" >/dev/null
fi

echo "=== 6. Writing Nginx virtual host: $SITE_CONF ==="
sudo tee "$SITE_CONF" >/dev/null <<EOF
server {
    listen 80;
    server_name ${APP_DOMAIN};

    client_max_body_size 50M;

    location = /gateway-health {
        default_type application/json;
        return 200 '{"status":"ok","gateway":"nginx","env":"${DEPLOY_ENV}"}';
    }

    location = /health {
        proxy_pass http://${UPSTREAM_NAME}/api/health;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }

    location /api/v1/notifications/stream {
        proxy_pass http://${UPSTREAM_NAME};
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_buffering off;
        proxy_cache off;
        chunked_transfer_encoding off;
        proxy_read_timeout 3600s;
    }

    location / {
        proxy_pass http://${UPSTREAM_NAME};
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 120s;
    }
}
EOF

sudo ln -sfn "$SITE_CONF" "$SITE_LINK"
sudo nginx -t
sudo systemctl enable nginx
sudo systemctl reload nginx

echo "=== 7. Granting scoped passwordless sudo for Blue-Green Nginx reload ($SUDOERS_FILE) ==="
sudo tee "$SUDOERS_FILE" >/dev/null <<EOF
${DEPLOY_USER} ALL=(root) NOPASSWD: /usr/sbin/nginx -t, /bin/systemctl reload nginx, /usr/bin/systemctl reload nginx, /usr/bin/tee ${UPSTREAM_CONF}, /bin/cat ${UPSTREAM_CONF}, /usr/bin/cat ${UPSTREAM_CONF}
EOF
sudo chmod 440 "$SUDOERS_FILE"
sudo visudo -cf "$SUDOERS_FILE"

if [ "$ENABLE_SSL" = "true" ]; then
  echo "=== 8. Provisioning Let's Encrypt TLS certificate ==="
  sudo apt-get install -y certbot python3-certbot-nginx
  if [ -n "$CERTBOT_EMAIL" ]; then
    sudo certbot --nginx -d "$APP_DOMAIN" --non-interactive --agree-tos -m "$CERTBOT_EMAIL" --redirect
  else
    echo "Run: sudo certbot --nginx -d $APP_DOMAIN"
  fi
fi

echo "=== Bootstrap complete for [$DEPLOY_ENV] $APP_DOMAIN ==="
echo "Blue port: $BLUE_PORT | Green port: $GREEN_PORT | Shared env: $SHARED_DIR/.env"
