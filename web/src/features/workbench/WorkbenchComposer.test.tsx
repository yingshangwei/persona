// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkbenchComposer } from "./WorkbenchComposer";

const mock = vi.hoisted(() => ({
  cached: vi.fn(), tree: vi.fn(), feedback: vi.fn(), api: vi.fn(), queue: vi.fn(), retry: vi.fn(), entry: vi.fn(), adopt: vi.fn(), start: vi.fn(), refresh: vi.fn(),
}));
vi.mock("../../i18n", () => ({ t: (key: string, vars?: { name?: string }) => vars?.name ? key + " " + vars.name : key }));
vi.mock("../../lib/direction-tree", async (original) => ({
  ...await original<typeof import("../../lib/direction-tree")>(), directionTreeNow: mock.tree,
}));
vi.mock("../../lib/api", () => ({
  api: mock.api, credentialOwner: () => "viewer", onCredentialChange: () => () => {},
  errorText: (e: Error) => e.message,
}));
vi.mock("../../lib/assistant-chat", () => ({ pickedLauncher: () => undefined, pickedModel: () => undefined }));
vi.mock("../../lib/assistant-start", () => ({ startConversation: mock.start }));
vi.mock("../../lib/feed-cache", () => ({ mainConversationMachine: (a: { main_machine_id: string }) => a.main_machine_id }));
vi.mock("../../lib/format", () => ({ uuid: () => "operation" }));
vi.mock("../../lib/manager-choice", () => ({
  useShownManager: () => "alpha", stampedHeaders: (id: string) => ({ "X-Persona-Manager": id }),
}));
vi.mock("../../lib/message-send", () => ({ useMessageFeedback: mock.feedback }));
vi.mock("../../lib/outbox", () => ({
  adoptConversation: mock.adopt, queueToSession: mock.queue, retryOutboxEntry: mock.retry, outboxEntry: mock.entry,
  outboxKey: (m: string, s: string) => [m, s].join("/"), noteSent: vi.fn(), entryReason: () => "offline",
}));
vi.mock("../../lib/store", () => ({ refreshAssistant: mock.refresh, useStore: mock.cached }));
vi.mock("../../lib/viewport", () => ({ enterSends: () => true, hasFinePointer: () => true }));
vi.mock("../../ui/icons", () => ({ Icon: () => null }));
vi.mock("../../ui/atoms", () => ({
  Spinner: () => null,
  Dialog: ({ open, children, onClose }: { open: boolean; children: ReactNode; onClose: () => void }) =>
    open ? <div role="dialog"><button onClick={onClose}>Close</button>{children}</div> : null,
  IconButton: ({ onClick, label, disabled }: { onClick: () => void; label: string; disabled?: boolean }) =>
    <button type="button" onClick={onClick} disabled={disabled}>{label}</button>,
}));
vi.mock("../../views/chat/ChatView", () => ({
  ChatView: ({ mid, sid, assistantManager }: { mid: string; sid: string; assistantManager: string }) =>
    <span>{[assistantManager, mid, sid].join("/")}</span>,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, host: HTMLDivElement;
const main = { manager: "alpha", main: "chat", main_machine_id: "desktop", machine_id: "other" };
const input = () => host.querySelector("textarea")!;
const render = (manager?: string) => act(() => { root.render(<WorkbenchComposer manager={manager} />); });
function type(text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const submit = () => act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
const open = () => act(async () => { host.querySelector<HTMLButtonElement>('button[type="button"]')!.click(); });

beforeEach(() => {
  vi.resetAllMocks();
  mock.api.mockResolvedValue(main);
  mock.queue.mockReturnValue({ id: "client-1", sent: Promise.resolve(true) });
  mock.refresh.mockResolvedValue(undefined);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  render();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

it("uses the actual main machine and keeps follow-ups and the native dialog on that chat", async () => {
  type("first");
  await submit();
  expect(host.textContent).toContain("workbench-composer.accepted");
  expect(input().value).toBe("");
  render("alpha");
  type("second");
  await submit();
  await open();
  expect(mock.api).toHaveBeenCalledTimes(2);
  expect(mock.api).toHaveBeenCalledWith("/assistant", expect.objectContaining({ headers: { "X-Persona-Manager": "alpha" } }));
  expect(mock.queue.mock.calls.map(([mid, sid, { text }]) => [mid, sid, text])).toEqual([
    ["desktop", "chat", "first"], ["desktop", "chat", "second"],
  ]);
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain("alpha/desktop/chat");
});

it("rejects late lookups and isolates drafts between managers", async () => {
  let resolve!: (info: typeof main) => void;
  mock.api.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
  type("first");
  await submit();
  expect(host.textContent).toContain("workbench-composer.sending");
  render("beta");
  expect(input().value).toBe("");
  type("second");
  await act(async () => { resolve(main); });
  expect(input().value).toBe("second");
  await submit();
  expect(host.textContent).toContain("workbench-composer.changed");
  expect(mock.queue).not.toHaveBeenCalled();
  expect(mock.start).not.toHaveBeenCalled();
  render("alpha");
  expect(input().value).toBe("first");
});

it("keeps a failed draft and retries its outbox operation instead of posting a duplicate", async () => {
  mock.queue.mockReturnValueOnce({ id: "client-1", sent: Promise.resolve(false) });
  mock.entry.mockReturnValueOnce({ state: "failed" });
  mock.retry.mockReturnValueOnce({ id: "client-1", sent: Promise.resolve(true) });
  type("hello");
  await submit();
  expect(input().value).toBe("hello");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("offline");
  await submit();
  expect(mock.retry).toHaveBeenCalledWith("desktop", "chat", "client-1");
  expect(mock.queue).toHaveBeenCalledTimes(1);
  expect(input().value).toBe("");
});

it("starts only on explicit send and keeps the first operation even after looking at the new chat", async () => {
  mock.api.mockResolvedValueOnce({ manager: "alpha" }).mockResolvedValueOnce({ manager: "alpha" });
  await open();
  expect(mock.start).not.toHaveBeenCalled();
  mock.start.mockImplementationOnce((_body, _headers, _id, retry) => {
    retry.current = { id: "initial", signature: "first" };
    throw new Error("timeout");
  }).mockResolvedValueOnce({ session: { session_id: "chat", machine_id: "desktop" } });
  type("first");
  await submit();
  expect(input().value).toBe("first");
  await open();
  await submit();
  expect(mock.start.mock.calls[0][0]).toEqual({ prompt: "first", main: true });
  expect(mock.start.mock.calls[1][3]).toBe(mock.start.mock.calls[0][3]);
  expect(mock.queue).not.toHaveBeenCalled();
});

it("does not submit an IME commit and accepts only one submit while a receipt is pending", async () => {
  type("draft");
  await act(async () => {
    input().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(mock.api).not.toHaveBeenCalled();
  await act(async () => {
    const form = host.querySelector("form")!;
    for (let i = 0; i < 2; i++) form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(mock.queue).toHaveBeenCalledTimes(1);
});

it("never shows a retired send as accepted or clears the other assistant's draft", async () => {
  let resolve!: (ok: boolean) => void;
  mock.queue.mockReturnValueOnce({ id: "old", sent: new Promise<boolean>((r) => { resolve = r; }) });
  type("first");
  await submit();
  render("beta");
  type("second");
  await act(async () => { resolve(true); });
  expect(input().value).toBe("second");
  render("alpha");
  expect(input().value).toBe("first");
  expect(host.textContent).toContain("workbench-composer.check");
});

it("pins a newly started chat and never creates one after a failed lookup", async () => {
  mock.api.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ manager: "alpha" });
  mock.start.mockResolvedValueOnce({ session: { session_id: "new", machine_id: "desktop" } });
  type("first");
  await submit();
  expect(mock.start).not.toHaveBeenCalled();
  expect(input().value).toBe("first");
  await submit();
  expect(mock.start).toHaveBeenCalledWith({ main: true, prompt: "first" }, { "X-Persona-Manager": "alpha" }, "operation", expect.anything());
  mock.api.mockResolvedValueOnce({ ...main, main:"new" });
  type("again");
  await submit();
  expect(mock.queue).toHaveBeenCalledWith("desktop", "new", { text: "again" }, expect.anything());
  expect(mock.start).toHaveBeenCalledTimes(1);
});

async function click(label: string) {
  const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent?.includes(label));
  expect(button?.disabled).toBe(false);
  await act(async () => { button!.click(); });
}

it("opens the original chat from a live receipt and preserves the follow-up draft", async () => {
  let finish!: (ok: boolean) => void;
  mock.queue.mockReturnValueOnce({ id: "sent-once", sent: new Promise<boolean>((resolve) => { finish = resolve; }) });
  type("first");
  await submit();
  mock.feedback.mockReturnValue("processing");
  render();
  expect(host.textContent).toContain("workbench-composer.processing");
  await click("workbench-composer.replies");
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain("alpha/desktop/chat");
  await act(async () => { finish(true); });
  expect(mock.feedback).toHaveBeenLastCalledWith("desktop", "chat", "sent-once");
  await click("Close");
  mock.feedback.mockReturnValue("");
  type("draft follow-up");
  await click("workbench-composer.accepted");
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain("alpha/desktop/chat");
  expect(input().value).toBe("draft follow-up");
  expect(mock.queue).toHaveBeenCalledTimes(1);
});

it("starts a separate topic only on send, pins follow-ups and restores the main draft on return", async () => {
  mock.start.mockResolvedValueOnce({ session: { machine_id: "other", session_id: "independent" } });
  type("main draft");
  await click("workbench-composer.new_topic");
  expect(mock.start).not.toHaveBeenCalled();
  expect(input().value).toBe("");
  type("new topic draft");
  await click("workbench-composer.return_main");
  expect(input().value).toBe("main draft");
  await click("workbench-composer.resume");
  expect(input().value).toBe("new topic draft");
  expect(mock.start).not.toHaveBeenCalled();
  await submit();
  expect(mock.start).toHaveBeenCalledWith({ prompt: "new topic draft" }, { "X-Persona-Manager": "alpha" }, "operation", expect.anything());
  await click("workbench-composer.replies");
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain("alpha/other/independent");
  await click("Close");
  type("follow up");
  await submit();
  expect(mock.queue).toHaveBeenLastCalledWith("other", "independent", { text: "follow up" }, expect.anything());
  await click("workbench-composer.return_main");
  expect(input().value).toBe("main draft");
  await submit();
  expect(mock.queue).toHaveBeenLastCalledWith("desktop", "chat", { text: "main draft" }, expect.anything());
  expect(mock.start).toHaveBeenCalledTimes(1);
});

it("inspects a failed send without dispatching again or losing its error", async () => {
  mock.queue.mockReturnValueOnce({ id: "client-1", sent: Promise.resolve(false) });
  mock.entry.mockReturnValueOnce({ state: "failed" });
  type("please check");
  await submit();
  await click("workbench-composer.inspect");
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain("alpha/desktop/chat");
  await click("Close");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("offline");
  expect(input().value).toBe("please check");
  expect(mock.retry).not.toHaveBeenCalled();
});

const ownerChat = { session_id: "dir-1", machine_id: "remote", status: "idle", manager: "alpha", assistant: true };
const directions = { ...main, leaders: ["dir-1"], conversations: [ownerChat] };
const atlas = { id: "dir-1", name: "Atlas", tasks: [{ id: "todo_17", title: "Update inventory" }] };
function directory(info: unknown = directions, rows: unknown[] = [atlas]) {
  mock.api.mockImplementation(async (path) => {
    if (path === "/assistant") return info;
    if (path === "/assistant/directions/tree") return { directions: rows };
    throw new Error("unexpected route");
  });
}

it("uses an exact task reference and the real leader session for follow-ups until returning to main", async () => {
  directory();
  type("Please check todo_17");
  await submit();
  expect(mock.api).toHaveBeenCalledWith("/assistant/directions/tree", expect.objectContaining({
    headers: { "X-Persona-Manager": "alpha" }, skipManagerSelection: true,
  }));
  expect(mock.queue).toHaveBeenCalledWith("remote", "dir-1", { text: "Please check todo_17" }, expect.anything());
  expect(host.querySelector('[data-testid="workbench-receipt"]')?.textContent).toContain("Atlas");
  await click("workbench-composer.replies");
  expect(host.textContent).toContain("alpha/remote/dir-1");
  await click("Close");
  type("Continue");
  await submit();
  expect(mock.queue).toHaveBeenLastCalledWith("remote", "dir-1", { text: "Continue" }, expect.anything());
  await click("workbench-composer.return_main");
  type("Something else");
  await submit();
  expect(mock.queue).toHaveBeenLastCalledWith("desktop", "chat", { text: "Something else" }, expect.anything());
  expect(mock.queue).toHaveBeenCalledTimes(3);
  expect(mock.start).not.toHaveBeenCalled();
});

it.each(["@Atlas please check", "Atlas: review", "Please review Update inventory"])(
  "routes %s only to a configured current leader", async (message) => {
    directory();
    type(message);
    await submit();
    expect(mock.queue).toHaveBeenCalledWith("remote", "dir-1", { text: message }, expect.anything());
    expect(mock.queue).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["inactive", { ...directions, leaders: ["dir-2"] }, [atlas], "@Atlas status"],
  ["external", directions, [{ ...atlas, external: true }], "todo_17"],
  ["secretary", directions, [{ ...atlas, secretary: true }], "todo_17"],
  ["ambiguous", directions, [atlas, { ...atlas, id: "dir-2" }], "Update inventory"],
  ["foreign", { ...directions, conversations: [{ ...ownerChat, manager: "beta" }] }, [atlas], "todo_17"],
  ["archived", { ...directions, conversations: [{ ...ownerChat, archived: true }] }, [atlas], "todo_17"],
  ["offline", { ...directions, conversations: [{ ...ownerChat, status: "offline" }] }, [atlas], "todo_17"],
  ["unknown address", directions, [atlas], "@Missing please check"],
  ["prefix", directions, [atlas], "todo_170"],
] as const)("holds %s matches until explicitly sent to main", async (_label, info, rows, text) => {
  directory(info, [...rows]);
  type(text);
  await submit();
  expect(mock.queue).not.toHaveBeenCalled();
  expect(input().value).toBe(text);
  expect(input().readOnly).toBe(true);
  await submit();
  expect(mock.queue).not.toHaveBeenCalled();
  await click("workbench-composer.send_main");
  expect(mock.queue).toHaveBeenCalledWith("desktop", "chat", { text }, expect.anything());
  expect(mock.queue).toHaveBeenCalledTimes(1);
});

it.each([
  ["ordinary mention", directions, [atlas], "Check the Atlas map"],

  ["substring", directions, [atlas], "Update inventorylist"],
] as const)("keeps %s matches on the main chat", async (_label, info, rows, text) => {
  directory(info, [...rows]);
  type(text);
  await submit();
  expect(mock.queue).toHaveBeenCalledWith("desktop", "chat", { text }, expect.anything());
  expect(mock.queue).toHaveBeenCalledTimes(1);
});

it("keeps an explicit reference on a tree read failure and never tries main after posting to a leader", async () => {
  mock.api.mockResolvedValueOnce(directions).mockRejectedValueOnce(new Error("unsupported"));
  type("todo_17");
  await submit();
  expect(mock.queue).not.toHaveBeenCalled();
  await click("workbench-composer.send_main");
  expect(mock.queue).toHaveBeenCalledWith("desktop", "chat", { text: "todo_17" }, expect.anything());
  directory();
  mock.queue.mockReturnValueOnce({ id: "uncertain", sent: Promise.resolve(false) });
  mock.entry.mockReturnValueOnce({ state: "failed", inDoubt: true });
  type("todo_17 again");
  await submit();
  expect(mock.queue).toHaveBeenLastCalledWith("remote", "dir-1", { text: "todo_17 again" }, expect.anything());
  mock.retry.mockReturnValueOnce({ id: "uncertain", sent: Promise.resolve(true) });
  directory(main);
  await submit();
  expect(mock.retry).toHaveBeenCalledWith("remote", "dir-1", "uncertain");
  expect(mock.queue).toHaveBeenCalledTimes(2);
  type("Continue");
  await submit();
  expect(host.textContent).toContain("workbench-composer.leader_changed");
  expect(mock.queue).toHaveBeenCalledTimes(2);
});

it("does not consult routing for a separate topic, even with explicit references", async () => {
  directory();
  mock.start.mockResolvedValueOnce({ session: { machine_id: "other", session_id: "separate" } });
  await click("workbench-composer.new_topic");
  type("@Atlas todo_17");
  await submit();
  type("todo_17");
  await submit();
  expect(mock.api).not.toHaveBeenCalled();
  expect(mock.queue).toHaveBeenCalledWith("other", "separate", { text: "todo_17" }, expect.anything());
});

it("does not dispatch a stale direction read after a manager switch", async () => {
  let finish!: (rows: unknown) => void;
  mock.api.mockResolvedValueOnce(directions).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  type("todo_17");
  await submit();
  render("beta");
  await act(async () => { finish({ directions: [atlas] }); });
  expect(mock.queue).not.toHaveBeenCalled();
  expect(mock.start).not.toHaveBeenCalled();
});

const twins = { ...directions, leaders: ["dir-1", "dir-2"], conversations: [ownerChat, { ...ownerChat, session_id: "dir-2" }] };
const other = { id: "dir-2", name: "Paper", tasks: [{ id: "todo_2", title: "Update inventory" }] };

it("offers only verified choices for conflicting owners and posts the original draft once", async () => {
  directory(twins, [atlas, other]);
  type("Update inventory");
  await submit();
  expect(mock.queue).not.toHaveBeenCalled();
  expect(input().readOnly).toBe(true);
  expect(host.textContent).toContain("workbench-composer.send_leader Atlas");
  expect(host.textContent).toContain("workbench-composer.send_leader Paper");
  await submit();
  expect(mock.queue).not.toHaveBeenCalled();
  await click("workbench-composer.send_leader Paper");
  expect(mock.queue).toHaveBeenCalledWith("remote", "dir-2", { text: "Update inventory" }, expect.anything());
  expect(mock.queue).toHaveBeenCalledTimes(1);
  expect(input().value).toBe("");
});

it("does not transfer a choice to a renamed or moved destination", async () => {
  directory(twins, [atlas, other]);
  type("Update inventory");
  await submit();
  directory(twins, [atlas, { ...other, name: "New label" }]);
  await click("workbench-composer.send_leader Paper");
  expect(mock.queue).not.toHaveBeenCalled();
  expect(input().value).toBe("Update inventory");
  await click("workbench-composer.edit");
  expect(input().readOnly).toBe(false);
  expect(input().value).toBe("Update inventory");
  expect(mock.queue).not.toHaveBeenCalled();
});

it("shows the current sidebar destination before send and rechecks it on submit", async () => {
  mock.cached.mockReturnValue(directions);
  mock.tree.mockReturnValue({ directions: [atlas] });
  directory(twins, [other]);
  type("Update inventory");
  expect(host.textContent).toContain("workbench-composer.send_leader Atlas");
  expect(mock.queue).not.toHaveBeenCalled();
  await submit();
  expect(mock.queue).not.toHaveBeenCalled();
  expect(host.textContent).toContain("workbench-composer.send_leader Paper");
});

it("shows the verified name before its only dispatch even on a cold sidebar", async () => {
  directory();
  let seen = "";
  mock.queue.mockImplementationOnce(() => {
    seen = host.querySelector('[data-testid="workbench-receipt"]')?.textContent ?? "";
    return { id: "client-1", sent: Promise.resolve(true) };
  });
  type("todo_17");
  await submit();
  expect(seen).toContain("Atlas");
  expect(mock.queue).toHaveBeenCalledTimes(1);
});

it.each(["@Atlas @Paper check", "@Missing todo_17", "todo_17 todo_404"])(
  "never uses one valid match to route a conflicting request: %s", async (text) => {
    directory(twins, [atlas, other]);
    type(text);
    await submit();
    expect(mock.queue).not.toHaveBeenCalled();
    expect(input().value).toBe(text);
    expect(host.textContent).toContain("workbench-composer.choose");
    if (text.includes("@Paper")) expect(host.textContent).toContain("workbench-composer.send_leader Paper");
  },
);

it("requires an explicit destination if the main conversation moved", async () => {
  type("first");
  await submit();
  mock.api.mockResolvedValue({...main, main:"next", main_machine_id:"other"});
  type("second");
  await submit();
  expect(mock.queue).toHaveBeenCalledTimes(1);
  expect(input().value).toBe("second");
  expect(host.textContent).toContain("workbench-composer.changed");
  const mainAction = Array.from(host.querySelectorAll("button")).find(b=>b.textContent === "workbench-composer.send_main")!;
  await act(async () => mainAction.click());
  expect(mock.queue.mock.calls[1].slice(0,2)).toEqual(["other","next"]);
});

it("routes a project named within a sentence without matching a longer word or a URL", async () => {
  directory(directions, [atlas]);
  type("请核对 Atlas 的进度");
  await submit();
  expect(mock.queue.mock.calls[0].slice(0,2)).toEqual(["remote","dir-1"]);
  await click("workbench-composer.return_main");
  type("Read the Atlassian notes at https://example.org/atlas");
  await submit();
  expect(mock.queue.mock.calls[1].slice(0,2)).toEqual(["desktop","chat"]);
});
it("offers multiple named projects instead of arbitrarily choosing one", async () => {
  directory(twins,[atlas, other]);
  type("对比 Atlas 和 Paper 的进度");
  await submit();
  expect(mock.queue).not.toHaveBeenCalled();
  expect(input().readOnly).toBe(true);
});
it("routes a standalone task by the unique project in its title",async () => {
  directory(directions,[atlas,{id:"chat",name:"",secretary:true,tasks:[{id:"todo_73",title:"Atlas estimates"}]}]);
  type("check task todo_73");
  await submit();
  expect(mock.queue.mock.calls[0].slice(0,2)).toEqual(["remote","dir-1"]);
});

it.each([
  ["online",true,"alpha",true],
  ["offline",false,"alpha",false],
  ["foreign",true,"other",false],
] as const)("only resumes a persisted Codex leader on a verified machine (%s)",async (_,online,manager,expected)=>{
  const chat = {...ownerChat,status:"offline",state:"offline",agent:"codex",last_text:"Previous result"};
  mock.api.mockImplementation(async path=>{
    if (path === "/assistant") return {...directions,conversations:[chat]};
    if (path === "/assistant/directions/tree") return {directions:[atlas]};
    if (path === "/machines") return {machines:[{id:"remote",online,manager}]};
    throw new Error("unexpected read");
  });
  type("@Atlas status");
  await submit();
  expect(mock.queue).toHaveBeenCalledTimes(expected ? 1 : 0);
  if (expected) expect(mock.queue.mock.calls[0].slice(0,2)).toEqual(["remote","dir-1"]);
  else expect(input().readOnly).toBe(true);
});

it.each([
  "不要交给 Atlas，我要自己做",
  "别转发给 Atlas",
  "Don't send this task to Atlas",
  "Please do not route this project to Atlas",
])("holds a negative routing instruction for editing or an explicit main send: %s", async text => {
  directory();
  type(text);
  await submit();
  expect(mock.queue).not.toHaveBeenCalled();
  expect(mock.start).not.toHaveBeenCalled();
  expect(input().value).toBe(text);
  await click("workbench-composer.edit");
  expect(input().readOnly).toBe(false);
  expect(input().value).toBe(text);
  await submit();
  await click("workbench-composer.send_main");
  expect(mock.queue).toHaveBeenCalledTimes(1);
  expect(mock.queue).toHaveBeenCalledWith("desktop", "chat", { text }, expect.anything());
});

it.each([
  "只检查这个 URL 的可访问性 https://example.org/?ref=todo_17",
  "Review https://example.org/todo_17 and www.example.org/Atlas",
  "请检查 todo_17@example.org 的邮箱格式",
])("does not route using an ID inside an address: %s", async text => {
  directory();
  type(text);
  await submit();
  expect(mock.queue).toHaveBeenCalledWith("desktop", "chat", { text }, expect.anything());
});

it("does not silently use the main conversation for a colon address when the tree is unavailable", async () => {
  mock.api.mockResolvedValueOnce(directions).mockRejectedValueOnce(new Error("unavailable"));
  type("Atlas：跟进发版");
  await submit();
  expect(mock.queue).not.toHaveBeenCalled();
  expect(input().value).toBe("Atlas：跟进发版");
  await click("workbench-composer.edit");
  expect(input().readOnly).toBe(false);
});
