#!/usr/bin/env python3
"""Inspect the local Workbench user timers. Only --apply can request a start."""
import argparse
import datetime as dt
import fcntl
import json
import math
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import time

KINDS = ("intake", "checks")
KEEP = 64
BACKOFF = (60, 300, 900)
MAX_SIZE = 2 * 1024 * 1024
SYSTEMCTL = "/usr/bin/systemctl"


def require(value):
    if not value:
        raise ValueError("invalid guard input")


def read(path, trusted=False):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size <= MAX_SIZE)
        if trusted:
            require(info.st_uid == os.getuid() and not info.st_mode & 0o022)
        raw = stream.read(MAX_SIZE + 1)
    require(len(raw) <= MAX_SIZE)
    obj = json.loads(raw)
    require(isinstance(obj, dict))
    return obj, info.st_mtime


def save(path, data):
    handle = tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False)
    try:
        with handle:
            json.dump(data, handle, separators=(",", ":"), allow_nan=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(handle.name, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        Path(handle.name).unlink(missing_ok=True)


def timestamp(value):
    if type(value) in (int, float):
        require(math.isfinite(value) and value > 0)
        return value
    require(isinstance(value, str))
    parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(parsed.tzinfo is not None)
    return parsed.timestamp()


def settings(path):
    cfg, _ = read(path, trusted=True)
    require(set(cfg) == set(KINDS))
    for kind, row in cfg.items():
        require(isinstance(row, dict) and set(row) <=
                {"timer", "file", "enabled", "paused", "until", "max_age_seconds"})
        timer = row["timer"]
        require(isinstance(timer, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,140}\.timer", timer))
        require(kind in re.split(r"[._-]", timer))
        require(type(row["enabled"]) is bool and type(row.get("paused", False)) is bool)
        require(Path(row["file"]).is_absolute())
        require(type(row["max_age_seconds"]) is int and 30 <= row["max_age_seconds"] <= 86400)
        if row.get("until") is not None:
            timestamp(row["until"])
    require(cfg["intake"]["timer"] != cfg["checks"]["timer"])
    require(cfg["intake"]["file"] != cfg["checks"]["file"])
    return cfg


def systemctl(*args):
    result = subprocess.run([SYSTEMCTL, "--user", "--no-pager", *args], stdin=subprocess.DEVNULL,
                            text=True, capture_output=True, timeout=8, check=True)
    return result.stdout


def show(unit):
    fields = "Id,UnitFileState,LoadState,ActiveState,SubState,Result,Unit,Type,Job,NeedDaemonReload"
    lines = systemctl("show", "--property=" + fields, unit)
    return dict(line.split("=", 1) for line in lines.splitlines() if "=" in line)


def evidence(kind, row, now):
    try:
        obj, modified = read(Path(row["file"]))
        if kind == "intake":
            require(isinstance(obj.get("errors"), list))
            if obj["errors"]:
                return "report_error"
            observed = timestamp(obj["checked_at"])
        else:
            require(isinstance(obj.get("issues"), dict) and isinstance(obj.get("events"), list))
            # An alert about a monitored task is a valid completed check.
            observed = timestamp(obj.get("last_success_at", obj.get("checked_at", modified)))
        if max(observed, modified) > now + 60:
            return "clock_skew"
        return "stale" if now - min(observed, modified) > row["max_age_seconds"] else ""
    except FileNotFoundError:
        return "missing"
    except (ValueError, TypeError, OSError, OverflowError, KeyError):
        return "invalid"


def inspect(kind, row, root, now):
    """Return state, diagnostic, and the single safe start target, if any."""
    if not row["enabled"]:
        return "paused", "disabled", None
    if row.get("paused") or (root / (kind + ".pause")).exists():
        return "paused", "maintenance", None
    if row.get("until") is not None and now >= timestamp(row["until"]):
        return "paused", "expired", None
    timer = row["timer"]
    service = timer[:-6] + ".service"
    try:
        tick, job = show(timer), show(service)
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return "incident", "systemd_unavailable", None
    if tick.get("UnitFileState") not in ("enabled", "enabled-runtime"):
        return "paused", "timer_not_enabled", None
    if any(unit.get("LoadState") != "loaded" or unit.get("Id") != name or unit.get("NeedDaemonReload") != "no"
           for name, unit in ((timer, tick), (service, job))) or tick.get("Unit") != service or job.get("Type") != "oneshot":
        return "incident", "unit_mismatch", None
    if tick.get("SubState") == "elapsed":
        return "paused", "elapsed", None
    if tick.get("ActiveState") == "inactive" and tick.get("Result") == "success":
        return "paused", "stopped", None
    issue = evidence(kind, row, now)
    if job.get("ActiveState") == "failed":
        issue = "service_failed"
    if tick.get("ActiveState") == "failed":
        issue = "timer_failed"
    if any(unit.get("Job") not in (None, "", "0") for unit in (tick, job)) or job.get("ActiveState") in (
            "active", "activating", "deactivating", "reloading"):
        return ("incident", issue, None) if issue else ("running", "", None)
    if job.get("ActiveState") not in ("inactive", "failed"):
        return "incident", "unknown_service_state", None
    if issue == "timer_failed":
        return "incident", issue, timer
    if tick.get("ActiveState") != "active" or tick.get("SubState") != "waiting":
        return "incident", "timer_not_waiting", None
    if issue:
        return "incident", issue, service
    return "healthy", "", None


def run(config, root, apply=False, clock=time.time):
    cfg = settings(config)
    path = root / "guard-state.json"
    state = read(path, trusted=True)[0] if path.exists() else {"units": {}, "history": []}
    units, history = state["units"], state["history"]
    require(isinstance(units, dict) and isinstance(history, list))
    report = {"checked_at": int(clock()), "units": {}, "events": []}

    def event(kind, name, reason):
        item = {"at": int(clock()), "unit": kind, "event": name, "reason": reason}
        history.append(item)
        del history[:-KEEP]
        report["events"].append(item)

    for kind in KINDS:
        row = cfg[kind]
        status, reason, start = inspect(kind, row, root, clock())
        old = units.get(kind)
        if old and old["timer"] != row["timer"]:
            units.pop(kind)
            old = None
        summary = report["units"][kind] = {"status": status, "reason": reason}
        if status == "healthy":
            if old:
                event(kind, "recovered", old["reason"])
                units.pop(kind)
            continue
        if status != "incident":
            continue
        if not old:
            old = units[kind] = {"timer": row["timer"], "since": int(clock()), "attempts": 0, "next_at": 0}
            event(kind, "alert", reason)
        old["reason"] = reason
        n = old["attempts"]
        require(type(n) is int and 0 <= n <= len(BACKOFF))
        summary.update(attempts=n, next_at=old["next_at"])
        if not start or n >= len(BACKOFF) or clock() < old["next_at"]:
            continue
        if not apply:
            summary["would_start"] = start.split(".")[-1]
            continue
        # A concurrent pause or a recovered task wins even during an active pass.
        if (inspect(kind, row, root, clock())[2] != start or settings(config) != cfg
                or (root / (kind + ".pause")).exists()
                or row.get("until") is not None and clock() >= timestamp(row["until"])):
            summary["action"] = "withdrawn"
            continue
        old.update(attempts=n + 1, next_at=int(clock()) + BACKOFF[n])
        summary.update(attempts=old["attempts"], next_at=old["next_at"])
        event(kind, "attempt", reason)
        # Reserve the attempt durably before systemd can accept it, including on lost replies.
        save(path, state)
        try:
            # Fail rather than cancelling an operator's pending stop job.
            systemctl("--no-block", "--job-mode=fail", "start", start)
            summary["action"] = "requested"
        except (OSError, subprocess.SubprocessError, UnicodeError):
            summary["action"] = "unconfirmed"
        if n + 1 == len(BACKOFF):
            event(kind, "limit_reached", reason)
    if apply:
        save(path, state)
        save(root / "guard-latest.json", report)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--state-dir", type=Path, required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    root = args.state_dir
    try:
        if args.apply:
            root.mkdir(mode=0o700, parents=True, exist_ok=True)
            info = root.lstat()
            require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077)
            with (root / "guard.lock").open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                result = run(args.config, root, True)
        else:
            result = run(args.config, root)
    except BlockingIOError:
        result = {"skipped": "busy"}
    except (ValueError, KeyError, OSError, TypeError, OverflowError) as error:
        parser.exit(2, type(error).__name__ + ": check local guard configuration and state\n")
    print(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()
