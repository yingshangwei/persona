// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { WorkbenchContexts } from "./WorkbenchContexts";

const fixture = vi.hoisted(() => ({ refresh: vi.fn(), canWrite: true }));
vi.mock("../../lib/store", () => ({
  refreshTodos: fixture.refresh,
  useStore: (read: (value: { todosLoaded: boolean }) => unknown) => read({ todosLoaded: true }),
}));
vi.mock("../../lib/runtime-session", () => ({}));
vi.mock("../../lib/manager-choice", () => ({
  MANAGER_HEADER: "X-Persona-Manager", useShownManager: () => "team",
  sameManager: (a: string, b: string) => a === b,
}));
vi.mock("../../lib/managers", () => ({
  useRoster: () => ({ default: "team", managers: [{ id: "team", online: true, tasks_contracts_v1: true, tasks_write_routes_v1: fixture.canWrite }] }),
}));
vi.mock("../../lib/current-assistant", () => ({
  useScopedTodos: () => [{ manager: "team", id: "linked", title: "Existing", agents: [{ machine_id: "online", session_id: "linked" }] }],
  useScopedAgentListStatus: () => ({ status: "loaded", whole: true }),
  useScopedMachines: () => [
    { id: "online", online: true, manager: "team" },
    { id: "offline", online: false, manager: "team" },
    { id: "foreign", online: true, manager: "other" },
  ],
  useScopedAgentSessions: () => ["online", "offline", "hidden", "foreign", "linked"].map(id => ({
    manager: "team", title: id, machine_id: id === "linked" ? "online" : id, session_id: id,
  })),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fixture.canWrite = true;
  fixture.refresh.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("Conditional linking from the session inventory", () => {
  it.each([
    { canWrite: true, supported: true, expected: 1 },
    { canWrite: true, supported: false, expected: 0 },
    { canWrite: false, supported: true, expected: 0 },
  ])("requires visible online machine and support ($canWrite, $supported)", async ({ canWrite, supported, expected }) => {
    fixture.canWrite = canWrite;
    const fetch = vi.fn(async () => supported
      ? Response.json({ manager: "team", bind_if_unlinked: true })
      : Response.json({ error: "old server" }, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    await act(async () => root.render(<WorkbenchContexts manager="team" />));
    const links = [...host.querySelectorAll("button")].filter(b => b.textContent === t("workbench-intake.open"));
    expect(links).toHaveLength(expected);
    if (links.length) expect(links[0].closest("li")?.querySelector("h2")?.textContent).toBe("online");
    expect(fetch).toHaveBeenCalledTimes(canWrite ? 1 : 0);
    expect(host.textContent).toContain(t("workbench.original"));
  });
});
