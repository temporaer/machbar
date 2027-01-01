import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "machbar-bootstrap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "apps/api"), { recursive: true });
  mkdirSync(join(root, "bin"));
  for (const name of ["codex-setup.sh", "agent-env.sh", "agent-smoke.sh", "verify.sh"]) {
    copyFileSync(new URL(name, import.meta.url), join(root, "scripts", name));
  }
  const log = join(root, "commands");
  function stub(name, body) {
    writeFileSync(join(root, "bin", name), `#!/usr/bin/env bash\nset -e\n${body}\n`, { mode: 0o755 });
  }
  stub("node", `
echo "node:$*:$PWD:\${PLAYWRIGHT_BROWSERS_PATH:-unset}" >> "$LOG"
if [[ "$1" == "-e" && "$2" == *"process.versions"* ]]; then
  exec "$REAL_NODE" -e "Object.defineProperty(process.versions, 'node', { value: '\${NODE_VERSION:-22.0.0}' }); $2"
fi
cat >/dev/null
if [[ "$*" == *"@machbar/shared"* ]]; then [[ "\${FAIL_STAGE:-}" != "shared" ]]; exit; fi
[[ "\${FAIL_STAGE:-}" != "browser" ]]`);
  stub("npm", `
if [[ "$1" == "--version" ]]; then echo "\${NPM_VERSION:-10.0.0}"; exit; fi
echo "npm:$*:$PWD" >> "$LOG"
[[ "\${FAIL_STAGE:-}" != "npm" ]]`);
  stub("npx", `
echo "npx:$*:\${PLAYWRIGHT_BROWSERS_PATH:-unset}" >> "$LOG"
[[ "\${FAIL_STAGE:-}" != "install-browser" ]]`);
  stub("python3.13", `
echo "host-python:$*" >> "$LOG"
if [[ "$1" == "-c" ]]; then
  [[ "\${PYTHON_VERSION:-3.13}" == "3.13" ]] || { echo "Agent setup requires Python 3.13." >&2; exit 1; }
else
  mkdir -p .venv/bin
  cp "$FIXTURE/bin/venv-python" .venv/bin/python
fi`);
  stub("venv-python", `
echo "venv-python:$*:\${VIRTUAL_ENV:-unset}" >> "$LOG"
if [[ "$1" == "-c" ]]; then
  [[ "\${VENV_VERSION:-3.13}" == "3.13" ]] || { echo "Stale .venv" >&2; exit 1; }
  exit
fi
if [[ "$1" == "-" ]]; then
  cat >/dev/null
  [[ "\${FAIL_STAGE:-}" != "python-smoke" ]] || exit 1
fi
[[ "\${FAIL_STAGE:-}" != "python" ]]`);
  stub("python", 'echo "Ambient Python must not be used" >&2; exit 99');
  return {
    root,
    run(script = "codex-setup.sh", extra = {}) {
      return spawnSync("bash", [join(root, "scripts", script)], {
        cwd: tmpdir(),
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${root}/bin:/usr/bin:/bin`,
          LOG: log,
          FIXTURE: root,
          REAL_NODE: process.execPath,
          MACHBAR_PYTHON: "python3.13",
          ...extra,
        },
      });
    },
    commands: () => readFileSync(log, "utf8"),
  };
}

test("setup and repeated fresh-shell smoke use the persisted Python and browser location", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 2; i++) {
    const setup = f.run();
    assert.equal(setup.status, 0, setup.stderr);
    const smoke = f.run("agent-smoke.sh", { HOME: join(f.root, "different-home") });
    assert.equal(smoke.status, 0, smoke.stderr);
  }
  const commands = f.commands();
  assert.match(commands, /npm:ci:/);
  assert.match(commands, /npm:run build -w @machbar\/shared:/);
  assert.match(commands, /venv-python:-m pip install -r requirements-test.txt:/);
  assert.match(commands, /npx:--no-install playwright install --with-deps chromium:0/);
  assert.match(commands, /node:--input-type=module -e .*@machbar\/shared.*\/apps\/api:0/);
  assert.ok(commands.indexOf("npm:ci:") < commands.indexOf("npm:run build"));
  assert.ok(commands.indexOf("npm:run build") < commands.indexOf("venv-python:-m pip"));
  assert.ok(commands.indexOf("npx:") < commands.indexOf("Workspace shared import OK"));
  const verify = f.run("verify.sh");
  assert.equal(verify.status, 0, verify.stderr);
  assert.match(f.commands(), /venv-python:-m pytest:/);
});

for (const [label, env, message] of [
  ["Node", { NODE_VERSION: "20.0.0" }, /requires Node.js 22/],
  ["npm", { NPM_VERSION: "9.0.0" }, /requires npm 10/],
  ["Python", { PYTHON_VERSION: "3.12" }, /requires Python 3.13/],
  ["missing interpreter", { MACHBAR_PYTHON: "missing-python" }, /requires Python 3.13/],
]) {
  test(`unsupported ${label} fails before dependency installation`, (t) => {
    const f = fixture(t);
    const result = f.run("codex-setup.sh", env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.doesNotMatch(f.commands(), /npm:ci:|npx:|venv-python:/);
  });
}

for (const stage of ["npm", "python", "install-browser", "shared", "python-smoke", "browser"]) {
  test(`setup propagates ${stage} failure without declaring readiness`, (t) => {
    const f = fixture(t);
    const result = f.run("codex-setup.sh", { FAIL_STAGE: stage });
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /Setup complete/);
    if (stage === "npm") assert.doesNotMatch(f.commands(), /venv-python:-m|npx:/);
    if (stage === "python") assert.doesNotMatch(f.commands(), /npx:/);
    if (stage === "install-browser") assert.doesNotMatch(f.commands(), /Workspace shared import OK/);
  });
}

test("worker smoke and verifier reject missing persisted setup rather than ambient Python", (t) => {
  const f = fixture(t);
  for (const script of ["agent-smoke.sh", "verify.sh"]) {
    const result = f.run(script);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Missing agent Python environment/);
    assert.doesNotMatch(result.stderr, /Ambient Python/);
  }
});

test("stale persisted interpreter fails before installing dependencies", (t) => {
  const f = fixture(t);
  const result = f.run("codex-setup.sh", { VENV_VERSION: "3.12" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Stale .venv/);
  assert.doesNotMatch(f.commands(), /npm:ci:|venv-python:-m|npx:/);
});
