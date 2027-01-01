// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { navigate } from "../../lib/router";
import type { Interaction, Session } from "../../lib/types";
import type { Todo } from "../../lib/todos";
import { taskID, taskManagerID } from "../../lib/task-core-wire";
import { actionableRequest, collectRequests, RequestLink } from "./WorkbenchRequests";
import { WorkbenchContexts } from "./WorkbenchContexts";

const fixtures = vi.hoisted(() => ({ sessions: [] as Session[] }));
vi.mock("../../lib/current-assistant", () => ({
  useScopedAgentListStatus: () => ({ status: "loaded", whole: true }),
  useScopedAgentSessions: () => fixtures.sessions,
  useScopedMachines: () => [{ id: "desktop", name: "Desktop", online: true, manager: "team" }],
  useScopedTodos: () => [],
}));
vi.mock("../../lib/manager-choice", () => ({ sameManager: (a: string,b: string) => a === b, useShownManager: () => "team" }));
vi.mock("../../lib/store", () => ({ useStore: () => true, refreshTodos: vi.fn() }));
vi.mock("../../lib/managers", () => ({ useRoster: () => null }));
vi.mock("../../lib/router", () => ({ navigate: vi.fn() }));
vi.mock("./WorkbenchIntake", () => ({}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const card: Interaction = { id: "question", kind: "question", manager: "team", machine_id: "desktop", session_id: "work" };
const screen: Interaction = { ...card, id: "screen", kind: "screen" };
const task = { id: taskID("travel"), manager: taskManagerID("team"), phase: "needs_you", title: "Review", updated_at: "2026-12-01" } as const;
const todo: Todo = { ...task, created_at: "2026-12-01", agents: [{ machine_id: "desktop", session_id: "work", linked_at: "2026-12-02" }] };

describe("native requests in the workbench", () => {
  it("keeps actionable screens, excluding generic terminal menus and mirrored or delegated cards", () => {
    expect(actionableRequest({ ...screen, dialog: { question: "Apply these edits?", options: [{ key: "y", label: "Yes" }] } })).toBe(true);
    expect(actionableRequest({ ...screen, dialog: { command: "example" } })).toBe(true);
    expect(actionableRequest({ ...screen, secret: true })).toBe(true);
    expect(actionableRequest({ ...screen, dialog: { question: "Select a model", options: [{ key: "1", label: "Standard" }] } })).toBe(false);
    expect(actionableRequest({ ...screen, dialog: { header: "Settings", options: [{ key: "1", label: "Theme" }] } })).toBe(false);
    for (const c of [{ ...card, mirror_of: "another" }, { ...screen, delegating: true }, { ...card, delegating: true },
      { ...card, answer_delivery: "queued" as const }, { ...card, answer_delivery: "unconfirmed" as const }]) {
      expect(actionableRequest(c)).toBe(false);
    }
  });

  it("deduplicates by assistant and physical session, without losing requests outside the loaded page", () => {
    const cards = [card, { ...card, id: "another" }, { ...card, manager: "private" }, { ...card, machine_id: "other" }];
    const { standalone, attached } = collectRequests("team", cards, [todo], [task]);
    expect(standalone.map(item => item.card.machine_id)).toEqual(["other"]);
    expect(attached.get("travel")?.map(item => item.card.id)).toEqual(["question"]);
    expect(collectRequests("team", cards, [todo], []).standalone).toHaveLength(2);
    expect(collectRequests("team", [card], [{ ...todo, agents: [{ ...todo.agents![0], released_at: "2026-12-03" }] }], [task]).standalone).toHaveLength(1);
  });

  it("never combines unrelated sessionless requests", () => {
    expect(collectRequests("team", [{ ...card, session_id: "" }, { ...card, id: "other", session_id: "" }], [], []).standalone).toHaveLength(2);
  });

  it("opens the original card without copying private content or submitting a response", () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      act(() => root.render(<RequestLink card={{ ...screen, secret: true, session_title: "private name", screen: "private body" }} />));
      expect(host.textContent).not.toContain("private");
      act(() => host.querySelector("button")!.click());
      expect(navigate).toHaveBeenCalledWith({ name: "session", mid: "desktop", sid: "work" }, false, expect.objectContaining({card: "screen"}));
    } finally { act(() => root.unmount()); }
  });

  it("shows state and projected task links, then combines recent and unlinked filters", () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const recent = { manager: "team", machine_id: "desktop", status: "working", state: "working", title: "Research", session_id: "work", cwd: "", updated_at: new Date(Date.now() - 5000).toISOString() } as Session;
    fixtures.sessions = [{ ...recent, title: "Old", session_id: "old", updated_at: "2020-01-01" }, recent,
      { ...recent, title: "Claimed", session_id: "other", todo: { id: "travel", title: "Review" } }];
    const press = (key: string) => act(() => [...host.querySelectorAll("button")].find(b => b.textContent === t(key))!.click());
    try {
      act(() => root.render(<WorkbenchContexts manager="team" />));
      expect(host.textContent).toContain(t("lib-state-labels.working"));
      expect(host.querySelector("h2")?.textContent).toBe("Research");
      press("workbench.recent");
      expect(host.textContent).not.toContain("Old");
      act(() => [...host.querySelectorAll("button")].find(b => b.textContent?.includes("Review"))!.click());
      expect(navigate).toHaveBeenCalledWith({ name: "tasks", id: "travel", manager: "team" });
      press("workbench.unlinked");
      expect(host.textContent).not.toContain("Claimed");
      expect(host.querySelectorAll("li")).toHaveLength(1);
    } finally { act(() => root.unmount()); }
  });
});
