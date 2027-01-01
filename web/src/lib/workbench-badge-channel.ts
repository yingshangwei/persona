import { api, credentialOwner } from "./api";
import { defaultKnown, messageManager, sameManager, stampedHeaders } from "./manager-choice";
import { onHubEvent } from "./store";

export type Count = { owner: string; manager: string; value: number };
type Channel = { listeners: Set<(count?: Count) => void>; current?: Count; stop: () => void };
const active = new Map<string, Channel>();

// The legacy to-do board folds open subtasks into their parent. The Workbench
// deliberately counts each review. Share one scoped read across navigation
// surfaces and only keep the count, never the titles returned in the body.
export function watch(manager: string, owner: string, listen: (count?: Count) => void) {
  const key = JSON.stringify([owner,manager]);
  let channel = active.get(key);
  if (!channel) {
    let request: AbortController | undefined;
    let timer: number | undefined;
    const current: Channel = { listeners:new Set(), stop:()=>{} };
    const refresh = async () => {
      if (document.hidden || owner !== credentialOwner()) return;
      request?.abort();
      const controller = new AbortController();
      request = controller;
      const valid = () => !controller.signal.aborted && request === controller && owner === credentialOwner();
      try {
        const data = await api<{counts?: {needs_you?: number}}>("/tasks", {
          query:{filter:"needs_you", limit:"1"}, headers:stampedHeaders(manager),
          signal:controller.signal, isAuthContextCurrent:valid,
        });
        if (!valid()) return;
        const value = data?.counts?.needs_you;
        current.current = typeof value === "number" && Number.isSafeInteger(value) && value > 0
          ? { manager, owner, value } : undefined;
      } catch {
        if (!valid()) return;
        current.current = undefined;
      }
      current.listeners.forEach(fn=>fn(current.current));
    };
    const schedule = () => {
      window.clearTimeout(timer);
      if (!document.hidden) timer=window.setTimeout(refresh, 250);
    };
    const off = onHubEvent("todos", message => {
      if (!defaultKnown() || sameManager(manager,messageManager(message))) schedule();
    });
    const hello = onHubEvent("hello",schedule);
    document.addEventListener("visibilitychange",schedule);
    current.stop = () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange",schedule);
      off();
      hello();
      request?.abort();
    };
    active.set(key,current);
    channel = current;
    void refresh();
  }
  channel.listeners.add(listen);
  listen(channel.current);
  return () => {
    channel.listeners.delete(listen);
    if (!channel.listeners.size) {
      channel.stop();
      active.delete(key);
    }
  };
}
