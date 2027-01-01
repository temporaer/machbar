#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
source scripts/agent-env.sh
node -e 'if (process.versions.node.split(".")[0] !== "22") throw new Error("Agent worker requires Node.js 22 on PATH");'
# Resolve from a workspace consumer, rather than importing dist by its file path.
(cd apps/api && node --input-type=module -e 'await import("@machbar/shared"); console.log("Workspace shared import OK");')
python - <<'PY'
import sys
from importlib.metadata import version
from pathlib import Path

assert sys.version_info[:2] == (3, 13), "Agent worker requires Python 3.13"
import pytest
import pytest_homeassistant_custom_component
import homeassistant.core

pins = dict(line.split("==") for line in Path("requirements-test.txt").read_text().splitlines() if "==" in line)
for package in ("pytest", "pytest-homeassistant-custom-component"):
    assert version(package) == pins[package], f"Wrong installed version of {package}"
print(f"Python test imports OK: {sys.executable}, Home Assistant {version('homeassistant')}")
PY
node --input-type=module - <<'JS'
import { chromium } from "@playwright/test";
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.setContent("<title>Machbar bootstrap</title>");
  if (await page.title() !== "Machbar bootstrap") throw new Error("Chromium smoke failed");
  console.log(`Chromium launch OK: ${browser.version()}`);
} finally {
  await browser.close();
}
JS
