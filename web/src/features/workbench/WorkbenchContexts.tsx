import { lazy, Suspense, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { t } from "../../i18n";
import { credentialOwner, subscribeCredentialOwner } from "../../lib/api";
import { useRoster } from "../../lib/managers";
import { refreshTodos, useStore } from "../../lib/store";
import { supportsTaskAgentClaim } from "../tasks/api";
import { resolveTargetTasksCapability } from "../tasks/target-capability";
import { WorkbenchIntake } from "./WorkbenchIntake";
import { useScopedAgentListStatus, useScopedAgentSessions, useScopedMachines, useScopedTodos } from "../../lib/current-assistant";
import { stateName } from "../../lib/state-labels";
import { activityOf, ago, sessionTitle, stateOf } from "../../lib/format";
import { sameManager, useShownManager } from "../../lib/manager-choice";
import { navigate } from "../../lib/router";
import type { Todo } from "../../lib/todos";
import type { Session } from "../../lib/types";
import { Button, cx, Spinner } from "../../ui/atoms";

const WorkbenchCatalog = lazy(() => import("./WorkbenchCatalog"));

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

export function recentSession(session: Pick<Session, "updated_at">, now: number) {
  const at = Date.parse(session.updated_at ?? "");
  return at <= now && at >= now - 24 * 60 * 60 * 1000;
}

export function WorkbenchContexts({manager}: {manager: string}) {
  const [historyFor, setHistoryFor] = useState<string>();
  const [query, setQuery] = useState("");
  const [device, setDevice] = useState("");
  const [recent, setRecent] = useState(false);
  const [unlinked, setUnlinked] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const shown = useShownManager();
  const sessions = useScopedAgentSessions();
  const status = useScopedAgentListStatus();
  const machines = useScopedMachines();
  const todos = useScopedTodos();
  const roster = useRoster();
  const owner = useSyncExternalStore(subscribeCredentialOwner, credentialOwner, credentialOwner);
  const identity = JSON.stringify([owner, manager]);
  const history = historyFor === identity;
  const todosReady = useStore(s => s.todosLoaded && !s.todosError);
  const [supported, setSupported] = useState<string>();
  const scope = sameManager(shown, manager) && resolveTargetTasksCapability({ roster, linkManager: manager }).canWrite
    ? JSON.stringify([manager, owner]) : undefined;
  // One probe per assistant, never one per session. Recheck when the dialog opens in case the manager changed.
  useEffect(() => {
    if (!scope) return;
    const controller = new AbortController();
    void supportsTaskAgentClaim(manager, owner, controller.signal).then(ok => {
      if (controller.signal.aborted || owner !== credentialOwner()) return;
      setSupported(ok ? scope : undefined);
      if (ok) void refreshTodos({ coalesce: true });
    }, () => { if (!controller.signal.aborted) setSupported(undefined); });
    return () => controller.abort();
  }, [manager, owner, scope]);
  const canWrite = !!scope && scope === supported && todosReady && status.status === "loaded";
  const rows = useMemo(() => sessions.flatMap(session => {
    if (session.assistant || session.is_subagent || !sameManager(session.manager, manager)
      || !session.machine_id || !session.session_id || (device && session.machine_id !== device)) return [];
    if (recent && !recentSession(session, now)) return [];
    const linked = relatedTasks(todos, session);
    const projected = session.todo?.id && !linked.some(task => task.id === session.todo?.id) ? session.todo : undefined;
    if (unlinked && (!todosReady || linked.length || projected)) return [];
    const computer = machines.find(m => m.id === session.machine_id && sameManager(m.manager, manager));
    const title = sessionTitle(session);
    const searchable = [title, computer?.name, session.agent_name, session.agent, session.machine_id, session.session_id,
      projected?.title, ...linked.map(task => task.title)];
    if (!contextMatches(query, searchable)) return [];
    return [{session, title, computer, linked, projected}];
  }).sort((a, b) => (Date.parse(b.session.updated_at ?? "") || 0) - (Date.parse(a.session.updated_at ?? "") || 0)),
  [sessions, machines, manager, todos, query, device, now, recent, unlinked, todosReady]);

  if (!sameManager(manager, shown)) return <p className="p-4 text-meta text-ink-2">{t("workbench.choose_manager")}</p>;
  return (
    <section className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-3 p-4" aria-label={t("workbench.contexts")}>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" tone={!history ? "primary" : "secondary"} aria-pressed={!history} onClick={() => setHistoryFor(undefined)}>{t("workbench.contexts")}</Button>
        <Button size="sm" tone={history ? "primary" : "secondary"} aria-pressed={history} onClick={() => setHistoryFor(identity)}>{t("workbench-catalog.title")}</Button>
      </div>
      {history ? <Suspense fallback={<Spinner />}>
        <WorkbenchCatalog key={identity} owner={owner} manager={manager} sessions={status.status === "loaded" ? sessions : []} machines={machines} />
      </Suspense> : <>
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
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" tone={recent ? "primary" : "secondary"} aria-pressed={recent} onClick={() => setRecent(!recent)}>{t("workbench.recent")}</Button>
        <Button size="sm" tone={unlinked ? "primary" : "secondary"} aria-pressed={unlinked} disabled={!todosReady && !unlinked} onClick={() => setUnlinked(!unlinked)}>{t("workbench.unlinked")}</Button>
      </div>
      <p className="text-label text-ink-2" role="status">{status.status === "failed" ? t("workbench.read_failed")
        : status.whole ? t("workbench.inventory", { count: rows.length }) : t("workbench.partial")}</p>
      <ul className="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
        {status.status === "loading" && !rows.length && <li><Spinner /></li>}
        {rows.map(({ session, title, linked, computer, projected }) =>
          <li key={JSON.stringify([session.machine_id, session.session_id])} className="space-y-2 py-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <h2 className="text-meta font-medium">{title}</h2>
                <p className={cx("text-label", computer?.online === false ? "text-orange" : "text-ink-2")}>
                  {[computer?.name || session.machine_id, session.agent_name || session.agent,
                    computer?.online === false ? t("workbench.offline") : stateName(activityOf(session) === "unread" ? "unread" : stateOf(session)),
                    session.read_only_reason ? t("workbench.read_only") : "",
                    session.updated_at ? ago(session.updated_at) : ""].filter(Boolean).join(" · ")}
                </p>
              </div>
              {canWrite && computer?.online === true && (
                <WorkbenchIntake session={session} manager={manager} canWrite linked={linked}
                  onSaved={() => void refreshTodos({ invalidate: true })} />
              )}
              <Button size="sm" onClick={() => navigate({name:"session", mid: session.machine_id, sid:session.session_id})}>
                {t("workbench.original")}
              </Button>
            </div>
            {projected && <button type="button" className="block text-start text-label text-accent-ink hover:underline"
              onClick={() => navigate({name:"tasks", id:projected.id, manager})}>
              {t("workbench.related", {title: projected.title})}
            </button>}
            {linked.map(task =>
              <button type="button" key={task.id} className="block text-start text-label text-accent-ink hover:underline"
                onClick={() => navigate({name:"tasks", id:task.id, manager:task.manager || manager})}>
                {t("workbench.related", {title: task.title})}
              </button>)}
          </li>)}
      </ul>
      </>}
    </section>
  );
}
