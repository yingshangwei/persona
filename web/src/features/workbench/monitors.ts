// The Routines page reads both repeating schedules and one-time follow-ups from /assistant/tasks.
// Its legacy /routines and /followups subsets omit disabled follow-ups and some run evidence.
import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../../lib/api";
import { currentListViewKey } from "../../lib/list-view-cache";
import { defaultKnown, messageManager, sameManager, stampedHeaders } from "../../lib/manager-choice";
import { isResumed } from "../../lib/reconnect";
import type { Task } from "../../lib/routines";
import { onHubEvent } from "../../lib/store";
import type { ExternalWatchListResponse } from "../../lib/watches";

type Lists = { tasks: Task[] } & Pick<ExternalWatchListResponse, "watches">;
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
    void api<Pick<Lists, S>>("/assistant/" + source, {
      headers: stampedHeaders(manager), signal: controller.signal, isAuthContextCurrent: current,
    }).then((reply) => {
      if (!current()) return;
      const rows = reply?.[source];
      if (!Array.isArray(rows) || !rows.every((row) => typeof row?.id === "string" && row.id)) {
        setSnapshot({ failure: "failed" });
        return;
      }
      setSnapshot({ rows, readAt: new Date() });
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
    const off = onHubEvent(source === "tasks" ? "assistant_schedule" : "assistant_watches", (message) => {
      if (!defaultKnown() || sameManager(manager, messageManager(message))) changed();
    });
    const offHello = onHubEvent("hello", (message) => { if (!isResumed(message)) changed(); });
    return () => { off(); offHello(); clearTimeout(timer); };
  }, [manager, refresh, source]);

  return { snapshot: result?.snapshot, loading: result?.attempt !== attempt, refresh };
}
