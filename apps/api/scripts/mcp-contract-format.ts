import { createHash } from "node:crypto";

type Tool = Record<string, unknown> & { name: string };
export interface Contract {
  format: 1;
  sha256: string;
  profiles: Record<string, Tool[]>;
}

type Context =
  | "value"
  | "tool"
  | "schema"
  | "schema-map"
  | "schema-string-map"
  | "schema-dependency-map"
  | "schema-or-tuple"
  | "schema-dependency"
  | "schema-set"
  | "schema-enum"
  | "schema-string-set";

function hasPositionalReference(value: unknown, context: Context): boolean {
  if (Array.isArray(value)) {
    return (context === "schema-set" || context === "schema-or-tuple")
      && value.some((item) => hasPositionalReference(item, "schema"));
  }
  if (value === null || typeof value !== "object") return false;
  if (context === "schema-or-tuple" || context === "schema-dependency") context = "schema";
  if (context === "value") return false;
  return Object.entries(value).some(([key, child]) => {
    if (context === "schema" && ["$ref", "$dynamicRef", "$recursiveRef"].includes(key) && typeof child === "string" && child.includes("#")) {
      try {
        const fragment = decodeURIComponent(child.slice(child.indexOf("#") + 1));
        if (fragment.startsWith("/") && fragment.split("/").some((part) => /^\d+$/.test(part))) return true;
      } catch {
        return true;
      }
    }
    return hasPositionalReference(child, childContext(context, key));
  });
}

function canonical(value: unknown, context: Context = "value", preserveSchemaOrder = false): unknown {
  if (Array.isArray(value)) {
    if (context === "schema-set") {
      const items = value.map((item) => canonical(item, "schema", preserveSchemaOrder));
      return preserveSchemaOrder ? items : canonicalSet(items);
    }
    if (context === "schema-enum") {
      const items = value.map((item) => canonical(item, "value", preserveSchemaOrder));
      return preserveSchemaOrder ? items : canonicalSet(items);
    }
    if (context === "schema-string-set" && value.every((item) => typeof item === "string")) {
      return preserveSchemaOrder ? [...value] : [...value].sort();
    }
    if (context === "schema-or-tuple") {
      return value.map((item) => canonical(item, "schema", preserveSchemaOrder));
    }
    if (context === "schema-dependency" && value.every((item) => typeof item === "string")) {
      return preserveSchemaOrder ? [...value] : [...value].sort();
    }
    return value.map((item) => canonical(item, "value", preserveSchemaOrder));
  }
  if (value === null || typeof value !== "object") return value;
  if (context === "schema-or-tuple" || context === "schema-dependency") context = "schema";
  const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, child]) => [key, canonical(child, childContext(context, key), preserveSchemaOrder)] as const);
  return Object.fromEntries(entries);
}

function canonicalSet(values: unknown[]): unknown[] {
  return values.sort((left, right) => {
    const a = JSON.stringify(left);
    const b = JSON.stringify(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function childContext(context: Context, key: string): Context {
  if (context === "tool") {
    return key === "inputSchema" || key === "outputSchema" ? "schema" : "value";
  }
  if (context === "schema-map") return "schema";
  if (context === "schema-string-map") return "schema-string-set";
  if (context === "schema-dependency-map") return "schema-dependency";
  if (context !== "schema") return "value";

  if (key === "dependentRequired") return "schema-string-map";
  if (key === "dependencies") return "schema-dependency-map";
  if (["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"].includes(key)) {
    return "schema-map";
  }
  if (["items", "additionalItems", "prefixItems"].includes(key)) return "schema-or-tuple";
  if (["allOf", "anyOf", "oneOf"].includes(key)) return "schema-set";
  if (key === "enum") return "schema-enum";
  if (["type", "required"].includes(key)) return "schema-string-set";
  if ([
    "additionalProperties", "unevaluatedItems", "unevaluatedProperties", "contains",
    "propertyNames", "not", "if", "then", "else", "contentSchema",
  ].includes(key)) return "schema";
  return "value";
}

export function buildContract(profiles: Record<string, unknown[]>): Contract {
  const profileEntries: Array<[string, Tool[]]> = [];
  const preserveSchemaOrder = Object.values(profiles).some((tools) =>
    tools.some((tool) => hasPositionalReference(tool, "tool")));
  for (const profile of Object.keys(profiles).sort()) {
    const tools = profiles[profile]!.map((item) => canonical(item, "tool", preserveSchemaOrder) as Tool);
    if (tools.some((tool) => !tool || typeof tool.name !== "string")) throw new Error(`Invalid tool in ${profile}`);
    tools.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    if (new Set(tools.map((tool) => tool.name)).size !== tools.length) throw new Error(`Duplicate tool in ${profile}`);
    profileEntries.push([profile, tools]);
  }
  const normalized = Object.fromEntries(profileEntries);
  return { format: 1, sha256: createHash("sha256").update(JSON.stringify(normalized)).digest("hex"), profiles: normalized };
}

export function compareContracts(before: Contract, after: Contract) {
  const profileEntries: Array<[string, { added: string[]; removed: string[]; changed: Array<{ name: string; fields: string[] }> }]> = [];
  for (const profile of [...new Set([...Object.keys(before.profiles), ...Object.keys(after.profiles)])].sort()) {
    const oldList = Object.hasOwn(before.profiles, profile) ? before.profiles[profile]! : [];
    const newList = Object.hasOwn(after.profiles, profile) ? after.profiles[profile]! : [];
    const oldTools = new Map(oldList.map((tool) => [tool.name, tool]));
    const newTools = new Map(newList.map((tool) => [tool.name, tool]));
    const added = [...newTools.keys()].filter((name) => !oldTools.has(name)).sort();
    const removed = [...oldTools.keys()].filter((name) => !newTools.has(name)).sort();
    const changed = [...oldTools.keys()].filter((name) => newTools.has(name)).sort().flatMap((name) => {
      const oldTool = oldTools.get(name)!;
      const newTool = newTools.get(name)!;
      const fields = [...new Set([...Object.keys(oldTool), ...Object.keys(newTool)])]
        .filter((key) => Object.hasOwn(oldTool, key) !== Object.hasOwn(newTool, key)
          || JSON.stringify(oldTool[key]) !== JSON.stringify(newTool[key])).sort();
      return fields.length ? [{ name, fields }] : [];
    });
    if (added.length || removed.length || changed.length || !Object.hasOwn(before.profiles, profile) || !Object.hasOwn(after.profiles, profile)) {
      profileEntries.push([profile, { added, removed, changed }]);
    }
  }
  const profiles = Object.fromEntries(profileEntries);
  return {
    refreshWarranted: Object.keys(profiles).length > 0,
    potentiallyIncompatible: Object.entries(profiles).some(([profile, diff]) =>
      diff.removed.length > 0 || diff.changed.length > 0 || !Object.hasOwn(after.profiles, profile)),
    profiles,
  };
}
