# Deployment and configuration

Machbar serves its API and compiled web application from one Node.js process.
Production data is stored in a SQLite file.

## Docker Compose

Build and start the included service:

```bash
docker compose up --build -d
```

For evaluation on a trusted machine without an OIDC provider, create a root
`.env` file first:

```dotenv
ALLOW_UNAUTHENTICATED=true
```

This mode gives every client full access. Do not expose an unauthenticated
instance to the internet.

The default host-local URL is `http://localhost:3000`. The Compose port is
bound to `127.0.0.1`, so remote clients must use a reverse proxy. Set another
host port in a root `.env` file:

```dotenv
MACHBAR_PORT=8080
```

If the reverse proxy itself runs in a container and reaches Machbar through
the host address, expose the port on the host interfaces explicitly:

```dotenv
MACHBAR_BIND_ADDRESS=0.0.0.0
```

The named `machbar-data` volume is mounted at `/data`.

The same data directory contains the temporary Verarbeiten scratch area at
`<DATA_DIR>/intake`. Keep it on the persistent volume so an intake survives a
container restart while it is being reviewed. Jobs, request rows, and uploaded
files are cleaned up after 24 hours; excluding this subdirectory from backups
is reasonable because it is not durable household history.

```bash
docker compose logs -f
docker compose down
```

`docker compose down` preserves the volume. `docker compose down -v` deletes
it and therefore deletes the database.

## Docker without Compose

```bash
docker build -t machbar .
docker run -d \
  --name machbar \
  -p 127.0.0.1:3000:3000 \
  -e ALLOW_UNAUTHENTICATED=true \
  -v machbar-data:/data \
  machbar
```

To start a disposable demo with sample data, add
`-e SEED_DATABASE=true`. Seeding is intended for demos and development, not
for an existing household database.

## Standalone npm

Requirements: Node.js 22 or later and npm 10 or later.

```bash
npm install
npm run build
SEED_DATABASE=false npm run start
```

The API applies pending database migrations during startup and also serves the
compiled frontend. Set `DATA_DIR` to keep production data outside the source
checkout:

```bash
SEED_DATABASE=false DATA_DIR=/var/lib/machbar npm run start
```

## Upgrades

Back up the database, update the source checkout or image, rebuild, and restart
the service:

```bash
docker compose down
git pull --ff-only
docker compose up --build -d
```

Pending migrations run during startup. Review release notes and migration
changes before upgrading an important installation.

### Revisit data migration

The revisit schema migration runs separately from the one-time legacy-data
backfill. On an existing database, startup applies the schema and then refuses
to serve until the backfill has been reviewed and explicitly applied. Do not
start the new application for normal traffic until the steps below are complete.
The backfill is not part of startup and must not be run against production
without first reviewing its dry-run output.

#### Docker Compose

Run these commands from the deployment checkout containing `compose.yml`. They
target the `machbar-data` volume mounted as `/data` in the `machbar` service,
specifically `/data/machbar.db`.

```bash
# Stop the service while preserving its named volume.
docker compose stop machbar

# Preserve the currently deployed image and its Compose image name before
# rebuilding. Keep both values for a possible rollback.
OLD_IMAGE_NAME="$(docker compose config --images | head -n 1)"
OLD_IMAGE_TAG="${OLD_IMAGE_NAME}-before-revisit"
OLD_IMAGE_ID="$(docker compose images -q machbar)"
test -n "$OLD_IMAGE_ID"
docker image tag "$OLD_IMAGE_ID" "$OLD_IMAGE_TAG"
printf 'Rollback image tag: %s\nCompose image name: %s\n' \
  "$OLD_IMAGE_TAG" "$OLD_IMAGE_NAME"

# Make a consistent offline copy from the stopped service container.
docker compose cp machbar:/data/machbar.db ./machbar-before-revisit.db

# Build the new image, then run the compiled API migration CLI against the
# same Compose volume and production environment.
docker compose build machbar
docker compose run --rm --no-deps --entrypoint node machbar apps/api/dist/db/migrate.js

# Print the deterministic backfill report; inspect every conflict and changed row.
docker compose run --rm --no-deps --entrypoint node machbar apps/api/dist/db/revisitMigrationCli.js

# Apply after review. Add --allow-conflicts only after explicitly resolving
# the reported conflicts and deciding that the proposed mappings are correct.
docker compose run --rm --no-deps --entrypoint node machbar apps/api/dist/db/revisitMigrationCli.js --apply

# If conflicts were reviewed and explicitly approved:
# docker compose run --rm --no-deps --entrypoint node machbar apps/api/dist/db/revisitMigrationCli.js --apply --allow-conflicts

# The successful apply records readiness. Start the service and check health/logs.
docker compose up -d machbar
docker compose logs --tail=100 machbar
```

The standalone compiled API commands above use the image's `DATA_DIR=/data`
and `DATABASE_FILE=machbar.db`. Do not run a CLI in a different container or
checkout unless it is pointed at this same persistent volume and database file.

#### Standalone npm

Run from the upgraded source checkout. Set `DATA_DIR` to the absolute directory
containing the production database (and `DATABASE_FILE` if it is not
`machbar.db`). These commands run the `@machbar/api` package scripts from
`apps/api`; they operate on `$DATA_DIR/$DATABASE_FILE`, not a test database.
Stop the systemd service first (replace `machbar` if the unit has another name).

```bash
sudo systemctl stop machbar
cd /path/to/machbar/apps/api
export DATA_DIR=/absolute/path/to/production/data
export DATABASE_FILE=machbar.db

# Save an offline, consistent copy outside the database directory.
cp "$DATA_DIR/$DATABASE_FILE" "/safe/backup/machbar-before-revisit-$(date +%Y%m%d-%H%M%S).db"

# Apply schema only, then review the separate data-conversion report.
npm run db:migrate
npm run db:revisit-dry-run

# Apply only after reviewing the report; add --allow-conflicts only after
# explicitly deciding how each reported conflict should be handled.
npm run db:revisit-apply
# Or, only when reviewed and approved:
# npm run db:revisit-apply -- --allow-conflicts

# Start and inspect the service after the backfill marker is recorded.
sudo systemctl start machbar
sudo systemctl status machbar
```

If the dry-run shows conflicts, stop before applying and investigate the
affected records. Applying is transactional; retrying after success is safe.
For recovery, stop the service, preserve the failed/current database separately,
restore the pre-migration copy to the exact database path, and only then start
the old or otherwise compatible application version. A database backup alone
is not a complete rollback: the new image may require the migrated schema. For
Compose, restore both the backup and the retained pre-upgrade image tag. These
commands restore the old image to the Compose image name before using
`--no-build`, so the new image is not started against the restored database:
use the exact two image values printed and recorded before the upgrade.

```bash
docker compose stop machbar
docker compose cp ./machbar-before-revisit.db machbar:/data/machbar.db
docker image tag "$OLD_IMAGE_TAG" "$OLD_IMAGE_NAME"
docker compose up -d --no-build machbar
```

For standalone, with the service stopped, restore the chosen backup to
`$DATA_DIR/$DATABASE_FILE` before starting the compatible version. Keep the
backup until the upgraded service is healthy and the migrated data has been
verified. Fixture tests and a successful local dry-run do not mean that a
production database has been migrated.

When upgrading Verarbeiten, upgrade the paired Machbar Home Assistant custom
integration at the same time. Current intake requires protocol 3. After
the Home Assistant component update, reopen its options flow and select the
configured `ai_task.*` entity and writable `calendar.*` entity again if
necessary. Home Assistant must be online for intake analysis and calendar
creation.

Existing-project suggestions for ordinary intake require Machbar Home Assistant
integration **0.8.0 or newer**. Update the custom component through HACS and
restart Home Assistant; rebuilding the Machbar server does not update the
component loaded by Home Assistant. Older components can still return ordinary
proposals, but do not preserve the new existing-project destination field.

## Health check

`GET /api/health` returns a successful JSON response while the API is running.
The production Docker image includes a health check that polls this endpoint.

```bash
docker inspect --format='{{.State.Health.Status}}' machbar
```

With Compose, obtain the generated container name with `docker compose ps`.

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `MACHBAR_BIND_ADDRESS` | `127.0.0.1` | Host address used by the Compose port mapping |
| `MACHBAR_PORT` | `3000` | Host port used by the Compose port mapping |
| `PORT` | `3000` | Port inside the process/container |
| `HOST` | `0.0.0.0` | Bind address |
| `DATA_DIR` | `./data` outside Docker, `/data` in the image | Database directory |
| `DATABASE_FILE` | `machbar.db` | SQLite filename inside `DATA_DIR` |
| `BASE_PATH` | `/` | Preserved URL prefix for sub-path deployments |
| `SEED_DATABASE` | `true` outside the image, `false` in the image | Seed sample data during startup when the database has no members |
| `NODE_ENV` | `development` outside the image | Runtime mode |
| `ALLOW_UNAUTHENTICATED` | `false` | Set to `true` to explicitly run production without authentication |
| `OIDC_ISSUER_URL` | unset | Pocket ID issuer |
| `OIDC_CLIENT_ID` | unset | Pocket ID client ID |
| `OIDC_CLIENT_SECRET` | unset | Pocket ID client secret |
| `OIDC_PUBLIC_URL` | unset | Exact public HTTPS origin |
| `OIDC_SESSION_TTL_DAYS` | `30` | Local session lifetime, 1–365 days |
| `MCP_OAUTH_ENABLED` | `false` | Enable delegated Pocket ID OAuth access for `/api/mcp`; requires complete OIDC configuration |
| `VAPID_PUBLIC_KEY` | unset | Public VAPID key exposed to browsers when Web Push is enabled |
| `VAPID_PRIVATE_KEY` | unset | Private VAPID signing key; keep it only in deployment secrets or the uncommitted `.env` |
| `VAPID_SUBJECT` | unset | HTTPS URL or `mailto:` contact identifying the Push sender |
| `PAPERLESS_URL` | unset | HTTPS base URL of the optional Paperless-ngx instance |
| `PAPERLESS_API_TOKEN` | unset | Server-only Paperless API token; configure together with `PAPERLESS_URL` |

Verarbeiten requires no additional environment variable. Machbar stores no
AI-provider credential or model key (including no OpenAI key), no Google
credential, and no Home Assistant access token. The Home Assistant component
uses its paired machine credential and provider/calendar credentials stay on
Home Assistant.

The application treats a partial OIDC configuration as a startup error.
When `MCP_OAUTH_ENABLED=true`, complete OIDC configuration is also required.
The MCP OAuth audience is derived exactly as `${OIDC_PUBLIC_URL}/api/mcp`.
Production refuses to start when OIDC is completely unset unless
`ALLOW_UNAUTHENTICATED=true` explicitly enables unauthenticated mode.
Web Push is optional, but a partial VAPID configuration is also a startup
error. Paperless is optional as well; setting only its URL or only its token is
a startup error.

## Paperless-ngx attachments

Configure both values to enable image and document attachments:

```dotenv
PAPERLESS_URL=https://paperless.example.com
PAPERLESS_API_TOKEN=replace-with-a-dedicated-api-token
```

The token is used only by the Machbar server. Browsers upload through
authenticated same-origin Machbar routes and never receive the token or an
authenticated Paperless URL. Paperless physically stores and processes every
file; task and project notes contain only stable `paperless:<document-id>`
Markdown references. `PAPERLESS_URL` is also exposed without credentials as the
public Paperless web base URL for secondary “open in Paperless” document links,
so include any reverse-proxy path prefix in that value.

Machbar requests Paperless API version 10 explicitly and automatically retries
with the compatible version 9 contract when an older server rejects version 10.

Once configured, every Markdown notes editor can capture a photo with the
device's native camera flow, choose an image/file, or search existing Paperless
documents. Installed Android PWAs can also receive files through the system
share sheet. Incoming files are staged locally until sign-in and destination
selection complete, then uploaded with a 25 MB per-file limit.

The Verarbeiten review option **Original als Material behalten** uses the same
Paperless configuration and only applies to uploaded files. A text-only
intake is never uploaded as a Paperless document.

## Home Assistant prerequisites for Verarbeiten

Install the paired Machbar custom integration from HACS (Home Assistant
2025.8.0 or newer), pair it using protocol 3, and reopen **Configure** in the
integration options. Select an AI Task entity from the `ai_task` domain and a
calendar entity from the `calendar` domain. The AI Task must support
`GENERATE_DATA`; photo/file intake also needs attachment support. The calendar
must support `CREATE_EVENT`. These entities remain authoritative; Machbar only
sends the fixed intake requests and stores review results and provenance.

## Web Push notifications

Web Push is supported through the same standards-based service-worker flow in
compatible desktop and mobile browsers/PWAs. It requires HTTPS at the
browser-facing origin (localhost is the usual development exception). Generate
a VAPID key pair once for an installation:

```bash
npx web-push generate-vapid-keys
```

Store the generated values outside source control:

```dotenv
VAPID_PUBLIC_KEY=replace-with-generated-public-key
VAPID_PRIVATE_KEY=replace-with-generated-private-key
VAPID_SUBJECT=https://machbar.example.com
```

The private key never leaves the server. Each desktop or mobile browser/PWA
must be enabled separately under **More → Notifications** and keeps an
independent Push subscription. A member may subscribe several devices and
receives each event on all of them; a shared unauthenticated browser is
reassociated when its selected Machbar identity changes. Service-worker
delivery does not require an open Machbar tab or window.

The current version sends Push notifications only when another person assigns
or reassigns a task/project to the member, or when an explicit task
`reminderAt` becomes due. It does not send due-date digests, workflow-hygiene
alerts, comments, or mentions.

## Reverse proxy

### Caddy

```caddy
machbar.example.com {
    reverse_proxy localhost:3000
}
```

For the planned ChatGPT Sites integration, wait until
[#387](https://github.com/temporaer/machbar/issues/387) and
[#388](https://github.com/temporaer/machbar/issues/388) are implemented and
verified before public exposure. To expose `/api/mcp` on a dedicated public
hostname without exposing the rest of Machbar's web UI or API, proxy only the
exact MCP route:

```caddy
machbar-mcp.example.com {
    handle /api/mcp {
        reverse_proxy localhost:3000
    }
    respond 404
}
```

Caddy terminates HTTPS and returns 404 for other paths on this hostname. Keep
`/api/integrations/mcp/agents`, the ordinary web/API routes and the existing
Home Assistant connection private. This route restriction alone does not provide
the authorization or request hardening required for public deployment. The
OAuth resource remains `${OIDC_PUBLIC_URL}/api/mcp`, not the dedicated
transport hostname. See [ChatGPT Sites adapter](mcp.md#chatgpt-sites-adapter)
for the planned client, authorization and revocation boundaries.

### nginx

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

Terminate HTTPS at the reverse proxy when the instance is exposed beyond a
trusted local network.

## Sub-path deployment

If the proxy preserves a prefix such as `/tasks/`, set:

```dotenv
BASE_PATH=/tasks
```

The frontend uses relative assets and hash routing, so changing the prefix
does not require a frontend rebuild. Browser API requests remain at `/api`.

## Pocket ID OpenID Connect

Machbar can require Pocket ID authentication at its direct HTTPS origin.
Create an OIDC client with:

- redirect URI: `https://machbar.example.com/api/auth/callback`
- scopes: `openid profile email`
- authorization-code flow with PKCE S256

Configure all required values together:

```dotenv
OIDC_ISSUER_URL=https://pocketid.example.com
OIDC_CLIENT_ID=replace-with-client-id
OIDC_CLIENT_SECRET=replace-with-client-secret
OIDC_PUBLIC_URL=https://machbar.example.com
OIDC_SESSION_TTL_DAYS=30
```

`OIDC_PUBLIC_URL` must be an exact HTTPS origin without a path. The browser
receives an opaque Secure, HttpOnly, SameSite=Lax session cookie; provider
tokens and the client secret remain server-side.

### MCP OAuth for Home Assistant

For delegated Home Assistant access, first configure a Pocket ID API whose
resource is exactly `https://<machbar-origin>/api/mcp`, with the
`machbar:mcp:household` permission. Create a separate confidential OIDC client
for Home Assistant, use the redirect URI
`https://my.home-assistant.io/redirect/oauth`, enable authorization-code and
refresh-token grants, and do not require PKCE for the current Home Assistant
MCP flow. Grant user-delegated access to the API and permission, not client/M2M
access. Then set:

```dotenv
MCP_OAUTH_ENABLED=true
```

Machbar exposes protected-resource metadata and validates Pocket ID JWT access
tokens for the household scope. It does not issue tokens, proxy the Pocket ID
token endpoint, store OAuth state, or receive the Home Assistant client secret
or refresh token. The temporary authorization endpoint shim only injects the
RFC 8707 `resource` parameter that current Home Assistant omits and redirects
to Pocket ID. Keep Machbar private/VPN-reachable; Home Assistant must be able to
reach the configured URL directly.

On first login, Machbar attempts to link the Pocket ID subject to an unlinked
member with a matching display name, or a unique matching preferred username.
Otherwise it creates a member. The immutable OIDC subject is authoritative
after linking, and OIDC-managed members cannot be renamed or deleted inside
Machbar.

Restrict the Pocket ID client to the intended household users. The local
identity selector is convenient on a trusted network but is not an access
control boundary.

OIDC cookies belong to the configured direct origin.

## Backups

The durable asset is the SQLite file at
`$DATA_DIR/$DATABASE_FILE`.

For a consistent simple backup, stop the service and copy the file from the
Compose container:

```bash
docker compose stop machbar
docker compose cp machbar:/data/machbar.db ./machbar.db
docker compose start machbar
```

For live backups, use SQLite’s backup API or the `sqlite3` `.backup` command
against the database file. Test restore procedures on a separate copy before
depending on them.

To restore a Compose deployment, stop Machbar, preserve the current file
separately, and copy the backup into the container’s mounted data directory:

```bash
docker compose stop machbar
docker compose cp ./machbar.db machbar:/data/machbar.db
docker compose start machbar
```

Start the same or a newer application version so pending migrations can run.
