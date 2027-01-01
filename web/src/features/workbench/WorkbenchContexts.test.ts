import { describe, expect, it, vi } from "vitest";
import type { Todo } from "../../lib/todos";
import type { Session } from "../../lib/types";
import { contextMatches, relatedTasks } from "./WorkbenchContexts";
vi.mock("../../lib/manager-choice", () => ({ sameManager: (a: string,b: string) => a === b }));
vi.mock("../../lib/current-assistant", () => ({}));
vi.mock("../../lib/store", () => ({}));
vi.mock("../../lib/managers", () => ({}));
vi.mock("./WorkbenchIntake", () => ({}));
const session = {machine_id: "desktop", session_id: "first", manager: "team", title: "Planning"} as Session;
const row = {id: "plan", title: "Trip", manager: "team", agents: [{machine_id:"desktop",session_id:"first",linked_at:"2026-01-01"}]} as Todo;
describe("session context",()=>{
  it("looks up a task and computer together",()=>{
    expect(contextMatches("  TRIP  work ",["Trip notes","Work PC"])).toBe(true);
    expect(contextMatches("trip other",["Trip","Work PC"])).toBe(false);
    expect(contextMatches("计划",["周末计划"])).toBe(true);
  });
  it("requires the right computer, session and assistant even for identical titles",()=>{
    expect(relatedTasks([row],session)).toEqual([row]);
    expect(relatedTasks([row],{...session,machine_id:"laptop"})).toEqual([]);
    expect(relatedTasks([row],{...session,session_id:"second"})).toEqual([]);
    expect(relatedTasks([{...row,manager:"personal"}],session)).toEqual([]);
  });
  it("does not reattach released owners",()=>{
    const agent=row.agents![0];
    for(const change of [{released_at:"2026-01-03"},{dismissed_at:"2026-01-03"}]){
      expect(relatedTasks([{...row,agents:[{...agent,...change}]}],session)).toEqual([]);
    }
  });
});
