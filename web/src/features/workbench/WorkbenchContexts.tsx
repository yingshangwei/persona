import { useMemo, useState } from "react";
import { t } from "../../i18n";
import { useScopedAgentListStatus, useScopedAgentSessions, useScopedMachines, useScopedTodos } from "../../lib/current-assistant";
import { ago, sessionTitle } from "../../lib/format";
import { sameManager, useShownManager } from "../../lib/manager-choice";
import { navigate } from "../../lib/router";
import type { Todo } from "../../lib/todos";
import type { Session } from "../../lib/types";
import { Button, cx, Spinner } from "../../ui/atoms";

// Bind by both physical source and runtime identity, never by a display name.
// Exclude inactive assignments instead of waking their former owner.
export function relatedTasks(todos: readonly Todo[], session: Session) {
  return todos.filter(task => sameManager(task.manager, session.manager)
    && task.agents?.some(a => a.machine_id === session.machine_id && a.session_id === session.session_id
      && !a.released_at && !a.dismissed_at));
}

export function contextMatches(terms: string, fields: Array<string | undefined>) {
  const haystack = fields.filter(Boolean).join(" ").normalize("NFKC").toLowerCase();
  return terms.trim().normalize("NFKC").toLowerCase().split(/\s+/).every(x => haystack.includes(x));
}

export function WorkbenchContexts({manager}: {manager: string}) {
  const [query, setQuery] = useState("");
  const [device, setDevice] = useState("");
  const shown = useShownManager();
  const sessions = useScopedAgentSessions();
  const status = useScopedAgentListStatus();
  const machines = useScopedMachines();
  const todos = useScopedTodos();
  const rows = useMemo(() => sessions.flatMap(session => {
    if (session.assistant || session.is_subagent || !sameManager(session.manager, manager)
      || !session.machine_id || !session.session_id || (device && session.machine_id !== device)) return [];
    const linked = relatedTasks(todos, session);
    const computer = machines.find(m => m.id === session.machine_id);
    const title = sessionTitle(session);
    const searchable = [title, computer?.name, session.agent_name, session.agent, session.machine_id, session.session_id,
      ...linked.map(task => task.title)];
    if (!contextMatches(query, searchable)) return [];
    return [{session, title, computer, linked}];
  }), [sessions, machines, manager, todos, query, device]);

  if (!sameManager(manager, shown)) return <p className="p-4 text-meta text-ink-2">{t("workbench.choose_manager")}</p>;
  return (
    <section className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-3 p-4" aria-label={t("workbench.contexts")}>
      <div className="flex flex-wrap items-center gap-2">
        <input type="search" aria-label={t("workbench.find")} placeholder={t("workbench.find")}
          value={query} onChange={e => setQuery(e.target.value)}
          className="min-w-0 flex-1 rounded-control border border-line bg-field px-3 py-2 text-meta text-ink" />
        <select aria-label={t("workbench.computer")} value={device} onChange={e => setDevice(e.target.value)}
          className="max-w-full rounded-control border border-line bg-surface px-2 py-2 text-label text-ink">
          <option value="">{t("workbench.computer")}</option>
          {machines.map(m => <option key={m.id} value={m.id}>{m.name || m.id}</option>)}
        </select>
      </div>
      <p className="text-label text-ink-2" role="status">{status.status === "failed" ? t("workbench.read_failed")
        : status.whole ? t("workbench.inventory", { count: rows.length }) : t("workbench.partial")}</p>
      <ul className="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
        {status.status === "loading" && !rows.length && <li><Spinner /></li>}
        {rows.map(({ session, title, linked, computer }) =>
          <li key={JSON.stringify([session.machine_id, session.session_id])} className="space-y-2 py-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <h2 className="text-meta font-medium">{title}</h2>
                <p className={cx("text-label", computer?.online === false ? "text-orange" : "text-ink-2")}>
                  {[computer?.name || session.machine_id, session.agent_name || session.agent,
                    computer?.online === false ? t("workbench.offline") : "",
                    session.updated_at ? ago(session.updated_at) : ""].filter(Boolean).join(" · ")}
                </p>
              </div>
              <Button size="sm" onClick={() => navigate({name:"session", mid: session.machine_id, sid:session.session_id})}>
                {t("workbench.original")}
              </Button>
            </div>
            {linked.map(task =>
              <button type="button" key={task.id} className="block text-start text-label text-accent-ink hover:underline"
                onClick={() => navigate({name:"tasks", id:task.id, manager:task.manager || manager})}>
                {t("workbench.related", {title: task.title})}
              </button>)}
          </li>)}
      </ul>
    </section>
  );
}
