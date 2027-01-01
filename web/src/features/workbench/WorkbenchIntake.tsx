import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../../i18n";
import { ApiError, credentialOwner, onCredentialChange } from "../../lib/api";
import { useScopedMachines, useScopedTodos } from "../../lib/current-assistant";
import { sessionTitle, uuid } from "../../lib/format";
import { sameManager } from "../../lib/manager-choice";
import { exactSession } from "../../lib/runtime-session";
import type { Todo } from "../../lib/todos";
import type { Session } from "../../lib/types";
import { Button, Dialog, Spinner, toast } from "../../ui/atoms";
import { inputClass } from "../../views/assistant/parts";
import { claimTaskAgent, createTask, readTaskDetail, supportsTaskAgentClaim } from "../tasks/api";

interface Props {
  session: Session;
  manager: string;
  canWrite: boolean;
  linked: Todo[];
  onSaved: () => void;
}

function eligible(s: Session, manager: string) {
  return manager.trim() && sameManager(s.manager, manager) && s.machine_id?.trim() && s.session_id?.trim() &&
    !s.todo && !s.is_subagent && !s.assistant && !s.deleted && !s.archived && !s.read_only_reason &&
    !s.awaiting_first_message && !s.starting && !s.start_error && s.state !== "offline";
}

type Target = { title: string; id?: string; op?: string; checking?: boolean };
type Stage = "idle" | "reading" | "creating" | "binding" | "done";
type Attempt = { owner: string; target: Target };

// Keep pending operations across transient row unmounts (reconnect, search or paging).
// Include the credential owner and runtime incarnation so a different session cannot reuse them.
export const pendingLinks = new Map<string, Attempt>();

export function WorkbenchIntake(props: Props) {
  const { session, manager, canWrite, linked } = props;
  if (!canWrite || linked.length || !eligible(session, manager)) return null;
  return <IntakeAction {...props} key={JSON.stringify([manager, session.machine_id, session.session_id])} />;
}

// No extra subscriptions for a closed row. Closing the dialog keeps its operation id and any created task.
function IntakeAction({ session, manager, onSaved }: Props) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  const scope = JSON.stringify([credentialOwner(), manager, session.machine_id, session.session_id,
    session.started_at, session.source_thread_id]);
  const [attempt, updateAttempt] = useState<Attempt | undefined>(() => pendingLinks.get(scope));
  const setAttempt = (next?: Attempt) => {
    if (next) pendingLinks.set(scope, next);
    else pendingLinks.delete(scope);
    updateAttempt(next);
  };
  if (done) return <span role="status" className="text-label text-ink-2">{t("workbench-intake.done")}</span>;
  return <>
    <Button size="sm" onClick={() => setOpen(true)}>{t("workbench-intake.open")}</Button>
    {open && <IntakeDialog session={session} manager={manager} attempt={attempt} setAttempt={setAttempt}
      close={() => setOpen(false)} onSaved={() => { setAttempt(); setDone(true); onSaved(); }} />}
  </>;
}

function IntakeDialog({ session, manager, attempt, setAttempt, close, onSaved }: Pick<Props, "session" | "manager" | "onSaved"> & {
  attempt?: Attempt; setAttempt: (attempt?: Attempt) => void; close: () => void;
}) {
  const owner = useSyncExternalStore(onCredentialChange, credentialOwner, credentialOwner);
  const scoped = useScopedTodos();
  const machines = useScopedMachines();
  const { machine_id: mid, session_id: sid } = session;
  const available = machines.some(m => m.id === mid && sameManager(m.manager, manager) && m.online);
  const choices = scoped.filter(row => !row.done_at && row.id && sameManager(row.manager, manager));
  const pending = attempt?.owner === owner ? attempt.target : undefined;
  const [choice, setChoice] = useState("");
  const [title, setTitle] = useState(() => session.title?.trim() || "");
  const [stage, setStage] = useState<Stage>("idle");
  const [message, setMessage] = useState("");
  const [supported, setSupported] = useState<boolean>();
  const controller = useRef<AbortController | null>(null);
  const running = useRef(false);
  const busy = stage !== "idle";
  const creating = choice === "new";
  const existing = choices.find(row => "task:" + row.id === choice);
  useLayoutEffect(() => {
    const active = new AbortController();
    controller.current = active;
    const settle = (ok: boolean) => {
      if (!active.signal.aborted && owner === credentialOwner()) setSupported(ok);
    };
    void supportsTaskAgentClaim(manager, owner, active.signal).then(settle, () => settle(false));
    return () => active.abort();
  }, [manager, owner]);
  const activeOwner = useRef(owner);
  const online = useRef(available);
  useLayoutEffect(() => {
    online.current = available;
    if (activeOwner.current !== owner) close();
  }, [owner, available, close]);

  async function save() {
    const signal = controller.current?.signal;
    if ((!supported && !pending?.checking) || !available || running.current || !signal || signal.aborted || credentialOwner() !== owner) return;
    let target: Target | undefined = pending ?? (creating ? { title: title.trim(), op: uuid() }
      : existing && { id: existing.id, title: existing.title });
    if (!target?.title.trim()) return;
    running.current = true;
    const current = () => !signal.aborted && credentialOwner() === owner;
    const changed = () => setMessage(t("workbench-intake.changed"));
    const fresh = async () => {
      const row = await exactSession(mid, sid, signal, manager);
      return row && row.machine_id === mid && row.session_id === sid && eligible(row, manager) &&
        (!session.started_at || !row.started_at || row.started_at === session.started_at) &&
        (!session.source_thread_id || !row.source_thread_id || row.source_thread_id === session.source_thread_id);
    };
    let step: Stage = "reading";
    setStage(step);
    setMessage("");
    try {
      if (!target.id && target.op) {
        const ok = await fresh();
        if (!current()) return;
        if (!ok || !online.current) return changed();
        setAttempt({ owner, target });
        step = "creating";
        setStage(step);
        const reply = await createTask({ title: target.title }, manager, target.op);
        if (!current()) return;
        if (!reply?.task?.id || reply.task.manager !== manager || reply.task.done_at || reply.task.title !== target.title) return changed();
        target = { ...target, id: reply.task.id };
        setAttempt({ owner, target });
      }
      if (!target.id) return changed();
      step = "reading";
      setStage(step);
      const { task } = await readTaskDetail(target.id, { manager, owner, dedupe: false, signal });
      if (!current()) return;
      if (task.id !== target.id || task.manager !== manager || task.title !== target.title || task.done_at || task.cancelled_at ||
          task.phase === "done" || task.phase === "cancelled") return changed();
      const linked = task.agents.some(a => a.machine_id === mid && a.session_id === sid && !a.dismissed_at && !a.released_at);
      if (!linked) {
        // A lost PUT receipt may already have changed the link. Reconcile by reading only.
        if (target.checking) return setMessage(t("workbench-intake.unconfirmed"));
        const ok = await fresh();
        if (!current()) return;
        if (!ok || !online.current) return changed();
        step = "binding";
        setStage(step);
        setAttempt({ owner, target: { ...target, checking: true } });
        const result = await claimTaskAgent(target.id, mid, sid, manager, owner);
        if (!current()) return;
        if (result?.ok !== true) return setMessage(t("workbench-intake.unconfirmed"));
      }
      step = "done";
      toast(t("workbench-intake.done"), "ok");
      onSaved();
    } catch (e) {
      if (!current()) return;
      if (step === "done") throw e;
      if (step === "reading") setMessage(t("workbench-intake.failed"));
      else if (e instanceof ApiError && !e.bodyReadFailed && e.isJson &&
        ([400, 403, 404, 422].includes(e.status) || step === "binding" && e.status === 409)) {
        setAttempt(target.id && target.op ? { owner, target } : undefined);
        setMessage(e.code === "agent_already_linked" ? t("workbench-intake.taken") : t("workbench-intake.blocked"));
      } else {
        setMessage(step === "creating" ? t("workbench-intake.creating") : t("workbench-intake.unconfirmed"));
      }
    } finally {
      if (current() && step !== "done") { running.current = false; setStage("idle"); }
    }
  }

  if (!supported && !pending?.checking) {
    return <Dialog open closeOnBack onClose={close} title={t("workbench-intake.open")}>
      {supported === undefined ? <Spinner /> : <p role="status" className="text-meta text-ink-2">{t("workbench-intake.unsupported")}</p>}
    </Dialog>;
  }
  return <Dialog open closeOnBack onClose={() => { if (!running.current) close(); }} title={t("workbench-intake.open")}
    footer={<>
      <Button disabled={busy} onClick={close}>{t("common.cancel")}</Button>
      <Button tone="primary" busy={busy} disabled={!available || (!pending && (creating ? !title.trim() : !existing))}
        onClick={() => void save()}>
        {pending?.checking ? t("workbench-intake.check") : (pending ? !pending.id : creating)
          ? t("workbench-intake.create") : t("workbench-intake.confirm")}
      </Button>
    </>}>
    <div className="space-y-3 text-meta [overflow-wrap:anywhere]">
      <p className="font-medium">{sessionTitle(session)}</p>
      <p className="text-ink-2">{t("workbench-intake.hint")}</p>
      {pending ? <p>{pending.id && pending.op ? t("workbench-intake.partial", { title: pending.title }) : pending.title}</p> : <>
        <select className={inputClass} disabled={busy} value={choice} aria-label={t("workbench-intake.choose")}
          onChange={event => { setChoice(event.target.value); setMessage(""); }}>
          <option value="">{t("workbench-intake.choose")}</option>
          <option value="new">{t("workbench-intake.new")}</option>
          {choices.map(row => <option key={row.id} value={"task:" + row.id}>{row.title}</option>)}
        </select>
        {creating && <label className="block">{t("workbench-intake.title")}
          <input className={inputClass} disabled={busy} value={title} onChange={event => setTitle(event.target.value)} />
        </label>}
      </>}
      {(!available || message) && <p role="alert" className="text-orange">{available ? message : t("workbench-intake.changed")}</p>}
    </div>
  </Dialog>;
}
