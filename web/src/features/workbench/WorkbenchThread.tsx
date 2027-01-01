import { formatDate, t } from "../../i18n";
import { navigate } from "../../lib/router";
import { Button } from "../../ui/atoms";
import type { TaskLinkRecord } from "../tasks/types";

type Message = { id: string; at: string; excerpt: string; mid: string; sid: string };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const routeId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 512 &&
  v === v.trim() && v !== "." && v !== ".." && !/[\s/\\?#%\p{Cc}\p{Cs}]/u.test(v);

// Context links are not instructions or navigation URLs. Only display plain excerpts
// and construct links through the native session router.
export function threadMessages(links: readonly TaskLinkRecord[]): Message[] {
  const result = new Map<string, Message>();
  for (const link of links) {
    if (link?.kind !== "owner_thread" || link.role !== "context" || link.source_extension) continue;
    const m = link.meta;
    if (!record(m) || m.version !== 1 || !routeId(m.machine) || !routeId(m.session) ||
      link.external_ref !== "owner_thread:" + m.machine + ":" + m.session ||
      typeof m.count !== "number" || !Number.isSafeInteger(m.count) || m.count < 1 ||
      !Array.isArray(m.events) || m.events.length > 12 || m.events.length > m.count) continue;
    for (const e of m.events) {
      if (!record(e) || typeof e.id !== "string" || !e.id.trim() || e.id.length > 512 ||
        typeof e.excerpt !== "string" || !e.excerpt.trim() || e.excerpt.length > 4096 ||
        typeof e.at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(e.at) ||
        !Number.isFinite(Date.parse(e.at))) continue;
      const id = JSON.stringify([m.machine, m.session, e.id]);
      result.set(id, { id, at: e.at, excerpt: e.excerpt, mid: m.machine, sid: m.session });
    }
  }
  return [...result.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 12);
}

function MessageRow({ item }: { item: Message }) {
  return <div className="py-1.5">
    <div className="flex flex-wrap items-center justify-between gap-1">
      <time className="text-label text-ink-2" dateTime={item.at}>{formatDate(item.at, { dateStyle: "short", timeStyle: "short" })}</time>
      <Button size="sm" tone="quiet" onClick={() => navigate({ name: "session", mid: item.mid, sid: item.sid })}>{t("workbench.original")}</Button>
    </div>
    <p className="whitespace-pre-wrap text-meta text-ink [overflow-wrap:anywhere]">{item.excerpt}</p>
  </div>;
}

export function WorkbenchThread({ links }: { links?: TaskLinkRecord[] }) {
  const [latest, ...earlier] = threadMessages(Array.isArray(links) ? links : []);
  if (!latest) return null;
  return <section className="mb-4 min-w-0 rounded-control bg-inset p-3">
    <h3 className="text-meta font-medium">{t("workbench.latest_request")}</h3>
    <MessageRow item={latest} />
    {!!earlier.length && <details>
      <summary className="cursor-pointer py-2 text-label text-accent-ink">{t("workbench.earlier_requests")}</summary>
      <div className="divide-y divide-line">{earlier.map(item => <MessageRow key={item.id} item={item} />)}</div>
    </details>}
  </section>;
}
