# Offline workbench catalog

Use this tool to check a task catalog and find existing conversations before starting a task.
It reads one local UTF-8 JSON file and writes JSON to standard output. It never contacts a service,
modifies the file, wakes a session or dispatches work. Keep personal catalogs and output outside
the repository. The output includes session titles and identifiers.

## Run

Use Python 3.9 or later with the standard library. From the repository root, run

```sh
python3 scripts/workbench/catalog.py validate /path/to/catalog.json
python3 scripts/workbench/catalog.py filter /path/to/catalog.json --space sample --query 'Check notebooks'
python3 scripts/workbench/catalog.py route /path/to/catalog.json --space sample --query 'Continue T-12'
python3 scripts/workbench/catalog.py route /path/to/catalog.json --space sample --query 'Check notebooks' --max-age-days 14 --as-of 2026-02-01T00:00:00Z
python3 -B -m unittest discover -s scripts/workbench -p 'test_*.py'
```

All commands validate the entire catalog first. Success returns exit code 0.
Invalid input or arguments return exit code 2 and a diagnostic on standard error.

## Example catalog

```json
{
  "version": 1,
  "sessions": [
    {
      "key": "desk/a",
      "machine": "desk",
      "title": "Inventory",
      "topics": ["notebook"],
      "space": "sample",
      "status": "idle",
      "last_user_at": "2026-01-30T11:00:00Z",
      "usable": true
    }
  ],
  "tasks": [
    {
      "id": "T-12",
      "title": "Check notebooks",
      "space": "sample",
      "topics": ["notebook"],
      "state": "open",
      "sessions": ["desk/a"],
      "primary": "desk/a",
      "links": []
    }
  ]
}
```

Each session key must be unique and start with its machine followed by a slash.
Task IDs are unique. All fields above are required. Use an empty array for an empty list,
`null` for an unknown last contact, and `null` for a task without a primary session.
Timestamps require a UTC offset or `Z`. Valid statuses are `idle`, `busy`, `offline`,
`unknown`, `archived`, `interrupted` and `done`. Task state is a descriptive string.
A primary must belong to that task's sessions. Session references and task links must
resolve in the same space. Duplicate references and self-links fail validation.
Reciprocal task links are allowed.

## Filter a snapshot

`filter` matches an original task ID or session key, or all space-separated terms in a title
and its topics. English terms ignore case and Chinese terms allow substring matches. A matched
session includes its tasks. Each selected task retains its original session references and
primary. Links to omitted tasks are dropped. The result is another valid catalog, sorted by
original IDs, with empty lists if nothing matches.

## Interpret the result

Routing searches only the exact space requested. It compares Unicode-normalized, case-folded text.
An explicit session key ranks highest, followed by task IDs, complete titles, topic phrases
and weaker title matches. Direct task membership adds weight, especially for its primary session.
Links work in either direction for one hop. Repeated paths never add extra weight.
The candidate score is a ranking aid. The `reasons` array explains the strongest match and
any limits. The optional `--as-of` argument makes age checks reproducible.

- `reuse` suggests the top candidate only when its match is strong, its status is idle,
  it is usable, and its last user contact falls within the requested age window.
- `reference` suggests inspecting the history. Old, missing or future contact times reduce
  the score. Such sessions remain available as references, as do busy and closed sessions.
  A tie for first makes the overall recommendation `reference` even if both sessions qualify.
- `new` means the query found no candidates in this space.

The snapshot may be out of date. Confirm current access and status before acting on a suggestion.
