import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { t } from "../../i18n";
import { api, credentialOwner, errorText, onCredentialChange } from "../../lib/api";
import { pickedLauncher, pickedModel } from "../../lib/assistant-chat";
import { startConversation, type StartRetry } from "../../lib/assistant-start";
import { directionTreeNow, subscribeDirectionTree } from "../../lib/direction-tree";
import { mainConversationMachine } from "../../lib/feed-cache";
import { uuid } from "../../lib/format";
import { useComposition } from "../../lib/ime";
import { stampedHeaders, useShownManager } from "../../lib/manager-choice";
import { useMessageFeedback } from "../../lib/message-send";
import { adoptConversation, entryReason, noteSent, outboxEntry, outboxKey, queueToSession, retryOutboxEntry } from "../../lib/outbox";
import { ariaKeyshortcuts, chordOfEvent, formatChord, isShortcutsHeld, useBindings } from "../../lib/shortcuts";
import { refreshAssistant, useStore } from "../../lib/store";
import type { AssistantInfo } from "../../lib/types";
import { enterSends, hasFinePointer } from "../../lib/viewport";
import { Dialog, IconButton, Spinner } from "../../ui/atoms";
import { Icon } from "../../ui/icons";
import type { Capture, CaptureFn, Reference } from "./capture";
import { composerRoute, sameDestination, workbenchLeader, type ComposerTarget as Target } from "./composer-routing";

const Chat = lazy(() => import("../../views/chat/ChatView").then(({ ChatView }) => ({ default: ChatView })));

type Draft = {
  capture?: Capture;
  lastTask?: Reference;
  text: string;
  target?: Target;
  choices?: Target[];
  busy?: "opening" | "sending";
  error?: string;
  accepted?: { id?: string };
  retry?: { text: string; id: string };
  start?: { text: string; retry: StartRetry };
};
const empty: Draft = { text: "" };

export function WorkbenchComposer({ manager, capture }: { manager?: string; capture?: CaptureFn }) {
  const shown = useShownManager();
  const owner = useSyncExternalStore(onCredentialChange, credentialOwner, credentialOwner);
  return <Composer capture={capture} key={owner} owner={owner} manager={manager || shown} shown={shown} />;
}

function Composer({ manager, owner, shown, capture }: { capture?: CaptureFn; manager: string; owner: string; shown: string }) {
  // A task selection is deliberately absent. Each assistant owns its draft, pinned chat and receipt.
  const [drafts, setDrafts] = useState(new Map<string, Draft>());
  const [topics, setTopics] = useState(new Set<string>());
  const topic = topics.has(manager);
  const topicKey = JSON.stringify([manager, true]);
  const key = JSON.stringify([manager, topic]);
  const draft = drafts.get(key) ?? empty;
  const resumeTopic = Boolean(drafts.get(topicKey)?.text || drafts.get(topicKey)?.retry || drafts.get(topicKey)?.start);
  function patch(changes: Partial<Draft>) {
    setDrafts((prev) => new Map(prev).set(key, { ...(prev.get(key) ?? empty), ...changes }));
  }
  // Preview only from this manager's existing sidebar data. Always recheck before posting.
  const cached = useStore((s) => s.assistant);
  const knownMachines = useStore(s => s.machines);
  const online = new Set((Array.isArray(knownMachines) ? knownMachines : [])
    .filter(m => m.online && m.manager === manager).map(m => m.id));
  const tree = useSyncExternalStore(subscribeDirectionTree, directionTreeNow, directionTreeNow);
  const preview = !topic && !draft.choices && !draft.retry && !draft.start && draft.text.trim() &&
    manager === shown && cached && (!cached.manager || cached.manager === manager) && tree
    ? composerRoute(cached, manager, draft.text, tree, draft.target, online) : undefined;
  const [dialog, setDialog] = useState<(Target & { manager: string })>();
  const box = useRef<HTMLTextAreaElement>(null);
  const active = useRef<AbortController | null>(null);
  const pending = useRef(new Set<string>());
  const ime = useComposition();
  const shortcut = useBindings()["focus-input"];
  const feedback = useMessageFeedback(draft.target?.mid ?? "", draft.target?.sid ?? "", draft.retry?.id ?? draft.accepted?.id ?? "");

  useLayoutEffect(() => {
    const request = new AbortController();
    active.current = request;
    setDialog(undefined);
    return () => request.abort();
  }, [manager]);

  useEffect(() => {
    if (!shortcut || dialog) return;
    const focus = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || isShortcutsHeld() || chordOfEvent(e) !== shortcut) return;
      if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
      e.preventDefault();
      box.current?.focus();
    };
    window.addEventListener("keydown", focus);
    return () => window.removeEventListener("keydown", focus);
  }, [shortcut, dialog]);

  function switchTopic() {
    if (pending.current.has(manager)) return;
    // Selecting a destination never starts or clears a conversation on the server.
    if (!topic && !resumeTopic) setDrafts((prev) => new Map(prev).set(topicKey, empty));
    setTopics((prev) => {
      const next = new Set(prev);
      if (topic) next.delete(manager);
      else next.add(manager);
      return next;
    });
    box.current?.focus();
  }

  function view(target: Target) {
    if (credentialOwner() !== owner || active.current?.signal.aborted) return;
    adoptConversation(manager, target.sid, target.mid);
    setDialog({ ...target, manager });
  }

  async function run(action: "opening" | "sending", choice?: Target | "main") {
    if (action === "sending" && draft.choices && !choice) return;
    if (action === "opening" && draft.target) {
      view(draft.target);
      return;
    }
    const text = draft.text.trim();
    const signal = active.current?.signal;
    if (!signal || signal.aborted || pending.current.has(manager) || (action === "sending" && !text)) return;
    const current = () => !signal.aborted && credentialOwner() === owner;
    if (!current()) return;
    pending.current.add(manager);
    patch({ busy: action, error: undefined, accepted: undefined });
    const headers = stampedHeaders(manager);
    try {
      const resume = action === "sending" && draft.start?.text === text && draft.start.retry.current;
      let target = resume ? undefined : draft.target;
      let messageId: string | undefined;
      // A lost first-turn receipt must use its original start operation, even if the new chat now exists.
      const retry = draft.retry?.text === text ? draft.retry : undefined;
      if (!retry && !resume && !topic) {
        const info = await api<AssistantInfo>("/assistant", { headers, signal, skipManagerSelection: true });
        if (!current()) return;
        if (info.manager && info.manager !== manager) throw new Error(t("workbench-composer.changed"));
        if (choice === "main") target = undefined;
        else if (action === "sending") {
          const route = await workbenchLeader(info, manager, text, signal, target);
          if (!current()) return;
          const offered = route.target ? [route.target] : route.choices ?? [];
          const selected = choice ? offered.find((item) => sameDestination(item, choice)) : route.target;
          const changed = preview?.target && (!selected || !sameDestination(preview.target, selected));
          if (choice ? !selected : route.choices || preview?.choices || changed) {
            patch({ choices: offered, error: offered.length ? undefined : t("workbench-composer.leader_changed") });
            return;
          }
          if (selected) target = selected;
        }
        if (target && !target.direction && action === "sending" &&
            (target.sid !== info.main || target.mid !== mainConversationMachine(info))) {
          patch({ choices: [], error: t("workbench-composer.changed") });
          return;
        }
        if (!target && info.main) {
          const mid = mainConversationMachine(info);
          if (!mid) throw new Error(t("workbench-composer.unavailable"));
          target = { mid, sid: info.main };
        }
        // Commit the verified destination to the visible receipt before handing the text to the outbox.
        const publish = () => patch({ target, retry: undefined, choices: undefined });
        if (target?.direction && action === "sending") flushSync(publish);
        else publish();
        if (!current()) return;
      }
      if (action === "opening") {
        if (!target) throw new Error(t("workbench-composer.empty"));
        view(target);
        return;
      }
      let outgoing = text;
      let reference: Reference | undefined;
      if (capture) {
        const destination = JSON.stringify([manager, topic, target?.mid, target?.sid]);
        const prior = draft.capture?.text === text ? draft.capture : undefined;
        if (prior && prior.destination !== destination && !resume) throw new Error(t("workbench-composer.changed"));
        const attempt = prior || { text, request: uuid(), destination };
        patch({ capture: attempt });
        const mod = await import("./capture");
        if (!current()) return;
        reference = await capture(attempt, manager, signal, draft.lastTask);
        if (!current()) return;
        patch({capture: {...attempt, reference}});
        outgoing = mod.quotedInstruction(reference, text);
      }
      if (!target) {
        const start = draft.start?.retry ?? { current: null };
        patch({ start: { text, retry: start } });
        const request = topic ? { prompt: outgoing } : { prompt: outgoing, main: true };
        const { session } = await startConversation(request, headers, uuid(), start);
        if (credentialOwner() !== owner) return;
        target = { mid: session.machine_id, sid: session.session_id };
        adoptConversation(manager, target.sid, target.mid);
        noteSent(target.mid, target.sid, { text: outgoing });
        void refreshAssistant().catch(() => {});
      } else {
        const { mid, sid } = target;
        adoptConversation(manager, sid, mid);
        const outbox = outboxKey(mid, sid);
        const attempt = retry ? retryOutboxEntry(mid, sid, retry.id) : queueToSession(mid, sid, { text: outgoing }, {
          launcher: pickedLauncher(outbox), model: pickedModel(outbox),
        });
        messageId = attempt.id;
        patch({ retry: { text, id: attempt.id } });
        const delivered = await attempt.sent;
        // Retiring a send on a manager switch can also settle its promise. Only the outbox can confirm it then.
        if (!delivered || !current()) {
          const entry = outboxEntry(mid, sid, attempt.id);
          if (entry?.state !== "sent") {
            patch({ error: (entry && entryReason(entry)) || t("workbench-composer.check") });
            return;
          }
        }
      }
      patch({ target, capture: undefined, lastTask: reference, text: "", accepted: { id: messageId }, start: undefined, retry: undefined });
    } catch (e) {
      if (current()) patch({ error: errorText(e) });
    } finally {
      pending.current.delete(manager);
      patch({ busy: undefined });
    }
  }

  const direction = draft.target?.direction;
  const chatTitle = direction || (topic ? t("workbench-composer.topic") : t("workbench-composer.open"));
  const status = draft.busy === "opening" ? t("workbench-composer.opening") :
    feedback === "unknown" && draft.busy ? t("workbench-composer.check") :
    feedback === "processing" && (draft.busy || draft.accepted) ? t("workbench-composer.processing") :
    draft.busy === "sending" ? t("workbench-composer.sending") :
    draft.accepted ? t("workbench-composer.accepted") : "";
  const showReceipt = !draft.choices && draft.target && (draft.accepted || draft.error || draft.busy === "sending");
  return (
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 items-center gap-2">
        <form
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-card border border-line bg-surface py-1.5 pr-2 pl-3 text-ink shadow-sm focus-within:border-accent focus-within:ring-2 focus-within:ring-accent-tint"
          onSubmit={(e) => { e.preventDefault(); void run("sending"); }}
          aria-busy={!!draft.busy}
        >
          <span className="shrink-0 text-accent-ink" aria-hidden><Icon name="sparkles" size={16} /></span>
          <textarea
            {...ime.handlers} onBlur={ime.onBlur} key={manager} id="workbench-global-input" ref={box} rows={1} value={draft.text} readOnly={!!draft.busy || !!draft.choices}
            aria-label={topic || direction ? chatTitle : t("workbench-composer.label")}
            placeholder={direction ? t("workbench-composer.leader_follow_up", { name: direction }) : topic ? (draft.target ? t("workbench-composer.follow_up") : t("workbench-composer.topic_prompt")) : t("workbench-composer.placeholder")}
            aria-keyshortcuts={shortcut ? ariaKeyshortcuts(shortcut) : undefined}
            className="max-h-[6lh] min-w-0 flex-1 resize-none overflow-y-auto bg-transparent text-sm leading-5 text-ink outline-none [field-sizing:content] placeholder:text-ink-3"
            onChange={(e) => patch({ text: e.target.value, error: undefined })}
            onKeyDown={(e) => {
              if (ime.busy(e.nativeEvent) || !enterSends(e, hasFinePointer())) return;
              e.preventDefault();
              if (!e.repeat) void run("sending");
            }}
          />
          {!draft.text && shortcut && <kbd aria-hidden className="hidden shrink-0 rounded-chip border border-line px-1.5 py-0.5 font-sans text-label text-ink-3 md:inline">{formatChord(shortcut)}</kbd>}
          <button type="submit" disabled={!!draft.choices || !!draft.busy || !draft.text.trim()} aria-label={direction ? t("workbench-composer.send_leader", { name: direction }) : topic ? t("workbench-composer.send_topic") : t("workbench-composer.send")}
            className="touch-hit flex size-7 shrink-0 items-center justify-center rounded-full bg-ink text-surface disabled:opacity-40">
            {draft.busy === "sending" ? <Spinner /> : <Icon name="arrowUp" size={16} />}
          </button>
        </form>
        <IconButton icon="chat" size={36} iconSize={17} label={chatTitle}
          disabled={!!draft.choices || (!draft.target && (topic || !!draft.busy))} onClick={() => void run("opening")} />
        {!topic && <IconButton icon={resumeTopic ? "pencil" : "plus"} size={36} iconSize={17}
          label={resumeTopic ? t("workbench-composer.resume") : t("workbench-composer.new_topic")}
          disabled={!!draft.choices || !!draft.busy} onClick={switchTopic} />}
      </div>
      {draft.choices ? (
        <div role="group" aria-label={t("workbench-composer.choose")} className="mt-1 flex flex-wrap items-center gap-1 text-label text-ink-2">
          <span role="status">{t("workbench-composer.choose")}</span>
          {draft.choices.map((item) => (
            <button key={item.sid} type="button" disabled={!!draft.busy} onClick={() => void run("sending", item)}
              className="min-h-8 max-w-full truncate rounded-control bg-accent-tint px-2 font-medium text-accent-ink">
              {t("workbench-composer.send_leader", { name: item.direction ?? "" })}
            </button>
          ))}
          <button type="button" disabled={!!draft.busy} onClick={() => void run("sending", "main")}
            className="min-h-8 rounded-control px-2 font-medium text-accent-ink hover:bg-hover">{t("workbench-composer.send_main")}</button>
          <button type="button" disabled={!!draft.busy} onClick={() => {
            patch({ choices: undefined, error: undefined });
            box.current?.focus();
          }} className="min-h-8 rounded-control px-2 hover:bg-hover">{t("workbench-composer.edit")}</button>
        </div>
      ) : preview?.target && !draft.busy ? (
        <div role="status" className="mt-1 truncate text-label font-medium text-accent-ink">{t("workbench-composer.send_leader", { name: preview.target.direction ?? "" })}</div>
      ) : null}
      {capture && !draft.choices && !draft.error && draft.text.trim() && !draft.busy && !topic && !preview?.target && !direction &&
        <div className="mt-1 text-label text-ink-2">{t("workbench-composer.track_main")}</div>}
      {draft.capture?.reference && draft.error && <div role="status" className="mt-1 text-label text-ink-2">
        {t("workbench-composer.tracked", {name:draft.capture.reference.title})}
      </div>}
      {draft.error && <div role="alert" className="mt-1 break-words text-label text-red">{draft.error}</div>}
      <div className="flex flex-wrap items-center gap-x-1 text-label text-ink-2">
        {!draft.choices && (topic || direction) && <button type="button"
          onClick={topic ? switchTopic : () => {
            patch({ target: undefined, accepted: undefined, error: undefined, retry: undefined });
            box.current?.focus();
          }} disabled={!!draft.busy || (!!direction && !!draft.retry && draft.text.trim() === draft.retry.text)}
          className="mt-1 inline-flex min-h-7 items-center gap-1 rounded-control px-2 text-accent-ink hover:bg-hover disabled:opacity-50">
          <Icon name="arrowLeft" size={13} />{t("workbench-composer.return_main")}
        </button>}
        <div role="status" className="min-w-0 empty:hidden">
          {showReceipt ? (
            <button type="button" aria-haspopup="dialog" data-testid="workbench-receipt" onClick={() => void run("opening")}
              className="mt-1 flex min-h-7 max-w-full flex-wrap items-center gap-x-2 rounded-control px-2 text-left hover:bg-hover focus-visible:outline-accent">
              <span className="max-w-48 truncate font-medium">{chatTitle}</span>
              {draft.accepted && draft.lastTask && <span className="max-w-56 truncate">
                {t("workbench-composer.tracked", {name:draft.lastTask.title})}
              </span>}
              {status && <span>{status}</span>}
              <span className="inline-flex items-center gap-1 font-medium text-accent-ink">
                {draft.error ? t("workbench-composer.inspect") : t("workbench-composer.replies")}
                <Icon name="chevronRight" size={13} />
              </span>
            </button>
          ) : status}
        </div>
      </div>
      <Dialog open={!!dialog && dialog.manager === manager} onClose={() => setDialog(undefined)} closeOnBack title={chatTitle} width={960}>
        {dialog && <div className="flex h-[min(65dvh,640px)] min-h-0 flex-col">
          <Suspense fallback={<Spinner />}>
            <Chat key={JSON.stringify([dialog.manager, dialog.mid, dialog.sid])} mid={dialog.mid} sid={dialog.sid} assistant assistantManager={dialog.manager} embedded />
          </Suspense>
        </div>}
      </Dialog>
    </div>
  );
}
