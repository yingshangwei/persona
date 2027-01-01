import { describe, expect, it } from "vitest";
import { taskID, taskManagerID, type TaskSummary } from "../../lib/task-core-wire";
import { appendRows, filterInbox, keyFor, nextKey } from "./workbench-model";

function task(id: string, manager = "one", title = "Follow up"): TaskSummary {
  return { id: taskID(id), manager: taskManagerID(manager), title, updated_at: "2026-01-01T00:00:00Z", phase: "needs_you" };
}

describe("Workbench list", () => {
  it("keeps a sibling decision out of a review-only traversal", () => {
    const a: TaskSummary = { ...task("a"), phase:"pending_review" };
    const b: TaskSummary = { ...task("b"), phase:"pending_review" };
    const decision = task("c");
    const all = [a, decision, b];
    const reviews = filterInbox(all,"reviews");
    expect(reviews).toEqual([a,b]);
    expect(nextKey(reviews, keyFor(a))).toBe(keyFor(b));
    expect(filterInbox(all,"decisions")).toEqual([decision]);
    expect(filterInbox(all,"any")).toEqual(all);
  });
  it("preserves distinct tasks with the same title and folds overlapping cursor pages by stable identity", () => {
    const first = task("a");
    const updated = task("b", "one", "Revised title");
    const page = [first, task("b")];
    expect(appendRows(page, [updated, task("a", "two"), task("c")], "one")).toEqual([first, updated, task("c")]);
    expect(page[1].title).toBe("Follow up");
  });

  it("skips without removing work or treating another manager's id as selected", () => {
    const rows = [task("a"), task("b")];
    expect(nextKey(rows, keyFor(rows[1]))).toBe(keyFor(rows[0]));
    expect(nextKey(rows, keyFor(task("a", "two")))).toBeUndefined();
    expect(nextKey([rows[0]], keyFor(rows[0]))).toBeUndefined();
  });
});
