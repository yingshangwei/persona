// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { captureFor, existingTask, quotedInstruction } from "./capture";

const m = vi.hoisted(() => ({ create: vi.fn(), read: vi.fn() }));
vi.mock("../tasks/api", () => ({ createTask: m.create, listTasks: m.read }));
vi.mock("../../lib/api", async (importOriginal) => ({...await importOriginal<typeof import("../../lib/api")>(), credentialOwner: () => "self"}));
const a = {id:"todo_report", title:"Coverage"};
const b = {id:"todo_chart", title:"Overview"};
const capture = captureFor("self");
const signal = new AbortController().signal;
const attempt = {text:"A new assignment",request:"op"};
beforeEach(() => {
  vi.clearAllMocks();
  m.read.mockResolvedValue({data:{tasks:[{...a,manager:"mine"}, {...b,manager:"other"}]}});
  m.create.mockResolvedValue({task:{...b,manager:"mine"}});
});
it("binds unique tasks and stops on ambiguous or invalid references", () => {
  expect(existingTask([a,b],"Coverage: why?")).toEqual(a);
  expect(existingTask([a,b],"follow up on that", b)).toEqual(b);
  expect(existingTask([a,b],"different request",b)).toBeUndefined();
  expect(() => existingTask([a,b],"todo_report todo_chart")).toThrow();
  expect(() => existingTask([a,b],"todo_invalid")).toThrow();
  expect(() => existingTask([a,{...b,title:a.title}],"Coverage")).toThrow();
});
it("reuses the same creation operation on a lost receipt", async () => {
  m.create.mockRejectedValueOnce(new Error("timeout"));
  await expect(capture(attempt,"mine",signal)).rejects.toThrow();
  expect(await capture(attempt,"mine",signal)).toEqual(b);
  expect(m.create.mock.calls.map(call=>call[2])).toEqual(["op","op"]);
  expect(quotedInstruction(b,"Hello")).toContain("todo_chart");
});
it("fails closed on manager changes, closed retry targets and aborted reads", async () => {
  await expect(captureFor("other")(attempt,"mine",signal)).rejects.toThrow();
  await expect(capture({...attempt,reference:b},"mine",signal)).rejects.toThrow();
  await expect(capture(attempt,"mine",AbortSignal.abort())).rejects.toThrow();
  expect(m.create).not.toHaveBeenCalled();
});
it("checks later pages for the target before creating", async () => {
  m.read.mockResolvedValueOnce({data:{tasks:[{...b,manager:"mine"}],next_cursor:"two"}});
  expect(await capture({...attempt,text:"todo_report"},"mine",signal)).toEqual(a);
  expect(m.create).not.toHaveBeenCalled();
});
