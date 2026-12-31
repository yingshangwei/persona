#!/usr/bin/env python3
"""Validate an offline workbench catalog or rank sessions within one space."""

import argparse
import json
import re
import unicodedata
from datetime import datetime, timezone

STATUSES = {"idle", "busy", "offline", "unknown", "archived", "interrupted", "done"}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def text(value):
    return isinstance(value, str) and value.strip() != ""


def timestamp(value):
    require(text(value), "expected an ISO 8601 timestamp")
    try:
        result = datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith("Z") else value)
    except ValueError:
        raise ValueError("invalid ISO 8601 timestamp") from None
    require(result.tzinfo is not None, "timestamp must include Z or a UTC offset")
    return result


def index_rows(data, name, identifier, refs):
    rows = data.get(name)
    require(isinstance(rows, list), f"{name} must be an array")
    index = {}
    for i, row in enumerate(rows):
        path = f"{name}[{i}]"
        require(isinstance(row, dict), f"{path} must be an object")
        for field in (identifier, "space", "title"):
            require(text(row.get(field)), f"{path}.{field} must be nonempty text")
        key = row[identifier]
        require(key == key.strip() and key not in index, f"{path}.{identifier} is untrimmed or duplicated")
        for field in ("topics", *refs):
            values = row.get(field)
            require(isinstance(values, list) and all(map(text, values)), f"{path}.{field} must be a string array")
            if field in refs:
                require(len(set(values)) == len(values), f"{path}.{field} contains duplicate references")
        index[key] = row
    return index


def validate(data):
    require(isinstance(data, dict) and type(data.get("version")) is int and data["version"] == 1,
            "expected a version 1 catalog")
    sessions = index_rows(data, "sessions", "key", ())
    tasks = index_rows(data, "tasks", "id", ("sessions", "links"))
    for i, (key, row) in enumerate(sessions.items()):
        path = f"sessions[{i}]"
        machine, _, sid = key.partition("/")
        require(text(machine) and machine == row.get("machine") and text(sid), f"{path} needs machine/session_id")
        require(text(row.get("status")) and row["status"] in STATUSES, f"{path}.status is invalid")
        require(isinstance(row.get("usable"), bool), f"{path}.usable must be boolean")
        require(isinstance(row.get("alias", ""), str), f"{path}.alias must be a string")
        require("last_user_at" in row, f"{path}.last_user_at is missing")
        if row["last_user_at"] is not None:
            try:
                timestamp(row["last_user_at"])
            except ValueError as exc:
                raise ValueError(f"{path}.last_user_at {exc}") from None
    for i, (key, row) in enumerate(tasks.items()):
        path = f"tasks[{i}]"
        require(text(row.get("state")), f"{path}.state must be nonempty text")
        require("primary" in row and (row["primary"] is None or row["primary"] in row["sessions"]),
                f"{path}.primary must be null or a member of sessions")
        require(key not in row["links"], f"{path} links to itself")
        for field, target in (("sessions", sessions), ("links", tasks)):
            for ref in row[field]:
                require(ref in target, f"{path}.{field} has a dangling reference")
                require(target[ref]["space"] == row["space"], f"{path}.{field} crosses spaces")
    return {"valid": True, "sessions": len(sessions), "tasks": len(tasks)}


def fold(value):
    return " ".join(unicodedata.normalize("NFKC", value).casefold().split())


def contains(query, phrase):
    # A Latin identifier can touch a CJK character, but cannot prefix a longer ID.
    left = r"(?<![a-z0-9_])" if re.match(r"[a-z0-9_]", phrase) else ""
    right = r"(?![a-z0-9_])" if re.search(r"[a-z0-9_]$", phrase) else ""
    return re.search(left + re.escape(phrase) + right, query) is not None


def all_terms(query, row):
    words = query.split()
    content = fold(" ".join([row["title"], *row["topics"]]))
    return all(contains(content, word) for word in words)


def filter_snapshot(data, space, query):
    """Keep original IDs and all session associations of selected tasks."""
    validate(data)
    require(text(query) and text(space), "query and space must be nonempty")
    query = fold(query)
    sessions = {s["key"]: s for s in data["sessions"] if s["space"] == space}
    hits = {key for key, row in sessions.items() if query == fold(key) or all_terms(query, row)}
    tasks = {t["id"]: t for t in data["tasks"] if t["space"] == space and
             (query == fold(t["id"]) or all_terms(query, t) or hits.intersection(t["sessions"]))}
    for task in tasks.values():
        hits.update(task["sessions"])
    return {
        "version": 1,
        "sessions": [sessions[key] for key in sorted(hits)],
        "tasks": [dict(tasks[key], links=[ref for ref in tasks[key]["links"] if ref in tasks])
                  for key in sorted(tasks)],
    }


def match(query, row, identifier):
    if contains(query, fold(row[identifier])):
        return 100, identifier
    title = fold(row["title"])
    if query == title or (len(title) >= 2 and contains(query, title)):
        return 80, "title"
    topics = {fold(topic) for topic in row["topics"]}
    if len(query.split()) > 1 and all_terms(query, row):
        return 72, "terms"
    hits = sum(contains(query, topic) for topic in topics)
    if hits:
        return 50 + min(hits - 1, 3) * 8, "topic"
    if len(query) >= 2 and contains(title, query):
        return 35, "partial_title"
    words = set(re.findall(r"[a-z0-9_]{3,}", query))
    if len(words.intersection(re.findall(r"[a-z0-9_]{3,}", title))) >= 2:
        return 35, "title_words"
    return 0, ""


def route(data, space, query, max_age_days=14, as_of=None):
    validate(data)
    require(text(query) and text(space), "query and space must be nonempty")
    require(max_age_days >= 0, "max-age-days must be nonnegative")
    now = timestamp(as_of) if as_of is not None else datetime.now(timezone.utc)
    query = fold(query)
    tasks = {t["id"]: t for t in data["tasks"] if t["space"] == space}
    sessions = {s["key"]: s for s in data["sessions"] if s["space"] == space}
    direct = {key: match(query, task, "id") for key, task in tasks.items()}
    # A short terminal name may have been assigned again. Never let a newer
    # timestamp or a lighter machine break an identity tie.
    aliases = {key for key, row in sessions.items()
               if row.get("alias") and fold(row["alias"]) == query}
    related = set()
    for key, task in tasks.items():
        for other in task["links"]:
            if direct[key][0]:
                related.add(other)
            if direct[other][0]:
                related.add(key)

    # Use the strongest path only. Duplicated tags and cycles cannot inflate the score.
    paths = {key: [] for key in sessions}
    attached = {key: [] for key in sessions}
    for key, task in tasks.items():
        for session in task["sessions"]:
            attached[session].append(key)
        score, reason = direct[key]
        if not score and key not in related:
            continue
        for session in task["sessions"]:
            primary = session == task["primary"]
            weight = score + (15 if primary else 8) if score else 20
            paths[session].append((weight, "task_" + reason if score else "linked_task", key, primary))

    candidates = []
    for key, row in sessions.items():
        score, reason = match(query, row, "key")
        if reason == "key":
            score = 140
        elif key in aliases:
            score, reason = 130, "alias"
        options = paths[key]
        if options and max(options)[0] > score:
            score, reason, _, primary = max(options)
            reasons = [reason]
            if primary:
                reasons.append("primary")
        elif score:
            reasons = ["session_" + reason]
        else:
            continue
        strong = reason in {"key", "title", "topic", "terms", "task_id", "task_title", "task_topic", "task_terms"}
        last = row["last_user_at"]
        age = (now - timestamp(last)).total_seconds() if last else None
        recent = age is not None and 0 <= age <= max_age_days * 86400
        if not recent:
            reasons.append("stale" if age is not None and age >= 0 else "age_unknown")
            score -= 12
        if not row["usable"]:
            reasons.append("unusable")
        if row["status"] != "idle":
            reasons.append(row["status"])
        reusable = strong and row["usable"] and row["status"] == "idle" and recent
        candidates.append({
            "key": key, "title": row["title"], "status": row["status"], "last_user_at": last,
            "task_ids": sorted(attached[key]), "score": score, "reasons": reasons,
            "recommendation": "reuse" if reusable else "reference",
        })
    candidates.sort(key=lambda c: (-c["score"], c["recommendation"] != "reuse", c["key"]))
    recommendation = candidates[0]["recommendation"] if candidates else "new"
    if len(candidates) > 1 and candidates[0]["score"] == candidates[1]["score"]:
        recommendation = "reference"
    return {"recommendation": recommendation, "candidates": candidates}


def unique_fields(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "duplicate JSON field")
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    command = commands.add_parser("route")
    subset = commands.add_parser("filter")
    for child in (command, subset, commands.add_parser("validate")):
        child.add_argument("file", metavar="FILE", help="UTF-8 JSON catalog")
    for child in (command, subset):
        child.add_argument("--space", required=True)
        child.add_argument("--query", required=True)
    command.add_argument("--max-age-days", type=int, default=14)
    command.add_argument("--as-of", help="ISO 8601 timestamp with UTC offset")
    args = parser.parse_args(argv)
    try:
        with open(args.file, encoding="utf-8") as file:
            data = json.load(file, object_pairs_hook=unique_fields)
        if args.command == "validate":
            result = validate(data)
        elif args.command == "filter":
            result = filter_snapshot(data, args.space, args.query)
        else:
            result = route(data, args.space, args.query, args.max_age_days, args.as_of)
    except (OSError, ValueError) as exc:
        parser.error(str(exc))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
