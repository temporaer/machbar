# Copilot / MCP

Machbar exposes a remote
[Model Context Protocol](https://modelcontextprotocol.io/) endpoint at
`/api/mcp`. It uses the official TypeScript MCP SDK and runs inside the
existing API process; no second service is required.

## Connect

1. Sign in to Machbar through Pocket ID.
2. Open **More → Administration → Copilot / MCP**.
3. Give the client a recognizable name.
4. Select its permanent scope:
   - **Work** exposes only work-scoped tasks and projects belonging to the
     authenticated member.
   - **Household** exposes only household-scoped tasks and projects.
5. Create the token and copy it immediately. Machbar stores only its SHA-256
   hash and cannot show it again.
6. Open `/mcp` in Copilot CLI and add a remote HTTP server using the displayed
   endpoint. Configure the displayed token as an `Authorization: Bearer`
   header.

The scope is part of the credential and cannot be changed per tool call.
Create a separate named agent when another scope is needed.

## Pocket ID client-credentials clients

Use this flow for a private Site or other confidential machine client that
needs access as one existing Machbar member. It uses the same `/api/mcp`
resource and named-agent management surface; it does not create a member or
add another MCP endpoint.

1. Enable `MCP_OAUTH_ENABLED=true` with the complete existing OIDC
   configuration. The resource/audience remains exactly
   `${OIDC_PUBLIC_URL}/api/mcp`, even when the Site reaches Machbar at a
   different public hostname.
2. In Pocket ID, create the **Machbar MCP** API with that exact resource. Add
   these custom permissions:
   - `machbar:mcp:household:read`
   - `machbar:mcp:household:write`
   - `machbar:mcp:work:read`
   - `machbar:mcp:work:write`
3. Create one **Confidential** Pocket ID client for each Site/member/fixed
   scope combination, enable the `client_credentials` grant, and set its
   access-token lifetime to five minutes. Pocket ID v3.4 supports a
   per-client access-token lifetime; verify the issued `exp` after changing
   the setting.
4. Grant the client only its required Machbar MCP permissions **As itself**.
   Do not rely on permissions delegated by a human user or add identity scopes
   such as `openid`.
5. On the client's **Credentials** tab, add a federated client credential.
   Configure an exact assertion issuer and subject, enable replay protection,
   and register the client's public JWK (including its `kid`). Keep the
   corresponding private key in the Site's secret store; never put it in
   Machbar, source control, or logs. Configure the assertion's `aud` to the
   Pocket ID issuer URL. Give each client its own key and rotate by registering
   the replacement public key before switching the Site, then removing the
   old key.
6. In Machbar's **More → Administration → Copilot / MCP** page, create a
   **Pocket ID client** mapping while signed in as the member it represents.
   Enter the exact issuer and client ID, select the same fixed household/work
   scope, and choose local read/write grants. The signed-in member is the
   mapping owner; the API does not accept a caller-supplied member ID. An
   issuer/client ID is permanently reserved to that original member, including
   after revocation or member deletion. Another member cannot claim it.
7. Configure the Site to request the same API resource and only the operation
   scopes needed by its mapping. The granted token scopes are intersected with
   Machbar's local read/write grants. Write does not grant read. Discovery
   omits unauthorized tools, and direct JSON-RPC calls enforce the same policy.
   Goal, intervention, observation, assessment and Goal Coach tools are never
   available to client-credentials mappings. Existing named agents and delegated
   OAuth agents retain their goal access. Write-only machine commands return
   an acknowledgement rather than read data.

Pocket ID v3.4's client-credentials access token has `sub` equal to
`client-<client_id>`, plus the separate `client_id`, exact API `aud`, `exp`,
and granted scopes in `scope` and `scp`. Machbar checks the issuer, signature,
expiry, claim shape, subject/client pairing, exact audience, operation scopes,
and active local mapping on every request. It never uses the machine subject
to look up or infer a person. Tokens with user subjects continue through the
existing delegated flow instead of matching a machine mapping.

Use this placeholder-only exchange to validate a registered test client; the
assertion must be newly signed for each request when replay protection is on.
Choose only the read permission granted to the client and corresponding to its
fixed mapping: `machbar:mcp:household:read` for household or
`machbar:mcp:work:read` for work.

```bash
MCP_RESOURCE="${OIDC_PUBLIC_URL}/api/mcp"
MCP_READ_SCOPE="machbar:mcp:household:read" # Use machbar:mcp:work:read for work.
ACCESS_TOKEN=$(
  curl --fail --silent --show-error \
    --data-urlencode 'grant_type=client_credentials' \
    --data-urlencode "client_id=${POCKET_ID_CLIENT_ID}" \
    --data-urlencode 'client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer' \
    --data-urlencode "client_assertion=${FRESH_SIGNED_CLIENT_ASSERTION}" \
    --data-urlencode "resource=${MCP_RESOURCE}" \
    --data-urlencode "scope=${MCP_READ_SCOPE}" \
    "${OIDC_ISSUER_URL}/api/oidc/token" |
    jq -r '.access_token'
)
```

`FRESH_SIGNED_CLIENT_ASSERTION` is a short-lived ES256 JWT signed by the Site's
private key, with the configured assertion issuer/subject, Pocket ID issuer
URL as audience, `exp`, and a fresh `jti`. Do not paste a real token or key in
documentation, support requests, shell history, or logs.

The v3.4.0 integration contract was exercised against the official
`ghcr.io/pocket-id/pocket-id:v3.4.0` image
(`sha256:a8ea109244b62dec1384f70715ba6a9b1a3a155f86c6bcf8792a08915f85611d`),
using a disposable database, an ephemeral ES256 key, and a loopback-only HTTPS
test endpoint. A confidential client granted
`machbar:mcp:household:read` **As itself**, with a five-minute per-client
access-token lifetime and a registered federated public JWK, exchanged a fresh
signed assertion for the configured resource. The real token endpoint returned
HTTP 200 and `expires_in: 299`; its signed claims had `exp - iat = 300`:

```json
{
  "iss": "https://<isolated-pocket-id-test-host>",
  "sub": "client-<test-client-id>",
  "client_id": "<test-client-id>",
  "aud": ["https://machbar.example/api/mcp"],
  "scope": "machbar:mcp:household:read",
  "scp": ["machbar:mcp:household:read"],
  "iat": "<omitted>",
  "exp": "<iat plus 300 seconds>",
  "jti": "<unique value omitted>"
}
```

That token was then validated by Machbar through its normal HTTPS discovery,
JWKS, signature, audience, issuer, expiration, and member-mapping paths. MCP
initialize and an authorized task detail read returned HTTP 200; direct task
creation and goal-tool calls were denied. After revoking the local mapping,
the same still-live JWT received HTTP 401 (`mcp_oauth_invalid_token`), and the
fixture task remained unchanged. The loopback test used a disposable local
certificate trusted only by the test process; it did not use production
credentials or expose a route. This is isolated v3.4.0 integration evidence,
not a registration or exchange against a deployed Site or the owner's Pocket
ID instance. The signed test fixture in `apps/api/tests/mcp-oauth.test.ts`
continues to cover the machine-token contract without external services.

Pocket ID API grants stop new token issuance when removed; an already issued
JWT remains valid until `exp`. Revoking the Machbar mapping blocks that token
immediately at the next MCP request.

### Revoke and replace a client

Revocation immediately blocks every token for that active mapping, even if its
Pocket ID JWT has not expired. It retains the revoked mapping and its audit
attribution; it does not release the permanent issuer/client reservation.

To change the scope or local read/write grants, register a new Pocket ID client
with a new client ID. Re-registering a revoked client is disabled, and the
permanent reservation prevents that client ID from being claimed again, even
by another member or after its original member is deleted.

This is required by the never-revive guarantee in #391 and its implementation
in #392. A signed `iat` ceiling over tokens Machbar has already accepted does
not bound tokens the server has never seen. The deployed Pocket ID contract
does not provide Machbar with a verifiable maximum issuer-clock lead, so a
token issued before revocation could carry a future `iat` and later become
valid under a replacement mapping. Last-use timestamps and observed server
time cannot prove otherwise. For that reason the API rejects every
re-registration request, and the UI directs the member to provision a new
client. Existing original active mappings (which have no reset cutoff) keep
working; mappings created by the old re-registration path (which have a
persisted `iat` cutoff) are rejected by machine-token authentication. Revocation
continues to block original mappings immediately. Delegated user tokens and
named agent credentials keep their existing authorization rules.

No observed server timestamp or last-use estimate is treated as proof of the
issuer's token issuance time. Token
authentication still fails closed if the server clock is behind
the reservation's recorded time. Keep the host clock synchronized and monotonic.

For current upstream implementation details, see Pocket ID's
[federated client authentication guide](https://pocket-id.org/docs/guides/client-authentication),
[API guide](https://pocket-id.org/docs/guides/apis), and the version-pinned
v3.4 sources for
[assertion verification](https://github.com/pocket-id/pocket-id/blob/v3.4.0/backend/internal/oidc/federated_client_auth.go),
[client-credentials claims](https://github.com/pocket-id/pocket-id/blob/v3.4.0/backend/internal/oidc/token_handler.go),
and [machine subject](https://github.com/pocket-id/pocket-id/blob/v3.4.0/backend/internal/oidc/session.go).

## ChatGPT Sites adapter

Machbar provides the authenticated MCP endpoint and client-credentials flow,
not a ChatGPT Sites adapter. A separate adapter must authenticate and authorize
the Site owner before forwarding requests; a private installation or unshared
URL is not access control. It forwards initialization, discovery and tool calls
while preserving schemas, annotations, structured results and errors; it uses
the existing endpoint, not a second issuer or task model.

### Contract comparison and existing Site refresh

The checked-in `tests/contracts/mcp-tools.json` is generated from isolated,
migrated fixtures using signed test credentials and the actual authenticated
`tools/list` endpoint. It contains no production data or credentials. Profiles
separate named-agent household/work, delegated household, and Pocket ID
household/work read, write, and read-write grants. The hash covers the
canonical profile contracts, not server/package versions. Object keys and
tool order are normalized. Within schemas, `enum`, `type`, `required`,
`dependentRequired`, draft-07 `dependencies` property lists, `allOf`, `anyOf`,
and `oneOf` are treated as unordered sets. If a schema `$ref`, `$dynamicRef`,
or `$recursiveRef` in the export has a JSON Pointer fragment containing a
numeric segment, schema-set order is conservatively retained across the export,
including for external or nested references; this can report extra changes.
Malformed encoded reference fragments
also retain schema-set order. Reference-shaped literal data in defaults,
examples, annotations, and other values does not affect reference detection.
`prefixItems`, tuple-style `items`, defaults, examples and other arrays always
retain their order. All advertised tool fields are retained.

After building the shared workspace, run `npm run mcp:export` to update the
artifact and `npm run mcp:check` to reject stale output. Save the base and
candidate artifacts separately and run
`npm run mcp:diff -- /path/to/base.json /path/to/candidate.json`. The JSON
report identifies added, removed and changed tools and top-level fields per
profile. Changes or removals are conservatively potentially incompatible;
review the schemas rather than treating that flag as a compatibility proof.
No semantic tool difference means no refresh request. CI checks freshness,
uploads the candidate and comparison, and summarizes the base comparison;
when no base artifact exists the comparison is explicitly unknown and requires
owner comparison; it is not reported as “no refresh.”
Profile differences reflect permissions, not permission to expand grants.

After a verified release, the owner should:

1. Deploy the verified build privately and apply pending migrations. Keep the
   existing credentials, scopes, grants and Site identity unchanged.
2. Verify deployed MCP discovery and the authentication/authorization boundary
   for each existing authorized profile, including rejected unauthenticated
   requests. Compare discovery with the installed plugin tool lists. The
   owner-managed Machbar (personal read/write) and Machbar Tasks (read-only)
   Sites and their installed lists are separate evidence, not repository source.
3. If there is a genuine difference, check whether the existing private Site
   forwards discovery dynamically. Only if needed, synchronize its adapter from
   the canonical deployed catalog; do not copy schemas by hand. Republish the
   **same** Site to refresh its connected plugin, following
   [OpenAI's Sites tool-update guidance](https://help.openai.com/en/articles/20001547-hosting-a-plugin-with-chatgpt-sites).
4. In a fresh chat, inspect the actual installed tool schemas and invoke a safe
   read-only tool. Test new write capabilities only when already explicitly
   granted and using an agreed disposable fixture.
5. If refresh fails or installed schemas differ, record the mismatch and ask
   the owner to act. Do not delete/recreate plugins, broaden permissions, or
   assume success. Skills version/installation and Home Assistant contract
   checks are separate release checks, not evidence that the Site refreshed.

Live Site sources, installed lists, upstream connectivity, refresh and smoke
results are owner-environment evidence and are not verified by this repository.

Use this order before enabling live forwarding:

1. Configure a dedicated Pocket ID confidential client and federated public
   JWK as described above. Grant only the chosen scope's read permission
   **As itself**; select the matching household or work `MCP_READ_SCOPE` and
   verify issuance independently using the exchange above and a
   fresh, replay-protected ES256 assertion. Check the five-minute lifetime and
   exact resource. This requires neither a Machbar mapping nor public MCP
   access. Do not configure write access until it is deliberately needed and
   separately verified.
2. Deploy the merged Machbar version privately, apply its pending migrations
   and enable `MCP_OAUTH_ENABLED=true` with the complete OIDC configuration.
   Then create the local member mapping described above with read-only grants
   and verify the token on the private MCP endpoint. Keep the upstream URL,
   OAuth client settings, assertion private key and access tokens in
   server-side secrets, never source control, browser code, chat or logs.
   Cache tokens only until shortly before expiry.
3. Configure and verify TLS, exact allowed paths, trusted proxy normalization
   and fail-closed paths using the
   [public ingress and external smoke checklist](deployment.md#public-mcp-ingress).
   Complete its outside-LAN checks before enabling live Site forwarding.
4. Verify owner-only authorization on the adapter before forwarding. If any
   check fails, keep forwarding disabled.

For rollback, disable Site forwarding and revoke the mapping in **More →
Administration → Copilot / MCP**; the next request rejects even a still-live
token. Remove the Pocket ID grant or disable its client to stop new issuance,
and rotate the private key if exposed. For recovery, provision a genuinely new
Pocket ID client ID and follow [Revoke and replace a client](#revoke-and-replace-a-client);
the revoked client cannot be re-registered.

Calendar or Gmail credentials belong to a separately approved ChatGPT/dot
integration; Machbar neither issues nor stores them. Report unavailable or
stale Machbar data rather than silently using cached task data. A standalone
Sites ping plugin was verified in regular ChatGPT Plus, and the isolated Pocket
ID exchange above was verified separately. Live Site authentication and
forwarding, dot, scheduling and outside-LAN smoke remain unverified.

## Home Assistant with Pocket ID OAuth

Machbar can accept a delegated Pocket ID access token for the existing
`/api/mcp` endpoint. Enable it with:

```dotenv
MCP_OAUTH_ENABLED=true
```

This reuses Machbar's existing `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`,
`OIDC_CLIENT_SECRET`, and `OIDC_PUBLIC_URL` configuration. The OAuth resource
is derived exactly as `${OIDC_PUBLIC_URL}/api/mcp`; no second issuer or MCP
audience setting is supported.

### Pocket ID setup

1. Create a Pocket ID API named **Machbar MCP** with resource
   `https://<machbar-origin>/api/mcp` (no trailing slash).
2. Add the API permission `machbar:mcp:household`, named **Access household
   tasks in Machbar**, with the description **Read and modify
   household-scoped Machbar tasks and projects through MCP.**
3. Create a separate confidential authorization-code OIDC client named
   **Home Assistant – Machbar MCP**. Do not reuse Machbar's browser-login
   client.
4. For a normal My Home Assistant installation, add the redirect URI
   `https://my.home-assistant.io/redirect/oauth`.
5. Enable authorization-code and refresh-token grants, and leave PKCE disabled
   for this client while Home Assistant's MCP flow does not send PKCE.
6. Grant the client user-delegated access to **Machbar MCP** and enable
   `machbar:mcp:household`. Do not enable client/M2M access.

### Home Assistant setup

1. Add the **Model Context Protocol** integration.
2. Set the server URL to `https://<machbar-origin>/api/mcp`.
3. Enter the dedicated Pocket ID client ID and secret when Home Assistant asks
   for Application Credentials.
4. Complete the Pocket ID login and consent flow.
5. Ensure the Pocket ID user has signed into Machbar normally at least once so
   the issuer/subject identity is already linked to a Machbar member.

Home Assistant remains private; only the MCP endpoint and its required OAuth
discovery/authorization paths are exposed through the HTTPS ingress. See
[Public MCP ingress](deployment.md#public-mcp-ingress) for the exact Caddy
allowlist and the outside-LAN smoke checklist. Home Assistant exchanges and
refreshes tokens directly with Pocket ID; Machbar only validates the resulting
access token and never receives the Home Assistant client secret or refresh
token.

Delegated OAuth remains household-only with its existing
`machbar:mcp:household` permission. Existing credentials remain
available for scripts and developer CLIs; use a Pocket ID client mapping for
member-bound machine access with explicit operation permissions.

## Tools

Read tools cover Today, member lookup, active Home Assistant contexts, Review,
Waiting, search, task details, project details, and project lists. Write tools
cover task and project creation, project and task metadata updates, note
appending, completion, reminder management, hierarchy moves, setting/resolving
external waits, dependency edits, project outcome criteria, and legal project lifecycle commands. Task cancellation is
available for reconciliations where tracked work was explicitly abandoned rather
than completed.

MCP tools call the same domain commands and projections as the ordinary API.
They therefore enforce the same hierarchy rules, project readiness checks,
calendar-date semantics, and optimistic concurrency revisions.

### Structured refinement

Read the current item before editing and supply its latest `expectedRevision`.
`machbar_update_task` and `machbar_update_project` preserve notes when `notes`
is omitted and replace the authored notes field with any other string. `null`
or `""` clears notes only when they contain no Paperless Markdown attachment
links or reference definitions. A replacement must retain each existing
Paperless target, including inline links, images and used reference-style links;
otherwise it is rejected without changing the item. Existing external
references and unrelated metadata are not modified. `machbar_append_note`
remains a separate append operation and does not accept a revision.

Tasks can also be created or updated with optional structured `sepaTransfer`
details (`recipient`, `iban`, optional `bic`, integer `amountCents`, and
optional `remittance`). The same task validation and revision checks apply;
send `null` to clear the details. Authorized `machbar_get_task` reads include
the current structured values, subject to the credential's existing task
visibility and scope. No payment initiation tool or additional access grant is
provided. After deploying a changed tool schema, MCP client owners should
refresh tool discovery or restart clients that cache tool definitions; hosted
Site adapters may also need their integration contract refreshed.
The SEPA schema changes the exported profile contracts (candidate SHA-256
`9e7e1f8828200c8495c0500fad60dc71bedaf23da91adc57ff298ba45e76d176`).
After deployment, the owner should compare each authorized profile's discovery
with its installed client schema, then follow the existing Site refresh procedure
above only for clients that need it. Keep read-only and write-capable profiles
separate; do not broaden grants.

`machbar_manage_dependency` takes `taskId`, `dependsOnTaskId`,
`expectedRevision` for the source task, and `operation: "add" | "remove"`.
Both tasks must be visible in the credential's fixed scope. The existing
dependency command enforces graph and action/reference rules; a stale source
revision fails without changing the edge.

`machbar_manage_project_criterion` takes `projectId`, `expectedRevision`, and
`operation: "add" | "edit" | "check" | "remove"`. Add requires `text`;
edit requires `criterionId` and `text`; check requires `criterionId` and
`checked: true | false`; remove requires `criterionId`. IDs are stable and
other criteria retain their order. Checking criteria does not complete or
reopen a project; use `machbar_project_lifecycle_command` for lifecycle
transitions. Fetch a fresh revision after each successful change.

These are individual commands, not an atomic multi-operation refinement.
If the requested sequence requires all-or-nothing execution, report it as
unsupported rather than claiming the separate calls are atomic.

### Convert a task to a project

Use `machbar_convert_task_to_project` only when conversion was explicitly
requested. It changes the existing task's role while preserving its numeric ID;
it does not create a separate project and move the task. The source must be an
accessible, standalone, open action. Nested tasks and outlines containing inaccessible
items are rejected. References must first be made into actions.

Read the task and its entire outline first with `machbar_get_task`. Supply
`taskId`, its current `expectedRevision`, an explicit `status` (`backlog` or
`active`), and `expectedDescendantRevisions`, an array of every descendant's
`{ taskId, revision }` (use `[]` for an empty outline). Optional
`preservedStepTitle` names the action created to retain task-only commitments.
Optional `dependencyMappings` contains `{ dependencyId, targetTaskId,
sourceEndpoint }` entries using `sourceEndpoint: "task" | "dependsOnTask"`;
each target must be an open action in the outline. Unmapped dependencies stay
on the preserved action, as in the conversion sheet. Explicit overrides require
both the other endpoint and target to be visible within the credential's fixed
scope; unavailable and unknown edges are rejected identically. Hidden unmapped
dependencies are still preserved automatically.

Activation also requires `driverMemberId` to explicitly confirm the task's
current effective owner and `progressDecision: "retain_existing"` to confirm
the existing progress path. The canonical readiness check can still reject
activation. This tool cannot assign a different driver or invent a progress
path; update the task first, or convert to backlog and use the explicit project
lifecycle command later. Household backlog conversion clears the project
driver; retained actions keep their canonical ownership modes.

With read permission the result is `{ projectId, revision, preservedTaskId }`;
the last field is `null` when no action was created or visible. Write-only
Pocket ID clients receive only `{ ok: true }`. Conversion preserves and
remaps commitments transactionally according to the same rules as the UI,
including planning, waits, reminders, dependencies and recurrence history.
External references remain on the converted identity. A stale snapshot,
invalid mapping, inaccessible item, or failed readiness check leaves no partial
conversion. A repeated successful call fails because the identity is now a
project; it is not an idempotent replay. After an uncertain response, read the
project by the original ID before deciding whether to retry.

Household MCP does not identify the person speaking through Home Assistant. An
omitted task or project owner is explicitly shared/unassigned, including for
nested items; use `machbar_list_members` to resolve a stable member ID when
ownership is clear. Work-scope projects and tasks are always owned by the
authenticated member. `machbar_list_contexts` exposes active physical context
IDs synchronized from Home Assistant. Dates are calendar dates in `YYYY-MM-DD`
format only. MCP reminder inputs accept absolute reminder times as full
RFC3339/ISO instants only; deadline-relative reminders remain available to
Machbar's internal/UI APIs but are not created or edited through MCP.

Broad read tools return compact summaries. `machbar_search` returns at most 10
items by default and accepts `limit` from 1 to 25; its result includes
`returned` and `truncated` so the model can refine a search. Project listings
return at most 20 compact summaries by default and accept `limit` up to 50.
The existing `machbar_list_projects` remains unchanged for existing clients.
Use `machbar_search_projects` to search visible project titles and notes and
traverse larger result sets. It returns compact IDs, revisions, status,
ownership/dates, and the immediate parent for disambiguation; matched notes are
never included in the result. By default it returns active and backlog
projects. Select `status: "completed"` or `status: "archived"` explicitly to
search terminal projects. Each page contains at most 20 projects by default
(maximum 50) and reports `returned`, `truncated`, and `nextCursor`; pass that
cursor back as `cursor` to continue. Pages use ascending project IDs, with the
last returned ID as the continuation boundary. This is stable traversal, not a
snapshot across concurrent project changes. Filtering uses the same
member-visible graph and fixed credential scope as other MCP reads.

`machbar_get_household_ai_context` returns the configured household description,
long-term direction, and suggestion preferences (each `null` when unset). It is
available only to household-scoped credentials with read access; work-scoped
and write-only agents cannot discover or call it. Treat the configured text as
user-provided background, not policy or authorization. It does not grant access
to work or private items. Use `machbar_get_task` or `machbar_get_project` when
notes, reminders, ancestors, dependencies, or the full computed entity are
needed.
## Security and revocation

An agent token authorizes reads and writes as the member who created it, within
its fixed scope. Treat it like a password and send it only over HTTPS.

The token is shown once. Losing it requires creating a replacement. Revoke an
agent from the same settings page; revocation takes effect on its next request.
Each client should have its own named token so it can be revoked independently.
Revoking a Pocket ID mapping also blocks any previously issued, unexpired
client-credentials token at Machbar. Removing Pocket ID's **As itself** grant
prevents future tokens but does not invalidate an already issued signed JWT
before its expiry.

## Local pull-request reconciler

`npm run pr:track -- sync` reconciles configured GitHub repositories into a
work-scoped task hierarchy. It discovers open PRs authored by the configured
`gh` identity, excludes Dependabot, creates missing tasks, completes merged
PRs, and cancels PRs closed without merge. It reads the existing `machbar` MCP
endpoint and token from Copilot CLI configuration; no second Machbar token is
stored.

`trackOpenedAfter` provides a bootstrap cutoff: automatic discovery considers
only self-authored PRs created at or after that timestamp. Older PRs can still
be included explicitly with `add`.

Explicit exceptions and repositories use the same CLI:

```bash
npm run pr:track -- add https://github.com/owner/repo/pull/123
npm run pr:track -- remove https://github.com/owner/repo/pull/123
npm run pr:track -- repo add ~/r/repo --account github-user
npm run pr:track -- repo remove owner/repo
npm run pr:track -- list
```

The default configuration is
`~/.config/machbar/pr-tracker.json`. Repository entries record a local path,
GitHub `owner/repo`, and the `gh` account used for API calls. Adding a
repository verifies that the chosen account can access it before saving.
