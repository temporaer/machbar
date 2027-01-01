#!/usr/bin/env bash
set -euo pipefail

# Common network-enabled setup for Codex and Copilot.
#
# This runs in Codex cloud's network-enabled setup phase. The agent loop itself
# runs with networking DISABLED, so every dependency the offline loop needs must
# be installed here. The script is idempotent and safe to re-run.

cd "$(dirname "${BASH_SOURCE[0]}")/.."

node -e 'if (process.versions.node.split(".")[0] !== "22") { console.error("Agent setup requires Node.js 22 on PATH."); process.exit(1); }'
if (( $(npm --version | cut -d. -f1) < 10 )); then
  echo "Agent setup requires npm 10 or newer." >&2
  exit 1
fi

python="${MACHBAR_PYTHON:-python3.13}"
if ! command -v "$python" >/dev/null; then
  echo "Agent setup requires Python 3.13; provide it on PATH or set MACHBAR_PYTHON to its executable." >&2
  exit 1
fi
"$python" -c 'import sys; assert sys.version_info[:2] == (3, 13), "Agent setup requires Python 3.13."'
"$python" -m venv .venv
.venv/bin/python -c 'import sys; assert sys.version_info[:2] == (3, 13), "Stale .venv: remove it and rerun setup with Python 3.13."'
source scripts/agent-env.sh

npm ci
npm run build -w @machbar/shared
python -m pip install -r requirements-test.txt
npx --no-install playwright install --with-deps chromium
bash scripts/agent-smoke.sh

echo "Setup complete. In each new agent shell: source scripts/agent-env.sh"
