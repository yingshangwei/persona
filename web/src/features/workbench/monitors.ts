// The Routines page reads both repeating schedules and one-time follow-ups from /assistant/tasks.
// Its legacy /routines and /followups subsets omit disabled follow-ups and some run evidence.
import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../../lib/api";
import { currentListViewKey } from "../../lib/list-view-cache";
import { defaultKnown, messageManager, sameManager, stampedHeaders } from "../../lib/manager-choice";
import { isResumed } from "../../lib/reconnect";
import { historyRuns, nextRun, parseTime, runPhase, type Run, type RunHistory, type Task } from "../../lib/routines";
import { onHubEvent } from "../../lib/store";
import type { ExternalWatchListResponse } from "../../lib/watches";

type Lists = { tasks: Task[]; runs: Run[] } & Pick<ExternalWatchListResponse, "watches">;
type Source = keyof Lists;
export type Snapshot<T> =
  | { rows: T; readAt: Date }
  | { failure: "unavailable" | "failed" };

export function useMonitorList<S extends Source>(source: S, manager: string | undefined, viewKey: string) {
  const [result, setResult] = useState<{ attempt: number; snapshot: Snapshot<Lists[S]> }>();
  const [attempt, setAttempt] = useState(0);
  const refresh = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    const setSnapshot = (snapshot: Snapshot<Lists[S]>) => setResult({ snapshot, attempt });
    const current = () => !controller.signal.aborted && currentListViewKey() === viewKey;
    if (!current()) return;
    void api<Pick<Lists, S> & RunHistory>("/assistant/" + source, {
      headers: stampedHeaders(manager), signal: controller.signal, isAuthContextCurrent: current,
    }).then((reply) => {
      if (!current()) return;
      // Routines uses run_states when the server has unresolved deliveries.
      const rows = source === "runs" && (reply?.run_states != null || reply?.runs != null)
        ? historyRuns(reply) : reply?.[source];
      if (!Array.isArray(rows) || !rows.every((row) => typeof row?.id === "string" && row.id)) {
        setSnapshot({ failure: "failed" });
        return;
      }
      setSnapshot({ rows: rows as Lists[S], readAt: new Date() });
    }, (error) => {
      if (current()) setSnapshot({ failure: error instanceof ApiError && error.status === 404 ? "unavailable" : "failed" });
    });
    return () => controller.abort();
  }, [attempt, manager, source, viewKey]);

  useEffect(() => {
    let timer: number | undefined;
    const changed = () => {
      clearTimeout(timer);
      timer = window.setTimeout(refresh, 250);
    };
    const off = onHubEvent(source === "watches" ? "assistant_watches" : "assistant_schedule", (message) => {
      if (!defaultKnown() || sameManager(manager, messageManager(message))) changed();
    });
    const offHello = onHubEvent("hello", (message) => { if (!isResumed(message)) changed(); });
    return () => { off(); offHello(); clearTimeout(timer); };
  }, [manager, refresh, source]);

  return { snapshot: result?.snapshot, loading: result?.attempt !== attempt, refresh };
}

interface RunEvidence {
  latest?: Run;
  success?: Date;
}

// A task's history is bounded and shared with other tasks. A missing success in that
// window does not mean the task never succeeded. A legacy "ok" can be just a receipt.
export function groupRunEvidence(runs: Run[]) {
  const byTask = new Map<string, RunEvidence>();
  for (const run of runs) {
    const at = parseTime(run.at);
    if (!run.ref_id || !at) continue;
    const entry = byTask.get(run.ref_id) ?? {};
    if (!entry.latest || at.getTime() > Date.parse(entry.latest.at)) entry.latest = run;
    if (runPhase(run) === "succeeded" && (!entry.success || at > entry.success)) entry.success = at;
    byTask.set(run.ref_id, entry);
  }
  return byTask;
}

// Only compare a server-provided occurrence with its own evidence. In particular,
// do not reconstruct a daily or cron schedule from local time or infer data coverage.
export function scheduleEvidence(task: Task, history: RunEvidence | undefined, readAt: Date, now: Date) {
  const recorded = parseTime(task.last_phase_at) ?? parseTime(task.last_run);
  const latest = history?.latest;
  const runAt = parseTime(latest?.at);
  const useHistory = latest && runAt && (!recorded || runAt > recorded ||
    (runAt.getTime() === recorded.getTime() && (latest.delivery_unknown || !task.last_phase)));
  const run = useHistory ? latest : { status: task.last_status ?? "", phase: task.last_phase };
  const at = useHistory ? runAt : recorded;
  const phase = runPhase(run);
  const success = phase === "succeeded" && at && (!history?.success || at > history.success) ? at : history?.success;
  const until = task.repeat === "once" ? null : parseTime(task.until);
  const active = task.enabled === true && (!until || until > now);
  const due = nextRun(task);
  // Use the same one-minute grace as Routines. An old snapshot cannot prove a miss.
  const late = active && due && due.getTime() < now.getTime() - 60_000 && !parseTime(task.skip_next_at);
  const pending = phase === "accepted" || phase === "running" || phase === "unconfirmed" && !!at;
  const warning = !late ? undefined
    : readAt < due || (at && at >= due) ? "stale"
    : pending ? undefined : "overdue";
  return { at, phase, run, success, active, warning, error: useHistory ? latest.error : task.last_error };
}
