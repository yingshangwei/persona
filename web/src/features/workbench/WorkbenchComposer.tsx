import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../../i18n";
import { api, credentialOwner, errorText, onCredentialChange } from "../../lib/api";
import { pickedLauncher, pickedModel } from "../../lib/assistant-chat";
import { startConversation, type StartRetry } from "../../lib/assistant-start";
import { mainConversationMachine } from "../../lib/feed-cache";
import { uuid } from "../../lib/format";
import { useComposition } from "../../lib/ime";
import { stampedHeaders, useShownManager } from "../../lib/manager-choice";
import { useMessageFeedback } from "../../lib/message-send";
import { adoptConversation, entryReason, noteSent, outboxEntry, outboxKey, queueToSession, retryOutboxEntry } from "../../lib/outbox";
import { ariaKeyshortcuts, chordOfEvent, formatChord, isShortcutsHeld, useBindings } from "../../lib/shortcuts";
import { refreshAssistant } from "../../lib/store";
import type { AssistantInfo } from "../../lib/types";
import { enterSends, hasFinePointer } from "../../lib/viewport";
import { Dialog, IconButton, Spinner } from "../../ui/atoms";
import { Icon } from "../../ui/icons";

const Chat = lazy(() => import("../../views/chat/ChatView").then(({ ChatView }) => ({ default: ChatView })));

type Target = { mid: string; sid: string };
type Draft = {
  text: string;
  target?: Target;
  busy?: "opening" | "sending";
  error?: string;
  accepted?: boolean;
  retry?: { text: string; id: string };
  start?: { text: string; retry: StartRetry };
};
const empty: Draft = { text: "" };

export function WorkbenchComposer({ manager }: { manager?: string }) {
  const shown = useShownManager();
  const owner = useSyncExternalStore(onCredentialChange, credentialOwner, credentialOwner);
  return <Composer key={owner} owner={owner} manager={manager || shown} />;
}

function Composer({ manager, owner }: { manager: string; owner: string }) {
  // A task selection is deliberately absent. Each assistant owns its draft, pinned chat and receipt.
  const [drafts, setDrafts] = useState(new Map<string, Draft>());
  const draft = drafts.get(manager) ?? empty;
  function patch(changes: Partial<Draft>) {
    setDrafts((prev) => new Map(prev).set(manager, { ...(prev.get(manager) ?? empty), ...changes }));
  }
  const [dialog, setDialog] = useState<(Target & { manager: string })>();
  const box = useRef<HTMLTextAreaElement>(null);
  const active = useRef<AbortController | null>(null);
  const pending = useRef(new Set<string>());
  const ime = useComposition();
  const shortcut = useBindings()["focus-input"];
  const feedback = useMessageFeedback(draft.target?.mid ?? "", draft.target?.sid ?? "", draft.retry?.id ?? "");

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

  async function run(action: "opening" | "sending") {
    const text = draft.text.trim();
    const signal = active.current?.signal;
    if (!signal || signal.aborted || pending.current.has(manager) || (action === "sending" && !text)) return;
    const current = () => !signal.aborted && credentialOwner() === owner;
    if (!current()) return;
    pending.current.add(manager);
    patch({ busy: action, error: undefined, accepted: false });
    const headers = stampedHeaders(manager);
    try {
      const resume = action === "sending" && draft.start?.text === text && draft.start.retry.current;
      let target = resume ? undefined : draft.target;
      // A lost first-turn receipt must use its original start operation, even if the new chat now exists.
      if (!target && !resume) {
        const info = await api<AssistantInfo>("/assistant", { headers, signal, skipManagerSelection: true });
        if (!current()) return;
        if (info.manager && info.manager !== manager) throw new Error(t("workbench-composer.changed"));
        if (info.main) {
          const mid = mainConversationMachine(info);
          if (!mid) throw new Error(t("workbench-composer.unavailable"));
          target = { mid, sid: info.main };
          patch({ target });
        }
      }
      if (action === "opening") {
        if (!target) throw new Error(t("workbench-composer.empty"));
        adoptConversation(manager, target.sid, target.mid);
        setDialog({ ...target, manager });
        return;
      }
      if (!target) {
        const start = draft.start?.retry ?? { current: null };
        patch({ start: { text, retry: start } });
        const { session } = await startConversation({ prompt: text, main: true }, headers, uuid(), start);
        if (credentialOwner() !== owner) return;
        target = { mid: session.machine_id, sid: session.session_id };
        adoptConversation(manager, target.sid, target.mid);
        noteSent(target.mid, target.sid, { text });
        void refreshAssistant().catch(() => {});
      } else {
        const { mid, sid } = target;
        adoptConversation(manager, sid, mid);
        const retry = draft.retry?.text === text ? draft.retry : undefined;
        const key = outboxKey(mid, sid);
        const attempt = retry ? retryOutboxEntry(mid, sid, retry.id) : queueToSession(mid, sid, { text }, {
          launcher: pickedLauncher(key), model: pickedModel(key),
        });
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
      patch({ target, text: "", accepted: true, start: undefined, retry: undefined });
    } catch (e) {
      if (current()) patch({ error: errorText(e) });
    } finally {
      pending.current.delete(manager);
      patch({ busy: undefined });
    }
  }

  const status = draft.busy === "opening" ? t("workbench-composer.opening") :
    draft.busy === "sending" ? (feedback === "processing" ? t("workbench-composer.processing") : t("workbench-composer.sending")) :
    draft.accepted ? t("workbench-composer.accepted") : "";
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
            {...ime.handlers} onBlur={ime.onBlur} key={manager} id="workbench-global-input" ref={box} rows={1} value={draft.text} readOnly={!!draft.busy}
            aria-label={t("workbench-composer.label")} placeholder={t("workbench-composer.placeholder")}
            aria-keyshortcuts={shortcut ? ariaKeyshortcuts(shortcut) : undefined}
            className="max-h-[6lh] min-w-0 flex-1 resize-none overflow-y-auto bg-transparent text-sm leading-5 text-ink outline-none [field-sizing:content] placeholder:text-ink-3"
            onChange={(e) => patch({ text: e.target.value, accepted: false, error: undefined })}
            onKeyDown={(e) => {
              if (ime.busy(e.nativeEvent) || !enterSends(e, hasFinePointer())) return;
              e.preventDefault();
              if (!e.repeat) void run("sending");
            }}
          />
          {!draft.text && shortcut && <kbd aria-hidden className="hidden shrink-0 rounded-chip border border-line px-1.5 py-0.5 font-sans text-label text-ink-3 md:inline">{formatChord(shortcut)}</kbd>}
          <button type="submit" disabled={!!draft.busy || !draft.text.trim()} aria-label={t("workbench-composer.send")}
            className="touch-hit flex size-7 shrink-0 items-center justify-center rounded-full bg-ink text-surface disabled:opacity-40">
            {draft.busy === "sending" ? <Spinner /> : <Icon name="arrowUp" size={16} />}
          </button>
        </form>
        <IconButton icon="chat" size={36} iconSize={17} label={t("workbench-composer.open")} disabled={!!draft.busy} onClick={() => void run("opening")} />
      </div>
      {draft.error ? <div role="alert" className="mt-1 break-words text-label text-red">{draft.error}</div> :
        <div role="status" className="text-label text-ink-2 empty:hidden">{status}</div>}
      <Dialog open={!!dialog} onClose={() => setDialog(undefined)} closeOnBack title={t("workbench-composer.open")} width={960}>
        {dialog && <div className="flex h-[min(65dvh,640px)] min-h-0 flex-col">
          <Suspense fallback={<Spinner />}>
            <Chat mid={dialog.mid} sid={dialog.sid} assistant assistantManager={dialog.manager} embedded />
          </Suspense>
        </div>}
      </Dialog>
    </div>
  );
}
