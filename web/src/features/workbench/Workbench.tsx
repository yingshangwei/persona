import { Fragment, lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../../i18n";
import { credentialOwner, errorText, subscribeCredentialOwner } from "../../lib/api";
import { defaultKnown, messageManager, sameManager, useShownManager } from "../../lib/manager-choice";
import { onHubEvent } from "../../lib/store";
import { useRoster } from "../../lib/managers";
import { navigate } from "../../lib/router";
import { getLayout, toggleMaximized } from "../../lib/layout";
import { NARROW, ONE_PANE, useMedia } from "../../lib/viewport";
import { Button, Dialog, IconButton, Spinner } from "../../ui/atoms";
import { ago } from "../../lib/format";
import { Icon } from "../../ui/icons";
import {
  listTasks, readTaskDetail, resolveTargetTasksCapability, taskStatusLabel, taskWaitWords,
  type TaskDetailsResponse, type TaskSummary,
} from "../tasks";
import { captureFor } from "./capture";
import { WorkbenchComposer } from "./WorkbenchComposer";
import { WorkbenchAnswer } from "./WorkbenchAnswer";
import { WorkbenchReview } from "./WorkbenchReview";
import { RequestLink, useWorkbenchRequests } from "./WorkbenchRequests";
import { resultInfo, WorkbenchResult } from "./WorkbenchResult";
import { readingTitle, WorkbenchReading } from "./WorkbenchReading";
import { WorkbenchThread } from "./WorkbenchThread";
import { WorkbenchContexts } from "./WorkbenchContexts";
import { WorkbenchMonitors } from "./WorkbenchMonitors";
import { appendRows, filterInbox, keyFor, nextKey, type InboxFilter, type ListView, type View } from "./workbench-model";

import "./workbench.css";

const Detail = lazy(() => import("../../views/tasks/TaskDetailView").then(m => ({ default: m.TaskDetailView })));

interface Props {
  manager?: string;
  item?: string;
  onToggleSidebar?: () => void;
}

interface Context {
  manager: string;
  owner: string;
  item?: string;
}

export function Workbench({ manager, item, onToggleSidebar }: Props) {
  const narrow = useMedia(NARROW);
  useEffect(() => {
    if (narrow) return;
    const wasMaximized = getLayout().maximized;
    if (!wasMaximized) toggleMaximized();
    return () => { if (getLayout().maximized !== wasMaximized) toggleMaximized(); };
  }, [narrow]);
  const shown = useShownManager();
  const owner = useSyncExternalStore(subscribeCredentialOwner, credentialOwner, credentialOwner);
  const target = manager || shown;
  const roster = useRoster();
  const writable = !!target && resolveTargetTasksCapability({roster, linkManager:target}).canWrite;
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-page text-ink" data-testid="workbench">
      <header className="wb-head flex shrink-0 items-center border-b bg-surface">
        <div className="flex shrink-0 items-center gap-2">
          {onToggleSidebar && <IconButton icon="sidebar" label={t("app.sidebar")} onClick={narrow ? onToggleSidebar : toggleMaximized} />}
          <h1 className="flex items-center gap-2 text-base font-semibold">
            <span className="wb-highlight"><Icon name="inbox" size={21} /></span>{t("workbench.title")}
          </h1>
        </div>
        <div className="wb-command mx-auto min-w-0">
          <WorkbenchComposer manager={target} capture={writable ? captureFor(owner) : undefined} />
        </div>
        <button type="button" className="wb-secondary wb-original"
          onClick={() => navigate({ name: "tasks", manager: target })}>
          <Icon name="list" size={16} />{t("workbench.tasks_home")}
        </button>
      </header>
      {target ? <Workspace key={JSON.stringify([owner, target, item])} owner={owner} manager={target} item={item} /> : <Spinner />}
    </div>
  );
}

const views = {needs_you:"inbox", active:"checklist", monitors:"clock", contexts:"chat", closed:"archive"} as const;

function Workspace(ctx: Context) {
  const [view, setView] = useState<View>("needs_you");
  const tabs = (
    <nav className="wb-side-tabs"
      aria-label={t("workbench.title")}>
      {(Object.keys(views) as View[]).map(value =>
        <button type="button" key={value} aria-pressed={value === view} onClick={() => setView(value)}
          className={view === value ? "wb-highlight" : "wb-secondary"}>
          <Icon name={views[value]} size={15} />{t(`workbench.${value}`)}
        </button>
      )}
    </nav>
  );
  return (
    <>
      {tabs}
      {view === "contexts" ? <WorkbenchContexts manager={ctx.manager} /> : view === "monitors" ? <WorkbenchMonitors manager={ctx.manager} /> :
        <WorkList key={view} {...ctx} view={view} />}
    </>
  );
}

type List = { rows: TaskSummary[]; next?: string; count: number };
function WorkList({ owner, manager, view, item }: Context & { view: ListView }) {
  const narrow = useMedia(ONE_PANE);
  const [list, setList] = useState<List>();
  const [filter, setFilter] = useState<InboxFilter>("any");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const linked = useRef(view === "needs_you" ? item : undefined);
  const [focus, setFocus] = useState<string>();
  const [opened, setOpened] = useState(false);
  const queue = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const load = useCallback(async (page?: List) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const reply = await listTasks({ owner, manager, filter: view, search:query, limit: 100, cursor: page?.next, signal: controller.signal });
      if (controller.signal.aborted || owner !== credentialOwner() || reply.notModified) return;
      const { tasks, counts, next_cursor } = reply.data;
      const rows = appendRows(page?.rows ?? [], tasks, manager);
      const count = view === "active" ? counts.open : view === "closed" ? counts.closed : counts.needs_you;
      setList({ rows, count, next: next_cursor && next_cursor !== page?.next ? next_cursor : undefined });
      if (linked.current) {
        const target = rows.find(row => row.id === linked.current);
        if (!target) {
          // A closed item or a receipt beyond the first page must never open
          // the first unrelated approval in its place.
          navigate({name:"tasks", manager, id:linked.current},true);
          return;
        }
        setFocus(keyFor(target));
        setOpened(true);
        linked.current = undefined;
      } else {
        setFocus(old => rows.some(row => keyFor(row) === old) ? old : undefined);
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(errorText(e));
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }, [manager, owner, view, query]);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    void load();
    let timer: number | undefined;
    const refresh = () => {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(() => void load(), 250);
    };
    const off = onHubEvent("todos", message => {
      if (!defaultKnown() || sameManager(manager, messageManager(message))) refresh();
    });
    const reconnect = onHubEvent("hello", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      off();
      reconnect();
      window.clearTimeout(timer);
      active.current?.abort();
    };
  }, [load, manager]);

  const all = list?.rows ?? [];
  const rows = filterInbox(all, filter);
  const requests = useWorkbenchRequests(manager, all, view === "needs_you");
  const hasSessions = requests.standalone.length > 0 && filter !== "reviews" && !query;
  const selected = rows.find(row => keyFor(row) === focus) ?? rows[0];
  const next = selected && nextKey(rows, keyFor(selected));
  const filtered = filter !== "any" || !!query;
  useEffect(() => {
    if (selected && keyFor(selected) !== focus) setFocus(keyFor(selected));
  }, [selected, focus]);
  useEffect(() => {
    const row = queue.current?.querySelector('[aria-current="true"]');
    row?.scrollIntoView?.({block:"nearest"});
  }, [focus, narrow]);
  const pick = (row: TaskSummary) => {
    setFocus(keyFor(row));
    setOpened(true);
  };
  const advance = () => {
    if (next) setFocus(next);
    void load();
  };
  const detailVisible = !!(opened && selected && narrow);
  return (
    <div className="flex min-h-0 flex-1">
      {!detailVisible && (
        <div className="wb-rail wb-queue flex min-h-0 min-w-0 shrink-0 flex-col border-r bg-surface">
          <div className="flex shrink-0 items-center justify-between gap-2 px-4 py-3">
            <h2 className="text-base font-semibold">{list && filtered
              ? t(list.next ? "workbench.matching_page" : "workbench.matching", { count:rows.length, total:list.count })
              : list ? t(view === "needs_you" ? "workbench.remaining" : "workbench.count", { count:list.count }) : t(`workbench.${view}`)}</h2>
            <IconButton icon="retry" disabled={busy} label={t("tasks-core.refresh")} onClick={() => void load()} />
          </div>
          {view === "needs_you" && <div className="shrink-0 space-y-2 px-3 pb-2">
            <div role="group" aria-label={t("workbench.inbox_filter")} className="wb-filters">
              {(["any","reviews","decisions"] as const).map(value =>
                <button key={value} type="button" aria-pressed={value === filter}
                  onClick={() => { setFilter(value); setOpened(false); }}>
                  {t(`workbench.filter_${value}`)}
                </button>)}
            </div>
            <input type="search" value={search} onChange={e=>{setSearch(e.target.value);setOpened(false);}}
              className="w-full rounded-control border border-line bg-surface px-3 py-2 text-meta"
              placeholder={t("workbench.find_item")} aria-label={t("workbench.find_item")} />
          </div>}
          <div ref={queue} className="min-h-0 flex-1 overflow-y-auto px-3 pb-3" key={JSON.stringify([query,filter])}>
            {error && <p role="alert" className="break-words p-2 text-label text-red">{error}</p>}
            {busy && !list && <Spinner />}
            {hasSessions && <section className="mb-2 border-b border-line pb-2">
              <h3 className="px-3 py-1 text-label font-medium text-ink-2">{t("workbench.session_requests")}</h3>
              {requests.standalone.map(item => <RequestLink key={item.key} card={item.card} />)}
            </section>}
            {list && !rows.length && !hasSessions && !error && <p className="p-3 text-meta text-ink-2">{t(filtered ? "workbench.no_matches":"workbench.empty")}</p>}
            {rows.map(row =>
              <Fragment key={keyFor(row)}>
              <button type="button" onClick={() => pick(row)}
                className="mb-1 flex w-full items-start gap-3 rounded-card px-3 py-4 text-start hover:bg-hover"
                aria-current={row === selected && !narrow ? "true" : undefined}>
                <span className="wb-icon wb-secondary rounded-control bg-inset">
                  <Icon name={row.phase === "pending_review" ? "checklist" : row.phase === "needs_you" ? "chat" : "file"} size={16} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 text-sm font-semibold [overflow-wrap:anywhere]">{readingTitle(row.title)}</span>
                  <span className="wb-secondary mt-1 block truncate text-label">{row.phase === "needs_you"
                    ? t("workbench.decision") : row.phase === "pending_review"
                      ? t("workbench.filter_reviews") : taskStatusLabel(row)}{row.updated_at && " · " + ago(row.updated_at)}</span>
                </span>
                {selected === row && !narrow && <span className="wb-highlight mt-2"><Icon name="chevronRight" size={15} /></span>}
              </button>
              {requests.attached.get(row.id)?.map(item => <RequestLink compact key={item.key} card={item.card} />)}
              </Fragment>)}
            {list?.next && <Button disabled={busy} onClick={() => void load(list)}>{t("workbench.more")}</Button>}
          </div>
        </div>
      )}
      {!narrow && list && !rows.length && !error && <div className="m-auto space-y-2 text-center">
        <span className="wb-highlight inline-flex rounded-full bg-inset p-3"><Icon name={hasSessions ? "hand" : "check"} size={24}/></span>
        <p className="text-base font-semibold">{hasSessions ? t("workbench.session_requests") : t(filtered ? "workbench.no_matches" : view === "needs_you" ? "workbench.caught_up" : "workbench.empty")}</p>
        {!filtered && <p className="text-meta text-ink-2">{t(hasSessions ? "workbench.open_request" : "workbench.new_hint")}</p>}
      </div>}
      {selected && (!narrow || opened) && (
        <div key={keyFor(selected)} className="min-w-0 flex-1 overflow-y-auto">
          <div className="wb-item mx-auto max-w-4xl pb-6">
            {narrow && <Button icon="arrowLeft" onClick={() => setOpened(false)}>{t("workbench.list")}</Button>}
            {narrow && error && <p role="alert" className="text-label text-red">{error}</p>}
            <WorkItem key={keyFor(selected)} row={selected} owner={owner} onAnswered={advance} onRefresh={load}
              onSkip={next ? () => setFocus(next) : undefined} />
            {next && <button type="button" onClick={() => setFocus(next)}
              className="wb-secondary mt-4 flex min-h-10 max-w-full items-center gap-2 rounded-control px-2 text-meta hover:bg-hover">
              <span className="shrink-0">{t("workbench.next")}</span>
              <span className="truncate font-medium">{readingTitle(rows.find(item => keyFor(item) === next)?.title ?? "")}</span>
              <Icon name="chevronRight" size={14} />
            </button>}
          </div>
        </div>
      )}
    </div>
  );
}

function WorkItem({ row, owner, onAnswered, onSkip, onRefresh }: {
  row: TaskSummary;
  owner: string;
  onAnswered: () => void;
  onRefresh: () => void;
  onSkip?: () => void;
}) {
  const roster = useRoster();
  const [detail, setDetail] = useState<TaskDetailsResponse>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [showDetail, setShowDetail] = useState(false);
  const open = () => setShowDetail(true);
  const capability = resolveTargetTasksCapability({ roster, linkManager: row.manager });
  useEffect(() => {
    const controller = new AbortController();
    setError(undefined);
    readTaskDetail(row.id, { manager: row.manager, owner, signal: controller.signal, dedupe: false })
      .then(data => {
        if (controller.signal.aborted || owner !== credentialOwner()) return;
        if (data.task?.id !== row.id || data.task.manager !== row.manager) {
          setError(t("workbench.changed"));
          return;
        }
        setDetail(data);
      }).catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [row, owner, attempt]);
  const task = detail?.task;
  const result = resultInfo(detail?.links);
  const review = task?.ask?.outcome !== "decide" && (task?.phase === "pending_review" ||
    task?.supervision?.state === "pending_review" || task?.supervision?.state === "user_check");
  const summary = detail?.recap?.summary || detail?.rounds?.find(r => r.summary)?.summary || task?.notes;
  const wait = taskWaitWords((task ?? row).wait);
  return (
    <section aria-label={readingTitle(row.title)} className="min-w-0 [overflow-wrap:anywhere]">
      <div className="wb-secondary mb-3 flex min-h-10 items-center justify-between gap-2 text-meta">
        <h2 className="flex min-w-0 items-center gap-2 font-medium">
          <span className="wb-highlight shrink-0"><Icon name="file" size={16} /></span>
          <span className="line-clamp-2">{readingTitle(task?.title || row.title)}</span>
        </h2>
        <button type="button" className="flex min-h-9 shrink-0 items-center gap-1 rounded-control px-2 hover:bg-hover" onClick={open}>
          <Icon name="history" size={15} />{t("workbench.details")}
        </button>
      </div>
      <div className="wb-sheet p-4 sm:p-6">
        <div className="wb-highlight mb-3 flex items-center gap-2 text-meta font-semibold">
          <Icon name={review ? "checklist" : "inbox"} size={16} />
          {result && task && !task.done_at && !task.cancelled_at ? t(result.kind === "delivery" ? "workbench.filter_reviews":"workbench.filter_decisions")
            : task?.ask?.outcome === "decide" ? t("workbench.decision") : taskStatusLabel(task ?? row)}
        </div>
        {error ? <div role="alert"><p className="mb-3 text-meta text-red">{error}</p>
          <Button onClick={() => setAttempt(x => x + 1)}>{t("tasks-core.refresh")}</Button></div> :
          !task ? <Spinner /> : result && detail && !task.ask && !task.supervision ?
            <WorkbenchResult key={JSON.stringify([owner,task.manager,task.id,result.version,task.updated_at])}
              detail={detail} info={result} owner={owner} canWrite={capability.canWrite}
              onAnswered={onAnswered} onRefresh={() => { setAttempt(x => x+1); onRefresh(); }} /> : <>
            <WorkbenchThread links={detail?.links} />
            {wait && <p className="mb-3 whitespace-pre-wrap text-meta text-ink-2">{wait}</p>}
            {review && task.supervision?.state === "user_check" && <h3 className="wb-heading mb-3">{t("workbench.verify")}</h3>}
            {review && detail
              ? <WorkbenchReview detail={detail} canWrite={capability.canWrite} openDetail={open} onAnswered={onAnswered} />
              : <WorkbenchAnswer task={task} canWrite={capability.canWrite} openDetail={open} onAnswered={onAnswered} />}
            {summary && <details className="mt-4 rounded-control bg-inset p-3 text-meta">
              <summary className="cursor-pointer">{t("workbench.context")}</summary>
              <WorkbenchReading text={summary} />
            </details>}
          </>}
        {onSkip && <div className="mt-4 flex justify-end border-t border-line pt-3">
          <Button size="sm" onClick={onSkip}>{t("workbench.later")}</Button></div>}
      </div>
      <Dialog open={showDetail} title={t("workbench.details")} closeOnBack onClose={() => setShowDetail(false)} width={960}>
        {showDetail && <div className="flex h-[70dvh] min-h-0 flex-col">
          <Suspense fallback={<Spinner />}>
            <Detail taskId={row.id} manager={row.manager} canWrite={capability.canWrite}
              onMutated={onRefresh} onDeleted={() => { setShowDetail(false); onRefresh(); }} />
          </Suspense>
        </div>}
      </Dialog>
    </section>
  );
}
