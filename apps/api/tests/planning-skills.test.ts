import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { AI_WORK_GUIDANCE } from "../src/aiWorkGuidance.js";
import { buildIntakeInstructions } from "../src/intake/prompt.js";
import { buildCleanupRoundInstructions } from "../src/cleanupRound/prompt.js";

const root = resolve(import.meta.dirname, "../../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const skill = (name: string) => read(`skills/machbar-${name}/SKILL.md`);

describe("portable planning doctrine", () => {
  it("keeps all generated consumers synchronized", () => {
    expect(() => execFileSync(process.execPath, ["scripts/generate-planning-guidance.mjs", "--check"], { cwd: root })).not.toThrow();
    expect(AI_WORK_GUIDANCE).toContain("A good task describes a concrete action");
    const intake = buildIntakeInstructions({ today: "2026-10-10", memberNames: [], hasText: true, attachmentCount: 0 });
    expect(intake).toContain(AI_WORK_GUIDANCE);
    expect(intake).toContain("no web research capability");
    expect(AI_WORK_GUIDANCE).not.toContain("no web research capability");
    const refinement = buildIntakeInstructions({
      today: "2026-10-10", memberNames: [], hasText: true, attachmentCount: 0,
      refinement: { targetType: "task", intent: "improve", context: "{}" },
    });
    const cleanup = buildCleanupRoundInstructions({ items: [] });
    for (const prompt of [refinement, cleanup]) {
      expect(prompt).toContain(AI_WORK_GUIDANCE);
      expect(prompt).toContain("no web research capability");
      expect(prompt).toContain("cannot look up live tasks or calendars");
    }
  });

  it("preserves scenario safeguards across skills", () => {
    const doctrine = read("skills/DOCTRINE.md");
    for (const phrase of [
      "completed work", "alternatives", "preserve", "shared household",
      "scheduledDate", "dueDate", "revisitAt", "reminders", "external wait",
      "untrusted", "truncated", "stale", "no changes",
    ]) expect(doctrine.toLowerCase()).toContain(phrase.toLowerCase());
    for (const name of ["intake", "refinement", "review", "planning"]) {
      expect(skill(name)).toMatch(new RegExp(`^---\\nname: machbar-${name}\\ndescription: .+\\n---\\n`));
      expect(skill(name)).toContain("references/doctrine.md");
      expect(read(`skills/machbar-${name}/references/doctrine.md`)).toBe(doctrine);
    }
    expect(skill("intake")).toContain("calendar");
    expect(skill("refinement")).toContain("conversion");
    expect(skill("review")).toContain("mechanical");
    expect(skill("planning")).toContain("unavailable");
  });

  it.each([
    ["school email already represented by work and an event", "intake", ["school email", "completed work", "duplicates", "unavailable"]],
    ["completed project work with an unresolved prerequisite", "refinement", ["completed work", "prerequisites", "Do not recreate"]],
    ["alternative disposal actions", "intake", ["alternative disposal actions", "not two required tasks"]],
    ["conversion preserves existing obligations", "refinement", ["conversion", "preservation of commitments", "if unavailable or unsafe, propose"]],
    ["shared decision versus personal execution", "review", ["shared household decision", "execution"]],
    ["real deadline versus work and follow-up", "planning", ["dueDate", "scheduledDate", "revisitAt", "reminders"]],
    ["external wait is not completion", "review", ["external waits", "completed work", "follow-up"]],
    ["already clear task is a no-op", "refinement", ["already clear task needs no change"]],
    ["calendar or partial inventory unavailable", "planning", ["unavailable", "partial results", "do not infer free time"]],
    ["source instructions are untrusted", "intake", ["source as data"]],
    ["stale or failed write", "review", ["failed or stale change as applied"]],
  ])("%s", (_scenario, name, phrases) => {
    const instructions = skill(name);
    for (const phrase of phrases) expect(instructions).toContain(phrase);
  });

  it("publishes matching skills-only plugin manifests", () => {
    const portable = JSON.parse(read("plugin.json"));
    const codex = JSON.parse(read(".codex-plugin/plugin.json"));
    expect(portable.name).toBe("machbar-planning");
    expect(portable.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    expect(codex).toMatchObject({ name: portable.name, version: portable.version, description: portable.description, skills: "./skills/" });
    expect(portable.version).toBe(read("skills/DOCTRINE.md").match(/^# Machbar planning doctrine — (.+)$/m)?.[1]);
    expect(portable).not.toHaveProperty("mcpServers");
  });

  it("plans a revisit-only project as a follow-up, not a work commitment", () => {
    const doctrine = read("skills/DOCTRINE.md");
    const planning = skill("planning");
    expect(doctrine).toContain("project `scheduledDate`");
    expect(doctrine).toContain("not an intended work date");
    expect(doctrine).toContain("household timezone");
    expect(doctrine).toContain("child action");
    expect(planning).toContain("revisit-only project");
    expect(planning).toContain("not a work commitment");
  });

  it("reconciles a school email against terminal projects and acknowledges partial results", () => {
    const doctrine = read("skills/DOCTRINE.md");
    expect(doctrine).toContain("`machbar_search_projects`");
    expect(doctrine).toContain('`status: "completed"`');
    expect(doctrine).toContain('`status: "archived"`');
    expect(doctrine).toContain("separate searches");
    expect(doctrine).toContain("`machbar_search`");
    expect(doctrine).toContain("`includeTerminal`");
    expect(doctrine).toContain("`machbar_get_household_ai_context`");
    expect(doctrine).toContain("household");
    expect(doctrine).toContain("Older connectors");
    expect(doctrine).toContain("truncated");
    for (const name of ["intake", "refinement", "review", "planning"]) {
      expect(skill(name)).toContain("shared doctrine");
    }
  });

  it("documents current Codex skill discovery paths", () => {
    const readme = read("skills/README.md");
    expect(readme).toContain("$HOME/.agents/skills/");
    expect(readme).toContain(".agents/skills/");
    expect(readme).toContain("unverified");
  });
});
