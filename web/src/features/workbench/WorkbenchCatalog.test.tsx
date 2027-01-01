// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { navigate } from "../../lib/router";
import { copyText } from "../../ui/atoms";
import { WorkbenchContexts } from "./WorkbenchContexts";
import { catalogRows } from "./WorkbenchCatalog";

const state = vi.hoisted(() => ({ manager: "team" }));
vi.mock("../../lib/store", () => ({ useStore: () => true, refreshTodos: vi.fn() }));
vi.mock("../../lib/current-assistant", () => ({
  useScopedTodos: () => [],
  useScopedMachines: () => [{id:"desktop",name:"Office",manager:"team"}],
  useScopedAgentListStatus: () => ({status:"loaded",whole:true}),
  useScopedAgentSessions: () => [{machine_id:"desktop",session_id:"first",manager:"team",title:"Original",cwd:"",status:"idle"},
    {machine_id:"laptop",session_id:"first",manager:"other",title:"Other",cwd:"",status:"idle"}],
}));
vi.mock("../../lib/manager-choice", () => ({
  MANAGER_HEADER: "X-Persona-Manager", useShownManager: () => state.manager, sameManager: (a: string,b: string) => a === b,
}));
vi.mock("../../lib/managers", () => ({useRoster: () => null}));
vi.mock("../../lib/router", () => ({navigate: vi.fn()}));
vi.mock("../../ui/atoms", async original => ({ ...await original<typeof import("../../ui/atoms")>(), copyText: vi.fn() }));
vi.mock("./WorkbenchIntake", () => ({}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const index = {id:"found",manager:"team",title:"历史会话索引"};
const row = {key:"desktop/first", title:"Trip", topics:["Rail"], engine:"terminal", space:"",last:"2026-12-01T12:23:00Z",visible:false};
const part = {kind:"workbench_catalog", role:"context", external_ref:"workbench:catalog:1", id:"one",created_at:"",updated_at:"",meta:{version:1,rows:[row]}};
const other = {...part, external_ref:"workbench:catalog:2",meta:{version:1,rows:[{...row,key:"laptop/first",title:"Other trip",last:"",visible:true}]}};
const fetchMock = vi.fn<typeof fetch>();
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  state.manager = "team";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockImplementation(async input => {
    const path = new URL(String(input), location.origin);
    if (path.pathname === "/api/v1/tasks") return Response.json({ tasks: [{...index,id:"similar",title:index.title+" backup"}, {...index,manager:"another"}, index] });
    if (path.pathname === "/api/v1/tasks/found") return Response.json({task:index,links:[part,other]});
    throw new Error("Unexpected request");
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const button = (key:string) => [...host.querySelectorAll("button")].find(b=>b.textContent===t(key))!;
async function history() {
  act(() => root.render(<WorkbenchContexts manager="team" />));
  expect(fetchMock).not.toHaveBeenCalled();
  await act(async () => button("workbench-catalog.title").click());
}
describe("workbench history index", () => {
  it("loads on demand for this manager and only opens exact live identities", async () => {
    await history();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [request,init] = fetchMock.mock.calls[0];
    const url = new URL(String(request),location.origin);
    expect(url.searchParams.get("filter")).toBe("active");
    expect(url.searchParams.get("q")).toBe(index.title);
    expect(url.searchParams.get("limit")).toBe("100");
    expect(new Headers(init?.headers).get("X-Persona-Manager")).toBe("team");
    expect(host.querySelectorAll("li")).toHaveLength(2);
    act(()=>button("workbench.original").click());
    expect(navigate).toHaveBeenCalledWith({name:"session",mid:"desktop",sid:"first"});
    act(()=>button("workbench-catalog.copy").click());
    expect(copyText).toHaveBeenCalledWith("laptop/first");
    expect(navigate).toHaveBeenCalledOnce();
    const search=host.querySelector("input")!;
    act(()=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(search,"trip RAIL office");
      search.dispatchEvent(new Event("input",{bubbles:true}));
    });
    expect(host.querySelectorAll("li")).toHaveLength(1);
    expect(host.textContent).toContain("Trip");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    state.manager="other";
    act(()=>root.render(<WorkbenchContexts manager="other"/>));
    expect(host.textContent).not.toContain("Trip");
  });
  it("does not pick between duplicate index titles",async()=>{
    fetchMock.mockResolvedValueOnce(Response.json({tasks:[index,{...index,id:"other"}]}));
    await history();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(host.textContent).toContain(t("workbench-catalog.failed"));
  });
  it("validates link metadata, deduplicates and ignores invalid paths",()=>{
    expect(catalogRows([part,part,other])).toHaveLength(2);
    expect(catalogRows([{...part,role:"delivery"}, {...part,external_ref:"other"},
      {...part,meta:{version:1,rows:[null,{...row,key:"../first"},{...row,key:"desktop/url?query"},{...row,topics:[{}]}]}}])).toEqual([]);
  });
});
