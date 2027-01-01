// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { credentialOwner } from "../../lib/api";
import { taskID, taskManagerID, type TaskDetailsResponse, type TaskLinkRecord } from "../tasks/types";
import { resultInfo, WorkbenchResult } from "./WorkbenchResult";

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
