import { formatDate, t } from "../../i18n";
import { navigate } from "../../lib/router";
import { plainMarkdown } from "../../lib/plain-markdown";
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
  const jobs = groupedJobs(links,latest.mid,latest.sid);
  return <section className="mb-4 min-w-0 rounded-control bg-inset p-3">
    <h3 className="text-meta font-medium">{t("workbench.latest_request")}</h3>
    <MessageRow item={latest} />
    {jobs.length>0 && <details data-testid="workbench-jobs" className="border-t border-line">
      <summary className="wb-highlight cursor-pointer py-2 text-meta">
        {t("workbench.job_threads",{count:jobs.length})}
      </summary>
      <ul className="divide-y divide-line">
        {jobs.map(job=><li key={job.id} className="space-y-1 py-2">
          <div className="wb-secondary flex flex-wrap items-center gap-2 text-label">
            <span>{t(`workbench.job_${job.status}`)}</span>
            <span>{t("workbench.job_inputs",{count:job.count})}</span>
            {job.origin && <button className="wb-highlight ml-auto hover:underline" type="button"
              onClick={()=>navigate({name:"session",mid:latest.mid,sid:latest.sid,view:"chat",at:job.origin})}>
              {t("workbench.owner_message")}
            </button>}
          </div>
          <div className="line-clamp-2 text-sm font-medium">{jobPreview(job.title)}</div>
          {job.latest && job.count>1 && job.latest!==job.title &&
            <div className="wb-secondary line-clamp-2 text-meta">{jobPreview(job.latest)}</div>}
        </li>)}
      </ul>
    </details>}
    {!!earlier.length && <details>
      <summary className="cursor-pointer py-2 text-label text-accent-ink">{t("workbench.earlier_requests")}</summary>
      <div className="divide-y divide-line">{earlier.map(item => <MessageRow key={item.id} item={item} />)}</div>
    </details>}
  </section>;
}

const states = ["open","active","delivered","decision","recorded","unresolved","history"] as const;
export function jobPreview(text: string) {
  const normalized=text.replace(/\\[ \t]*\n/g,"\n").replace(/(\d+)\\\./g,"$1.");
  return plainMarkdown(normalized) || normalized;
}
interface Job {id:string;title:string;count:number;status:typeof states[number];latest?:string;origin?:string}
export function groupedJobs(links:readonly TaskLinkRecord[]|undefined,mid:string,sid:string):Job[] {
  if (!Array.isArray(links)) return [];
  const jobs=new Map<string,Job>();
  for (const link of links) {
    if (link?.kind!=="owner_jobs" || link.role!=="context" || link.source_extension ||
      !/^workbench-jobs\/v1\/[0-9a-f]{32}$/.test(link.external_ref||"")) continue;
    const m=link.meta;
    if (!record(m) || m.version!==1 || m.machine!==mid || m.session!==sid ||
      !Array.isArray(m.jobs) || m.jobs.length>16) continue;
    for (const row of m.jobs) {
      if (!record(row) || typeof row.id!=="string" || !/^[a-f0-9]{32}$/.test(row.id) ||
        typeof row.title!=="string" || !row.title.trim() || row.title.length>240 ||
        typeof row.count!=="number" || !Number.isSafeInteger(row.count) || row.count<1) continue;
      const status=states.find(s=>row.status===s);
      if (!status || jobs.size>=16) continue;
      const origin=typeof row.origin==="string" && /^[\w.:-]{1,192}(?:#\d{1,8})?$/.test(row.origin) &&
        !row.origin.startsWith("input-") ? row.origin : undefined;
      jobs.set(row.id,{id:row.id,title:row.title,count:row.count,status,origin,
        latest:typeof row.latest==="string" ? row.latest.slice(0,400):undefined});
    }
  }
  return [...jobs.values()];
}
