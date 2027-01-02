// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { navigate } from "../../lib/router";
import { WorkbenchThread, threadMessages, groupedJobs, jobPreview } from "./WorkbenchThread";

vi.mock("../../lib/router", () => ({ navigate: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const first = {id:"1", at:"2026-01-01T00:00:00Z", excerpt:"First"};
it("removes Markdown escapes from job previews",()=>{
  expect(jobPreview("**Topic**\\\n1\\. First\\\n2\\. Second")).toBe("Topic First Second");
});
const last = {id:"2", at:"2026-01-03T00:00:00Z", excerpt:"<b>Latest</b>"};
const meta = {version:1, machine:"laptop", session:"chat", count:2, events:[first,last]};
const link = {kind:"owner_thread", role:"context", created_at:"", updated_at:"", id:"link", external_ref:"owner_thread:laptop:chat", meta};

it("only links work items from the selected conversation and keeps their origin",()=>{
  const row={id:"a".repeat(32),title:"A",count:2,status:"open",origin:"question#0"};
  const data={...link,kind:"owner_jobs",external_ref:"workbench-jobs/v1/"+"b".repeat(32),
    meta:{version:1,machine:"laptop",session:"chat",jobs:[row,{...row,id:"b".repeat(32),origin:"../wrong"}]}};
  const jobs=groupedJobs([data,data],"laptop","chat");
  expect(jobs).toHaveLength(2);
  expect(jobs[0].origin).toBe("question#0");
  expect(jobs[1].origin).toBeUndefined();
  expect(groupedJobs([data],"elsewhere","chat")).toEqual([]);
  expect(groupedJobs([{...data,source_extension:"other"}],"laptop","chat")).toEqual([]);
});

it("shows newest request first, collapses earlier requests and navigates to the original session", () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() => root.render(<WorkbenchThread links={[link,link]} />));
    expect(host.querySelector("p")?.textContent).toBe(last.excerpt);
    expect(host.querySelector("b")).toBeNull();
    expect(host.querySelector("details")?.open).toBe(false);
    expect(host.querySelector("details p")?.textContent).toBe(first.excerpt);
    act(() => host.querySelector("button")!.click());
    expect(navigate).toHaveBeenCalledWith({name:"session", mid:"laptop",sid:"chat"});
  } finally { act(() => root.unmount()); }
});

it("rejects malformed, unrelated and extension-supplied context", () => {
  expect(threadMessages([{...link,external_ref:"owner_thread:wrong:chat"}, {...link,source_extension:"other"}, {...link,kind:"url"}, {...link,role:"delivery"}])).toEqual([]);
  for (const patch of [{machine:"../admin"}, {session:".."}, {count:1}, {version:2}, {events:[null]},
    {events:[{...last,at:"bad"}]}, {events:[{...last,excerpt:{}}]}]) {
    expect(threadMessages([{...link,meta:{...meta,...patch}}])).toEqual([]);
  }
});
