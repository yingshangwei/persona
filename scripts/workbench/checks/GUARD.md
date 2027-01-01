# User timer recovery

This guard is for the owner of two existing local systemd user timers. One ingests owner requests with the idempotent intake bridge and one runs snapshot checks. Keep both workloads' own locks and idempotency controls enabled. Never point the guard at a workload that sends instructions, spends money, or restarts business jobs.

The guard reads each timer and its matching oneshot service. It can start a failed, still-enabled timer. If the timer is waiting and the service failed or its report is missing, invalid or stale, it can start that idle service. It never enables units, stops processes, restarts running services, resets failures, or executes configuration text. It requests starts with `--no-block --job-mode=fail` so conflicting jobs win. A requested start is confirmed only by later checks.

## Install and preview

Use Python 3.9+ on the intended Linux user account. From the repository root, test and install the single script.

```sh
python3 -B -m unittest discover -s scripts/workbench/checks -p 'test_*.py'
umask 077
base="$HOME/.local/state/persona-workbench/guard"
install -d -m 700 "$base" "$HOME/.local/lib/persona-workbench"
install -m 700 scripts/workbench/checks/guard.py "$HOME/.local/lib/persona-workbench/guard.py"
```

Set the following variables to the two existing timers and their absolute report paths. Use unique names with the respective `intake` and `checks` segments. Each timer must target the same basename with a `.service` extension and declare a recurring schedule. Inspect the actual unit definitions before selecting them. Give each report an age budget larger than its interval plus its worst expected runtime. Omit `until` only for an ongoing workload.

```sh
export INTAKE_TIMER=persona-workbench-intake.timer
export CHECKS_TIMER=persona-workbench-checks.timer
export INTAKE_FILE="$HOME/.local/state/persona-workbench/intake/health.json"
export CHECKS_FILE="$HOME/.local/state/persona-workbench/checks/latest.json"
systemctl --user cat "$INTAKE_TIMER" "${INTAKE_TIMER%.timer}.service" "$CHECKS_TIMER" "${CHECKS_TIMER%.timer}.service"
python3 - "$base/config.json" <<'PY'
import json, os, sys
items = {}
for role in ("intake", "checks"):
    key = role.upper()
    items[role] = dict(timer=os.environ[key+"_TIMER"], file=os.environ[key+"_FILE"],
                       max_age_seconds=300, enabled=True, paused=False)
with open(sys.argv[1], "x") as out:
    json.dump(items, out, indent=2)
PY
python3 -I -B "$HOME/.local/lib/persona-workbench/guard.py" --config "$base/config.json" --state-dir "$base"
```

Preview writes nothing. Review any `would_start` values and resolve mismatched units or paths before activation. Keep config and state private. The intake file must have `checked_at` and an `errors` list. The checks file must have an `events` list and `issues` object. A business alert in that file is a valid result. Its age uses the file modification time and, if present, the earlier of that time and `last_success_at` or `checked_at`. Times can be Unix seconds or ISO 8601 with an offset. Empty, broken, or incomplete files do not count as fresh. Keep the report files regular and write them atomically.

## Enable the guard after reviewing the preview

The following commands install only the guard's own user units. Use a separate state directory per pair of timers. First check that these guard unit names are unused.

```sh
mkdir -p "$HOME/.config/systemd/user"
cat > "$HOME/.config/systemd/user/persona-workbench-guard.service" <<'UNIT'
[Unit]
Description=Check workbench timer health

[Service]
Type=oneshot
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
TimeoutStartSec=120
ExecStart=/usr/bin/python3 -I -B %h/.local/lib/persona-workbench/guard.py --config %h/.local/state/persona-workbench/guard/config.json --state-dir %h/.local/state/persona-workbench/guard --apply
UNIT
cat > "$HOME/.config/systemd/user/persona-workbench-guard.timer" <<'UNIT'
[Unit]
Description=Inspect workbench timers every minute

[Timer]
OnStartupSec=2min
OnUnitInactiveSec=1min
AccuracySec=5s

[Install]
WantedBy=timers.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now persona-workbench-guard.timer
systemctl --user status persona-workbench-guard.timer
```

Read `guard-latest.json` for the last pass and `guard-state.json` for open incidents and the 64 latest transitions and attempts. They contain no task content. The first attempt is immediate, the next requires 60 seconds, and the third requires another 300 seconds. Three requests exhaust the budget until the unit reports healthy. A timeout reserves the attempt as well. A changed error does not reset the budget. Disabled or paused units retain any open incident and budget. The guard uses an exclusive local lock.

## Maintenance and rollback

Set a pause marker **before** stopping a timer or a service for maintenance. It suppresses only the guard's recovery. The timer's own schedule stays in force until the operator stops it.

```sh
base="$HOME/.local/state/persona-workbench/guard"
touch "$base/intake.pause" "$base/checks.pause"
```

A configuration row with `enabled: false`, `paused: true` or a past `until` also suppresses recovery. A cleanly stopped or elapsed timer stays stopped. The operator must start such a timer explicitly after maintenance. Remove the corresponding pause marker only when ready to allow recovery. Disable the guard without changing the two watched timers with `systemctl --user disable --now persona-workbench-guard.timer`. Any already accepted oneshot request can still finish.
