import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../../i18n";
import { ApiError, credentialOwner, onCredentialChange } from "../../lib/api";
import { sendRoutedAnswer } from "../../lib/feed";
import { sayStillRunning } from "../../lib/still-running";
import { checklist, progressLine } from "../../lib/supervision";
import { personalVerificationAsk, type Todo } from "../../lib/todos";
import { Button, toast } from "../../ui/atoms";
import { evidenceURL } from "../../views/assistant/AcceptanceEvidence";
import { readingTitle, WorkbenchReading } from "./WorkbenchReading";
import { ReviewChecklist } from "../../views/assistant/ReviewChecklist";
import { VerificationFollowUp } from "../../views/assistant/VerificationFollowUp";
import { textareaClass } from "../../views/assistant/parts";
import { WorkbenchReviewItems, useOwnerReview } from "./WorkbenchReviewItems";
import { acceptTask } from "../tasks/api";
import type { TaskAcceptReply, TaskDetailsResponse } from "../tasks/types";

interface Props {
  detail: TaskDetailsResponse;
  canWrite: boolean;
  openDetail: () => void;
  onAnswered: () => void;
}

/** A supervisor's pending review alone never authorizes a pass. Only the owner's current verification has a round. */
export function WorkbenchReview({ detail, canWrite, openDetail, onAnswered }: Props) {
  const owner = useSyncExternalStore(onCredentialChange, credentialOwner, credentialOwner);
  const { task } = detail;
  const todo: Todo = {
    id: task.id, manager: task.manager, title: task.title, created_at: task.created_at, updated_at: task.updated_at,
    done_at: task.done_at, origin: task.origin, agents: task.agents, brief: task.brief ?? undefined,
    supervision: task.supervision ?? undefined, ask: task.ask ?? undefined,
  };
  const ask = personalVerificationAsk(todo);
  const reviewable = canWrite && task.manager?.trim() && task.id && !task.done_at && !task.cancelled_at &&
    task.phase !== "done" && task.phase !== "cancelled" && !task.supervision?.acceptance_recheck &&
    ask && !ask.delivery && !ask.questions?.length && !ask.options?.length && !ask.resume_terminal &&
    task.decision_later?.round_at !== ask.asked_at && Number.isFinite(Date.parse(ask.asked_at));
  const checks = checklist(todo.supervision);
  const extra = (detail.criteria ?? []).filter(c => !checks.some(entry => entry.criterion === c.criterion));
  const criteria = [...checks.map(c => c.criterion), ...extra.filter(c => c.state !== "dropped").map(c => c.criterion)];
  const summary = ask?.summary || ask?.verdict || progressLine(todo.supervision) || detail.recap?.summary;
  return (
    <section className="min-w-0 space-y-3 text-meta [overflow-wrap:anywhere]">
      <h3 className="font-medium">{t("workbench-review.delivery")}</h3>
      {summary && <WorkbenchReading text={summary} />}
      {!summary && !detail.results?.length && <p className="text-ink-3">{t("workbench-review.empty")}</p>}
      {detail.results?.map((item, index) => {
        const text = typeof item.text === "string" ? item.text : item.summary || item.evidence;
        const url = evidenceURL(item.url);
        if (!url && (!text || text === summary)) return null;
        return <div key={item.id || index} className="text-ink-2">
          {url ? <a href={url} target="_blank" rel="noopener noreferrer" className="text-accent-ink underline">{text ? readingTitle(text) : url}</a>
            : <WorkbenchReading text={text} />}
        </div>;
      })}
      {!reviewable && todo.supervision && (checks.length > 0 || !extra.length || todo.supervision.acceptance_recheck) &&
        <ReviewChecklist todo={todo} hideWaitInfo compact wrapHeader />}
      {extra.length > 0 && <ul className="divide-y divide-line">
        {extra.map((entry, index) => <li className="py-2" key={index}>
          <span className="mr-2 text-label text-ink-2">{entry.state === "met" ? t("tasks-core.criterion_met")
            : entry.state === "not_met" ? t("tasks-core.criterion_not_met")
            : entry.state === "dropped" ? t("tasks-core.criterion_dropped") : t("tasks-core.criterion_unchecked")}</span>
          {entry.criterion}
          {entry.evidence && <WorkbenchReading text={entry.evidence} />}
        </li>)}
      </ul>}
      {reviewable && ask ? (
        <OwnerReview key={JSON.stringify([owner, task.manager, task.id, task.origin, ask.asked_at])}
          owner={owner} todo={todo} round={ask.asked_at} criteria={criteria} onAnswered={onAnswered} />
      ) : <p className="text-ink-2">{todo.supervision?.state === "pending_review"
        ? t("workbench-review.reviewing") : t("workbench-review.detail")}</p>}
      <Button tone="quiet" onClick={openDetail}>{t("workbench-answer.open")}</Button>
    </section>
  );
}

function OwnerReview({ owner, todo, round, criteria, onAnswered }: {
  owner: string; todo: Todo; round: string; criteria: string[]; onAnswered: () => void;
}) {
  const review = useOwnerReview(todo, owner, round);
  const detailed = typeof review.view === "object" && review.view.items.length > 0;
  const canFinish = detailed ? typeof review.view === "object" && review.view.complete === true
    : !!review.view && review.view !== "error" && checklist(todo.supervision).every(c => c.mark === "met");
  const [mode, setMode] = useState<"pass" | "return">();
  const [reason, setReason] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [state, setState] = useState<"idle" | "sending" | "failed" | "stale" | "unknown" | "done">("idle");
  const locked = !["idle", "failed"].includes(state);
  const active = useRef(false);
  const admitted = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  async function submit() {
    if (!mode || review.posting || (mode === "pass" && !canFinish) || admitted.current || locked || !active.current || credentialOwner() !== owner) return;
    if (mode === "return" && (!todo.origin || !reason.trim())) return;
    admitted.current = true;
    setState("sending");
    const current = () => active.current && credentialOwner() === owner;
    let reply: TaskAcceptReply | undefined;
    let delivered: string | undefined;
    try {
      if (mode === "pass") {
        reply = detailed ? await review.finish() : await acceptTask(todo.id, { asked_at: round }, todo.manager);
        if (!current()) return;
        if (!reply?.ok) { setState("unknown"); return; }
        delivered = reply.delivered;
      } else {
        // Selected criteria are context for one return, never independent approvals.
        const notes = [...criteria.filter(c => selected.includes(c)).map(c => "• " + c), reason.trim()].join("\n");
        delivered = await sendRoutedAnswer(todo.origin!, t("criterion-review.goal_return_message", { reason: notes }), {
          todoId: todo.id, askedAt: round, manager: todo.manager, verification: true,
        });
        if (!current()) return;
        if (delivered === undefined) { setState("unknown"); return; }
      }
    } catch (e) {
      if (!current()) return;
      if (!(e instanceof ApiError) || e.code === "send_in_doubt" || e.body.recorded) setState("unknown");
      else if (e.status === 409 || e.status === 404 || e.status === 422 || e.status === 403) setState("stale");
      else if (e.body.delivered === "none") { admitted.current = false; setState("failed"); }
      else setState("unknown");
      return;
    }
    setState("done");
    if (!sayStillRunning(reply?.still_running, todo.title, true)) {
      toast(delivered === "pending" ? t("assistant-brief.recorded_pending_delivery")
        : delivered === "none" ? t("assistant-brief.recorded_not_delivered")
        : mode === "return" ? t("workbench-review.returned") : t("workbench-review.passed"), "ok");
    }
    onAnswered();
  }

  if (state === "done") return null;
  if (!mode) return <>
    {!detailed && !!review.view && todo.supervision && <ReviewChecklist todo={todo} hideWaitInfo compact wrapHeader />}
    <WorkbenchReviewItems todo={todo} review={review} criteria={criteria} />
    <div className="flex flex-wrap items-center gap-2">
    <Button tone="primary" disabled={!canFinish || review.posting} onClick={() => setMode("pass")}>{t("criterion-review.acceptance_pass_task")}</Button>
    {todo.origin && <Button disabled={review.posting} onClick={() => setMode("return")}>{t("criterion-review.acceptance_return_short")}</Button>}
    <VerificationFollowUp todo={todo} />
  </div></>;
  return <div className="space-y-2">
    {mode === "pass" ? <p>{t("workbench-review.confirm_hint")}</p> : <>
      {criteria.length > 0 && <fieldset disabled={locked} className="min-w-0">
        <legend className="text-label text-ink-2">{t("workbench-review.scope")}</legend>
        {criteria.map((criterion, index) => <label key={index} className="flex min-h-11 items-center gap-2">
          <input type="checkbox" checked={selected.includes(criterion)}
            onChange={e => setSelected(e.target.checked ? [...selected, criterion] : selected.filter(c => c !== criterion))} />
          {criterion}
        </label>)}
      </fieldset>}
      <label className="block">{t("criterion-review.acceptance_reason")}
        <textarea value={reason} readOnly={locked} maxLength={1000} rows={3}
          onChange={event => setReason(event.target.value)} className={textareaClass} />
      </label>
    </>}
    {state !== "idle" && state !== "sending" && <p role="alert" className="text-orange">
      {state === "failed" ? t("workbench-review.failed") : state === "stale" ? t("workbench-review.stale") : t("workbench-review.unknown")}
    </p>}
    {(!locked || state === "sending") && <div className="flex flex-wrap gap-2">
      <Button disabled={locked} onClick={() => { setMode(undefined); setState("idle"); }}>{t("common.cancel")}</Button>
      <Button tone="primary" disabled={mode === "return" && !reason.trim()} busy={state === "sending"} onClick={() => void submit()}>
        {mode === "pass" ? t("workbench-review.confirm") : t("workbench-review.send")}
      </Button>
    </div>}
  </div>;
}
