import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../../i18n";
import { answerTaken, recordedRefusal } from "../../lib/answer-taken";
import { ApiError, credentialOwner, onCredentialChange } from "../../lib/api";
import { cardOffer } from "../../lib/card-actions";
import { useComposition } from "../../lib/ime";
import { askOptions, openAsk, type TodoAsk } from "../../lib/todos";
import { Button, toast } from "../../ui/atoms";
import { RecommendedTag } from "../../ui/RecommendedTag";
import { textareaClass } from "../../views/assistant/parts";
import { answerTaskAsk } from "../tasks/api";
import type { TaskDetailRow } from "../tasks/types";

interface Props {
  task: { id: string; manager?: string } & Partial<Pick<TaskDetailRow,
    "ask" | "decision_review" | "decision_later" | "done_at" | "cancelled_at">>;
  canWrite: boolean;
  openDetail: () => void;
  onAnswered: () => void;
}

type State = "idle" | "sending" | "failed" | "uncertain" | "stale" | "blocked" | ReturnType<typeof answerTaken>;

function refusal(error: unknown): State {
  if (recordedRefusal(error)) return "blocked";
  if (!(error instanceof ApiError)) return "uncertain";
  if (error.code === "send_in_doubt") return "uncertain";
  if (error.status === 409 || error.status === 404 || error.status === 410) return "stale";
  // Offer another attempt only if the server confirmed nothing went out.
  return error.body.delivered === "none" ? "failed" : "uncertain";
}

function feedback(state: State) {
  switch (state) {
    case "idle": return "";
    case "sending": return t("assistant-decisionrow.reply_sending");
    case "failed": return t("workbench-answer.failed");
    case "uncertain": return t("workbench-answer.uncertain");
    case "stale": return t("workbench-answer.stale");
    case "blocked": return t("assistant-brief.recorded_refused");
    case "recorded": return t("assistant-brief.recorded_not_delivered");
    case "pending": return t("assistant-brief.recorded_pending_delivery");
    case "accepted": return t("assistant-decisionrow.answer_recorded");
  }
}

/** A single decision on the task's own round. Verification, terminal actions, and forms stay with their original owner. */
export function WorkbenchAnswer(props: Props) {
  const { task, canWrite, openDetail } = props;
  const owner = useSyncExternalStore(onCredentialChange, credentialOwner, credentialOwner);
  const ask = openAsk({ ask: task.ask ?? undefined });
  const question = ask?.questions?.[0];
  if (!canWrite || !task.id || !task.manager?.trim() || task.done_at || task.cancelled_at ||
      !ask || ask.outcome !== "decide" || ask.delivery || ask.resume_terminal || ask.terminal_option ||
      (ask.card?.card_class && ask.card.card_class !== "answer") ||
      task.decision_review?.dismissal_id || task.decision_later?.round_at === ask.asked_at ||
      (ask.questions?.length ?? 0) > 1 || question?.multi_select || question?.options?.some(o => o.action)) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-label text-ink-2">
        <span>{t("workbench-answer.detail")}</span>
        <Button onClick={openDetail}>{t("workbench-answer.open")}</Button>
      </div>
    );
  }
  return (
    <AnswerRound key={JSON.stringify([owner, task.manager, task.id, ask.asked_at])}
      {...props} ask={ask} owner={owner} />
  );
}

function AnswerRound({ task, ask, owner, onAnswered, openDetail }: Props & { ask: TodoAsk; owner: string }) {
  const name = useId();
  const ime = useComposition();
  const [choice, setChoice] = useState<string>();
  const [draft, setDraft] = useState("");
  const [state, setState] = useState<State>("idle");
  const submitting = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const question = ask.questions?.[0];
  const options = question
    ? (question.options ?? []).map(o => ({ label: o.label, leads_to: o.description, id: undefined }))
    : askOptions(ask);
  const title = question?.question || ask.headline || ask.question || ask.verdict;
  const background = [...new Set([question?.body, ask.background, ask.stands, ask.cost_of_waiting])]
    .filter(line => line && line !== title);
  const more = ask.detail || ask.question;
  const expanded = more && more !== title && !background.includes(more);
  const explain = !question && ask.responses?.includes("explain_first");
  const recommend = question?.recommend || ask.recommend;
  const custom = cardOffer(ask.card, "write_other", true);
  const canWriteText = custom.offered && !custom.disabled;
  const writing = canWriteText && (choice === "custom" || (!options.length && !explain));
  const selected = options.find(o => choice === "option:" + o.label);
  const ready = writing ? !!draft.trim() : !!selected || (choice === "explain" && explain);
  const sending = state === "sending";
  const locked = state !== "idle" && state !== "failed";
  const warning = ask.why_owner === "irreversible" ? t("assistant-decisionrow.irreversible")
    : ask.why_owner === "visible_to_others" ? t("assistant-decisionrow.visible_to_others") : "";
  const error = state === "failed" || state === "uncertain" || state === "stale" || state === "blocked";

  async function submit() {
    if (locked || !ready || submitting.current || !mounted.current || ime.composing || credentialOwner() !== owner) return;
    submitting.current = true;
    setState("sending");
    const askId = "todo:decision@" + ask.asked_at;
    const input = writing ? { text: draft.trim() } : selected ? { option: selected.label } : { response: "explain_first" as const };
    let result: State;
    try {
      const receipt = await answerTaskAsk(task.id, askId, input, task.manager);
      result = receipt?.ask === askId && receipt.outcome === "answered" ? answerTaken(receipt.delivered) : "uncertain";
    } catch (e) {
      result = refusal(e);
    }
    if (!mounted.current || credentialOwner() !== owner) return;
    setState(result);
    if (result === "failed") submitting.current = false;
    if (result === "accepted" || result === "recorded" || result === "pending") {
      toast(feedback(result), result === "accepted" ? "ok" : "info");
      onAnswered();
    }
  }

  function row(value: string, label: string, detail?: string, recommended = false) {
    return (
      <label key={value} className="wb-option flex min-h-11 cursor-pointer items-start gap-2 px-3 py-3">
        <input type="radio" name={name} value={value} checked={choice === value} disabled={locked}
          onChange={() => setChoice(value)} className="mt-1 shrink-0" />
        <span className="min-w-0 text-sm font-semibold">
          {label}{recommended && <RecommendedTag assistant />}
          {detail && <span className="wb-secondary mt-1 block text-meta whitespace-pre-wrap font-normal">{detail}</span>}
        </span>
      </label>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere]">
      <fieldset className="min-w-0">
        <legend className="wb-heading mb-2 w-full whitespace-pre-wrap">{title}</legend>
        {background.map(line =>
          <p key={line} className="wb-secondary mt-1 whitespace-pre-wrap text-sm leading-6">{line}</p>)}
        {expanded && <details className="my-2 text-meta" open={!!warning || !background.length}>
          <summary className="wb-highlight cursor-pointer">{t("workbench.full_question")}</summary>
          <p className="wb-secondary mt-2 whitespace-pre-wrap leading-6">{more}</p>
        </details>}
        {warning && <p className="mt-1 text-label text-orange">{warning}</p>}
        {ask.follow_up_preview && <p className="wb-secondary mt-1 whitespace-pre-wrap text-sm leading-6">
          {t("assistant-decisionrow.follow_up_head")}{" "}{ask.follow_up_preview}
        </p>}
        <div className="my-4 grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
        {options.map(o => row("option:" + o.label, o.label, o.leads_to, !!recommend && (recommend === o.id || recommend === o.label)))}
        </div>
        <div className="mb-2 flex flex-wrap gap-2">
        {explain && row("explain", t("workbench-answer.explain"), t("assistant-decisionrow.explain_first_detail"))}
        {canWriteText && (options.length > 0 || explain) && row("custom", t("workbench-answer.custom"))}
        </div>
        {writing && (
          <textarea rows={2} className={textareaClass} aria-label={t("assistant-decisionrow.reply_label")}
            placeholder={t("tasks-core.ask_reply_placeholder")} value={draft} readOnly={locked}
            onChange={e => setDraft(e.target.value)} {...ime.handlers} onBlur={ime.onBlur}
            onKeyDown={e => {
              if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || ime.busy(e.nativeEvent) || warning || ask.follow_up_preview) return;
              e.preventDefault();
              void submit();
            }} />
        )}
      </fieldset>
      {state !== "idle" && <p role={error ? "alert" : "status"} className={error ? "text-label text-orange" : "text-label text-ink-2"}>
        {feedback(state)}
      </p>}
      <div className="wb-submit flex flex-wrap gap-2">
        {(options.length > 0 || explain || canWriteText) && (!locked || sending) && <Button tone="primary" disabled={!ready || ime.composing} busy={sending} onClick={() => void submit()}>
          {t("workbench-answer.confirm")}
        </Button>}
        {locked && !sending && <Button tone="quiet" onClick={openDetail}>{t("workbench-answer.open")}</Button>}
      </div>
    </div>
  );
}
