import type { Project, Task } from "@machbar/shared";
import { api, type ProjectWithActions, type CreationIntent, type CreateTaskInput } from "./api";
import type { Strings } from "./strings";
import { rememberMaterialTarget } from "./recentShareTargets";

export interface ShareOption {
  key: string;
  kind: "task" | "project";
  taskKind?: "action" | "reference";
  id: number;
  title: string;
  subtitle: string;
  notes: string;
  path: string;
  dueDate: string | null;
  revision: number;
  projectId: number | null;
}

export function foldShareSearch(value: string, locale: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase(locale);
}

export function optionForTask(
  task: Task,
  strings: Strings,
  tasksById: Map<number, Task>,
  projectsById: Map<number, Project | ProjectWithActions>,
): ShareOption {
  const isReference = task.kind === "reference";
  const ancestors: string[] = [];
  const seen = new Set([task.id]);
  let parentId = task.parentTaskId;
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = tasksById.get(parentId);
    if (!parent) break;
    ancestors.unshift(parent.title);
    parentId = parent.parentTaskId;
  }
  const project = task.projectId === null ? undefined : projectsById.get(task.projectId);
  const projectTitle = project
    ? projectPath(project, projectsById, tasksById)
    : task.projectTitle ?? null;
  const path = [projectTitle, ...ancestors, task.title]
    .filter((part): part is string => Boolean(part))
    .join(" › ");
  return {
    key: `task:${task.id}`,
    kind: "task",
    taskKind: task.kind,
    id: task.id,
    title: task.title,
    subtitle: isReference
      ? path
      : projectTitle
        ? `${strings.task} · ${projectTitle}`
        : strings.task,
    notes: task.notes,
    path,
    dueDate: task.dueDate,
    revision: task.revision,
    projectId: task.projectId,
  };
}

export function optionForProject(
  project: Project | ProjectWithActions,
  strings: Strings,
  projectsById: Map<number, Project | ProjectWithActions>,
  tasksById: Map<number, Task>,
): ShareOption {
  const path = projectPath(project, projectsById, tasksById);
  return {
    key: `project:${project.id}`,
    kind: "project",
    id: project.id,
    title: project.title,
    subtitle: path === project.title ? strings.project : path,
    notes: project.notes,
    path,
    dueDate: project.dueDate,
    revision: project.revision,
    projectId: project.id,
  };
}

function projectPath(
  project: Project | ProjectWithActions,
  projectsById: Map<number, Project | ProjectWithActions>,
  tasksById: Map<number, Task>,
): string {
  const ancestors: string[] = [];
  const seen = new Set([project.id]);
  let parentId = project.parentId;
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = projectsById.get(parentId) ?? tasksById.get(parentId);
    if (!parent) break;
    ancestors.unshift(parent.title);
    parentId = "parentTaskId" in parent
      ? parent.parentTaskId ?? parent.projectId
      : parent.parentId;
  }
  return [...ancestors, project.title].join(" › ");
}

export function uniqueOptions(options: ShareOption[]): ShareOption[] {
  return [...new Map(options.map((option) => [option.key, option])).values()];
}

export async function fileMaterial(
  target: ShareOption,
  projectId: number,
  draft: Pick<CreateTaskInput, "title" | "notes" | "createdByMemberId" | "scope">,
  intent: CreationIntent,
) {
  const task = await api.createTask({
    ...draft,
    kind: "reference",
    projectId,
    parentTaskId: target.kind === "task" ? target.id : null,
    ...(target.kind === "task" ? { expectedParentProjectId: projectId } : {}),
  }, intent);
  rememberMaterialTarget({ kind: target.kind, id: target.id });
  return task;
}
