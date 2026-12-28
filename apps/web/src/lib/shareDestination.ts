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
