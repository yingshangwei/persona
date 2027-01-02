import { useEffect, useRef, useState } from "react";
import { formatDate, t } from "../../i18n";
import { api, ApiError, credentialOwner, enc } from "../../lib/api";
import { addQuote } from "../../lib/drafts";
import { stampedHeaders } from "../../lib/manager-choice";
import { navigate } from "../../lib/router";
import { Button, toast } from "../../ui/atoms";
import { textareaClass } from "../../views/assistant/parts";
import type { TaskDetailsResponse, TaskLinkRecord } from "../tasks/types";
import { OriginalReply, WorkbenchReading } from "./WorkbenchReading";

type ResultInfo = {
  version: string; kind: "delivery" | "decision"; at: string;
  machine?: string; session?: string; parent?: string;
  options: string[]; item?: string; url?: string; source?: string;
  content?: "excerpt" | "curated" | "task_summary";
  subject?: string; requestItem?: string;
};
const safeKey = (value: unknown): value is string => typeof value === "string" &&
  /^[a-zA-Z0-9_.-]{1,154}$/.test(value) && value !== "." && value !== "..";

// A context link is an untrusted reference. It must never be interpreted as a
// command, a task acceptance or a destination to send a message automatically.
export function resultInfo(links?: TaskLinkRecord[]): ResultInfo | undefined {
  const candidates = links?.filter(link => link?.kind === "owner_result" && link.role === "context" && !link.source_extension);
  if (candidates?.length !== 1) return;
  const link = candidates[0];
  if (!link.meta || typeof link.meta !== "object" || Array.isArray(link.meta)) return;
  const m = link.meta as Record<string, unknown>;
  if (typeof link.external_ref !== "string" || !/^workbench-result\/v1\/[a-f0-9]{32}$/.test(link.external_ref) ||
    m.version !== 1 || m.ref !== link.external_ref || !["delivery","decision"].includes(String(m.kind)) ||
    typeof m.at !== "string" || !Number.isFinite(Date.parse(m.at))) return;
  const info: ResultInfo = {
    version: link.external_ref, kind: m.kind === "decision" ? "decision" : "delivery", at: m.at,
    options: Array.isArray(m.options) ? m.options.filter((x): x is string =>
      typeof x === "string" && !!x.trim() && x.length <= 180).slice(0, 6) : [],
  };
  if (safeKey(m.machine) && safeKey(m.session)) {
    info.machine = m.machine; info.session = m.session;
    if (typeof m.item === "string" && /^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,191}(?:#\d{1,8})?$/.test(m.item)) info.item = m.item;
  }
  if (safeKey(m.parent)) info.parent = m.parent;
  if (typeof m.work === "string" && /^[a-f0-9]{32}$/.test(m.work) &&
      typeof m.subject === "string" && m.subject.trim() && m.subject.length<=240) {
    info.subject=m.subject;
    if (typeof m.request_item==="string" && /^[\w.:-]{1,192}(?:#\d{1,8})?$/.test(m.request_item) &&
        !m.request_item.startsWith("input-")) info.requestItem=m.request_item;
  }
  if (m.content === "excerpt" || m.content === "curated" || m.content === "task_summary") info.content = m.content;
  if (typeof m.source === "string" && m.source.length <= 150) info.source = m.source;
  if (link.url) {
    try {
      const u = new URL(link.url);
      if (u.protocol === "https:" && !u.username && !u.password) info.url = u.href;
    } catch { /* keep the report readable without a link */ }
  }
  return info;
}

type Action = "comment" | "record" | "ack";
type Receipt = {ok: boolean; id: string; manager: string; closed: boolean; updated_at: string};

export function WorkbenchResult({detail, info, owner, canWrite, onRefresh, onAnswered}: {
  detail: TaskDetailsResponse; info: ResultInfo; owner: string; canWrite: boolean;
  onRefresh: () => void; onAnswered: () => void;
}) {
  const {task} = detail;
  const decision = info.kind === "decision";
  const active = !task.done_at && !task.cancelled_at && !task.ask && !task.supervision &&
    task.phase === (decision ? "needs_you" : "pending_review");
  const [input, setInput] = useState("");
  const [editing, setEditing] = useState(false);
  const [state, setState] = useState<"ready"|"saving"|"locked"|"stale"|"unknown">("ready");
  const lock = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const isCurrent = () => mounted.current && owner === credentialOwner();
  async function submit(action: Action) {
    if (!canWrite || !active || lock.current || !isCurrent() || (action !== "ack" && !input.trim())) return;
    lock.current = true;
    setState("saving");
    try {
      const reply = await api<Receipt>("/tasks/" + enc(task.id) + "/result-receipt", {
        method: "POST", headers: stampedHeaders(task.manager), isAuthContextCurrent: isCurrent,
        json: {action, text: input.trim(), version: info.version, updated_at: task.updated_at},
      });
      if (!isCurrent()) return;
      if (reply?.ok !== true || reply.id !== task.id || reply.manager !== task.manager ||
          reply.closed !== (action !== "comment") || !reply.updated_at) throw new Error();
      setState("locked");
      toast(t(action === "comment" ? "workbench.comment_saved" : "workbench.receipt_saved"), "ok");
      if (reply.closed) onAnswered();
      else onRefresh();
    } catch (err) {
      if (isCurrent()) setState(err instanceof ApiError && err.status === 409 ? "stale" : "unknown");
    }
  }
  const followUp = () => {
    if (!info.machine || !info.session || !isCurrent()) return;
    // Open a draft at the originating session. Visiting the action sends nothing.
    addQuote(info.machine + "/" + info.session, {
      task: { id: task.id, title: task.title },
      text: [task.notes?.split("\n\n[")[0]?.slice(0, 750), info.at].filter(Boolean).join("\n"),
    }, false);
    navigate({name:"session",mid:info.machine,sid:info.session});
  };
  return <section className="space-y-4 text-meta [overflow-wrap:anywhere]" data-testid="independent-result">
    <div className="flex flex-wrap items-center gap-2 text-label text-ink-2">
      <span>{t("workbench.delivered_at", {time: formatDate(info.at,{dateStyle:"short", timeStyle:"short"})})}</span>
      {info.parent && <button className="wb-highlight hover:underline" type="button"
        onClick={() => navigate({name:"tasks", id:info.parent, manager:task.manager})}>{t("workbench.source_task")}</button>}
      {info.requestItem && info.machine && info.session && <button type="button" className="wb-highlight hover:underline"
        onClick={()=>navigate({name:"session",mid:info.machine!,sid:info.session!,view:"chat",at:info.requestItem})}>
        {t("workbench.owner_message")}
      </button>}
      {info.session && info.machine && <button className="wb-highlight hover:underline" type="button"
        onClick={() => navigate({name:"session",mid:info.machine!,sid:info.session!,
          ...(info.item && {view:"chat",at:info.item})})}>{t(info.item ? "workbench.original_item":"workbench.original")}</button>}
    </div>
    <div className="space-y-2">
      <div className="wb-secondary text-label font-medium">{t(info.content === "curated" ? "workbench.curated_note" :
        info.content === "excerpt" ? "workbench.auto_excerpt" :
        info.content === "task_summary" ? "workbench.task_summary" : "workbench.saved_note")}</div>
      <WorkbenchReading text={task.notes} />
    </div>
    {info.machine && info.session && info.item &&
      <OriginalReply key={JSON.stringify([owner,task.manager,info.machine,info.session,info.item])}
        machine={info.machine} session={info.session} item={info.item} owner={owner} manager={task.manager} />}
    {info.url && <a className="wb-highlight inline-block underline" href={info.url} target="_blank" rel="noreferrer noopener">
      {info.source || t("workbench.source_link")} ↗
    </a>}
    {canWrite && active && <>
      {decision && info.options.length > 0 && <div className="flex flex-wrap gap-2">
        {info.options.map((text, index) => <button key={index} type="button" disabled={state !== "ready"}
          onClick={() => setInput(text)} aria-pressed={input === text}
          className="wb-option min-h-11 rounded-control border border-line px-3 py-2 text-start aria-pressed:bg-accent-tint">
          {text}
        </button>)}
      </div>}
      {(decision || editing) && <textarea value={input} maxLength={900} rows={3} readOnly={state !== "ready"}
        className={textareaClass} aria-label={t("workbench.review_note")} placeholder={t("workbench.review_note")}
        onChange={e=>setInput(e.target.value)} />}
      <p className="text-label text-ink-2">{t(decision ? "workbench.record_scope" : "workbench.ack_scope")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button tone="primary" disabled={state !== "ready" || (decision && !input.trim())}
          onClick={()=>void submit(decision ? "record":"ack")}>
          {t(decision ? "workbench.record_choice" : "workbench.ack_only")}
        </Button>
        <Button disabled={state !== "ready" || ((decision || editing) && !input.trim())}
          onClick={()=>decision || editing ? void submit("comment") : setEditing(true)}>
          {t(decision || editing ? "workbench.comment_only":"workbench.comment")}
        </Button>
        {info.machine && info.session && <Button icon="chat" tone="quiet" onClick={followUp} disabled={state === "saving"}>
          {t("workbench.result_followup")}
        </Button>}
      </div>
      {(state === "stale" || state === "unknown" || state === "locked") && <div className="space-y-2">
        <p role="status">{t(state === "stale" ? "workbench.result_stale" :
          state === "unknown" ? "workbench.result_unknown":"workbench.receipt_saved")}</p>
        <Button onClick={onRefresh}>{t("tasks-core.refresh")}</Button>
      </div>}
    </>}
  </section>;
}
