import { describe, expect, it } from "vitest";
import { buildContract, compareContracts } from "../scripts/mcp-contract-format.js";

describe("MCP contract comparison", () => {
  const tool = { name: "read", description: "Read", inputSchema: { type: "object", required: ["a", "b"], properties: { a: { type: "string" }, b: { type: "number" } } }, annotations: { readOnlyHint: true } };

  it("normalizes object, tool and required-property ordering without discarding array semantics", () => {
    const first = buildContract({ profile: [tool, { name: "other", inputSchema: {} }] });
    const second = buildContract({ profile: [{ inputSchema: {}, name: "other" }, { ...tool, inputSchema: { properties: { b: { type: "number" }, a: { type: "string" } }, required: ["b", "a"], type: "object" } }] });
    expect(first).toEqual(second);
    expect(compareContracts(first, second).refreshWarranted).toBe(false);
    expect(buildContract({ profile: [{ ...tool, examples: [1, 2] }] })).not.toEqual(buildContract({ profile: [{ ...tool, examples: [2, 1] }] }));
    expect(buildContract({ profile: [{ ...tool, inputSchema: { default: { required: ["a", "b"] } } }] }))
      .not.toEqual(buildContract({ profile: [{ ...tool, inputSchema: { default: { required: ["b", "a"] } } }] }));
  });

  it("normalizes set-like keywords in nested schemas but preserves tuple and value order", () => {
    const first = JSON.parse(`{
      "profile": [{
        "name": "machbar_append_note",
        "inputSchema": {
          "type": "object",
          "properties": {
            "entityType": { "type": ["string", "null"], "enum": ["task", "project"] },
            "nested": {
              "allOf": [
                { "required": ["first", "second"], "properties": { "value": { "enum": ["a", "b"] } } },
                { "type": ["object", "null"] }
              ],
              "dependentRequired": { "first": ["second", "third"] },
              "items": { "properties": { "itemType": { "enum": ["first", "second"] } } },
              "additionalItems": { "type": ["array", "object"] },
              "properties": { "legacyTuple": { "items": [{ "enum": ["first", "second"] }, { "type": "string" }] } },
              "prefixItems": [{ "enum": ["left", "right"] }, { "type": "string" }]
            }
          }
        }
      }]
    }`);
    const reordered = JSON.parse(`{
      "profile": [{
        "name": "machbar_append_note",
        "inputSchema": {
          "properties": {
            "nested": {
              "prefixItems": [{ "enum": ["right", "left"] }, { "type": "string" }],
              "dependentRequired": { "first": ["third", "second"] },
              "items": { "properties": { "itemType": { "enum": ["second", "first"] } } },
              "additionalItems": { "type": ["object", "array"] },
              "properties": { "legacyTuple": { "items": [{ "enum": ["second", "first"] }, { "type": "string" }] } },
              "allOf": [
                { "type": ["null", "object"] },
                { "properties": { "value": { "enum": ["b", "a"] } }, "required": ["second", "first"] }
              ]
            },
            "entityType": { "enum": ["project", "task"], "type": ["null", "string"] }
          },
          "type": "object"
        }
      }]
    }`);
    expect(buildContract(first)).toEqual(buildContract(reordered));
    expect(compareContracts(buildContract(first), buildContract(reordered)).refreshWarranted).toBe(false);

    const changedAllowedValues = JSON.parse(JSON.stringify(reordered));
    changedAllowedValues.profile[0].inputSchema.properties.entityType.enum = ["project", "story"];
    expect(buildContract(first).sha256).not.toBe(buildContract(changedAllowedValues).sha256);

    const ordered = JSON.parse(JSON.stringify(first));
    ordered.profile[0].inputSchema.properties.nested.prefixItems.reverse();
    expect(buildContract(first).sha256).not.toBe(buildContract(ordered).sha256);
    ordered.profile[0].inputSchema.properties.nested.prefixItems = first.profile[0].inputSchema.properties.nested.prefixItems;
    const reorderedLegacyTuple = JSON.parse(JSON.stringify(first));
    reorderedLegacyTuple.profile[0].inputSchema.properties.nested.properties.legacyTuple.items.reverse();
    expect(buildContract(first).sha256).not.toBe(buildContract(reorderedLegacyTuple).sha256);
    ordered.profile[0].examples = [{ sequence: [1, 2] }];
    const reorderedExamples = JSON.parse(JSON.stringify(ordered));
    reorderedExamples.profile[0].examples[0].sequence.reverse();
    expect(buildContract(ordered).sha256).not.toBe(buildContract(reorderedExamples).sha256);
  });

  it("preserves schema set order when a positional reference can address it", () => {
    const contract = (keyword: string, ref: string | undefined, reverse: boolean) => buildContract({
      p: [{
        name: "choice",
        inputSchema: {
          definitions: {
            "nested/choice": { [keyword]: reverse ? [{ type: "number" }, { type: "string" }] : [{ type: "string" }, { type: "number" }] },
          },
          properties: { value: ref ? { $ref: ref } : { type: "boolean" } },
        },
      }],
    });

    for (const keyword of ["anyOf", "allOf", "oneOf"]) {
      for (const ref of [
        `#/definitions/nested~1choice/${keyword}/0`,
        `#%2Fdefinitions%2Fnested~1choice%2F${keyword}%2F%30`,
      ]) {
        const before = contract(keyword, ref, false);
        const after = contract(keyword, ref, true);
        expect(before.sha256).not.toBe(after.sha256);
        expect(compareContracts(before, after).profiles.p?.changed).toEqual([{ name: "choice", fields: ["inputSchema"] }]);
        expect(compareContracts(before, before).refreshWarranted).toBe(false);
      }
      for (const ref of [undefined, "#/definitions/nested~1choice"]) {
        const before = contract(keyword, ref, false);
        const after = contract(keyword, ref, true);
        expect(before.sha256).toBe(after.sha256);
        expect(compareContracts(before, after).refreshWarranted).toBe(false);
      }
    }

    const schema = (values: string[]) => buildContract({ p: [{
      name: "enum",
      inputSchema: { properties: { kind: { enum: values }, selected: { $ref: "#/properties/kind/enum/0" } } },
    }] });
    expect(schema(["a", "b"]).sha256).not.toBe(schema(["b", "a"]).sha256);

    const external = (ref: string, values: string[]) => buildContract({ p: [
      { name: "target", inputSchema: { required: values, dependencies: { field: values } } },
      { name: "source", inputSchema: { properties: { nested: { $ref: ref } } } },
    ] });
    for (const ref of ["other.json#/required/0", "#%2Frequired%2F%30", "#/%invalid"]) {
      expect(external(ref, ["a", "b"]).sha256).not.toBe(external(ref, ["b", "a"]).sha256);
    }
  });

  it("ignores reference-shaped literal data when normalizing schema sets", () => {
    const literal = { $ref: "#/ordinary/0", $dynamicRef: "#/%invalid", $recursiveRef: "#/ordinary/1" };
    const cases = [
      { annotations: { metadata: literal } },
      { inputSchema: { default: literal } },
      { inputSchema: { examples: [literal] } },
      { inputSchema: { const: literal } },
      { inputSchema: { enum: [literal, { other: [literal] }] } },
      { inputSchema: { properties: { nested: { examples: [literal] } } } },
      { outputSchema: { default: literal } },
    ];
    for (const extra of cases) {
      const contract = (values: string[]) => buildContract({ p: [
        { name: "literal", inputSchema: {}, ...extra },
        { name: "unordered", inputSchema: { properties: { kind: { enum: values } } } },
      ] });
      const before = contract(["a", "b"]);
      const after = contract(["b", "a"]);
      expect(before.sha256).toBe(after.sha256);
      expect(compareContracts(before, after).refreshWarranted).toBe(false);
    }

    const contract = (value: object) => buildContract({ p: [{ name: "literal", inputSchema: { default: value } }] });
    const before = contract(literal);
    expect((before.profiles.p![0]!.inputSchema as { default: unknown }).default).toEqual(literal);
    expect(compareContracts(before, contract({ ...literal, $ref: "#/ordinary/2" })).refreshWarranted).toBe(true);
  });

  it("detects real positional references inside schema containers", () => {
    const wrappers: Array<(schema: object) => object> = [
      (schema) => ({ properties: { nested: schema } }),
      (schema) => ({ definitions: { nested: schema } }),
      (schema) => ({ dependentSchemas: { nested: schema } }),
      (schema) => ({ dependencies: { nested: schema } }),
      (schema) => ({ items: [schema] }),
      (schema) => ({ prefixItems: [schema] }),
      (schema) => ({ anyOf: [schema] }),
      (schema) => ({ additionalProperties: schema }),
    ];
    for (const wrap of wrappers) {
      for (const keyword of ["$ref", "$dynamicRef", "$recursiveRef"]) {
        for (const ref of ["#%2Fdefinitions%2Fchoice%2FanyOf%2F%30", "#/%invalid"]) {
          const contract = (reverse: boolean) => buildContract({ p: [{
            name: "nested",
            inputSchema: {
              definitions: { choice: { anyOf: reverse ? [{ type: "number" }, { type: "string" }] : [{ type: "string" }, { type: "number" }] } },
              properties: { reference: wrap({ [keyword]: ref }) },
            },
          }] });
          const before = contract(false);
          const after = contract(true);
          expect(before.sha256).not.toBe(after.sha256);
          expect(compareContracts(before, after).refreshWarranted).toBe(true);
        }
      }
    }

    const contract = (values: string[]) => buildContract({ p: [{
      name: "output",
      inputSchema: { enum: values },
      outputSchema: { properties: { value: { $ref: "#/properties/value/0" } } },
    }] });
    expect(contract(["a", "b"]).sha256).not.toBe(contract(["b", "a"]).sha256);
  });

  it("retains own __proto__ keys in schema values, profile names and diffs", () => {
    const beforeInput = JSON.parse(`{"properties":{"ordinary":{"type":"string"},"__proto__":{"enum":["task","project"]}},"default":{"__proto__":{"sequence":[1,2]}}}`);
    const reorderedInput = JSON.parse(`{"default":{"__proto__":{"sequence":[1,2]}},"properties":{"__proto__":{"enum":["project","task"]},"ordinary":{"type":"string"}}}`);
    const changedInput = JSON.parse(`{"properties":{"ordinary":{"type":"string"},"__proto__":{"enum":["task","story"]}},"default":{"__proto__":{"sequence":[1,2]}}}`);
    const removedInput = JSON.parse(`{"properties":{"ordinary":{"type":"string"}},"default":{"__proto__":{"sequence":[1,2]}}}`);
    const before = buildContract(JSON.parse(JSON.stringify({ profile: [{ name: "proto", inputSchema: beforeInput }] })));
    const reordered = buildContract(JSON.parse(JSON.stringify({ profile: [{ name: "proto", inputSchema: reorderedInput }] })));
    expect(before).toEqual(reordered);
    const canonicalSchema = before.profiles.profile![0]!.inputSchema as { properties: Record<string, unknown>; default: Record<string, unknown> };
    expect(Object.hasOwn(canonicalSchema.properties, "__proto__")).toBe(true);
    expect(Object.hasOwn(canonicalSchema.default, "__proto__")).toBe(true);

    const changed = buildContract(JSON.parse(JSON.stringify({ profile: [{ name: "proto", inputSchema: changedInput }] })));
    const changedDiff = compareContracts(before, changed);
    expect(changedDiff.refreshWarranted).toBe(true);
    expect(changedDiff.profiles.profile?.changed).toEqual([{ name: "proto", fields: ["inputSchema"] }]);
    const removed = buildContract(JSON.parse(JSON.stringify({ profile: [{ name: "proto", inputSchema: removedInput }] })));
    const removedDiff = compareContracts(before, removed);
    expect(removedDiff.refreshWarranted).toBe(true);
    expect(removedDiff.profiles.profile?.changed).toEqual([{ name: "proto", fields: ["inputSchema"] }]);

    const protoProfile = JSON.parse('{"__proto__":[{"name":"proto","inputSchema":{}}]}');
    const protoContract = buildContract(protoProfile);
    expect(Object.hasOwn(protoContract.profiles, "__proto__")).toBe(true);
    const removedProfile = compareContracts(protoContract, buildContract({}));
    expect(Object.hasOwn(removedProfile.profiles, "__proto__")).toBe(true);
    expect(removedProfile.profiles["__proto__"]?.removed).toEqual(["proto"]);

    const constructorProfile = buildContract(JSON.parse('{"constructor":[{"name":"constructor-tool","inputSchema":{}}]}'));
    expect(compareContracts(buildContract({}), constructorProfile).profiles["constructor"]?.added)
      .toEqual(["constructor-tool"]);
  });

  it("compares own tool fields and canonicalizes draft-07 dependencies", () => {
    const before = buildContract(JSON.parse('{"p":[{"name":"tool","inputSchema":{},"__proto__":{}}]}'));
    const same = buildContract(JSON.parse('{"p":[{"name":"tool","inputSchema":{},"__proto__":{}}]}'));
    const after = buildContract(JSON.parse('{"p":[{"name":"tool","inputSchema":{}}]}'));
    expect(before.sha256).toBe(same.sha256);
    expect(compareContracts(before, same).refreshWarranted).toBe(false);
    expect(before.sha256).not.toBe(after.sha256);
    expect(compareContracts(before, after).refreshWarranted).toBe(true);
    expect(compareContracts(before, after).profiles.p?.changed).toEqual([
      { name: "tool", fields: ["__proto__"] },
    ]);
    expect(compareContracts(after, before).refreshWarranted).toBe(true);
    expect(compareContracts(after, before).profiles.p?.changed).toEqual([
      { name: "tool", fields: ["__proto__"] },
    ]);

    const first = buildContract({
      p: [{
        name: "dependencies",
        inputSchema: {
          dependencies: {
            first: ["alpha", "beta"],
            second: { required: ["left", "right"], properties: { value: { type: ["string", "null"] } } },
          },
        },
      }],
    });
    const reordered = buildContract({
      p: [{
        name: "dependencies",
        inputSchema: {
          dependencies: {
            second: { properties: { value: { type: ["null", "string"] } }, required: ["right", "left"] },
            first: ["beta", "alpha"],
          },
        },
      }],
    });
    expect(first).toEqual(reordered);
    expect(compareContracts(first, reordered).refreshWarranted).toBe(false);
    const changed = buildContract({
      p: [{
        name: "dependencies",
        inputSchema: { dependencies: { first: ["alpha", "gamma"] } },
      }],
    });
    expect(first.sha256).not.toBe(changed.sha256);
  });

  it("reports additions, removals, schemas and annotations per profile", () => {
    const before = buildContract({ profile: [tool, { name: "removed", inputSchema: {} }], unchanged: [tool] });
    const after = buildContract({ profile: [{ ...tool, inputSchema: { type: "string" }, annotations: { readOnlyHint: false } }, { name: "added", inputSchema: {} }], unchanged: [tool] });
    const diff = compareContracts(before, after);
    expect(diff.refreshWarranted).toBe(true);
    expect(diff.potentiallyIncompatible).toBe(true);
    expect(diff.profiles.profile).toEqual({
      added: ["added"], removed: ["removed"],
      changed: [{ name: "read", fields: ["annotations", "inputSchema"] }],
    });
    expect(diff.profiles.unchanged).toBeUndefined();
  });
});
