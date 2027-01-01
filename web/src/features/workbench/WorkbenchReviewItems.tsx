import { useEffect, useRef, useState } from "react";
import { formatDate, t } from "../../i18n";
import { api, ApiError, credentialOwner, enc } from "../../lib/api";
import { uuid } from "../../lib/format";
import { stampedHeaders } from "../../lib/manager-choice";
import { checklist, type CriterionStatus } from "../../lib/supervision";
import type { Todo } from "../../lib/todos";
import { Button, Spinner } from "../../ui/atoms";
import { AcceptanceEvidence } from "../../views/assistant/AcceptanceEvidence";
import { VerificationFollowUp } from "../../views/assistant/VerificationFollowUp";
import { textareaClass } from "../../views/assistant/parts";
import type { TaskAcceptReply } from "../tasks/types";

type Entry = { action: "comment" | "pass"; text?: string; at: string; revision: string };
type Item = CriterionStatus & { revision: string; passed: boolean; can_pass: boolean; history?: Entry[] };
interface View {
  id: string;
  manager: string;
  asked_at: string;
  items: Item[];
  complete: boolean;
}
type Change = { action: "comment" | "pass"; revision: string; text: string; op: string };

export function useOwnerReview(todo: Todo, owner: string, round: string) {
  const [view, setView] = useState<View | "legacy" | "error">();
  const [posting, setPosting] = useState(false);
  const [failure, setFailure] = useState("");
  const active = useRef<AbortController | null>(null);
  const pending = useRef<Change | null>(null);
  const locked = useRef(false);
  const url = "/tasks/" + enc(todo.id) + "/criterion-reviews";
  const { manager, id } = todo;
  const valid = (v: View) => v?.manager === manager && v.id === id && v.asked_at === round && Array.isArray(v.items)
    && v.items.every(c => !!c.criterion && !!c.revision && typeof c.passed === "boolean" && typeof c.can_pass === "boolean");
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    const current = () => !controller.signal.aborted && owner === credentialOwner();
    // Old servers can return the SPA shell for an unknown GET. It is never a write acknowledgement.
    let shell = false;
    void api<View>(url, { allowHtmlResponse: true, onResponse: headers => {
      shell = headers.get("Content-Type")?.toLowerCase().startsWith("text/html") === true;
    }, headers: stampedHeaders(manager), signal: controller.signal, isAuthContextCurrent: current,
      dedupe: false }).then(result => {
      if (current()) setView(shell ? "legacy" : valid(result) ? result : "error");
    }, e => {
      if (current()) setView(e instanceof ApiError && [404, 405, 501].includes(e.status) ? "legacy" : "error");
    });
    return () => controller.abort();
  }, [url, manager, owner, round]);

  const current = () => !!active.current && !active.current.signal.aborted && owner === credentialOwner();
  async function save(change: Omit<Change, "op">) {
    if (locked.current || !current()) return false;
    locked.current = true;
    setFailure("");
    setPosting(true);
    const last = pending.current;
    const next = last && last.text === change.text && last.action === change.action && last.revision === change.revision
      ? last : { ...change, op: uuid() };
    pending.current = next;
    try {
      const result = await api<View>(url, { method: "POST", headers: stampedHeaders(manager), isAuthContextCurrent: current,
        json: { asked_at: round, ...next } });
      if (!current()) return false;
      if (!valid(result)) throw new Error();
      setView(result);
      pending.current = null;
      return true;
    } catch (e) {
      if (current()) {
        if (e instanceof ApiError && e.status === 409) setFailure(t("workbench-review.stale"));
        else setFailure(t("workbench-review.check_save"));
      }
      return false;
    } finally {
      locked.current = false;
      if (current()) setPosting(false);
    }
  }

  function finish() {
    return api<TaskAcceptReply>(url, { method: "POST", headers: stampedHeaders(manager), isAuthContextCurrent: current,
      json: { asked_at: round, action: "finish" } });
  }
  return { view, posting, failure, save, finish };
}

function follow(todo: Todo, criterion: string, evidence?: string) {
  if (!todo.ask || !todo.origin) return null;
  const summary = [criterion, evidence].filter(Boolean).join("\n");
  return <VerificationFollowUp textLink todo={{ ...todo, ask: { ...todo.ask, summary } }} />;
}

export function WorkbenchReviewItems({ todo, review, criteria }: {
  todo: Todo;
  review: ReturnType<typeof useOwnerReview>;
  criteria: string[];
}) {
  const { view, posting, failure, save } = review;
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  if (!view) return <Spinner />;
  if (view === "legacy" || view === "error") {
    const checks = checklist(todo.supervision);
    return <div className="space-y-2 text-label">
      <p>{t(view === "legacy" ? "workbench-review.legacy" : "workbench-review.detail")}</p>
      {todo.origin && criteria.map((c, i) => <div key={i} className="flex flex-wrap items-center gap-2">
        <span>{c}</span>{follow(todo, c, checks.find(row => row.criterion === c)?.evidence)}
      </div>)}
    </div>;
  }
  if (!view.items.length) return null;
  return <div className="space-y-2">
    <p className="text-label text-ink-2">{t("workbench-review.require_all")}</p>
    <ul className="divide-y divide-line">{view.items.map(item => {
      const { revision, criterion, evidence, artifacts } = item;
      const text = drafts[revision];
      const mark = artifacts?.some(a => a.stale) ? "stale" : item.state === "met" ? "met" : item.state === "not_met" ? "missing" : "open";
      return <li key={revision} className="space-y-2 py-3">
        <p className="font-medium">{criterion}</p>
        <p className={item.passed ? "text-label text-green" : "text-label text-ink-2"}>
          {item.passed ? t("criterion-review.acceptance_owner_passed") : t("criterion-review.acceptance_" + mark)}
        </p>
        <AcceptanceEvidence todo={todo} entry={{ ...item, mark }} />
        {item.at && <p className="text-submeta text-ink-3">
          {item.by?.startsWith("agent:") ? t("criterion-review.acceptance_agent")
            : item.by?.startsWith("supervisor:") ? t("criterion-review.acceptance_supervisor") : ""}
          {" "}<time dateTime={item.at}>{formatDate(item.at, { dateStyle: "short", timeStyle: "short" })}</time>
        </p>}
        {item.history?.map((entry, i) => <p key={i} className="whitespace-pre-wrap text-label text-ink-2">
          {entry.revision !== revision && <span>{t("workbench-review.previous")} · </span>}
          {formatDate(entry.at, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} · {entry.action === "comment" ? entry.text : t("workbench-review.passed_one")}
        </p>)}
        <div className="flex flex-wrap items-center gap-2">
          {!item.passed && item.can_pass && <Button size="sm" disabled={posting}
            onClick={() => void save({ action: "pass", revision, text: "" })}>{t("workbench-review.pass_one")}</Button>}
          <Button size="sm" disabled={posting} onClick={() => setDrafts(old => ({ ...old, [revision]: old[revision] ?? "" }))}>
            {t("workbench-review.comment")}
          </Button>
          {follow(todo, criterion, evidence)}
        </div>
        {text !== undefined && <div className="space-y-1">
          <textarea rows={2} value={text} maxLength={1000} readOnly={posting} className={textareaClass}
            aria-label={t("workbench-review.comment")} onChange={e => setDrafts({ ...drafts, [revision]: e.target.value })} />
          <Button size="sm" disabled={!text.trim() || posting} onClick={async () => {
            if (await save({ action: "comment", revision, text: text.trim() })) {
              setDrafts(old => { const next = { ...old }; delete next[revision]; return next; });
            }
          }}>{t("workbench-review.save")}</Button>
        </div>}
      </li>;
    })}</ul>
    {posting && <Spinner />}
    {failure && <p role="alert" className="text-orange">{failure}</p>}
  </div>;
}
