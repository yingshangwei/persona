// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { credentialOwner } from "../../lib/api";
import { taskID, taskManagerID, type TaskDetailsResponse, type TaskLinkRecord } from "../tasks/types";
import { resultInfo, WorkbenchResult } from "./WorkbenchResult";
import { isReply, OriginalReply, readingTitle, WorkbenchReading } from "./WorkbenchReading";
import { loadMarkdown } from "../../ui/MarkdownOnDemand";

vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ref="workbench-result/v1/"+"a".repeat(32);
const at="2026-10-01T03:04:05.012345Z";
const link: TaskLinkRecord = {
  id:"link_sample",kind:"owner_result",role:"context",external_ref:ref,
  created_at:at,updated_at:at,
  meta:{version:1,ref,kind:"delivery",session:"source",machine:"laptop",at,options:["A","B"]},
};
const detail: TaskDetailsResponse = {
  task:{id:taskID("todo_second"),manager:taskManagerID("team"),title:"Second",notes:"Only this result",
    agents:[],phase:"pending_review",created_at:at,updated_at:at,quiet:false,done_at:null},
  links:[link],criteria:[],rounds:[],decisions:[],
};
const next=vi.fn(),reload=vi.fn();
let host: HTMLDivElement;
let root: Root;
let posts: {path:string,body:Record<string,unknown>,manager:string|null}[];
let reply: () => Promise<Response>;
beforeEach(()=>{
  host=document.createElement("div");document.body.append(host);root=createRoot(host);
  posts=[];next.mockClear();reload.mockClear();
  reply=async()=>Response.json({ok:true,manager:"team",id:"todo_second",updated_at:at,closed:true});
  vi.stubGlobal("fetch",vi.fn(async(path:string, init?:RequestInit)=>{
    if(init?.method !== "POST") throw Error("unexpected method");
    posts.push({path:new URL(path,location.origin).pathname,body:JSON.parse(String(init.body)),manager:new Headers(init.headers).get("X-Persona-Manager")});
    return reply();
  }));
});
afterEach(()=>{act(()=>root.unmount());host.remove();vi.unstubAllGlobals();});
function show(decision=false,writable=true,owner=credentialOwner()){
  const info=resultInfo([link])!;
  act(()=>root.render(<WorkbenchResult detail={decision?{...detail,task:{...detail.task,phase:"needs_you"}}:detail}
    info={decision?{...info,kind:"decision"}:info} owner={owner} canWrite={writable} onRefresh={reload} onAnswered={next}/>));
}
const button=(label:string)=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent===label);
const byKey=(key:string)=>button(t("workbench."+key));
it("renders the captured comparison as a real table, including without blank lines",async()=>{
  await loadMarkdown();
  const notes = "**Compare the options**\n| Name | A | B |\n|---|---|---|\n| Work | **Ready** | Pending |\nOutside the table.\n## Next step\n- Read the details";
  await act(async()=>root.render(<WorkbenchReading text={notes}/>));
  expect(host.querySelector("table tbody th,table tbody td")?.textContent).toBe("Work");
  expect(host.querySelector("table strong")?.textContent).toBe("Ready");
  expect(host.querySelectorAll("tbody tr")).toHaveLength(1);
  expect(host.querySelector("table")?.textContent).not.toContain("Outside");
  expect(host.textContent).toContain("Outside the table.");
  expect(host.querySelector("h2")?.textContent).toBe("Next step");
  expect(host.querySelector("li")?.textContent).toBe("Read the details");
  expect(host.textContent).not.toContain("|---");
  expect(readingTitle("Review · **First** and **clipped")).toBe("Review · First and clipped");
});
it("never loads an external image, active HTML or private client metadata from a note",async()=>{
  await loadMarkdown();
  const notes = "![External](https://example.org/image) [unsafe](javascript:alert(1))\n\n<script>oops</script>\n<oai-mem-citation>internal</oai-mem-citation>";
  await act(async()=>root.render(<WorkbenchReading text={notes}/>));
  expect(host.querySelector("img,script,iframe,a")).toBeNull();
  expect(host.textContent).not.toContain("internal");
  expect(posts).toHaveLength(0);
});
it("reads one matching assistant text only on request and never posts a review",async()=>{
  const args = {machine:"desk",session:"session",item:"reply#0",manager:"team",owner:credentialOwner()};
  const source = {id:"reply#0",seq:12,kind:"text",role:"assistant",text:"The full response"} as const;
  const get = vi.fn(async()=>Response.json(source));
  vi.stubGlobal("fetch",get);
  act(()=>root.render(<OriginalReply {...args}/>));
  expect(get).not.toHaveBeenCalled();
  await act(async()=>host.querySelector<HTMLButtonElement>("button[aria-expanded=false]")!.click());
  expect(get).toHaveBeenCalledOnce();
  expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain("/sessions/desk/session/items/reply%230/full?strict=1");
  expect(vi.mocked(fetch).mock.calls[0][1]?.method ?? "GET").toBe("GET");
  expect(host.textContent).toContain(source.text);
  act(()=>host.querySelector<HTMLButtonElement>("button[aria-expanded=true]")!.click());
  expect(host.textContent).not.toContain(source.text);
  expect(isReply({...source,role:"user"},source.id)).toBe(false);
  expect(isReply({...source,kind:"thinking"},source.id)).toBe(false);
  expect(isReply({...source,kind:"tool_result"},source.id)).toBe(false);
  expect(isReply(source,"another")).toBe(false);
});
it("shows a clear fallback instead of a newer or mismatched response",async()=>{
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({id:"different",role:"assistant",kind:"text",text:"wrong content"})));
  act(()=>root.render(<OriginalReply machine="desk" session="session" item="requested" manager="team" owner={credentialOwner()}/>));
  await act(async()=>host.querySelector<HTMLButtonElement>("button[aria-expanded=false]")!.click());
  expect(host.textContent).toContain(t("workbench.reply_unavailable"));
  expect(host.textContent).not.toContain("wrong content");
});
it("accepts only the known provenance vocabulary and supports legacy cards",()=>{
  const read=(content?:string)=>resultInfo([{...link,meta:{...(link.meta as object),content}}])?.content;
  expect(read()).toBeUndefined();
  for (const label of ["excerpt","curated","task_summary"]) expect(read(label)).toBe(label);
  expect(read("approved")).toBeUndefined();
});
it("binds acknowledgement to one item and never submits twice",async()=>{
  show();
  await act(async()=>{byKey("ack_only")!.click(); byKey("ack_only")!.click();});
  expect(posts).toEqual([{path:"/api/v1/tasks/todo_second/result-receipt",manager:"team",
    body:{action:"ack",version:ref,text:"",updated_at:at}}]);
  expect(next).toHaveBeenCalledTimes(1);
  expect(reload).not.toHaveBeenCalled();
});
it("selecting an option does not approve it and a comment keeps it open",async()=>{
  show(true);
  expect(byKey("record_choice")!.disabled).toBe(true);
  act(()=>button("A")!.click());
  expect(posts).toHaveLength(0);
  reply=async()=>Response.json({ok:true,manager:"team",id:"todo_second",updated_at:at,closed:false});
  await act(async()=>byKey("comment_only")!.click());
  expect(posts[0].body).toMatchObject({action:"comment",text:"A"});
  expect(next).not.toHaveBeenCalled();expect(reload).toHaveBeenCalledOnce();
});
it("an ambiguous reply cannot close the next item",async()=>{
  reply=async()=>Response.json({ok:true,manager:"other",id:"todo_first",updated_at:at,closed:true});
  show(true);act(()=>button("B")!.click());
  await act(async()=>byKey("record_choice")!.click());
  expect(posts[0].body).toMatchObject({action:"record",text:"B"});
  expect(next).not.toHaveBeenCalled();
  expect(byKey("record_choice")!.disabled).toBe(true);
});
it("keeps the typed decision on a stale version and disallows blind retries",async()=>{
  reply=async()=>Response.json({code:"result_changed"},{status:409});
  show(true);act(()=>button("B")!.click());
  await act(async()=>byKey("record_choice")!.click());
  expect(host.querySelector("textarea")!.value).toBe("B");expect(next).not.toHaveBeenCalled();
  expect(byKey("record_choice")!.disabled).toBe(true);
});
it("blocks stale account writes and read-only writes",async()=>{
  show(false,false);expect(byKey("ack_only")).toBeUndefined();
  show(false,true,credentialOwner()+"-retired");await act(async()=>byKey("ack_only")!.click());
  expect(posts).toHaveLength(0);
});
it("rejects mismatched or duplicate content, unsafe links and invalid targets",()=>{
  expect(resultInfo([link,link])).toBeUndefined();
  const source = (item: string) => resultInfo([{...link,meta:{...(link.meta as object),item}}]);
  expect(source("reply-123#0")?.item).toBe("reply-123#0");
  expect(source("../another?view=term")?.item).toBeUndefined();
  expect(source("reply#0&view=term")?.item).toBeUndefined();
  expect(resultInfo([{...link,source_extension:"another"}])).toBeUndefined();
  expect(resultInfo([{...link,external_ref:"bad"}])).toBeUndefined();
  const bad=resultInfo([{...link,url:"javascript:alert(1)",meta:{...(link.meta as object),session:"../elsewhere"}}])!;
  expect(bad.url).toBeUndefined();expect(bad.session).toBeUndefined();
});
