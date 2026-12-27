import { createHash } from "node:crypto";

type Tool = Record<string, unknown> & { name: string };
export interface Contract {
  format: 1;
  sha256: string;
  profiles: Record<string, Tool[]>;
}

type Context = "value" | "tool" | "schema" | "schema-map" | "schema-array";

function canonical(value: unknown, context: Context = "value"): unknown {
  if (Array.isArray(value)) return value.map((item) => canonical(item, context === "schema-array" ? "schema" : "value"));
  if (value === null || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (context === "schema" && key === "required" && Array.isArray(child) && child.every((item) => typeof item === "string")) {
      result[key] = [...child].sort();
    } else {
      let next: Context = "value";
      if (context === "tool" && (key === "inputSchema" || key === "outputSchema")) next = "schema";
      if (context === "schema-map") next = "schema";
      if (context === "schema") {
        if (["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"].includes(key)) next = "schema-map";
        else if (["items", "additionalItems", "additionalProperties", "unevaluatedItems", "unevaluatedProperties", "contains", "propertyNames", "not", "if", "then", "else"].includes(key)) next = "schema";
        else if (["allOf", "anyOf", "oneOf", "prefixItems"].includes(key)) next = "schema-array";
      }
      result[key] = canonical(child, next);
    }
  }
  return result;
}

export function buildContract(profiles: Record<string, unknown[]>): Contract {
  const normalized: Record<string, Tool[]> = {};
  for (const profile of Object.keys(profiles).sort()) {
    const tools = profiles[profile]!.map((item) => canonical(item, "tool") as Tool);
    if (tools.some((tool) => !tool || typeof tool.name !== "string")) throw new Error(`Invalid tool in ${profile}`);
    tools.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    if (new Set(tools.map((tool) => tool.name)).size !== tools.length) throw new Error(`Duplicate tool in ${profile}`);
    normalized[profile] = tools;
  }
  return { format: 1, sha256: createHash("sha256").update(JSON.stringify(normalized)).digest("hex"), profiles: normalized };
}

export function compareContracts(before: Contract, after: Contract) {
  const profiles: Record<string, { added: string[]; removed: string[]; changed: Array<{ name: string; fields: string[] }> }> = {};
  for (const profile of [...new Set([...Object.keys(before.profiles), ...Object.keys(after.profiles)])].sort()) {
    const oldTools = new Map((before.profiles[profile] ?? []).map((tool) => [tool.name, tool]));
    const newTools = new Map((after.profiles[profile] ?? []).map((tool) => [tool.name, tool]));
    const added = [...newTools.keys()].filter((name) => !oldTools.has(name)).sort();
    const removed = [...oldTools.keys()].filter((name) => !newTools.has(name)).sort();
    const changed = [...oldTools.keys()].filter((name) => newTools.has(name)).sort().flatMap((name) => {
      const oldTool = oldTools.get(name)!;
      const newTool = newTools.get(name)!;
      const fields = [...new Set([...Object.keys(oldTool), ...Object.keys(newTool)])]
        .filter((key) => JSON.stringify(oldTool[key]) !== JSON.stringify(newTool[key])).sort();
      return fields.length ? [{ name, fields }] : [];
    });
    if (added.length || removed.length || changed.length || !(profile in before.profiles) || !(profile in after.profiles)) {
      profiles[profile] = { added, removed, changed };
    }
  }
  return {
    refreshWarranted: Object.keys(profiles).length > 0,
    potentiallyIncompatible: Object.entries(profiles).some(([profile, diff]) =>
      diff.removed.length > 0 || diff.changed.length > 0 || !(profile in after.profiles)),
    profiles,
  };
}
