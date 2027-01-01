// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { Session } from "../../lib/types";
import type { Todo } from "../../lib/todos";
import { WorkbenchIntake, pendingLinks } from "./WorkbenchIntake";

vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});
vi.mock("../../lib/current-assistant", () => ({
  useScopedMachines: () => [{ id: "laptop", manager: "team", online: true }],
  useScopedTodos: () => [task, { ...task, id: "closed", done_at: "2026-01-01" }, { ...task, manager: "other", id: "foreign" }],
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const session = { machine_id: "laptop", session_id: "thread", manager: "team", title: "Trip", status: "idle", cwd: "" } as Session;
const task: Todo = { id: "existing", title: "Vacation", manager: "team", created_at: "2026-11-01", updated_at: "2026-11-01" };
const created = { ...task, id: "created", title: session.title };
let host: HTMLDivElement;
let root: Root;
const onSaved = vi.fn();
let latest: Session;
let capability: () => Response;
let bound: boolean;
let create: () => Promise<Response>;
let bind: () => Promise<Response>;
const writes: { path: string; manager: string | null; op: string | null; data: string }[] = [];

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  latest = session;
  capability = () => Response.json({ manager: "team", bind_if_unlinked: true });
  bound = false;
  writes.length = 0;
  onSaved.mockClear();
  create = async () => Response.json({ task: created });
  bind = async () => Response.json({ ok: true });
  vi.stubGlobal("fetch", vi.fn(async (request: string, init?: RequestInit) => {
    const url = new URL(request, location.origin);
    const path = url.pathname;
    const headers = new Headers(init?.headers);
    if (init?.method === "POST" || init?.method === "PUT") {
      writes.push({ path, manager: headers.get("X-Persona-Manager"), op: headers.get("X-Persona-Op-Id"), data: String(init.body) });
      if (path === "/api/v1/tasks") return create();
      if (path.endsWith("/agents/laptop/thread/claim")) return bind();
      throw new Error("unexpected write");
    }
    if (path === "/api/v1/tasks/agent-binding/capabilities" && headers.get("X-Persona-Manager") === "team") return capability();
    if (path === "/api/v1/sessions") return Response.json({
      sessions: [latest], total: 1, has_more: false, revision: "current", remove: [],
    });
    if (path === "/api/v1/tasks/existing" || path === "/api/v1/tasks/created") return Response.json({
      task: { ...(path.endsWith("/created") ? created : task), agents: bound ? [{ machine_id: "laptop", session_id: "thread" }] : [] },
    });
    throw new Error("unexpected read");
  }));
});

afterEach(() => {
  pendingLinks.clear();
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function show(props: Partial<ComponentProps<typeof WorkbenchIntake>> = {}) {
  act(() => root.render(<WorkbenchIntake session={session} manager="team" canWrite linked={[]} onSaved={onSaved} {...props} />));
}
const button = (key: string) => [...document.querySelectorAll("button")].find(b => b.textContent === t("workbench-intake." + key));
async function choose(value: string) {
  show();
  await act(async () => button("open")!.click());
  const select = document.querySelector("select")!;
  expect([...select.options].map(o => o.value)).toEqual(["", "new", "task:existing"]);
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("WorkbenchIntake", () => {
  it.each([
    ["old server", () => Response.json({ error: "missing" }, { status: 404 })],
    ["no confirmation", () => Response.json({ manager: "team", bind_if_unlinked: false })],
    ["wrong assistant", () => Response.json({ manager: "another", bind_if_unlinked: true })],
  ] as const)("makes no writes on %s", async (_, response) => {
    capability = response;
    show();
    await act(async () => button("open")!.click());
    expect(document.querySelector("select")).toBeNull();
    expect(document.body.textContent).toContain(t("workbench-intake.unsupported"));
    expect(writes).toEqual([]);
  });

  it("never reverts to moving a session if the server changed after the capability check", async () => {
    await choose("task:existing");
    bind = async () => Response.json({ error: "not found" }, { status: 404 });
    await act(async () => button("confirm")!.click());
    expect(writes.map(w => w.path)).toEqual(["/api/v1/tasks/existing/agents/laptop/thread/claim"]);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("only links the confirmed existing task, without sending or dispatching", async () => {
    await choose("task:existing");
    expect(writes).toEqual([]);
    await act(async () => { button("confirm")!.click(); button("confirm")!.click(); });
    expect(writes.map(w => [w.path, w.manager])).toEqual([["/api/v1/tasks/existing/agents/laptop/thread/claim", "team"]]);
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("does not offer linking to a closed, unready or already linked session", () => {
    for (const patch of [{ linked: [task] }, { canWrite: false }, { manager: "other" },
      { session: { ...session, archived: true } }, { session: { ...session, awaiting_first_message: true } },
      { session: { ...session, todo: { id: "other", title: "Other" } } }]) {
      show(patch);
      expect(button("open")).toBeUndefined();
    }
    expect(writes).toEqual([]);
  });

  it("stops before create when the session now belongs to another task", async () => {
    await choose("new");
    latest = { ...session, todo: { id: "other", title: "Other" } };
    await act(async () => button("create")!.click());
    expect(writes).toEqual([]);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("retries with the same create receipt before linking, without recreating after a declined bind", async () => {
    await choose("new");
    create = async () => { throw new TypeError("lost"); };
    await act(async () => button("create")!.click());
    expect(writes).toHaveLength(1);
    show({canWrite:false});
    show();
    await act(async () => button("open")!.click());
    create = async () => Response.json({ task: created });
    bind = async () => Response.json({ error: "not listed", code: "agent_not_listed" }, { status: 409 });
    await act(async () => button("create")!.click());
    expect(writes[0].op).toBeTruthy();
    expect(writes[1].op).toBe(writes[0].op);
    expect(JSON.parse(writes[1].data)).toEqual({ title: "Trip" });
    expect(onSaved).not.toHaveBeenCalled();
    bind = async () => Response.json({ ok: true });
    await act(async () => button("confirm")!.click());
    expect(writes.map(w => w.path)).toEqual(["/api/v1/tasks", "/api/v1/tasks",
      "/api/v1/tasks/created/agents/laptop/thread/claim", "/api/v1/tasks/created/agents/laptop/thread/claim"]);
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("only reads after a lost bind receipt, even if the first read still shows no association", async () => {
    await choose("task:existing");
    bind = async () => { throw new TypeError("lost"); };
    await act(async () => button("confirm")!.click());
    await act(async () => button("check")!.click());
    expect(onSaved).not.toHaveBeenCalled();
    bound = true;
    await act(async () => button("check")!.click());
    expect(writes).toHaveLength(1);
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("never binds if another task claimed the session while its own create was in flight", async () => {
    await choose("new");
    create = async () => {
      latest = { ...session, todo: { id: "other", title: "Other" } };
      return Response.json({ task: created });
    };
    await act(async () => button("create")!.click());
    expect(writes.map(w => w.path)).toEqual(["/api/v1/tasks"]);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("does not bind a create result from a different assistant", async () => {
    await choose("new");
    create = async () => Response.json({ task: { ...created, manager: "other" } });
    await act(async () => button("create")!.click());
    expect(writes.map(w => w.path)).toEqual(["/api/v1/tasks"]);
    expect(onSaved).not.toHaveBeenCalled();
  });
});
