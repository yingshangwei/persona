import { useMemo } from "react";
import { t } from "../../i18n";
import { cardState, requestRoute } from "../../lib/card-focus";
import { isCommandPrompt } from "../../lib/command-prompt";
import { useScopedInteractions, useScopedTodos } from "../../lib/current-assistant";
import { needsAnswer } from "../../lib/format";
import { sameManager } from "../../lib/manager-choice";
import { navigate } from "../../lib/router";
import type { Todo } from "../../lib/todos";
import type { Interaction } from "../../lib/types";
import { Icon } from "../../ui/icons";
import type { TaskSummary } from "../tasks/types";

// A terminal menu may have a title and numbered rows without asking the owner anything.
// Never render command text, pasted credentials, or the raw terminal screen in the queue.
export function actionableRequest(ix: Interaction) {
  if (!ix.id || ix.mirror_of || ix.delegating || !needsAnswer(ix)) return false;
  if (ix.kind !== "screen") return true;
  const dialog = ix.dialog;
  if (ix.secret || ix.outward_write || isCommandPrompt(dialog) || dialog?.held || dialog?.warning || ix.questions?.length) return true;
  const question = dialog?.question?.trim();
  if (!question || /^(?:select|choose|pick|switch|change) (?:a |an |the )?(?:model|session|theme|option|profile|account|effort|mode|workspace)\s*[:?]?$/i.test(question)) return false;
  return Boolean(dialog?.options?.length || dialog?.submit || /[?？]$/.test(question));
}

type Request = { key: string; card: Interaction };
const sessionKey = (manager: string, mid: string, sid: string) => JSON.stringify([manager, mid, sid]);

// One entry per session, attached to the displayed task when the server supplied an
// active link. A task beyond the current page must not hide a session's request.
export function collectRequests(manager: string, cards: readonly Interaction[], todos: readonly Todo[], rows: readonly TaskSummary[]) {
  const standalone: Request[] = [];
  const attached = new Map<string, Request[]>();
  const shown = new Set(rows.filter(r => r.manager === manager).map(r => String(r.id)));
  const taskByRun = new Map<string, string>();
  for (const task of todos) {
    if (task.done_at || !shown.has(task.id) || !sameManager(task.manager, manager)) continue;
    for (const a of task.agents ?? []) {
      if (!a.released_at && !a.dismissed_at) taskByRun.set(sessionKey(manager, a.machine_id, a.session_id), task.id);
    }
    for (const ask of task.view?.asks ?? []) {
      if (ask.run) taskByRun.set(sessionKey(manager, ask.run.machine_id, ask.run.session_id), task.id);
    }
  }
  const seen = new Set<string>();
  for (const card of cards) {
    if (!sameManager(card.manager, manager) || !actionableRequest(card) || (card.session_id && !card.machine_id)) continue;
    const route = requestRoute(card);
    const key = route.name === "session" ? sessionKey(manager, route.mid, route.sid) : JSON.stringify([manager, card.id]);
    if (seen.has(key)) continue;
    seen.add(key);
    const id = taskByRun.get(sessionKey(manager, card.machine_id, card.session_id)) ?? taskByRun.get(key);
    if (id) {
      const list = attached.get(id) ?? [];
      list.push({ key, card });
      attached.set(id, list);
    } else standalone.push({ key, card });
  }
  return { standalone, attached };
}

export function useWorkbenchRequests(manager: string, rows: readonly TaskSummary[], enabled: boolean) {
  const cards = useScopedInteractions();
  const todos = useScopedTodos();
  return useMemo(() => collectRequests(manager, enabled ? cards : [], enabled && cards.length ? todos : [], rows),
    [manager, enabled, cards, todos, rows]);
}

export function RequestLink({ card, compact = false }: { card: Interaction; compact?: boolean }) {
  const label = card.kind === "plan" ? t("todos.kicker_plan") : card.kind === "permission" ? t("todos.kicker_permission")
    : card.kind === "screen" ? t("todos.kicker_screen") : card.kind === "elicitation" ? t("workbench.form") : t("todos.kicker_question");
  const title = !card.secret && !card.private && (card.session_title || card.task_title);
  return <button type="button" className="flex min-h-11 w-full items-center gap-2 rounded-control px-3 py-2 text-start text-meta hover:bg-hover"
    onClick={() => navigate(requestRoute(card), false, cardState(card.id))}>
    <Icon name="hand" size={15} className="shrink-0 text-attention" />
    <span className="min-w-0 flex-1">
      {!compact && title && <span className="block truncate font-medium">{title}</span>}
      <span className="text-label text-accent-ink">{label}</span>
    </span>
    <Icon name="chevronRight" size={14} className="shrink-0 text-ink-3" />
  </button>;
}
