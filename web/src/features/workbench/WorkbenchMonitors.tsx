// A read-only summary for people checking on their schedules. Editing stays in Routines.
import { useMemo, type ReactNode } from "react";
import { formatDate, t } from "../../i18n";
import { useListViewKey } from "../../lib/list-view-cache";
import { useChosenManager, useShownManager } from "../../lib/manager-choice";
import { href, onLinkClick } from "../../lib/router";
import { momentLabel, nextText, parseTime, ruleText, runStatusWord, taskTitle, untilText, type Task } from "../../lib/routines";
import {
  watchActionLabel, watchLastMatchedLine, watchLifecycleLabel, watchStatusLabel, type ExternalWatchView,
} from "../../lib/watches";
import { cx, IconButton, Pill, useNow } from "../../ui/atoms";
import { Disclosure } from "../../ui/Disclosure";
import { ErrorDetailsText } from "../../ui/ErrorNotice";
import { ListError, ListLoading } from "../../ui/ListError";
import { SectionTitle } from "../../views/assistant/parts";
import { groupRunEvidence, scheduleEvidence, useMonitorList, type Snapshot } from "./monitors";

const routines = { name: "routines" } as const;

export function WorkbenchMonitors({ manager }: { manager?: string }) {
  const viewKey = useListViewKey();
  const chosen = useChosenManager();
  const owner = manager || chosen || undefined;
  return <MonitorPanel key={JSON.stringify([viewKey, owner])} viewKey={viewKey} manager={owner} />;
}

function MonitorPanel({ manager, viewKey }: { manager?: string; viewKey: string }) {
  const shown = useShownManager();
  const now = new Date(useNow(30_000));
  const tasks = useMonitorList("tasks", manager, viewKey);
  const watches = useMonitorList("watches", manager, viewKey);
  const runs = useMonitorList("runs", manager, viewKey);
  const history = runs.snapshot && "rows" in runs.snapshot ? runs.snapshot.rows : undefined;
  const evidence = useMemo(() => groupRunEvidence(history ?? []), [history]);
  const readAt = tasks.snapshot && "readAt" in tasks.snapshot ? tasks.snapshot.readAt : now;
  const canManage = !manager || manager === shown;
  return (
    <section aria-label={t("workbench-monitors.title")} className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">
      <div className="mx-auto flex max-w-3xl flex-col gap-5 px-4 py-4 sm:px-6">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="flex-1 text-card-title font-semibold text-ink">{t("workbench-monitors.title")}</h2>
          <IconButton icon="retry" label={t("assistant-routines.refresh")} disabled={tasks.loading || watches.loading || runs.loading}
            onClick={() => { tasks.refresh(); watches.refresh(); runs.refresh(); }} />
          {!canManage
            ? <span className="text-label text-ink-2">{t("workbench-monitors.other_manager")}</span>
            : <a className="touch-hit whitespace-nowrap text-meta font-medium text-accent-ink hover:underline"
                href={href(routines)} onClick={(e) => onLinkClick(e, routines)}>{t("workbench-monitors.manage")}</a>}
        </div>
        {runs.snapshot && "failure" in runs.snapshot && !runs.loading &&
          <ListError text={t("workbench-monitors.history_failed")} onRetry={runs.refresh} />}
        <MonitorList {...tasks} title={t("workbench-monitors.tasks")} empty={t("workbench-monitors.empty_tasks")}
          failure={t("workbench-monitors.tasks_failed")} hint={t("workbench-monitors.scheduled")}>
          {(task) => <ScheduleRow key={task.id} task={task} now={now} canManage={canManage} historyKnown={!!history}
            evidence={scheduleEvidence(task, evidence.get(task.id), readAt, now)} />}
        </MonitorList>
        <MonitorList {...watches} title={t("workbench-monitors.watches")} empty={t("workbench-monitors.empty_watches")}
          failure={t("workbench-monitors.watches_failed")}>
          {(watch) => <WatchRow key={watch.id} watch={watch} now={now} />}
        </MonitorList>
      </div>
    </section>
  );
}

function MonitorList<T>({ title, empty, failure, hint, snapshot, loading, refresh, children }: {
  title: string; empty: string; failure: string; hint?: string;
  snapshot?: Snapshot<T[]>; loading: boolean; refresh: () => void; children: (row: T) => ReactNode;
}) {
  const readAt = snapshot && "readAt" in snapshot ? snapshot.readAt : undefined;
  return (
    <section aria-label={title} aria-busy={loading}>
      <SectionTitle right={readAt && <span className="text-submeta text-ink-3 tabular-nums">
        {loading ? t("common.loading") : t("workbench-monitors.read_at", { time: formatDate(readAt, { dateStyle: "short", timeStyle: "short" }) })}
      </span>}>{title}</SectionTitle>
      {!snapshot || (loading && !readAt) ? <ListLoading />
        : "failure" in snapshot ? <ListError text={snapshot.failure === "unavailable" ? t("workbench-monitors.unavailable") : failure} onRetry={refresh} />
        : !snapshot.rows.length ? <p className="px-1 py-2 text-meta text-ink-2">{empty}</p>
        : <>
          <ul className="divide-y divide-line rounded-card bg-surface px-4 shadow-hairline">{snapshot.rows.map(children)}</ul>
          {hint && <p className="mt-2 px-1 text-submeta text-ink-3">{hint}</p>}
        </>}
    </section>
  );
}

function ScheduleRow({ task, now, evidence, canManage, historyKnown }: {
  task: Task; now: Date; evidence: ReturnType<typeof scheduleEvidence>; canManage: boolean; historyKnown: boolean;
}) {
  const { phase, run, at, success, warning, active, error } = evidence;
  const status = task.enabled === true ? t("workbench-monitors.enabled")
    : task.enabled === false ? t("lib-routines.off") : t("workbench-monitors.unknown");
  const last = at && phase === "succeeded"
    ? t("workbench-monitors.last_success", { time: formatDate(at, { dateStyle: "short", timeStyle: "short" }) })
    : at ? t("lib-routines.last", { moment: momentLabel(at, now), status: runStatusWord(run) })
    : task.last_phase || task.last_status ? runStatusWord(run) : t("workbench-monitors.no_run");
  const failed = active && phase === "failed";
  const details = [task.execution_error, (phase === "failed" || phase === "skipped") && error].filter(Boolean).join("\n");
  const issue = active && (warning || failed || task.execution_error || (phase === "unconfirmed" && at));
  return (
    <li className="space-y-1 py-3 text-label text-ink-2 [overflow-wrap:anywhere]">
      <div className="flex items-start gap-2">
        <h3 className="min-w-0 flex-1 text-meta font-medium text-ink">{taskTitle(task)}</h3>
        <Pill tone={task.enabled === true ? "accent" : undefined}>{status}</Pill>
      </div>
      <p className="tabular-nums">{[
        task.repeat === "once" && t("assistant-routines.section_follow_ups"),
        task.repeat === "interval" && (task.every_minutes ?? 0) > 0 && ruleText(task),
        active && (nextText(task, now) || t("workbench-monitors.no_next")),
        untilText(task, now),
      ].filter(Boolean).join(" · ")}</p>
      <p className={cx("tabular-nums", failed && "text-red")}>{last}</p>
      {phase !== "succeeded" && historyKnown && <p className="tabular-nums">{success
        ? t("workbench-monitors.last_success", { time: formatDate(success, { dateStyle: "short", timeStyle: "short" }) })
        : t("workbench-monitors.no_success")}</p>}
      {active && task.execution_error && <p className="text-red">{t("workbench-monitors.execution_error")}</p>}
      {warning && <p className="text-orange">{warning === "overdue"
        ? t("workbench-monitors.overdue") : t("workbench-monitors.stale")}</p>}
      {issue && canManage && <a className="touch-hit inline-block py-1 text-accent-ink hover:underline"
        href={href(routines)} onClick={(e) => onLinkClick(e, routines)}>{t("workbench-monitors.check_runs")}</a>}
      {details && <Disclosure kind="raw"><ErrorDetailsText text={details} /></Disclosure>}
    </li>
  );
}

function WatchRow({ watch, now }: { watch: ExternalWatchView; now: Date }) {
  const known = watch.status === "active" || watch.status === "paused" || watch.status === "completed";
  const matched = parseTime(watch.last_triggered_at) || (watch.trigger_count === 0 && watch.status !== "completed");
  return (
    <li className="space-y-1 py-3 text-label text-ink-2 [overflow-wrap:anywhere]">
      <div className="flex items-start gap-2">
        <h3 className="min-w-0 flex-1 text-meta font-medium text-ink">{watch.title}</h3>
        <Pill tone={watch.status === "active" ? "accent" : undefined}>
          {known ? watchStatusLabel(watch) : t("workbench-monitors.unknown")}
        </Pill>
      </div>
      <p>{[
        watch.status === "active" && typeof watch.one_shot === "boolean" && watchLifecycleLabel(watch),
        (watch.on_match === "notify" || watch.on_match === "wake") && watchActionLabel(watch),
      ].filter(Boolean).join(" · ")}</p>
      <p className="tabular-nums">{matched ? watchLastMatchedLine(watch, now) : t("workbench-monitors.unknown_match")}</p>
    </li>
  );
}
