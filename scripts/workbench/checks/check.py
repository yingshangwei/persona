#!/usr/bin/env python3
"""One local inspection pass. Only operator-owned Python checks can be rerun."""
import argparse
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import tempfile
import time


def timestamp(value):
    if value is None or value == "" or str(value).startswith("0001-"):
        return None
    when = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if when.tzinfo is None:
        raise ValueError("timezone required")
    return when.timestamp()


def load(path, trusted=False):
    with path.open(encoding="utf-8") as f:
        meta = os.fstat(f.fileno())
        if trusted and (path.is_symlink() or meta.st_uid not in (0, os.getuid()) or meta.st_mode & 0o022):
            raise ValueError("unsafe operator file")
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError("object required")
    return data, meta.st_mtime


def save(path, data):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as f:
        json.dump(data, f, separators=(",", ":"), allow_nan=False)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)


def rows(snapshot, kind):
    values = snapshot.get("run_states") if kind == "runs" else None
    if values is None:
        values = snapshot.get(kind)
    if not isinstance(values, list):
        raise ValueError("missing list")
    ids = set()
    for row in values:
        key = row.get("id") if isinstance(row, dict) else None
        if not isinstance(key, str) or not key.strip() or key in ids:
            raise ValueError("missing or duplicate identifier")
        ids.add(key)
    return values


def native(task, runs, prev, now, grace, threshold):
    if task.get("enabled") is False:
        return None
    if not isinstance(task.get("enabled"), bool):
        return {"issue": "unknown_state"}
    end = timestamp(task.get("until"))
    if end is not None and end <= now:
        return None
    # The task summary uses the dispatch timestamp. History uses a later
    # observation and has unique run IDs. Never count both as separate attempts.
    history = []
    for run in runs:
        at = timestamp(run.get("at"))
        if not at:
            continue
        phase = run.get("phase") or run.get("status")
        if run.get("delivery_unknown"):
            phase = "unconfirmed"
        if run.get("owner_skipped") or run.get("condition_skipped") or run.get("ended"):
            phase = "skipped"
        history.append((at, phase))
    history.sort(key=lambda item: item[0], reverse=True)
    last = timestamp(task.get("last_phase_at")) or timestamp(task.get("last_run")) or 0
    summary = task.get("last_phase") or task.get("last_status")
    latest, phase = history[0] if history else (last, summary)
    if last > latest:
        # A newer summary can suppress stale alerts while history catches up.
        latest, phase = last, summary
    failures = 0
    if phase == "failed":
        if history:
            for _, outcome in history:
                if outcome != "failed":
                    break
                failures += 1
            failures = max(failures, 1)
        elif latest:
            failures = max(1, prev.get("failures", 0) + int(latest > prev.get("last", 0)))
    successes = [at for at, outcome in history if outcome == "succeeded"]
    if phase == "succeeded":
        successes.append(latest)
    success = max(successes + [prev.get("success", 0)])
    due = timestamp(task.get("next_run")) or timestamp(task.get("at"))
    result = {"last": latest, "success": success, "failures": failures, "due": due}
    # The schedule can advance before the dashboard is read. Keep a previously
    # observed occurrence until there is evidence, without replaying it.
    prior = prev.get("due")
    armed = timestamp(task.get("armed_at"))
    if armed and prior and prior < armed:
        prior = None
    expected = min((x for x in (prior, due) if x and x > latest), default=None)
    skip = timestamp(task.get("skip_next_at"))
    if expected and expected == skip:
        result["due"] = None
        expected = None
    if expected and expected < now:
        result["due"] = expected
    if task.get("execution_error"):
        result["issue"] = "configuration"
    elif failures >= threshold:
        result["issue"] = "consecutive_failures"
    elif expected and expected + grace < now and phase not in ("accepted", "running", "unconfirmed"):
        result.update(issue="possible_miss", due=expected)
    elif prev.get("issue") in ("possible_miss", "consecutive_failures"):
        # A late historical success from before the incident cannot resolve it.
        if success < prev.get("last", 0) or success <= prev.get("success", 0):
            result["issue"] = prev["issue"]
    return result


def bounded(job, field, default, low, high):
    n = job.get(field, default)
    if type(n) is not int or not low <= n <= high:
        raise ValueError(field)
    return n


def managed(job, previous, now, lock, allowlist):
    if job.get("enabled") is not True:
        return None
    end = timestamp(job.get("until"))
    if end is not None and now >= end:
        return None
    interval = bounded(job, "interval_seconds", 300, 1, 604800)
    limit = bounded(job, "timeout_seconds", 15, 1, 300)
    retries = bounded(job, "retries", 0, 0, 2)
    script = Path(job["script"])
    if not script.is_absolute() or script.suffix != ".py" or script.is_symlink():
        raise ValueError("invalid script")
    meta = script.stat()
    if not stat.S_ISREG(meta.st_mode) or meta.st_mode & 0o022 or meta.st_uid not in (0, os.getuid()):
        raise ValueError("unsafe script")
    if previous.get("due", 0) > now:
        return previous
    result = {"due": now + interval, "last": now, "success": previous.get("success", 0)}
    for attempt in range(retries + 1):
        # Never retry a job removed or disabled while a previous attempt ran.
        if job not in rows(load(allowlist, trusted=True)[0], "checks"):
            return None
        remaining = min(limit, end - time.time()) if end is not None else limit
        if remaining <= 0:
            return None
        # No shell, inherited credentials, input, output, or arguments from snapshots.
        # Keep the lock across an interrupted parent until the check itself exits.
        child = subprocess.Popen(
            [sys.executable, "-I", "-B", str(script)], cwd=script.parent,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            env={"PATH": os.defpath}, start_new_session=True, pass_fds=(lock,),
        )
        result["attempts"] = attempt + 1
        try:
            if child.wait(timeout=remaining) == 0:
                result.pop("issue", None)
                result["success"] = time.time()
                return result
            result["issue"] = "check_failed"
        except subprocess.TimeoutExpired:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()
            if end is not None and time.time() >= end:
                return None
            result["issue"] = "timeout"
    return result


def inspect(args, lock):
    now = time.time()
    old = load(args.state, trusted=True)[0] if args.state.exists() else {}
    current, events = {}, []

    def record(key, result):
        if result is None:
            return
        current[key] = result
        prior, issue = old.get(key, {}).get("issue"), result.get("issue")
        if issue != prior:
            events.append(dict(key=key, event="alert" if issue else "recovered", reason=issue or prior))

    history = {}
    for kind in ("runs", "tasks", "watches", "allowlist"):
        path = getattr(args, kind)
        if path is None:
            continue
        source = "source/" + kind
        try:
            data, modified = load(path, trusted=kind == "allowlist")
            if kind != "allowlist" and (now - modified > args.max_age_seconds or modified > now + args.grace_seconds):
                raise TimeoutError
            items = rows(data, "checks" if kind == "allowlist" else kind)
        except (ValueError, OSError, TypeError) as exc:
            record(source, {"issue": "stale_snapshot" if isinstance(exc, TimeoutError) else "unavailable"})
            current.update((key, value) for key, value in old.items() if key.startswith(kind + "/"))
            continue
        record(source, {})
        for item in items:
            key = kind + "/" + item["id"]
            prev = old.get(key, {})
            try:
                if kind == "runs":
                    if isinstance(item.get("ref_id"), str):
                        history.setdefault(item["ref_id"], []).append(item)
                elif kind == "tasks":
                    record(key, native(item, history.get(item["id"], []), prev, now, args.grace_seconds, args.failure_threshold))
                elif kind == "watches":
                    status = item.get("status")
                    if status not in ("paused", "completed"):
                        record(key, {} if status == "active" else {"issue": "unknown_state"})
                else:
                    record(key, managed(item, prev, time.time(), lock, path))
            except (ValueError, OSError, TypeError, KeyError, AttributeError, OverflowError):
                record(key, {"issue": "invalid_check" if kind == "allowlist" else "invalid_record"})

    save(args.state, current)
    return dict(events=events, issues={k: v["issue"] for k, v in current.items() if v.get("issue")})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state", type=Path, required=True)
    for name in ("tasks", "runs", "watches", "allowlist"):
        parser.add_argument("--" + name, type=Path)
    parser.add_argument("--grace-seconds", type=int, default=60)
    parser.add_argument("--max-age-seconds", type=int, default=300)
    parser.add_argument("--failure-threshold", type=int, default=2)
    args = parser.parse_args()
    if not (args.tasks or args.watches or args.allowlist):
        parser.error("supply --tasks, --watches or --allowlist")
    if args.grace_seconds < 0 or min(args.max_age_seconds, args.failure_threshold) < 1:
        parser.error("invalid thresholds")
    paths = [path.resolve() for path in (args.state, args.allowlist, args.tasks, args.runs, args.watches) if path]
    if len(set(paths)) != len(paths):
        parser.error("use a distinct path for each input and state")
    os.umask(0o077)
    args.state.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with Path(str(args.state) + ".lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(json.dumps({"skipped": "busy", "events": []}))
            return
        print(json.dumps(inspect(args, lock.fileno()), separators=(",", ":")))


if __name__ == "__main__":
    main()
