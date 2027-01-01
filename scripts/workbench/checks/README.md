# Workbench checks

For a Persona operator who needs scheduled checks without model calls. One pass reads local JSON snapshots,
persists observations, prints one JSON object and exits. It does not contact a hub, call a model, change a schedule,
send notifications or run instructions found in the snapshots. Run under a dedicated unprivileged account with a
private state directory. Python 3.9+ on Linux or macOS is sufficient.

## Inputs and output

Keep one state file and one consistent set of inputs per hub and assistant. Use a separate trusted reader to save
each successful response atomically. Leave the previous file intact if a read fails. An input's modification time
must reflect its actual read time. Never refresh it by copying an old response.

```sh
python3 -I -B scripts/workbench/checks/check.py \
  --state /var/lib/persona-checks/state.json \
  --tasks /run/persona-checks/tasks.json \
  --watches /run/persona-checks/watches.json \
  --runs /run/persona-checks/runs.json
python3 -B -m unittest discover -s scripts/workbench/checks -v
```

* `--tasks` reads the `tasks` array from GET `/api/v1/assistant/tasks`. The checker remembers the previous
  `next_run` or `at`. No later run after `--grace-seconds` (60) can indicate a missed occurrence. A timing
  change or delayed snapshot can also cause this warning. Inspect the original schedule before taking action.
  Running, accepted, unconfirmed and intentionally skipped occurrences do not raise a new missed-run alert.
  Disabled and expired rows leave tracking silently. A later enabled row can enter again.
* Optional `--runs` reads `run_states` or `runs` from GET `/api/v1/assistant/runs`. Two distinct consecutive
  failures raise an alert by default (`--failure-threshold`). The same recorded failure counts once. Without
  history only transitions seen across polls are available. An explicit later success resolves the incident.
  A legacy `ok` receipt alone does not prove completion or fresh business data.
* `--watches` reads the `watches` array from GET `/api/v1/assistant/watches`. Event-based watches have no
  scheduled occurrence. No matches is normal. Paused and completed watches leave tracking silently.
* Missing, malformed or old snapshots raise a source issue. The age limit is `--max-age-seconds` (300).
  Expired snapshots retain previous observations and never clear a task incident.
* Forward only `events` to the notification service. The first observation of an issue emits `alert`, repeat
  observations emit nothing, and recovery emits `recovered`. `issues` lists open incidents on every pass.
  A concurrent invocation sharing the same state exits with `skipped` set to `busy`. Exit zero means a pass
  or a busy skip. Treat a nonzero exit as a failure of the checker. The output and state contain identifiers.
  Protect them and use a separate supervisor to verify the timer itself.

## Optional local checks

Add `--allowlist /etc/persona-checks/checks.json` to enable explicitly registered local checks. This file must be
operator-controlled, separate from the snapshots and maintained outside any data source. Use distinct IDs and
one entry per script. Store absolute Python script paths under trusted directories. The script and manifest
must be owned by the invoking user or root with no group or world write permission. Use the same state path
for every invocation. The lock covers the full pass, including retries.

```json
{"checks":[{"id":"report-age","enabled":true,"script":"/opt/persona-checks/report_age.py",
"interval_seconds":300,"timeout_seconds":10,"retries":1,"until":"2030-01-01T00:00:00Z"}]}
```

The first invocation runs each enabled script immediately. Omit `until` for an ongoing check. Removal, explicit
disable or expiration stops future starts. The launcher invokes the current Python in isolated mode in the
script's directory with a minimal environment, no shell and no snapshot arguments. Use self-contained,
idempotent, foreground scripts only. A trusted script runs with the service account's rights. It must not call
models, start daemons or dispatch work. Exit zero indicates success. Timeout kills the script process group.
A failure allows up to two explicit retries in that interval (default zero), with the allowlist checked again
before every attempt. This is the only automatic recovery. The checker never relaunches a Persona task.

## Example systemd user timer

For an operator using a user service, place the checked-in script at `%h/.local/lib/persona-checks/check.py`
and arrange for fresh snapshots under `%t/persona-checks`. The following units work without a script allowlist.
Use a separate service to capture the output or read the journal.

`persona-checks.service`

```ini
[Unit]
Description=Inspect local Persona snapshots

[Service]
Type=oneshot
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ExecStart=/usr/bin/python3 -I -B %h/.local/lib/persona-checks/check.py --state %h/.local/state/persona-checks/state.json --tasks %t/persona-checks/tasks.json --watches %t/persona-checks/watches.json --runs %t/persona-checks/runs.json
```

`persona-checks.timer`

```ini
[Unit]
Description=Check Persona schedules every minute

[Timer]
OnBootSec=1min
OnUnitActiveSec=1min
AccuracySec=5s

[Install]
WantedBy=timers.target
```
