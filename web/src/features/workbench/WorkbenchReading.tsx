import { useEffect, useState } from "react";
import { t } from "../../i18n";
import { api, credentialOwner, enc, sessionPath } from "../../lib/api";
import { stampedHeaders } from "../../lib/manager-choice";
import { plainMarkdown } from "../../lib/plain-markdown";
import type { Item } from "../../lib/types";
import { MarkdownOnDemand } from "../../ui/MarkdownOnDemand";

// List labels are excerpts and can end in the middle of a Markdown delimiter.
// Never change the saved task, source version, draft or approval payload.
export function readingTitle(value: string) {
  return plainMarkdown(value).replace(/\s+·\s+·\s+/g, " · ") || value;
}

// Older captures dropped empty lines. Without a boundary GFM consumes the
// first prose line after a table as a new row. Only repair pipe-framed tables.
export function readingBody(text: string) {
  const lines = text.replace(/<oai-mem-citation>[\s\S]*?(?:<\/oai-mem-citation>|$)/gi, "").trim().split(/\r?\n/);
  let inTable = false;
  let fence = "";
  const result: string[] = [];
  for (const line of lines) {
    const marker = line.match(/^\s*([\x60~]{3,})/)?.[1];
    if (marker && !fence) fence = marker;
    else if (marker && marker.startsWith(fence)) fence = "";
    const cell = /^\s*\|/.test(line);
    if (inTable && !cell) {
      if (line.trim()) result.push("");
      inTable = false;
    }
    if (!fence && cell && /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(line) &&
        /^\s*\|/.test(result[result.length-1] ?? "")) inTable = true;
    result.push(line);
  }
  return result.join("\n");
}

export function WorkbenchReading({ text }: { text?: string }) {
  if (!text) return null;
  const visible = readingBody(text);
  if (!visible) return null;
  return <div className="wb-reading">
    <MarkdownOnDemand text={visible} readOnly sharePreview lineBreaks />
  </div>;
}

type ReplyTarget = { machine:string; session:string; item:string; manager:string; owner:string };

export function isReply(value: Item | undefined, id: string): value is Item & {text:string} {
  return !!value && value.id === id && value.kind === "text" && value.role === "assistant" &&
    typeof value.text === "string" && value.text.trim().length > 0;
}

// Show the precise reply requested by the reader, never the most recent reply.
// Item references are untrusted. Nothing from the transcript is persisted here.
export function OriginalReply({machine,session,item,manager,owner}: ReplyTarget) {
  const [open, setOpen] = useState(false);
  const [reply, setReply] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open || owner !== credentialOwner()) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && owner === credentialOwner();
    const path = sessionPath(machine,session) + "/items/" + enc(item) + "/full";
    // A strict read does not republish the opened message to session followers.
    void api<Item>(path, { query:{strict:"1"}, signal:controller.signal, isAuthContextCurrent:current,
      headers:stampedHeaders(manager), dedupe:false })
      .then(result => {
        if (!current()) return;
        if (isReply(result,item)) setReply(result.text);
        else setFailed(true);
      }).catch(() => { if (current()) setFailed(true); });
    return () => controller.abort();
  },[open, machine, session, item, manager, owner]);
  return <div className="wb-source-reply">
    <button type="button" className="wb-highlight flex min-h-9 items-center gap-2 text-meta font-medium"
      aria-expanded={open} onClick={() => {setReply(undefined);setFailed(false);setOpen(!open);}}>
      <span aria-hidden="true">{open ? "▾" : "▸"}</span>
      {t(open ? "workbench.collapse_reply" : "workbench.expand_reply")}
    </button>
    {open && <div className="pt-2">
      {reply ? <WorkbenchReading text={reply} /> : <p role="status" className="text-label text-ink-2">
        {t(failed ? "workbench.reply_unavailable" : "workbench.reply_loading")}
      </p>}
    </div>}
  </div>;
}
