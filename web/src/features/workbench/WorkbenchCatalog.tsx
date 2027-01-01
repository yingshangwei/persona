import { useEffect, useMemo, useState } from "react";
import { formatDate, t } from "../../i18n";
import { credentialOwner } from "../../lib/api";
import { sameManager } from "../../lib/manager-choice";
import { navigate } from "../../lib/router";
import type { Machine, Session } from "../../lib/types";
import { Button, copyText, Spinner } from "../../ui/atoms";
import { listTasks, readTaskDetail } from "../tasks/api";
import type { TaskLinkRecord } from "../tasks/types";

// i18n-ignore: exact reserved task title shared across languages; not a display label.
const INDEX_TITLE = "历史会话索引";

interface CatalogRow {
  key: string;
  title: string;
  topics: string[];
  space: string;
  engine: string;
  last: string;
  visible: boolean;
}

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.length <= 2048;
function validRow(v: unknown): v is CatalogRow {
  if (!record(v) || !text(v.key) || !text(v.title) || !text(v.space) || !text(v.engine) || !text(v.last) ||
      !Array.isArray(v.topics) || !v.topics.every(text) || typeof v.visible !== "boolean") return false;
  const parts = v.key.split("/");
  return parts.length === 2 && parts.every(p => p !== "." && p !== ".." && /^[\p{L}\p{N}_.:@+-]+$/u.test(p)) &&
    (!v.last || (/^\d{4}-\d{2}-\d{2}T/.test(v.last) && Number.isFinite(Date.parse(v.last))));
}

export function catalogRows(links: readonly TaskLinkRecord[]) {
  const rows = new Map<string, CatalogRow>();
  for (const link of links) {
    if (link?.kind !== "workbench_catalog" || link.role !== "context" || link.source_extension ||
        !/^workbench:catalog:[1-9]\d*$/.test(link.external_ref) || !record(link.meta) ||
        link.meta.version !== 1 || !Array.isArray(link.meta.rows)) continue;
    for (const row of link.meta.rows) {
      if (!validRow(row)) continue;
      const prior = rows.get(row.key);
      if (!prior || (Date.parse(row.last) || 0) > (Date.parse(prior.last) || 0)) rows.set(row.key, row);
    }
  }
  return [...rows.values()].sort((a, b) => (Date.parse(b.last) || 0) - (Date.parse(a.last) || 0));
}

async function loadCatalog(manager: string, owner: string, signal: AbortSignal) {
  const matches = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await listTasks({ manager, owner, signal, cursor, search: INDEX_TITLE, filter: "active", limit: 100 });
    if (page.notModified || signal.aborted || credentialOwner() !== owner) return [];
    for (const task of page.data.tasks) {
      if (task.manager === manager && task.title === INDEX_TITLE && task.id && task.phase !== "done" && task.phase !== "cancelled") matches.add(task.id);
    }
    cursor = page.data.next_cursor;
    if (cursor && cursors.has(cursor)) throw new Error();
    if (cursor) cursors.add(cursor);
  } while (cursor);
  if (!matches.size) return [];
  if (matches.size !== 1) throw new Error();
  const [id] = matches;
  const detail = await readTaskDetail(id, { manager, owner, signal, dedupe: false });
  if (detail.task?.manager !== manager || detail.task.id !== id || detail.task.title !== INDEX_TITLE ||
      detail.task.done_at || detail.task.cancelled_at || detail.task.phase === "done" || detail.task.phase === "cancelled") throw new Error();
  return catalogRows(detail.links ?? []);
}

interface Props {
  owner: string;
  manager: string;
  sessions: readonly Session[];
  machines: readonly Machine[];
}

export default function WorkbenchCatalog({ manager, owner, sessions, machines }: Props) {
  const [rows, setRows] = useState<CatalogRow[]>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && owner === credentialOwner();
    if (current()) void loadCatalog(manager, owner, controller.signal).then(data => {
      if (current()) setRows(data);
    }, () => { if (current()) setError(true); });
    return () => controller.abort();
  }, [manager, owner, attempt]);

  // The index is historical. Only a matching current row can supply a navigation target.
  const live = useMemo(() => new Map(sessions.filter(s => sameManager(manager, s.manager) &&
    !s.deleted && !s.archived && !s.assistant && !s.hidden_by_directory && !s.is_subagent && s.machine_id && s.session_id)
    .map(s => [s.machine_id + "/" + s.session_id, s])), [manager, sessions]);
  const names = useMemo(() => new Map(machines.filter(m => sameManager(manager, m.manager))
    .map(m => [m.id, m.name])), [manager, machines]);
  const terms = query.normalize("NFKC").trim().toLowerCase().split(/\s+/);
  const results = rows?.filter(row => {
    const fields = [row.key, names.get(row.key.split("/")[0]), row.title, row.space, row.engine, ...row.topics];
    const value = fields.join(" ").normalize("NFKC").toLowerCase();
    return terms.every(term => value.includes(term));
  });
  return <>
    <input type="search" value={query} onChange={e => setQuery(e.target.value)}
      aria-label={t("workbench-catalog.search")} placeholder={t("workbench-catalog.search")}
      className="w-full rounded-control border border-line bg-field px-3 py-2 text-meta text-ink" />
    {error ? <div role="alert" className="space-y-2 text-meta text-ink-2">
      <p>{t("workbench-catalog.failed")}</p>
      <Button onClick={() => { setError(false); setAttempt(n => n + 1); }}>{t("tasks-core.refresh")}</Button>
    </div> : !results ? <Spinner /> : !results.length ? <p role="status" className="text-meta text-ink-2">
      {t(rows?.length ? "workbench-catalog.no_matches" : "workbench-catalog.empty")}
    </p> : <ul className="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
      {results.map(row => {
        const session = live.get(row.key);
        const mid = row.key.split("/")[0];
        return <li key={row.key} className="flex items-center gap-2 py-3">
          <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <h2 className="text-meta font-medium">{row.title || row.key}</h2>
            <p className="text-label text-ink-2">{[names.get(mid) || mid, row.engine, row.space,
              row.last && formatDate(row.last, { dateStyle: "short", timeStyle: "short" })].filter(Boolean).join(" · ")}</p>
            {!!row.topics.length && <p className="text-label text-ink-2">{row.topics.join(" · ")}</p>}
          </div>
          {session ? <Button size="sm" onClick={() => {
            if (owner === credentialOwner()) navigate({ name: "session", mid: session.machine_id, sid: session.session_id });
          }}>{t("workbench.original")}</Button> : <Button size="sm" tone="quiet" icon="copy" onClick={() => {
            if (owner === credentialOwner()) void copyText(row.key);
          }}>{t("workbench-catalog.copy")}</Button>}
        </li>;
      })}
    </ul>}
  </>;
}
