// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { setToken } from "../../lib/api";
import { chooseManager, MANAGER_HEADER, resetManagerChoice } from "../../lib/manager-choice";
import { groupRunEvidence, scheduleEvidence } from "./monitors";
import { WorkbenchMonitors } from "./WorkbenchMonitors";

vi.hoisted(() => {
  (globalThis as Record<string, unknown>).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json" },
});
const task = { id: "plan", title: "Weekly summary", repeat: "daily", enabled: true, last_run: "2026-04-08T11:30:00Z" };
const watch = { id: "watch", title: "Project updates", status: "paused", one_shot: false, on_match: "notify", trigger_count: 0 };
let tasks: () => Response | Promise<Response>;
let watches: () => Response;
let history: () => Response;
let calls: { path: string; manager: string | null; method: string }[];
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  resetManagerChoice();
  setToken("monitor-test");
  calls = [];
  tasks = () => json({ tasks: [task] });
  history = () => json({ runs: [] });
  watches = () => json({ watches: [watch] });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    // Switching the app-wide assistant also refreshes the shared store.
    if (path === "/api/v1/assistant" && (init?.method ?? "GET") === "GET") return json({ conversations: [] });
    calls.push({ path, manager: new Headers(init?.headers).get(MANAGER_HEADER), method: init?.method ?? "GET" });
    if (path === "/api/v1/assistant/tasks") return tasks();
    if (path === "/api/v1/assistant/runs") return history();
    if (path === "/api/v1/assistant/watches") return watches();
    throw new Error("Unexpected request");
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetManagerChoice();
  setToken("");
  vi.unstubAllGlobals();
});

const render = (manager?: string) => act(async () => root.render(<WorkbenchMonitors manager={manager} />));

describe("Workbench monitors", () => {
  it("reads the native lists in the selected assistant and keeps run evidence separate from enabled state", async () => {
    chooseManager("other");
    tasks = () => json({ tasks: [
      { ...task, last_status: "ok" },
      { ...task, id: "once", title: "Review", repeat: "once", enabled: false, last_phase: "failed", last_error: "Timeout" },
      { ...task, id: "early", title: "Summary", last_phase: "accepted", last_phase_at: task.last_run, last_run: undefined },
    ] });
    await render("other");
    expect(calls.map((call) => call.path).sort()).toEqual(["/api/v1/assistant/runs", "/api/v1/assistant/tasks", "/api/v1/assistant/watches"]);
    expect(calls.every((call) => call.manager === "other" && call.method === "GET")).toBe(true);
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/routines");
    for (const text of [task.title, watch.title, t("assistant-watches.status_paused"), t("lib-routines.status_ran"),
      t("lib-routines.off"), t("lib-routines.status_accepted"), t("lib-routines.status_failed"),
      t("assistant-routines.section_follow_ups"), t("workbench-monitors.no_next")]) expect(host.textContent).toContain(text);
    expect(host.textContent).not.toContain(t("lib-routines.status_succeeded"));
    expect(host.textContent).not.toContain("Timeout");
    expect(host.textContent).not.toContain(t("assistant-watches.lifecycle_standing"));
  });

  it("does not label missing or unknown outcomes successful, active or never matched", async () => {
    tasks = () => json({ tasks: [{ ...task, last_phase: "future", last_status: "ok" }] });
    watches = () => json({ watches: [{ ...watch, status: "future", trigger_count: 2 }] });
    await render();
    expect(host.textContent).toContain(t("lib-routines.status_unconfirmed"));
    expect(host.textContent).toContain(t("workbench-monitors.unknown"));
    expect(host.textContent).toContain(t("workbench-monitors.unknown_match"));
    expect(host.textContent).not.toContain(t("assistant-watches.status_active"));
    expect(host.textContent).not.toContain(t("assistant-watches.never_matched"));
  });

  it("distinguishes a failed read from an empty list and retries that source alone", async () => {
    tasks = () => json({});
    await render();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("workbench-monitors.tasks_failed"));
    expect(host.textContent).toContain(watch.title);
    expect(host.textContent).not.toContain(t("workbench-monitors.empty_tasks"));
    tasks = () => json({ tasks: [] });
    await act(async () => host.querySelector<HTMLButtonElement>('[role="alert"] + button')!.click());
    expect(host.textContent).toContain(t("workbench-monitors.empty_tasks"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(calls.filter((call) => call.path.endsWith("/watches"))).toHaveLength(1);
  });

  it("drops stale results on refresh failure and keeps the working source visible", async () => {
    await render();
    watches = () => json({}, 404);
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(host.textContent).not.toContain(watch.title);
    expect(host.textContent).toContain(task.title);
    expect(host.textContent).toContain(t("workbench-monitors.unavailable"));
  });

  it("discards a late reply from another manager and never links to the wrong manager", async () => {
    let finish!: (reply: Response) => void;
    tasks = () => new Promise((resolve) => { finish = resolve; });
    await render("other");
    expect(host.querySelector("a")).toBeNull();
    tasks = () => json({ tasks: [] });
    await render();
    await act(async () => finish(json({ tasks: [task] })));
    expect(host.textContent).not.toContain(task.title);
    expect(host.textContent).toContain(t("workbench-monitors.empty_tasks"));
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/routines");
  });
});

describe("Schedule evidence", () => {
  const now = new Date("2026-05-01T12:15:00Z");
  const plan = { ...task, repeat: "interval" as const, prompt: "", every_minutes: 15, next_run: "2026-05-01T12:00:00Z" };
  it("distinguishes an old snapshot from an occurrence still overdue on refresh", () => {
    expect(scheduleEvidence(plan, undefined, new Date("2026-05-01T11:59:00Z"), now).warning).toBe("stale");
    expect(scheduleEvidence({ ...plan, last_phase: "succeeded" }, undefined, now, now).warning).toBe("overdue");
    for (const changes of [{ enabled: false }, { skip_next_at: plan.next_run }, { last_phase: "running" },
      { last_phase: "accepted" }, { until: plan.next_run }, { next_run: "2026-05-01T12:14:15Z" }]) {
      expect(scheduleEvidence({ ...plan, ...changes }, undefined, now, now).warning).toBeUndefined();
    }
  });

  it("keeps measured success separate from receipts, unknown deliveries and unrelated tasks", () => {
    const run = { ref_id: "plan", id: "a", kind: "routine", status: "ok", title: "Test", due: plan.next_run, at: "2026-05-01T11:00:00Z" };
    const grouped = groupRunEvidence([
      { ...run, id: "b", at: "2026-05-01T11:50:00Z", phase: "succeeded", delivery_unknown: true },
      { ...run, id: "c", at: "2026-05-01T11:45:00Z" },
      { ...run, id: "d", at: "2026-05-01T11:35:00Z", ref_id: "other", phase: "succeeded" },
      { ...run, phase: "succeeded" },
    ]);
    expect(grouped.get("plan")?.success?.getTime()).toBe(Date.parse(run.at));
    expect(scheduleEvidence(plan, grouped.get("plan"), now, now).phase).toBe("unconfirmed");
  });

  it("displays the confirmed prior success after a failure and links to native history", async () => {
    tasks = () => json({ tasks: [{ ...plan, last_phase: "failed" }] });
    history = () => json({ run_states: [
      { id: "new", ref_id: task.id, phase: "failed", at: "2026-05-01T11:30:00Z" },
      { id: "old", ref_id: task.id, phase: "succeeded", at: "2026-05-01T11:00:00Z" },
    ], runs: [] });
    await render();
    expect(host.textContent).toContain(t("workbench-monitors.last_success", { time: "" }).trim());
    expect(host.textContent).toContain(t("lib-routines.status_failed"));
    expect(host.querySelector("li a")?.getAttribute("href")).toBe("/routines");
  });

  it("does not warn about disabled tasks even when the previous run failed", async () => {
    tasks = () => json({ tasks: [{ ...plan, enabled: false, execution_error: "Old configuration", last_phase: "failed" }] });
    await render();
    expect(host.querySelector("li .text-red, li .text-orange, li a")).toBeNull();
    expect(host.textContent).toContain(t("lib-routines.off"));
  });

  it("keeps schedule evidence when run history is unavailable, without claiming no success", async () => {
    tasks = () => json({ tasks: [{ ...plan, last_phase: "failed" }] });
    history = () => json({}, 404);
    await render();
    expect(host.textContent).toContain(t("workbench-monitors.history_failed"));
    expect(host.textContent).toContain(t("lib-routines.status_failed"));
    expect(host.textContent).not.toContain(t("workbench-monitors.no_success"));
    expect(host.textContent).toContain(watch.title);
  });

  it("shows a current success without raising an overdue warning for an older schedule snapshot", () => {
    const observed = { ...plan, last_phase: "succeeded", last_run: "2026-05-01T12:01:00Z" };
    const result = scheduleEvidence(observed, undefined, now, now);
    expect(result.success?.getTime()).toBe(Date.parse(observed.last_run));
    expect(result.warning).toBe("stale");
  });
});
