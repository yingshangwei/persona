import { api } from "../../lib/api";
import { DIRECTION_TREE_PATH, normalizeTree, type Direction, type DirectionTree } from "../../lib/direction-tree";
import { stampedHeaders } from "../../lib/manager-choice";
import type { AssistantInfo } from "../../lib/types";

export type ComposerTarget = { mid: string; sid: string; direction?: string };

const fold = (text: string) => text.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");

function named(message: string, name: string) {
  return !!name && (message === "@" + name || message.startsWith("@" + name + " ") ||
    message.startsWith("@" + name + ":") || message.startsWith("@" + name + ",") ||
    message.startsWith("@" + name + "、") || message.startsWith(name + ":") || message.startsWith("【" + name + "】"));
}

// Match a project name in a sentence without matching longer product names, URLs
// or email addresses. Multiple plausible projects go to the existing chooser.
function mentionsProject(message: string, row: Direction) {
  const name = fold(row.name);
  if (row.external || row.secretary || !name || name.length < 3) return false;
  const words = message.replace(/(?:https?:\/\/|www\.)\S+|[a-z0-9_.+-]+@\S+/gi, " ");
  // Plain English nouns may also name a project. Require project context,
  // a leading topic, or a mixed-script instruction before implicit routing.
  if (!/[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]/u.test(words) &&
      !words.startsWith(name + " ") && !/\b(project|task|workspace|team)\b/.test(words)) return false;
  const prefix = name.split(" ")[0];
  const match = (term: string) => {
    const parts = words.split(term);
    const boundary = /[a-z0-9_-]/;
    return parts.some((part, i) => i > 0 &&
      !(boundary.test(term[0]) && boundary.test(parts[i-1].slice(-1))) &&
      !(boundary.test(term.slice(-1)) && boundary.test(part.charAt(0))));
  };
  return match(name) || (prefix !== name && /^[a-z][a-z0-9]{2,}$/.test(prefix) && match(prefix));
}

function addresses(message: string, ids: ReadonlySet<string>, direction: Direction) {
  if (named(message, fold(direction.name))) return true;
  return direction.tasks?.some(({ id, title }) => {
    // IDs are opaque. Avoid accepting a prefix of another task ID.
    if (id && ids.has(id)) return true;
    const label = fold(title);
    if (!label) return false;
    if (message === label || message.startsWith(label + ":") ||
        message.includes("「" + label + "」") || message.includes('"' + label + '"')) return true;
    const at = message.indexOf(label);
    if (at < 0 || label.length < 6) return false;
    const bound = /[a-z0-9_-]/;
    return !(bound.test(label[0]) && bound.test(message.charAt(at - 1))) &&
      !(bound.test(label.at(-1)!) && bound.test(message.charAt(at + label.length)));
  });
}

export interface ComposerRoute {
  target?: ComposerTarget;
  // Even an empty list requires a decision: a requested direction could not be verified.
  choices?: ComposerTarget[];
}

export function sameDestination(a: ComposerTarget, b: ComposerTarget) {
  return a.mid === b.mid && a.sid === b.sid && a.direction === b.direction;
}

// Neither a label nor a task worker's ID can establish a writable destination.
function destination(row: Direction, tree: DirectionTree, info: AssistantInfo, manager: string, online?: ReadonlySet<string>): ComposerTarget | undefined {
  if (row.external || row.secretary || row.id === info.main || !Array.isArray(info.leaders) ||
      !info.leaders.includes(row.id) || tree.directions.filter((d) => d.id === row.id).length !== 1) return;
  const chats = Array.isArray(info.conversations) ? info.conversations.filter((c) => c.session_id === row.id) : [];
  if (chats.length !== 1) return;
  const c = chats[0];
  // Persona marks a quiescent Codex thread offline after it releases the
  // process. Resume only a previously confirmed assistant on a live node.
  const resumable = c.assistant === true && c.agent === "codex" && !!c.last_text?.trim() && c.manager === manager &&
    c.state === "offline" && c.status === "offline" && !!online?.has(c.machine_id);
  if (!c.machine_id || (c.manager && c.manager !== manager) || c.assistant === false ||
      c.deleted || c.archived || c.start_error || c.read_only_reason || c.state === "unknown" ||
      (!resumable && (c.state === "offline" || !["idle", "working", "done"].includes(c.status)))) return;
  const direction = row.name.trim() || c.title?.trim();
  if (direction) return { mid: c.machine_id, sid: c.session_id, direction };
}

export function composerRoute(
  info: AssistantInfo, manager: string, text: string, tree?: DirectionTree | null, current?: ComposerTarget, online?: ReadonlySet<string>,
): ComposerRoute {
  const message = fold(text);
  const ids = new Set(text.split(/[^a-zA-Z0-9_-]+/));
  const explicit = /^[@【]/.test(message) || /(?:^|[^a-z0-9_-])todo_[a-z0-9_-]+/i.test(message);
  const unavailable = { choices: [] };
  if (!tree) return current?.direction || explicit ? unavailable : {};
  const matches = tree.directions.filter((row) => addresses(message, ids, row));
  // A standalone task has no supervisor. Use a single unambiguous project
  // reference from the task itself to find its lead without moving ownership.
  const home = matches.find(row => row.secretary);
  const context = home?.tasks?.filter(task => ids.has(task.id) || message.includes(fold(task.title)));
  const textWithContext = [message, ...(context ?? []).map(task => fold(task.title))].join(" ");
  const projects = tree.directions.filter(row => mentionsProject(textWithContext, row));
  if (home && projects.length) matches.splice(matches.indexOf(home), 1);
  for (const project of projects) if (!matches.includes(project)) matches.push(project);
  if (!matches.length) {
    if (explicit) return unavailable;
    if (!current?.direction) return {};
    const pinned = tree.directions.find((row) => row.id === current.sid);
    if (pinned) matches.push(pinned);
  }
  // A second addressee or an unresolved ID must not be ignored just because
  // a different part of the same message happens to match a task.
  const mentions = message.startsWith("@") ? message.split(/(?:[ ,、]+)(?=@)/) : [];
  for (const mention of mentions.slice(1)) {
    for (const row of tree.directions) {
      if (named(mention, fold(row.name)) && !matches.includes(row)) matches.push(row);
    }
  }
  const missingAddress = /^[@【]/.test(message) && !matches.some((row) => named(message, fold(row.name)));
  const missingTask = [...ids].some((id) => /^todo_/i.test(id) &&
    !context?.some(task => task.id === id) && !matches.some((row) => row.tasks?.some((task) => task.id === id)));
  const targets = matches.flatMap((row) => destination(row, tree, info, manager, online) ?? []);
  // Never offer indistinguishable labels, or silently replace a pinned chat.
  const choices = targets.filter((a) => targets.filter((b) => fold(b.direction!) === fold(a.direction!)).length === 1);
  if (matches.length !== 1 || choices.length !== 1 || missingAddress || missingTask || mentions.length > 1) return { choices };
  const target = choices[0];
  if (current?.direction && !sameDestination(target, current)) return { choices };
  return { target };
}

export async function workbenchLeader(
  info: AssistantInfo, manager: string, text: string, signal: AbortSignal, current?: ComposerTarget,
): Promise<ComposerRoute> {
  let tree: DirectionTree | undefined;
  if (Array.isArray(info.leaders) && info.leaders.length) {
    try {
      tree = normalizeTree(await api<unknown>(DIRECTION_TREE_PATH, {
        headers: stampedHeaders(manager), skipManagerSelection: true, signal, timeout: 3000, dedupe: false,
      }));
    } catch {
      // Explicit references and follow-ups need a decision if this optional read fails.
      tree = undefined;
    }
  }
  if (tree && info.conversations?.some(c => c.status === "offline" && c.agent === "codex" && info.leaders?.includes(c.session_id))) {
    try {
      const result = await api<{machines: {id: string; manager?: string; online: boolean}[]}>("/machines", {
        headers: stampedHeaders(manager), skipManagerSelection: true, signal, timeout: 3000, dedupe: false,
      });
      const online = new Set(result.machines.filter(m => m.online === true && m.manager === manager).map(m => m.id));
      return composerRoute(info, manager, text, tree, current, online);
    } catch {
      // A missing machine snapshot never authorizes a dormant thread.
    }
  }
  return composerRoute(info, manager, text, tree, current);
}
