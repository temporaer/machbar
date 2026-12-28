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
| `MCP_OAUTH_ENABLED` | `false` | Enable delegated and client-credentials Pocket ID access for `/api/mcp`; requires complete OIDC configuration |
| `MCP_TRUSTED_PROXY_IPS` | `127.0.0.1,::1` | Exact proxy peer IPs permitted to supply the client address in `X-Forwarded-For` for MCP rate limiting |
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

For a private LAN or VPN deployment, the existing full-application proxy can
serve the UI and API. Restrict its listener and network access to that private
network; do not make these examples public.

### Internal Caddy

```caddy
machbar.example.com {
    reverse_proxy localhost:3000
}
```

### Internal nginx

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

## Public MCP ingress

For an existing private ChatGPT Sites connector, perform the separate
[post-release contract comparison and owner refresh checklist](mcp.md#contract-comparison-and-existing-site-refresh).
It does not authorize deployment, Site publication, or grant changes by CI.

### Caddy

The internet-facing Caddy site forwards only the MCP endpoint and its
OAuth-discovery/authorization paths. Caddy obtains and renews the site's TLS
certificate automatically when public DNS points to this host and ports 80/443
reach Caddy. Do not add a wildcard `/api/*` or `/` proxy to this site.
Replace the example hostnames with the transport hostname and the exact
`OIDC_PUBLIC_URL` hostname; use one hostname when they are the same. Both
public sites have the same restricted boundary regardless of client address.
If the UI uses the canonical hostname, serve it separately on an explicitly
private listener with split-horizon DNS or a private proxy, not by adding a
private-address exception to this public site.

```caddy
(machbar_backend) {
    reverse_proxy 127.0.0.1:3000 {
        header_up X-Forwarded-For {remote_ip}
        transport http {
            dial_timeout 5s
            response_header_timeout 35s
            read_timeout 60s
            write_timeout 60s
        }
    }
}

machbar.example.com mcp.example.net {
    @mcp path /api/mcp /api/mcp/oauth/authorize /.well-known/oauth-protected-resource/api/mcp /.well-known/oauth-authorization-server

    handle @mcp {
        import machbar_backend
    }

    handle {
        respond "Not Found" 404
    }
}
```

The public listener exposes only those MCP protocol paths. The MCP request body
limit is 1 MiB, with a 30-second idle socket timeout. The API applies fixed
one-minute limits of 120 requests per source address and 60 requests per
source-address/authenticated-agent pair; invalid credentials count against the
source limit. A complete MCP request is also capped at 60 seconds. These limits
are per API process. Pocket ID discovery has a 10-second timeout. If running
multiple API instances, enforce equivalent shared limits at the ingress or use
a shared limiter.

The application trusts `X-Forwarded-For` only when the immediate socket peer
matches an IP in `MCP_TRUSTED_PROXY_IPS` (default: `127.0.0.1,::1`). Keep that
list to exact, stable Caddy peer addresses; never trust arbitrary client
forwarding headers. For a containerized proxy, configure the exact address
observed by the Machbar container. Caddy must replace the incoming forwarded
address as in the example above.

The public hostnames expose only the exact MCP/OAuth paths and all other paths
fail closed with 404, including for LAN clients and requests through private
intermediaries. Use the private proxy above for the UI and private API. Keep
Home Assistant itself, the database, and SSH private. Do not bind the Compose
port to a public interface to make Caddy reach it; use localhost or a private
container network. Home Assistant can use the public HTTPS MCP URL for its
client connection or the existing private endpoint.

The OAuth resource identifier remains exactly `${OIDC_PUBLIC_URL}/api/mcp`,
even when the Caddy transport hostname differs. Do not change the Pocket ID
resource/audience to the transport hostname. The configured `OIDC_PUBLIC_URL`
must remain reachable for the protected-resource metadata, authorization
metadata, and `/api/mcp/oauth/authorize` paths above. Update Pocket ID before
making this endpoint internet-facing.

### External smoke checklist

Run these checks from a host outside the LAN (for example, a device on mobile
data) after deploying the MCP boundary and client-credentials support documented
in [MCP setup](mcp.md#pocket-id-client-credentials-clients), and configuring a
supported Pocket ID version. Use disposable credentials and do not paste tokens
into shell history or logs.

1. Confirm TLS is valid and the MCP protected-resource and authorization-server
   metadata paths return metadata with the unchanged canonical
   `${OIDC_PUBLIC_URL}/api/mcp` resource.
2. Send a valid MCP `initialize` request without `Authorization`; expect `401`
   and a `WWW-Authenticate` challenge. For example:

   ```bash
   curl -i --max-time 45 \
     -H 'Content-Type: application/json' \
     -H 'Accept: application/json, text/event-stream' \
     --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"boundary-smoke","version":"1.0.0"}}}' \
     https://mcp.example.net/api/mcp
   ```

   Repeat with a deliberately invalid token, an OAuth token expired by more
   than the configured 60-second clock-skew allowance, and a revoked agent
   token; each must be rejected.
3. Use a read-only Pocket ID client-credentials mapping for an MCP read, then
   attempt a write; the read must work and the write must be denied without
   changing stored data.
4. Confirm a valid authorized client can initialize, list tools, and make an
   allowed request. Renew its token and repeat successfully with the new token.
   The previous token may remain valid until expiry: verify it is denied after
   its expiry and clock-skew allowance, or after local mapping revocation.
5. Request `/api/health`, `/api/members`,
   `/api/integrations/mcp/agents`, `/api/auth/status`, and
   `/api/mcp/extra`, and `/` on the dedicated public host from both LAN and WAN;
   each must return `404` and must not expose application data or administration.
6. Confirm the internal UI and existing Home Assistant operation still work
   through their intended private path; verify no Home Assistant, database, or
   SSH port was opened on the public firewall.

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
