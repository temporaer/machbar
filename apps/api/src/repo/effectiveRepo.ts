import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";

export type EffectiveSource = "task" | "parent" | "project" | "none";

export interface EffectiveOwner {
  ownerId: number | null;
  ownerSource: EffectiveSource;
}

function inheritanceVisibility(hiddenIds: readonly number[]) {
  const hidden = JSON.stringify(hiddenIds);
  return {
    task: hiddenIds.length ? sql`AND t.id NOT IN (SELECT value FROM json_each(${hidden}))` : sql``,
    story: hiddenIds.length ? sql`AND story.id NOT IN (SELECT value FROM json_each(${hidden}))` : sql``,
    parent: hiddenIds.length ? sql`OR t.parent_id IN (SELECT value FROM json_each(${hidden}))` : sql``,
  };
}

/**
 * Computes effective owner inheritance for every task in the database, or
 * within the complete top-level hierarchy containing rootId, via a SQLite
 * recursive CTE that walks the unified `parent_id` chain top-down.
 * Tasks directly below a story resolve against that story;
 * tasks below tasks resolve against their parent task's already-computed
 * effective value. No parent-chain walking happens in application code.
 *
 * Source labelling mirrors the domain rule: a task's effective value is
 * attributed to `"parent"` only when some ancestor in the chain holds an
 * explicit override; if the value traces back to the project with no
 * explicit override anywhere in between, the source stays `"project"` even
 * for deeply nested descendants.
 */
export function getEffectiveOwners(
  db: Db,
  hiddenIds: readonly number[] = [],
  rootId?: number,
): Map<number, EffectiveOwner> {
  const visible = inheritanceVisibility(hiddenIds);
  const rows = db.all<{
    task_id: number;
    owner_id: number | null;
    owner_source: EffectiveSource;
  }>(sql`
    WITH RECURSIVE
    ${rootId === undefined ? sql`` : sql`
    lineage(id, parent_id) AS (
      SELECT id, parent_id FROM work_items WHERE id = ${rootId}
      UNION ALL
      SELECT parent.id, parent.parent_id FROM work_items parent
      JOIN lineage ON parent.id = lineage.parent_id
    ),
    tree(id) AS (
      SELECT id FROM lineage WHERE parent_id IS NULL
      UNION ALL
      SELECT child.id FROM work_items child JOIN tree ON child.parent_id = tree.id
    ),`}
    eff(task_id, owner_id, owner_source) AS (
      SELECT
        t.id,
        CASE
          WHEN t.owner_inheritance_mode = 'explicit' THEN t.owner_member_id
          WHEN t.owner_inheritance_mode = 'none' THEN NULL
          ELSE story.owner_member_id
        END,
        CASE
          WHEN t.owner_inheritance_mode = 'explicit' THEN 'task'
          WHEN t.owner_inheritance_mode = 'none' THEN 'none'
          WHEN story.owner_member_id IS NOT NULL THEN 'project'
          ELSE 'none'
        END
      FROM work_items t
      LEFT JOIN work_items story ON story.id = t.parent_id AND story.role = 'story' ${visible.story}
      WHERE t.role = 'task'
        ${visible.task}
        ${rootId === undefined ? sql`` : sql`AND t.id IN (SELECT id FROM tree)`}
        AND (t.parent_id IS NULL OR story.id IS NOT NULL ${visible.parent})

      UNION ALL

      SELECT
        t.id,
        CASE
          WHEN t.owner_inheritance_mode = 'explicit' THEN t.owner_member_id
          WHEN t.owner_inheritance_mode = 'none' THEN NULL
          ELSE eff.owner_id
        END,
        CASE
          WHEN t.owner_inheritance_mode = 'explicit' THEN 'task'
          WHEN t.owner_inheritance_mode = 'none' THEN 'none'
          WHEN eff.owner_source = 'none' THEN 'none'
          WHEN eff.owner_source = 'project' THEN 'project'
          ELSE 'parent'
        END
      FROM eff
      CROSS JOIN work_items t
      WHERE t.parent_id = eff.task_id AND t.role = 'task' ${visible.task}
    )
    SELECT task_id, owner_id, owner_source FROM eff
  `);

  const result = new Map<number, EffectiveOwner>();
  for (const row of rows) {
    result.set(row.task_id, {
      ownerId: row.owner_id,
      ownerSource: row.owner_source,
    });
  }
  return result;
}

/**
 * Computes the effective, deduplicated set of tag ids for every task via a
 * single recursive CTE. Each step folds the parent's (or project's, for
 * roots) already-effective tag set through the current task's exclusions
 * and then unions in the task's own explicit tags — expressed entirely as
 * JSON set operations in SQL (`json_group_array` / `json_each`) rather than
 * as an in-memory recursive fold.
 */
export function getEffectiveTagIds(db: Db, hiddenIds: readonly number[] = []): Map<number, number[]> {
  const visible = inheritanceVisibility(hiddenIds);
  const rows = db.all<{ task_id: number; effective_json: string }>(sql`
    WITH RECURSIVE tag_state(task_id, effective_json) AS (
      SELECT
        t.id,
        (
          SELECT json_group_array(tag_id) FROM (
            SELECT story_tags.tag_id AS tag_id FROM work_item_tags story_tags
            WHERE story_tags.work_item_id = story.id
              AND story_tags.tag_id NOT IN (SELECT tag_id FROM task_excluded_tags WHERE task_id = t.id)
            UNION
            SELECT task_tags.tag_id FROM work_item_tags task_tags WHERE task_tags.work_item_id = t.id
          )
        )
      FROM work_items t
      LEFT JOIN work_items story ON story.id = t.parent_id AND story.role = 'story' ${visible.story}
      WHERE t.role = 'task'
        ${visible.task}
        AND (t.parent_id IS NULL OR story.id IS NOT NULL ${visible.parent})

      UNION ALL

      SELECT
        t.id,
        (
          SELECT json_group_array(tag_id) FROM (
            SELECT je.value AS tag_id FROM json_each(ts.effective_json) je
            WHERE je.value NOT IN (SELECT tag_id FROM task_excluded_tags WHERE task_id = t.id)
            UNION
            SELECT task_tags.tag_id FROM work_item_tags task_tags WHERE task_tags.work_item_id = t.id
          )
        )
      FROM tag_state ts
      CROSS JOIN work_items t
      WHERE t.parent_id = ts.task_id AND t.role = 'task' ${visible.task}
    )
    SELECT task_id, effective_json FROM tag_state
  `);

  const result = new Map<number, number[]>();
  for (const row of rows) {
    const ids = JSON.parse(row.effective_json) as number[];
    result.set(row.task_id, ids);
  }
  return result;
}

export function getEffectivePhysicalContextIds(
  db: Db,
  hiddenIds: readonly number[] = [],
): Map<number, number[]> {
  const visible = inheritanceVisibility(hiddenIds);
  const rows = db.all<{ task_id: number; effective_json: string }>(sql`
      WITH RECURSIVE context_state(task_id, effective_json) AS (
        SELECT
          t.id,
          CASE t.physical_context_inheritance_mode
            WHEN 'none' THEN json('[]')
            WHEN 'explicit' THEN (
              SELECT json_group_array(context_id)
              FROM work_item_physical_contexts
              WHERE work_item_id = t.id
            )
            ELSE (
              SELECT json_group_array(context_id)
              FROM work_item_physical_contexts
              WHERE work_item_id = story.id
            )
          END
        FROM work_items t
        LEFT JOIN work_items story ON story.id = t.parent_id AND story.role = 'story' ${visible.story}
        WHERE t.role = 'task'
          ${visible.task}
          AND (t.parent_id IS NULL OR story.id IS NOT NULL ${visible.parent})

        UNION ALL

        SELECT
          t.id,
          CASE t.physical_context_inheritance_mode
            WHEN 'none' THEN json('[]')
            WHEN 'explicit' THEN (
              SELECT json_group_array(context_id)
              FROM work_item_physical_contexts
              WHERE work_item_id = t.id
            )
            ELSE parent.effective_json
          END
        FROM context_state parent
        CROSS JOIN work_items t
        WHERE t.parent_id = parent.task_id AND t.role = 'task' ${visible.task}
      )
      SELECT task_id, effective_json FROM context_state
  `);

  return new Map(
    rows.map((row) => [
      row.task_id,
      JSON.parse(row.effective_json) as number[],
    ]),
  );
}
