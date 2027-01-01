import type { TaskSummary } from "../tasks/types";
import { taskCompositeKey } from "../tasks/cache";

export type View = "needs_you" | "active" | "closed" | "contexts" | "monitors";
export type ListView = Exclude<View, "monitors" | "contexts">;
export type InboxFilter = "any" | "reviews" | "decisions";

export function filterInbox(rows: TaskSummary[], filter: InboxFilter) {
  if (filter === "any") return rows;
  return rows.filter(row => (row.phase === "pending_review") === (filter === "reviews"));
}

export function keyFor(task: Pick<TaskSummary, "id" | "manager">) {
  return taskCompositeKey(task.manager, task.id);
}

// Keep the hub's ordering, including across pages that changed during a read.
export function appendRows(previous: TaskSummary[], incoming: TaskSummary[], manager: string) {
  const byKey = new Map(previous.map(row => [keyFor(row), row]));
  for (const row of incoming) {
    if (row.manager === manager && row.id) byKey.set(keyFor(row), row);
  }
  return [...byKey.values()];
}

export function nextKey(rows: TaskSummary[], current: string) {
  const i = rows.findIndex(row => keyFor(row) === current);
  if (i < 0 || rows.length < 2) return undefined;
  return keyFor(rows[(i + 1) % rows.length]);
}
