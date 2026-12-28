# Machbar planning skills

These four portable skills use the existing Machbar MCP app; they do not
include a server, credentials, calendar integration, extra grants, or a new
Machbar route. Intake reconciles incoming material, Refinement improves one
existing item, Review coaches semantic quality and collaboration, and Planning
offers a daily/weekly plan. Planning is a **new workflow**, not an HA prompt
migration. All four include the same versioned doctrine.

## Installation and use

Skill installation/version updates are separate from the
[MCP contract comparison and Sites refresh](../docs/mcp.md#contract-comparison-and-existing-site-refresh);
neither verifies the other.

- Connect the existing Machbar app using [MCP setup](../docs/mcp.md), with the
  correct member, fixed scope and least-privilege grants. Enable a calendar app
  separately if desired. Skills do not confer permissions.
- `plugin.json` and `.codex-plugin/plugin.json` describe a skills-only package
  for compatible ChatGPT/Codex plugin hosts. A plugin that already bundles the
  Machbar app can instead incorporate the four complete `machbar-*` directories
  under its `skills/` directory. Do not modify the working private plugin or
  Site without its owner's approval. Linking or enabling the existing app in
  the target host is a separate step; this package does not configure it.
- Standalone ChatGPT skills and plugin-bundled skills have different
  eligibility and installation paths. As documented by [OpenAI's ChatGPT
  skills help](https://help.openai.com/en/articles/20001066-skills-in-chatgpt),
  standalone skills are available to eligible Business, Enterprise,
  Healthcare and Edu workspaces subject to settings, not generally documented
  as available on personal Plus. Plugin/skill availability varies by surface:
  consult [OpenAI's plugin packaging guide](https://developers.openai.com/plugins/build/plugins).
  Personal Plus/Sites activation and plugin-bundled skill discovery have **not
  been verified** here; do not assume standalone ineligibility proves plugin
  ineligibility, or claim installation succeeded.
- For local Codex, copy each complete `machbar-*` directory, including
  `references/`, into `$HOME/.agents/skills/` for personal use or the
  repository's `.agents/skills/` for repo scope. Older Codex installations
  may use `$CODEX_HOME/skills/` (default `~/.codex/skills/`); consult that
  version's documentation rather than assuming legacy discovery. See the
  [current Codex skill locations](https://developers.openai.com/codex/skills).
  Connect the Machbar MCP server separately. Check `/skills` or the skill
  selector and invoke e.g. `$machbar-intake` or `$machbar-planning`; restart
  Codex if an installed skill does not appear. Local discovery is unverified
  here because Codex is not installed. On a supported ChatGPT surface use the
  corresponding skill selection/mention. Verify the expected MCP app and scope
  are available before relying on it.

For example, ask intake to reconcile a school email, or planning to propose a
week using the connected calendar. Without calendar, context, complete search
results, or a needed write tool, the skill must disclose the gap and propose
rather than pretend to have checked or applied anything. Tool availability
depends on server version, grants and scope; search and detail reads can be
partial. Outputs are model guidance, not deterministic execution guarantees.

## Maintenance

Edit `skills/DOCTRINE.md` as the single source. Bump its version and both plugin
manifest versions when changing the doctrine or package. Run
`node scripts/generate-planning-guidance.mjs` from the repository root and
commit the generated API module and each skill's reference. The API imports
compiled TypeScript and does not read Markdown at runtime; the Docker image
does not need the source files. The API prompt tests check generated artifacts
with `--check`. Keep HA-specific JSON, validation, review-before-apply and
limited capabilities in its own prompts rather than in the portable doctrine.
