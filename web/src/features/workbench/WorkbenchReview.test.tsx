// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { taskID, taskManagerID, type TaskDetailsResponse, type TaskDetailRow } from "../tasks/types";
import { WorkbenchReview } from "./WorkbenchReview";

vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const round = "2026-11-12T15:16:17.123456789Z";
const ask = { asked_at: round, verdict: "Review the travel plan", summary: "Two day trip" };
const task: TaskDetailRow = {
  id: taskID("todo_travel"), manager: taskManagerID("team"), phase: "pending_review",
  title: "Trip", created_at: round, updated_at: round, quiet: false, done_at: null,
  agents: [], notes: "", origin: "organizer", ask,
  supervision: {
    supervisor: "organizer", state: "user_check", done_when: ["Itinerary", "Budget"],
    criteria: [{ criterion: "Itinerary", state: "met", evidence: "Two days in the city" },
      { criterion: "Budget", state: "not_met", evidence: "Missing receipts" }],
  },
};
const detail: TaskDetailsResponse = {
  task, criteria: [], rounds: [], decisions: [], results: [{ id: "note", text: "Read the guide", url: "https://example.org/guide" }],
};
const openDetail = vi.fn();
const onAnswered = vi.fn();
let root: Root;
let host: HTMLDivElement;
const posts: { path: string; data: Record<string, unknown>; manager: string | null }[] = [];
let respond: () => Promise<Response>;
let snapshot: () => Response;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  posts.length = 0;
  openDetail.mockClear();
  onAnswered.mockClear();
  respond = async () => Response.json({ ok: true });
  snapshot = () => Response.json({ error: "not found" }, { status: 404 });
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push({ path: new URL(path, location.origin).pathname, data: JSON.parse(String(init.body)),
        manager: new Headers(init.headers).get("X-Persona-Manager") });
      return respond();
    }
    if (path.endsWith("/criterion-reviews")) return snapshot();
    return Response.json({ todos: [] });
  }));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function show(overrides: Partial<TaskDetailRow> = {}, canWrite = true) {
  await act(async () => root.render(<WorkbenchReview detail={{ ...detail, task: { ...task, ...overrides } }}
    canWrite={canWrite} openDetail={openDetail} onAnswered={onAnswered} />));
}
const button = (key: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === t(key));
function fillFeedback() {
  act(() => button("criterion-review.acceptance_return_short")!.click());
  expect(button("workbench-review.send")?.disabled).toBe(true);
  const field = host.querySelector("textarea")!;
  act(() => {
    host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1].click();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Provide train fares");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("WorkbenchReview", () => {
  it("shows results and gaps while the supervisor reviews, without offering owner actions", async () => {
    await show({ supervision: { ...task.supervision!, state: "pending_review" } });
    expect(host.textContent).toContain(t("workbench-review.reviewing"));
    expect(host.textContent).toContain("Missing receipts");
    expect(host.textContent).toContain(t("criterion-review.acceptance_missing"));
    expect(host.querySelector("a")?.href).toBe("https://example.org/guide");
    expect(button("criterion-review.acceptance_pass_task")).toBeUndefined();
    act(() => button("workbench-answer.open")!.click());
    expect(openDetail).toHaveBeenCalledOnce();
    expect(posts).toEqual([]);
  });

  it("requires an explicit confirmation and passes only the displayed owner round once", async () => {
    await show({supervision: {...task.supervision!, criteria: task.supervision!.criteria!.map(c => ({...c,state:"met"}))}});
    act(() => button("criterion-review.acceptance_pass_task")!.click());
    expect(posts).toEqual([]);
    await act(async () => { button("workbench-review.confirm")!.click(); button("workbench-review.confirm")!.click(); });
    expect(posts).toEqual([{ path: "/api/v1/tasks/todo_travel/accept", data: { asked_at: round }, manager: "team" }]);
    expect(onAnswered).toHaveBeenCalledOnce();
  });

  it("keeps per-item comments and passes distinct, and requires every current pass before closing", async () => {
    const view = { manager: task.manager, id: task.id, asked_at: round, complete: false,
      items: task.supervision!.criteria!.map((c, i) => ({...c, state: "met", revision: String(i),
        can_pass: true, passed: false, history: [] as object[] })) };
    snapshot = () => Response.json(view);
    respond = async () => {
      const action = posts.at(-1)!.data;
      if (action.action === "finish") return Response.json({ ok: true });
      const item = view.items[Number(action.revision)];
      if (action.action === "pass") item.passed = true;
      item.history.push({ ...action, at: round });
      view.complete = view.items.every(c => c.passed);
      return Response.json(view);
    };
    await show();
    expect(button("criterion-review.acceptance_pass_task")?.disabled).toBe(true);
    act(() => button("workbench-review.comment")!.click());
    const field = host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Include a map");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("workbench-review.save")!.click());
    expect(posts[0].data.action).toBe("comment");
    expect(view.items[0].passed).toBe(false);
    act(() => root.render(null));
    await show();
    expect(host.textContent).toContain("Include a map");
    await act(async () => button("workbench-review.pass_one")!.click());
    expect(button("criterion-review.acceptance_pass_task")?.disabled).toBe(true);
    await act(async () => button("workbench-review.pass_one")!.click());
    expect(onAnswered).not.toHaveBeenCalled();
    act(() => button("criterion-review.acceptance_pass_task")!.click());
    await act(async () => button("workbench-review.confirm")!.click());
    expect(posts.map(p => p.data.action)).toEqual(["comment", "pass", "pass", "finish"]);
    expect(posts.every(p => p.manager === "team" && p.data.asked_at === round && p.path.endsWith("/criterion-reviews"))).toBe(true);
    expect(onAnswered).toHaveBeenCalledOnce();
  });

  it("treats an older server's HTML fallback as no individual review support", async () => {
    snapshot = () => new Response("<html>old app</html>", { headers: { "Content-Type": "text/html; charset=UTF-8" } });
    await show();
    expect(host.textContent).toContain(t("workbench-review.legacy"));
    expect(button("assistant-taskpanel.follow_up")).toBeTruthy();
    expect(button("workbench-review.pass_one")).toBeUndefined();
    expect(posts).toEqual([]);
  });

  it("offers quoted follow-ups on older managers and blocks unmet criteria", async () => {
    await show();
    expect(host.textContent).toContain(t("workbench-review.legacy"));
    expect([...host.querySelectorAll("button")].filter(b => b.textContent === t("assistant-taskpanel.follow_up"))).toHaveLength(3);
    expect(button("criterion-review.acceptance_pass_task")?.disabled).toBe(true);
    expect(button("workbench-review.pass_one")).toBeUndefined();
  });

  it("returns selected gaps to the original conversation, never passing other criteria", async () => {
    await show();
    expect(button("assistant-taskpanel.follow_up")).toBeTruthy();
    fillFeedback();
    await act(async () => button("workbench-review.send")!.click());
    expect(posts).toEqual([{ path: "/api/v1/assistant/conversations/organizer/route", manager: "team",
      data: { todo_id: task.id, asked_at: round, verification: true,
        text: t("criterion-review.goal_return_message", { reason: "• Budget\nProvide train fares" }) } }]);
    expect(onAnswered).toHaveBeenCalledOnce();
  });

  it("retains feedback on failure and never retries a stale or unconfirmed review", async () => {
    await show();
    fillFeedback();
    respond = async () => Response.json({ error: "failed", delivered: "none" }, { status: 503 });
    await act(async () => button("workbench-review.send")!.click());
    expect(host.querySelector("textarea")?.value).toBe("Provide train fares");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("workbench-review.failed"));
    respond = async () => Response.json({ error: "conflict", code: "send_in_doubt" }, { status: 409 });
    await act(async () => button("workbench-review.send")!.click());
    expect(button("workbench-review.send")).toBeUndefined();
    expect(host.querySelector("textarea")?.value).toBe("Provide train fares");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("workbench-review.unknown"));
    expect(onAnswered).not.toHaveBeenCalled();
  });

  it("blocks an obsolete pass and resets when the next round arrives", async () => {
    await show({supervision: {...task.supervision!, criteria: task.supervision!.criteria!.map(c => ({...c,state:"met"}))}});
    respond = async () => Response.json({ error: "delivery changed", code: "todo_accept_delivery_changed" }, { status: 422 });
    act(() => button("criterion-review.acceptance_pass_task")!.click());
    await act(async () => button("workbench-review.confirm")!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("workbench-review.stale"));
    expect(button("workbench-review.confirm")).toBeUndefined();
    await show({ ask: { ...ask, asked_at: "2026-11-12T15:16:17.123456790Z" } });
    expect(button("criterion-review.acceptance_pass_task")).toBeTruthy();
    expect(onAnswered).not.toHaveBeenCalled();
  });

  it("falls back to detail for missing rounds, stale work, read-only roles and decisions", async () => {
    await show({}, false);
    expect(button("criterion-review.acceptance_pass_task")).toBeUndefined();
    for (const patch of [{ ask: null }, { ask: { ...ask, asked_at: "" } }, { ask: { ...ask, outcome: "decide" } },
      { done_at: round }, { supervision: null }]) {
      await show(patch);
      expect(button("criterion-review.acceptance_pass_task")).toBeUndefined();
      expect(button("workbench-answer.open")).toBeTruthy();
    }
    expect(posts).toEqual([]);
  });
});
