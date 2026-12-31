// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkbenchComposer } from "./WorkbenchComposer";

const mock = vi.hoisted(() => ({
  api: vi.fn(), queue: vi.fn(), retry: vi.fn(), entry: vi.fn(), adopt: vi.fn(), start: vi.fn(), refresh: vi.fn(),
}));
vi.mock("../../i18n", () => ({ t: (key: string) => key }));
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
vi.mock("../../lib/message-send", () => ({ useMessageFeedback: () => "" }));
vi.mock("../../lib/outbox", () => ({
  adoptConversation: mock.adopt, queueToSession: mock.queue, retryOutboxEntry: mock.retry, outboxEntry: mock.entry,
  outboxKey: (m: string, s: string) => [m, s].join("/"), noteSent: vi.fn(), entryReason: () => "offline",
}));
vi.mock("../../lib/store", () => ({ refreshAssistant: mock.refresh }));
vi.mock("../../lib/viewport", () => ({ enterSends: () => true, hasFinePointer: () => true }));
vi.mock("../../ui/icons", () => ({ Icon: () => null }));
vi.mock("../../ui/atoms", () => ({
  Spinner: () => null,
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => open ? <div role="dialog">{children}</div> : null,
  IconButton: ({ onClick }: { onClick: () => void }) => <button type="button" onClick={onClick} />,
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
  expect(mock.api).toHaveBeenCalledTimes(1);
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
  type("again");
  await submit();
  expect(mock.queue).toHaveBeenCalledWith("desktop", "new", { text: "again" }, expect.anything());
  expect(mock.start).toHaveBeenCalledTimes(1);
});
