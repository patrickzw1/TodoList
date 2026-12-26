import { normalizeOptionalDueDate, UNSCHEDULED_DUE_DATE } from "./date-utils.ts";
import type { AcceptanceCriterion, Subtask, Task } from "./types";

type ChecklistItem = Subtask | AcceptanceCriterion;

export interface ChecklistDraftItem {
  id: string;
  title: string;
}

export interface ChecklistEditorEdit {
  deletedIds: string[];
  titleEdits: Array<Pick<ChecklistItem, "id" | "title">>;
  additions: ChecklistItem[];
}

export interface TaskChecklistEdits {
  subtasks?: ChecklistEditorEdit;
  acceptanceCriteria?: ChecklistEditorEdit;
}

type TaskFields = Pick<Task, "title" | "description" | "projectId" | "status" | "priority" | "dueDate" | "tags" | "dependencies">;
type TaskFieldDraft = Omit<TaskFields, "tags"> & { tags: string };
export type TaskEditorPatch = Partial<TaskFields & Pick<Task, "dueLabel">> & TaskChecklistEdits;

function splitTags(value: string) {
  return [...new Set(value.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean))];
}

function sameEntries(a: string[], b: string[]) {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

// Compare the draft to the values at open, never to a newer task from another client.
export function taskFieldEdits(initial: TaskFields, draft: TaskFieldDraft): TaskEditorPatch {
  const edits: TaskEditorPatch = {};
  const title = draft.title.trim();
  const description = draft.description.trim();
  if (title !== initial.title.trim()) edits.title = title;
  if (description !== initial.description.trim()) edits.description = description;
  if (draft.projectId !== initial.projectId) edits.projectId = draft.projectId;
  if (draft.status !== initial.status) edits.status = draft.status;
  if (draft.priority !== initial.priority) edits.priority = draft.priority;
  const dueDate = normalizeOptionalDueDate(draft.dueDate);
  if (dueDate !== normalizeOptionalDueDate(initial.dueDate)) {
    edits.dueDate = dueDate;
    edits.dueLabel = dueDate === UNSCHEDULED_DUE_DATE ? "未安排" : dueDate;
  }
  const tags = splitTags(draft.tags);
  if (!sameEntries(tags, splitTags(initial.tags.join("，")))) edits.tags = tags;
  const dependencies = draft.dependencies.map((value) => value.trim());
  if (!sameEntries(dependencies, initial.dependencies.map((value) => value.trim()))) edits.dependencies = dependencies;
  return edits;
}

export function checklistEditorEdit(existing: ChecklistItem[], draft: ChecklistDraftItem[]) {
  const existingById = new Map(existing.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const normalizedDraft = draft.flatMap((item) => {
    if (seen.has(item.id)) throw new Error(`duplicate checklist item id: ${item.id}`);
    seen.add(item.id);
    const title = item.title.trim();
    if (!title && existingById.has(item.id)) throw new Error(`existing checklist item is empty: ${item.id}`);
    return title ? [{ id: item.id, title }] : [];
  });
  const presentIds = new Set(normalizedDraft.map((item) => item.id));
  const deletedIds = existing.filter((item) => !presentIds.has(item.id)).map((item) => item.id);
  const titleEdits = normalizedDraft.filter((item) => {
    const current = existingById.get(item.id);
    return current && current.title.trim() !== item.title;
  });
  const additions = normalizedDraft
    .filter((item) => !existingById.has(item.id))
    .map((item) => ({ ...item, completed: false }));

  if (!deletedIds.length && !titleEdits.length && !additions.length) return undefined;
  return { deletedIds, titleEdits, additions } satisfies ChecklistEditorEdit;
}

export function applyChecklistEditorEdit(latest: ChecklistItem[], edit: ChecklistEditorEdit) {
  const deleted = new Set(edit.deletedIds);
  const titles = new Map(edit.titleEdits.map((item) => [item.id, item.title]));
  const result = latest
    .filter((item) => !deleted.has(item.id))
    .map((item) => titles.has(item.id) ? { ...item, title: titles.get(item.id)! } : item);
  const retainedIds = new Set(result.map((item) => item.id));
  for (const addition of edit.additions) {
    if (!retainedIds.has(addition.id)) {
      result.push({ ...addition });
      retainedIds.add(addition.id);
    }
  }
  return result;
}

export function checklistEditsOnLatest(task: Task, edits: TaskEditorPatch): Partial<Task> {
  const { subtasks, acceptanceCriteria, ...taskEdits } = edits;
  return {
    ...taskEdits,
    ...(subtasks ? { subtasks: applyChecklistEditorEdit(task.subtasks, subtasks) } : {}),
    ...(acceptanceCriteria ? { acceptanceCriteria: applyChecklistEditorEdit(task.acceptanceCriteria, acceptanceCriteria) } : {}),
  };
}
