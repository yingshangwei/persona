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
function destination(row: Direction, tree: DirectionTree, info: AssistantInfo, manager: string): ComposerTarget | undefined {
  if (row.external || row.secretary || row.id === info.main || !Array.isArray(info.leaders) ||
      !info.leaders.includes(row.id) || tree.directions.filter((d) => d.id === row.id).length !== 1) return;
  const chats = Array.isArray(info.conversations) ? info.conversations.filter((c) => c.session_id === row.id) : [];
  if (chats.length !== 1) return;
  const c = chats[0];
  if (!c.machine_id || (c.manager && c.manager !== manager) || c.assistant === false ||
      c.deleted || c.archived || c.start_error || c.state === "offline" || c.state === "unknown" ||
      !["idle", "working", "done"].includes(c.status)) return;
  const direction = row.name.trim() || c.title?.trim();
  if (direction) return { mid: c.machine_id, sid: c.session_id, direction };
}

export function composerRoute(
  info: AssistantInfo, manager: string, text: string, tree?: DirectionTree | null, current?: ComposerTarget,
): ComposerRoute {
  const message = fold(text);
  const ids = new Set(text.split(/[^a-zA-Z0-9_-]+/));
  const explicit = /^[@【]/.test(message) || /(?:^|[^a-z0-9_-])todo_[a-z0-9_-]+/i.test(message);
  const unavailable = { choices: [] };
  if (!tree) return current?.direction || explicit ? unavailable : {};
  const matches = tree.directions.filter((row) => addresses(message, ids, row));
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
    !matches.some((row) => row.tasks?.some((task) => task.id === id)));
  const targets = matches.flatMap((row) => destination(row, tree, info, manager) ?? []);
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
  return composerRoute(info, manager, text, tree, current);
}
