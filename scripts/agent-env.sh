#!/usr/bin/env bash

# Source in each worker shell; setup-shell exports alone do not survive handoff.
machbar_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ ! -x "$machbar_root/.venv/bin/python" ]]; then
  echo "Missing agent Python environment. Run bash scripts/codex-setup.sh during network-enabled setup." >&2
  return 1
fi
export VIRTUAL_ENV="$machbar_root/.venv"
export PATH="$VIRTUAL_ENV/bin:$PATH"
# Keep the matching browser beside the locked Playwright dependency, not in HOME.
export PLAYWRIGHT_BROWSERS_PATH=0
unset machbar_root
