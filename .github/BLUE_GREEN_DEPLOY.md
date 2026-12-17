# RGES Blue-Green Deployment & Multi-Environment Setup

## 1. Existing vs New Workflows
- **Dev (`dev` branch)**: `.github/workflows/dev-deploy.yml`
  - Uses GitHub Environment `dev`
  - Deploys zero-downtime Blue (`5001`) / Green (`5002`) behind Nginx (`rges-upstream.conf`)
  - Runs the full test suite (`node --test tests/*.test.js`), syncs `.env` keys, and verifies `/gateway-health`, `/health`, Notice, Library, Email Config, Finance Config, and Subscription routes.
- **Production / Staging (`prod` or `main` branch, or manual `workflow_dispatch`)**: `.github/workflows/prod-deploy.yml`
  - Uses GitHub Environment `production` or `staging`
  - Supports either a dedicated Production server (default ports `5001`/`5002`) OR co-hosting on an existing box by setting custom ports/paths in Environment Variables.

## 2. Bootstrapping a Brand-New Blue-Green Server
Run once on the target Ubuntu/Debian host (Lightsail / EC2):

```bash
APP_DOMAIN=prod-api.rgeducationsolutions.in \
DEPLOY_ENV=production \
ENABLE_SSL=true \
CERTBOT_EMAIL=admin@rgeducationsolutions.in \
bash bootstrap-blue-green-server.sh
```

> If co-hosting `production` on the same machine as `dev` (`5001`/`5002`), override ports cleanly:
> `BLUE_PORT=5011 GREEN_PORT=5012`

## 3. GitHub Environment Secrets & Variables (`dev`, `production`, `staging`)
Required SSH Secrets (also supports `PROD_LIGHTSAIL_*` fallback in `prod-deploy.yml`):
- `LIGHTSAIL_HOST` — Server public IP / hostname
- `LIGHTSAIL_USER` — SSH user (e.g. `ubuntu`)
- `LIGHTSAIL_SSH_KEY` — Private PEM key
- `APP_DOMAIN` (Variable or Secret, e.g. `prod-api.rgeducationsolutions.in`)

Environment Sync Secrets / Variables (automatically merged into `$SHARED_DIR/.env` on deploy without exposing values):
- `ENV_FILE` (recommended multiline secret pasted from `.env.production.example` with real values — bootstraps/syncs every variable at once)
- Or individual override secrets/vars:
  - `MONGODB_URI`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, `CLIENT_ORIGIN`, `ADMIN_UI_URL`
  - `PAYMENT_GATEWAY_ENABLED`, `PAYMENT_GATEWAY_PROVIDER`, `PAYMENT_GATEWAY_MODE`
  - `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY`, `CASHFREE_BASE_URL`, `CASHFREE_API_VERSION`, `CASHFREE_WEBHOOK_URL` (`https://<domain>/api/v1/subscriptions/webhook/cashfree`)
  - `SES_SMTP_HOST`, `SES_SMTP_PORT`, `SES_SMTP_USER`, `SES_SMTP_PASS`, `EMAIL_FROM`
  - `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_S3_BUCKET_NAME`
  - `AWS_LOCATION_API_KEY`, `AWS_LOCATION_REGION`, `GOOGLE_MAPS_SERVER_KEY`
  - `AI_PROVIDER`, `AI_FALLBACK_PROVIDER`, `NVIDIA_API_KEY`, `NVIDIA_BASE_URL`, `NVIDIA_MODEL`, `GROQ_API_KEY`, `GROQ_MODEL`, `GEMINI_API_KEY`, `GEMINI_MODEL`

Optional Co-Hosting Variables (only needed if running multiple environments on the same server):
- `BLUE_PORT`, `GREEN_PORT`, `SHARED_DIR`, `DEPLOY_ROOT`, `UPSTREAM_CONF`, `UPSTREAM_NAME`, `PM2_PREFIX`, `VERIFY_SCHEME` (`http` before SSL, `https` after SSL)
