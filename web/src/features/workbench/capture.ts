import { t } from "../../i18n";
import { credentialOwner } from "../../lib/api";
import { withQuoteBlock } from "../../lib/drafts";
import { createTask, listTasks } from "../tasks/api";

export type Reference = { id: string; title: string };
export interface Capture {
  text: string;
  request: string;
  reference?: Reference;
  destination?: string;
}
export type CaptureFn = (attempt: Capture, manager: string, signal: AbortSignal, previous?: Reference) => Promise<Reference>;

const fold = (s: string) => s.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");

export function existingTask(rows: Reference[], text: string, previous?: Reference) {
  const query = fold(text);
  const labels = new Set(text.split(/[^a-zA-Z0-9_-]+/));
  const ids = [...labels].filter(k => /^todo_/i.test(k));
  const matches = rows.filter(row => {
    if (labels.has(row.id)) return true;
    const title = fold(row.title);
    return title && (query === title || query.startsWith(title + ":") || query.includes("「" + title + "」")
      || query.includes('"' + title + '"') || (title.length >= 6 && query.includes(title) && /[^\x00-\x7f]/.test(title)));
  });
  if (matches.length > 1 || ids.some(id => matches[0]?.id !== id)) throw new Error(t("workbench-composer.ambiguous_task"));
  if (matches.length) return matches[0];
  // Only an explicit reference to the last instruction can inherit its task.
  if (previous && /^(?:继续上[一个条]*任务|接着上[一条个]*|上[一个条]*任务|follow up on (?:it|that|the last task)\b|前のタスク)/i.test(query)) {
    const current = rows.find(row => row.id === previous.id);
    if (!current) throw new Error(t("workbench-composer.ambiguous_task"));
    return current;
  }
}

export function quotedInstruction(task: Reference, text: string) {
  return withQuoteBlock({task:{id:task.id, title:task.title.replace(/[\r\n]+/g," ")}, text:""}, text);
}

// The capture request stays on the draft until both the task and chat receipts
// are known. A replay of a creation uses the original operation, never a title.
export function captureFor(owner: string): CaptureFn {
  return async (attempt, manager, signal, previous) => {
    const guard = () => {
      if (signal.aborted || owner !== credentialOwner()) throw new Error(t("workbench-composer.changed"));
    };
    guard();
    const rows: Reference[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    const pages = new Set<string>();
    do {
      const reply = await listTasks({manager, owner, signal, filter:"active", limit:100, cursor});
      guard();
      if (reply.notModified) throw new Error(t("workbench-composer.unavailable"));
      for (const r of reply.data.tasks) if (r.manager === manager && r.id && !seen.has(r.id) && r.phase !== "done" && r.phase !== "cancelled") {
        rows.push({id:r.id, title:r.title});
        seen.add(r.id);
      }
      const next = reply.data.next_cursor;
      if (next && (pages.has(next) || pages.size >= 15 || rows.length >= 1000 || !reply.data.tasks.length))
        throw new Error(t("workbench-composer.ambiguous_task"));
      if (next) pages.add(next);
      cursor = next;
    } while (cursor);
    if (attempt.reference) {
      const row = rows.find(r => r.id === attempt.reference?.id);
      if (!row) throw new Error(t("workbench-composer.ambiguous_task"));
      return row;
    }
    const match = existingTask(rows, attempt.text, previous);
    if (match) return match;
    const title = Array.from(attempt.text.replace(/\s+/g, " ")).slice(0, 72).join("");
    guard();
    const result = await createTask({title, notes:attempt.text}, manager, attempt.request)
      .catch(() => { throw new Error(t("workbench-composer.capture_error")); });
    guard();
    if (!result?.task?.id || result.task.manager !== manager || result.task.done_at)
      throw new Error(t("workbench-composer.capture_error"));
    return {id: result.task.id, title: result.task.title};
  };
}
