// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { TodoAsk } from "../../lib/todos";
import { WorkbenchAnswer } from "./WorkbenchAnswer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ask: TodoAsk = {
  asked_at: "2026-10-01T10:00:00.123456789Z", verdict: "Meeting time?", outcome: "decide",
  options: [{ label: "Today", leads_to: "Use the afternoon slot" }, { label: "Tomorrow", leads_to: "Use the morning slot" }],
  responses: ["explain_first"], recommend: "Today",
};
const task = { id: "todo_meeting", manager: "team", ask };
const askId = "todo:decision@" + ask.asked_at;
const receipt = { ask: askId, outcome: "answered" };
const fetchMock = vi.fn<typeof fetch>();
const openDetail = vi.fn();
const onAnswered = vi.fn();
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset().mockImplementation(async () => Response.json(receipt));
  onAnswered.mockClear();
  openDetail.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function show(overrides: Partial<ComponentProps<typeof WorkbenchAnswer>> = {}) {
  act(() => root.render(<WorkbenchAnswer task={task} canWrite openDetail={openDetail} onAnswered={onAnswered} {...overrides} />));
}

const radio = (value: string) => host.querySelector<HTMLInputElement>('input[value="' + value + '"]');
const confirm = () => [...host.querySelectorAll("button")].find(b => b.textContent === t("workbench-answer.confirm"));
const posted = () => JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
function write(text: string) {
  act(() => radio("custom")?.click());
  const field = host.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

describe("WorkbenchAnswer", () => {
  it("requires confirmation, sends one choice to its own manager and round, and prevents double submission", async () => {
    show();
    expect(host.textContent).toContain("Use the morning slot");
    expect(host.querySelector(":checked")).toBeNull();
    expect(confirm()?.disabled).toBe(true);
    act(() => radio("option:Tomorrow")!.click());
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => { confirm()!.click(); confirm()!.click(); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(decodeURIComponent(String(url))).toContain("/api/v1/tasks/todo_meeting/asks/" + askId + "/answer");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("X-Persona-Manager")).toBe("team");
    expect(new Headers(init?.headers).get("X-Persona-Op-Id")).toBeTruthy();
    expect(posted()).toEqual({ option: "Tomorrow" });
    expect(onAnswered).toHaveBeenCalledTimes(1);
    expect(confirm()).toBeUndefined();
  });

  it("asks for context only on a round that offers it", async () => {
    show({ task: { ...task, ask: { ...ask, responses: undefined } } });
    expect(radio("explain")).toBeNull();
    show();
    act(() => radio("explain")!.click());
    await act(async () => confirm()!.click());
    expect(posted()).toEqual({ response: "explain_first" });
  });

  it("honors the server’s disabled text action", () => {
    show({ task: { ...task, ask: { ...ask, card: { card_class: "answer", actions: [{ key: "write_other", disabled: true }] } } } });
    expect(radio("custom")).toBeNull();
    expect(radio("option:Tomorrow")).toBeTruthy();
  });

  it("does not submit a keyboard shortcut during input method composition", () => {
    show();
    const field = write("The next day");
    act(() => {
      field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ctrlKey: true, key: "Enter" }));
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["pending", "assistant-brief.recorded_pending_delivery"],
    ["none", "assistant-brief.recorded_not_delivered"],
  ])("reports recorded delivery as %s and locks this round", async (delivered, message) => {
    fetchMock.mockResolvedValueOnce(Response.json({ ...receipt, delivered }));
    show();
    act(() => radio("option:Tomorrow")!.click());
    await act(async () => confirm()!.click());
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t(message));
    expect(onAnswered).toHaveBeenCalledOnce();
    expect(confirm()).toBeUndefined();
  });

  it("keeps a refused draft and permits an explicit retry only after known non-delivery", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: "rejected", delivered: "none" }, { status: 400 }));
    show();
    const field = write("  Later in the week  ");
    await act(async () => confirm()!.click());
    expect(posted()).toEqual({ text: "Later in the week" });
    expect(field.value).toBe("  Later in the week  ");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("workbench-answer.failed"));
    expect(onAnswered).not.toHaveBeenCalled();
    await act(async () => confirm()!.click());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onAnswered).toHaveBeenCalledOnce();
  });

  it.each([
    [409, { code: "ask_stale", delivered: "none" }, "workbench-answer.stale"],
    [502, { code: "send_in_doubt" }, "workbench-answer.uncertain"],
    [423, { recorded: true, delivered: "none" }, "assistant-brief.recorded_refused"],
    [200, { ask: "different", outcome: "answered" }, "workbench-answer.uncertain"],
  ] as const)("keeps the draft but locks after %s (%s)", async (status, body, key) => {
    fetchMock.mockResolvedValueOnce(Response.json(body, { status }));
    show();
    const field = write("Next week");
    await act(async () => confirm()!.click());
    expect(field.value).toBe("Next week");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t(key));
    expect(confirm()).toBeUndefined();
    expect(onAnswered).not.toHaveBeenCalled();
    act(() => host.querySelector("button")!.click());
    expect(openDetail).toHaveBeenCalledOnce();
  });

  it("does not apply a late receipt to a newer question", async () => {
    let resolve!: (value: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
    show();
    write("Tomorrow");
    act(() => confirm()!.click());
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("assistant-decisionrow.reply_sending"));
    show({ task: { ...task, ask: { ...ask, asked_at: "2026-10-01T10:00:00.123456790Z" } } });
    await act(async () => resolve(Response.json(receipt)));
    expect(onAnswered).not.toHaveBeenCalled();
    expect(confirm()?.disabled).toBe(true);
    expect(host.querySelector("textarea")).toBeNull();
  });

  it("renders a single original question and sends its own choice", async () => {
    show({ task: { ...task, ask: { ...ask, questions: [{ question: "Channel?", options: [{ label: "Call" }, { label: "Chat" }] }] } } });
    expect(radio("explain")).toBeNull();
    act(() => radio("option:Call")!.click());
    await act(async () => confirm()!.click());
    expect(posted()).toEqual({ option: "Call" });
  });

  it("leaves read-only, verification, dismissed, blocked, and multi-select requests in task detail", () => {
    show({ canWrite: false });
    expect(confirm()).toBeUndefined();
    for (const next of [
      { ...task, ask: null },
      { ...task, manager: undefined },
      { ...task, done_at: ask.asked_at },
      { ...task, ask: { ...ask, outcome: undefined } },
      { ...task, decision_review: { review_at: ask.asked_at, dismissal_id: "dismissed" } },
      { ...task, ask: { ...ask, delivery: "blocked", chosen: "Today" } },
      { ...task, ask: { ...ask, questions: [{ question: "Which days?", multi_select: true }] } },
    ]) {
      show({ task: next });
      expect(confirm()).toBeUndefined();
      expect(host.querySelector("button")?.textContent).toBe(t("workbench-answer.open"));
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
