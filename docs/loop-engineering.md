# Loop engineering

This repository is wired for an autonomous **verify-until-green** agent loop.
Two halves make it work: a local/CI verifier that the project owns, and an
**off-the-shelf** outer loop that reviews PRs and pushes fixes.

## Inner loop: the verifier

- `npm run verify` runs, failing fast and in CI order: architecture checks,
  `@machbar/shared` build, MCP contract freshness, typecheck, tests, and the production build.
- `bash scripts/verify.sh` (also `npm run verify:all`) runs `npm run verify`
  followed by `python -m pytest` for the Home Assistant integration.
- No externally running server is needed: vitest is in-process, the API uses an
  embedded `better-sqlite3` file, and the Python tests use the in-process
  `pytest-homeassistant-custom-component` harness. The Python cross-runtime tests additionally self-start a disposable built Node
  API over loopback. Playwright self-starts a separate disposable API using
  `playwright.config.ts` and runs in its own parallel CI job.
- `scripts/codex-setup.sh` is the common network-enabled bootstrap for Codex
  and `.github/workflows/copilot-setup-steps.yml`. It checks Node 22/npm 10+
  and Python 3.13, runs `npm ci`, builds shared, installs `requirements-test.txt`
  in `.venv`, and installs Playwright Chromium with OS dependencies. It ends
  with real workspace/Python imports and a headless Chromium launch.
  Re-running it is safe; do not run it inside every focused test.
- Tests that need a real loopback socket (e.g. the MCP OAuth JWKS server) are
  skipped under `CODEX_SANDBOX_NETWORK_DISABLED=1` and are covered by CI
  instead. Do not try to make them pass inside the offline sandbox.

### Agent setup and execution handoff

From the repository root during **network-enabled setup**:

```bash
bash scripts/codex-setup.sh
```

The host must supply Node 22, npm 10+ and Python 3.13 before this command.
Copilot selects them using the existing setup-node/setup-python Actions.
For an owner-controlled Codex environment, select Node 22 and Python 3.13 in
that environment's supported runtime/image settings, and set its setup command
to `bash scripts/codex-setup.sh`. If Python is not named `python3.13`, set
`MACHBAR_PYTHON` to the absolute Python 3.13 executable in the setup environment.
The script does not install a runtime provider or downgrade the pinned HA
dependencies to accommodate Python 3.12. If that host cannot provide Python
3.13, or cannot install Playwright's Linux system dependencies (root/sudo), the
owner must supply a compatible image; setup fails rather than declaring ready.
No live environment settings or authentication are changed by repository setup.

In **each fresh execution shell**, from the repository root:

```bash
source scripts/agent-env.sh
bash scripts/agent-smoke.sh
npm test -w @machbar/api -- tests/agenda.test.ts
python -m pytest tests/test_calendar_bridge.py
```

Then use `bash scripts/verify.sh` for the full Node/Python loop and
`npm run build && npm run test:e2e` for desktop/mobile Chromium contracts when
loopback is allowed. `verify.sh` and `agent-smoke.sh` source the environment
themselves, even when invoked by absolute path from another directory. Neither
installs dependencies or downloads browsers. `npm run test:bootstrap` tests
runtime rejection, fail-fast installation and fresh-shell selection using
temporary command fixtures; these do not substitute for the real smoke check.

`.venv` selects the actual Python used by tests, independent of ambient
`python`. `PLAYWRIGHT_BROWSERS_PATH=0` keeps Chromium inside the installed
Playwright package under `node_modules`, avoiding a setup-user HOME cache
handoff. Preserve the checkout location, `.venv`, `node_modules` (including its
browser), generated shared `dist`, and the host's Node/Python runtimes and OS
libraries into execution. Venvs are not portable between different paths/images.
All generated artifacts remain ignored; none are committed.

The Copilot workflow persists the venv PATH and browser selection using
`GITHUB_PATH`/`GITHUB_ENV`, checks that a subsequent step selects that Python,
smoke-tests with a different HOME, and runs focused real API/Python tests.
Normal CI retains its independent Node/Python and desktop/mobile lanes; the
browser lane also uses the repository-local browser. These verify their runners,
not a separate owner-controlled agent. Setup-shell PATH/exports and Actions caches alone do
not prove they reached an offline worker. A separate worker must source the
environment and pass the real smoke check there. If a platform does not
preserve these files/runtimes, the owner must configure its supported setup
handoff or image and rerun smoke in execution; a successful hosted setup is
not evidence that all agent environments are fixed. The setup workflow only
becomes automatic for Copilot once merged onto the default branch.

## Test execution

API and web suites use at most two Vitest workers. To compare worker counts on
another machine, run `VITEST_MAX_WORKERS=1 npm test` and
`VITEST_MAX_WORKERS=2 npm test` sequentially with the same code and dependencies.
Keep Vitest's per-file isolation enabled.

Web tests use jsdom by default. Add pure tests to `nodeTests` in
`apps/web/vitest.config.ts` to run them in Node without the DOM setup file.
Browser storage, React rendering, and interaction tests stay in the DOM project.
Both projects are included in the normal test and watch commands.

API global setup runs the real migrations once per Vitest invocation and writes
an unseeded database image in a temporary directory. `createTestDatabase()`
restores a separate in-memory connection for each fixture and enables foreign
keys. HTTP fixtures build the full Fastify app on that database; domain tests
can import the database helper directly. Seed data is applied only when requested.
Migration tests continue constructing historical databases and applying SQL
directly. The template is rebuilt for every invocation and watch rerun, and removed at
teardown.

Verification builds shared once before typechecking and testing, then runs
`build:apps`. The standalone `npm run build` still builds shared first.

## Outer loop: review and fix (off-the-shelf)

The review -> fix loop is **not** a repository-maintained workflow. Hand-rolling
a security-sensitive Action to call a model, resolve threads, and push commits
duplicates products that already do this well and is not worth maintaining.
Pick one of the following, in rough order of least to most setup:

1. **Codex cloud review + `@codex fix it` (recommended).**
   - Enable Codex **auto-review on every PR** once in the Codex cloud UI. Codex
     then posts a review on each new PR automatically.
   - To apply fixes, comment `@codex fix it` on the review (or on a specific
     review comment). Codex addresses the feedback and pushes to the PR branch.
   - This needs no repository workflow and no `OPENAI_API_KEY` secret in the
     repo; auth lives in the Codex cloud connection.

2. **This app's Agent merge.**
   - For a single PR, enable Agent merge to shepherd it: it addresses review
     comments, fixes failing CI, and resolves conflicts on that PR. It is a
     per-PR tool rather than a durable repo-level loop.

3. **A GitHub App for fully automatic review + fix.**
   - Install an app such as CodeRabbit, Qodo Merge, or Ellipsis if you want
     automatic review and fix-up on every PR without a per-PR trigger. These
     are maintained externally and handle the security-sensitive parts for you.

Whichever path you choose, the **inner loop still gates everything**: a fix is
only good once `bash scripts/verify.sh` is green (see `AGENTS.md` ->
"Running the loop" for the Definition of Done and iteration cap).

## Contract-first verification

Before changing behavior, write a small scenario matrix derived from the domain
contract. Record the invariant, relevant inputs/identities/states/event orders,
public entry and error paths, expected visible/persisted effects, and test layer.
Use working notes or PR validation; this is reasoning evidence, not a new artifact
or a demand for every possible combination. Simple changes need only a few lines.

Select dimensions according to the actual risk:

| Failure class | Counterexamples and assertions to consider |
| --- | --- |
| Authorization / data exposure | Read, preview, commit, replay and early stale/validation errors; owner, other and unknown viewer; task/project/ancestor owners differing; both work scope and durable privacy. Assert sensitive response fields are absent and rejected writes leave data, activity/outbox and notifications unchanged. A status code alone is insufficient. |
| Retry / operation identity | Two identical intents, both responses lost after commit, reversed retry order, a new identical caller, navigation away/back, and success followed by a deliberate new creation. Assert each caller recovers its own result and emits effects once. Identity follows the logical operation, not payload equality or FIFO position. |
| State / concurrency | Save versus refresh versus open interaction in relevant orders; removed/promoted/new descendants; equal-revision derived changes; stale/network failures and eventual release. Assert uniqueness, current values and membership, preserved drafts/focus/placement as applicable, and recovery. |
| Lifecycle / representation | Active, deferred, completed, archived, converted and deleted states relevant to the change. Existing IDs can change roles. Test the public projection/response a caller consumes, not merely row existence. |
| Persistence / migration | Upgrade with existing data, rollback, restart/restore as relevant; SQL plus snapshot/journal chain; generation of the next migration. Applying today's SQL alone does not validate future schema generation. |
| UI / environment | Actual production providers/routing, touch CSS and focus transitions. Identify extra capabilities supplied by wrappers/mocks. Use real app/browser checks for boundaries those fixtures cannot establish. |

Add the highest-risk counterexamples before implementing the fix. Demonstrate
that a regression rejects the faulty revision or a small equivalent mutation;
this establishes that scenario's sensitivity, not completeness of the matrix.
For new behavior, state positive and negative invariants independently of the new
code. A mocked API response must be backed by a real serialized contract test
when its shape/meaning is what the change relies on, including error variants.

After the code is green, revisit the matrix and inspect adjacent callers and
all early exits. Ask which plausible input/state/order the current tests still
assume away. Add relevant missing cases, or state the remaining limitation and
its consequence. Do not change an invariant merely to accommodate the proposed
implementation without a domain reason. Keep external review as an independent
check; this pass does not replace it.

In PR validation, name the invariant and counterexamples, the evidence that the
regression was sensitive, and what remains untested. Classify findings honestly:
pre-existing app bug, bug introduced by this implementation, or verification-only
change. Report test counts/coverage as measurements; do not infer absence of
production bugs or complete failure-class coverage from them.

## Failure-class verification

The fast loop includes complementary contracts:

- `apps/api/tests/effective-deferral.test.ts` exercises mixed task/project
  ancestry, selected-project readiness, privacy-sensitive projections, and
  deadline and reconsideration attention under deferral.
- `tests/contracts/activation.test.ts` exercises the real web API transport and
  stale-write handling against the full Fastify app with migrated, isolated
  SQLite databases. Only `fetch` is bridged to `app.inject`; there are no canned
  HTTP responses or mocked domain functions. It covers explicit activation,
  unchanged parked data, reminders, recurrence, conversion and stale
  refresh/retry. Run it with
  `npm run test:contracts`. The existing web Vitest run includes a Node contract
  project using the API's shared migration template setup. Cross-package tests
  live outside production sources and have `tests/contracts/tsconfig.json`,
  included in the root typecheck command; application tsconfigs remain unchanged.
- Server-confirmed action tests cover pending writes, duplicate commands,
  unchanged values before confirmation, errors and successful invalidation.
  `apps/web/src/lib/queryClient.test.ts` covers pre-write GET completion in both
  orders, shared external trailing reads, removed/replaced query identity and
  access-error eviction versus ordinary network errors. There is deliberately
  no optimistic rollback, interaction lease or timed-placement acceptance
  matrix: those product guarantees were explicitly removed. Fresh responses
  remain authoritative for hierarchy, membership and derived fields.

These tests run in the existing `npm test` and CI jobs, without a browser or a
listening server. Database equality compares SHA-256 digests of the complete
serialized database, avoiding expensive assertion diffs over every byte.
The matrices cover these operations and sequences, not every authorization or
concurrency behavior in the application. Add a dimension when domain behavior
requires it; do not multiply unrelated combinations for coverage counts.

For bug fixes, show that the regression fails against the original bug or a
small equivalent mutation before recording its green result. A manually chosen
fixture that passes only the new implementation is insufficient evidence on its
own. PR validation should name the affected invariant, tested identities/error
variants/event orders and remaining browser-only limitations. Mobile CSS,
browser focus/layout and physical on-screen keyboards remain outside this fast
suite and need a separate browser/device check.

## Production-boundary gap closure

- API write matrices now include final mutations, destructive operations,
  destinations/dependencies, actual authenticated sessions and spoofed actors.
  Rejected writes must return an error before changing database state or
  publishing events. The original code failed eight final-write matrix cases
  and fifteen destructive/session cases; these were real behavioral failures.
- `tests/contracts/retries.test.ts` drops real successful API responses after
  commit. Both ordinary task/project retries duplicated work before the receipt
  fix. The test also protects deliberate subsequent and simultaneous creations.
- `apps/api/tests/recovery.test.ts` uses persistent SQLite: pre-receipt upgrade,
  repeated migration, reopen, online backup/restore and a real killed writer
  process. `representative-load.test.ts` exercises 1000 tasks through reads and
  a write with a bounded graph-load budget. This is a functional scale check,
  not a production capacity or tail-latency benchmark.
- `tests/e2e/core.spec.ts` runs fourteen real-browser cases (seven scenarios × desktop
  and mobile Chromium): visible/tappable completion, dialog focus restoration,
  two live sessions with stale writes and offline reconnection, Discussion live
  contents actual service-worker activation/control, and both creation forms retrying a
  committed response lost by the browser. Any page exception
  fails its test. Discussion failed with a real missing-provider exception before
  the fix. Run `npm run build && npm run test:e2e`. The server uses a disposable
  temporary database and never reuses a developer server. CI installs Chromium
  dependencies and retains failure traces.
- `tests/test_live_api_contract.py` exercises the packaged Python HTTP client
  against the built Node API on an ephemeral loopback port, with real pairing,
  context snapshots, request leasing/completion and invalid credentials. Run
  after `npm run build`; the full verifier already builds before pytest. These
  tests skip in the offline sandbox and run in normal CI. No cloud AI or actual
  household account is contacted.

Boundaries that still need a staging/device exercise: real Pocket ID redirects,
real push-provider/device receipt and OS notification clicks, live Home Assistant
AI/calendar services, Paperless credentials, physical keyboards and non-Chromium
browsers. Mocked/provider-specific existing tests plus the loopback/browser
contracts do not prove those deployed services are healthy. Cross-runtime tests
use the real HTTP client but supply a fixture analysis result; they do not grade
AI output quality. Ordinary creation replay covers task/project root POSTs and
retry within the current client runtime; batch endpoints and capture recovery
across a page reload are not claimed as covered retry contracts.

### Android capture and Share device checklist

Run separately in Android Chrome and the installed PWA on a test account.
Record device, Android/Chrome and keyboard versions, build, locale, theme and
results. A Chromium viewport resize is **not** physical keyboard evidence.

1. Open Quick Add from Inbox and from a project. Focus the title, enter long
   multiline notes, expand member, context and planning controls, rotate and
   scroll. Keep the keyboard open. Check the cursor, mode buttons, Close and
   Create remain reachable. Confirm once and check the destination.
2. Keep a task draft with modifiers, switch to Material, focus destination
   search, select a nested result and check the breadcrumb. Return to Direct
   and back. Verify both drafts, then save with the keyboard visible. Check
   that only a reference appears. Repeat with a removed or moved folder:
   require a new choice, with no upload or fallback.
3. Paste multiple paragraphs in Text / AI. Open Photo / file, crop a photo,
   close the nested sheet and check focus. Remove or replace the attachment.
   Compare manual attachment with explicit processing; verify no inferred task
   is created before review. Interrupt connectivity and retry once.
4. Share a link, text and file from Android. Check no keyboard opens on
   arrival or recent selection. Open search, edit source and annotation, and
   verify the current header action stays visible. Exercise note append and
   a calendar conflict. Repeat with DE/EN, light/dark and TalkBack.

Review follow-up contracts also cover caller-owned retry identity (including
reverse-order retries and a new identical form while another result is unknown),
role-converted receipt results, and migration snapshot drift. The creation APIs require an explicit
CreationIntent at compile time, so new production callers must choose their
operation lifetime rather than inheriting an implicit payload queue.
