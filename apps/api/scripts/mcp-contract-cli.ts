import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildContract, compareContracts, type Contract } from "./mcp-contract-format.js";
import { exportContracts } from "./mcp-contract.js";

const artifact = fileURLToPath(new URL("../../../tests/contracts/mcp-tools.json", import.meta.url));
const serialize = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function readContract(path: string): Contract {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Contract;
  if (parsed.format !== 1 || !parsed.profiles || typeof parsed.profiles !== "object") throw new Error(`Invalid contract: ${path}`);
  const normalized = buildContract(parsed.profiles);
  if (parsed.sha256 !== normalized.sha256) throw new Error(`Invalid contract hash: ${path}`);
  return normalized;
}

async function main() {
  const [command, first, second] = process.argv.slice(2);
  if (command === "export" || command === "check") {
    const output = serialize(buildContract(await exportContracts()));
    if (command === "check") {
      if (readFileSync(artifact, "utf8") !== output) throw new Error("MCP contract artifact is stale; run npm run mcp:export.");
      console.log("MCP contract artifact is current.");
    } else if (first) {
      writeFileSync(first, output);
    } else {
      writeFileSync(artifact, output);
    }
    return;
  }
  if (command === "diff" && first && second) {
    console.log(serialize(compareContracts(readContract(first), readContract(second))).trimEnd());
    return;
  }
  throw new Error("Usage: mcp-contract-cli.ts export [path] | check | diff BASE CANDIDATE");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
