"""Synthetic intake tests. No network connection, credentials, or running database needed."""

from contextlib import redirect_stdout
from copy import deepcopy
from io import StringIO
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

if __package__:
    from . import bridge
else:
    import bridge


SCOPE = "demo"
MID = "desktop"
SID = "session1"
NAME = MID + "/" + SID
WHEN = "2026-01-02T12:00:00Z"


def assignment(**extra):
    return dict(machine_id=MID, session_id=SID, **extra)


def task(tid, **extra):
    return dict(id=tid, manager=SCOPE, title="Plan the example", agents=[], **extra)


class FakeHub:
    """Apply each operation ID once, even when the caller misses the reply."""

    def __init__(self):
        self.cfg = dict(manager=SCOPE, machines=[MID], since=WHEN, notes="From owner",
                        hidden="Hidden", fallback="Conversation", label="Source")
        self.manager = SCOPE
        self.caps = dict(manager=SCOPE, bind_if_unlinked=True)
        self.session = assignment(manager=SCOPE, agent="codex", status="idle", title="Inventory")
        self.events = [{"id": "e1", "at": WHEN, "excerpt": "Review the inventory"}]
        self.tasks = {}
        self.links = {}
        self.receipts = {}
        self.writes = []
        self.partial = False
        self.drop = ""
        self.before_write = None

    def recent(self):
        return {(MID, SID): {"machine": MID, "session": SID, "count": len(self.events),
                             "version": 1, "events": deepcopy(self.events)}}

    def bind(self, tid, **extra):
        self.tasks[tid] = task(tid, **extra)
        self.tasks[tid]["agents"] = [assignment()]

    def api(self, path, method="GET", body=None, key=None):
        if path == "tasks/agent-binding/capabilities" and method == "GET":
            return self.caps.copy()
        if path == "sessions" and method == "GET":
            return {"sessions": [self.session.copy()], "has_more": self.partial}
        if path == "todos" and method == "GET":
            return {"todos": deepcopy(list(self.tasks.values()))}
        parts = path.split("/")
        if method == "GET" and len(parts) == 2 and parts[0] == "tasks":
            return {"task": deepcopy(self.tasks[parts[1]]), "links": deepcopy(self.links.get(parts[1], []))}
        if not key:
            raise AssertionError("write has no operation key")
        request = (method, path, deepcopy(body))
        self.writes.append((key, request))
        if self.before_write:
            self.before_write(path)
        if key in self.receipts:
            old, result = self.receipts[key]
            if old != request:
                raise AssertionError("same key with a different payload")
            return deepcopy(result)
        if (method, path) == ("POST", "tasks"):
            tid = "task-" + str(len(self.tasks) + 1)
            row = task(tid)
            row["title"] = body["title"]
            self.tasks[tid] = row
            result = {"task": deepcopy(row)}
        elif method == "PUT" and parts[2:] == ["agents", MID, SID, "claim"]:
            self.tasks[parts[1]]["agents"] = [assignment()]
            result = {"ok": True}
        elif parts[2:] == ["links"] and method in ("POST", "PUT"):
            links = self.links.setdefault(parts[1], [])
            if method == "POST":
                if "id" in body or links:
                    raise AssertionError("duplicate reference")
                links.append({"id": "ref-1", **deepcopy(body)})
            else:
                if not links or links[0]["id"] != body["id"]:
                    raise AssertionError("unknown reference")
                links[0] = deepcopy(body)
            result = {"link": deepcopy(links[0])}
        else:
            raise AssertionError(f"unexpected request {method} {path}")
        self.receipts[key] = (request, deepcopy(result))
        if self.drop == parts[-1]:
            self.drop = ""
            raise TimeoutError("Synthetic response lost")
        return result


class IntakeTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "checkpoint.json"
        self.hub = FakeHub()

    def sync(self, apply=True):
        # A new process would see only the last atomically saved checkpoint.
        state = json.loads(self.path.read_text()) if self.path.exists() else {}
        return bridge.sync(self.hub, state, self.path, apply)

    def test_preview_never_writes_or_prints_content(self):
        out = StringIO()
        with redirect_stdout(out):
            self.sync(False)
        self.assertFalse(self.hub.writes)
        self.assertFalse(self.path.exists())
        self.assertNotIn(self.hub.session["title"], out.getvalue())
        self.assertNotIn(self.hub.events[0]["excerpt"], out.getvalue())

    def test_new_task_claim_then_context_then_replay(self):
        result = self.sync()
        self.assertFalse(result["errors"])
        self.assertEqual([result[key] for key in ("created", "claimed", "tracked")], [1, 1, 1])
        self.assertEqual(len(self.hub.writes), 3)
        self.assertEqual(self.hub.links["task-1"][0]["role"], "context")
        self.assertEqual(self.sync()["unchanged"], 1)
        self.assertEqual(len(self.hub.writes), 3)
        self.assertEqual(self.path.stat().st_mode & 0o077, 0)
        self.assertNotIn(self.hub.events[0]["excerpt"], self.path.read_text())

    def test_adopt_existing_and_update_same_link(self):
        self.hub.bind("existing")
        self.assertEqual(self.sync()["adopted"], 1)
        self.hub.events.insert(0, dict(id="e2", at=WHEN, excerpt="Check a second time"))
        self.assertEqual(self.sync()["tracked"], 1)
        self.assertEqual([(v[0], v[1]) for _, v in self.hub.writes],
                         [("POST", "tasks/existing/links"), ("PUT", "tasks/existing/links")])
        self.assertEqual(self.hub.links["existing"][0]["meta"]["count"], 2)

    def test_lost_create_receipt_replays_the_same_key_and_title(self):
        self.hub.drop = "tasks"
        self.assertTrue(self.sync()["errors"])
        self.assertEqual(len(self.hub.tasks), 1)
        self.hub.session["title"] = "A new title"
        self.hub.events.insert(0, dict(id="e2", at=WHEN, excerpt="An update"))
        self.assertFalse(self.sync()["errors"])
        self.assertEqual(self.hub.writes[0], self.hub.writes[1])
        self.assertEqual(len(self.hub.tasks), 1)
        self.assertEqual(self.hub.links["task-1"][0]["meta"]["count"], 2)

    def test_lost_claim_and_link_receipts_are_reconciled(self):
        for stage in ("claim", "links"):
            with self.subTest(stage=stage):
                self.path.unlink(missing_ok=True)
                self.hub = FakeHub()
                self.hub.drop = stage
                self.assertTrue(self.sync()["errors"])
                self.assertFalse(self.sync()["errors"])
                self.assertEqual(len(self.hub.writes), 3)
                self.assertEqual(len(self.hub.tasks), 1)
                self.assertEqual(len(self.hub.links["task-1"]), 1)

    def test_offline_readonly_link_can_be_claimed_after_reconnect(self):
        self.hub.session.update(status="offline", read_only_reason="offline")
        self.assertEqual(self.sync()["reference"], 1)
        self.assertFalse(self.hub.tasks["task-1"]["agents"])
        self.assertEqual(self.sync()["unchanged"], 1)
        self.hub.session.pop("read_only_reason")
        self.hub.session["status"] = "idle"
        self.assertEqual(self.sync()["claimed"], 1)
        self.assertEqual(len(self.hub.tasks), 1)
        self.assertEqual(len(self.hub.links["task-1"]), 1)

    def test_offline_without_reason_never_claims(self):
        self.hub.session.update(status="offline")
        self.sync()
        self.assertFalse(any(req[1].endswith("/claim") for _, req in self.hub.writes))

    def test_state_offline_alone_stays_a_reference_until_online(self):
        self.hub.session["state"] = "offline"
        self.assertEqual(self.sync()["reference"], 1)
        self.assertFalse(self.hub.tasks["task-1"]["agents"])
        self.hub.session["state"] = "idle"
        self.assertEqual(self.sync()["claimed"], 1)
        self.assertEqual(len(self.hub.tasks), 1)
        self.assertEqual(len(self.hub.links["task-1"]), 1)
        self.assertEqual(self.sync()["unchanged"], 1)

    def test_manually_deleted_link_is_not_recreated_on_a_later_event(self):
        self.hub.session["status"] = "offline"
        self.assertEqual(self.sync()["reference"], 1)
        self.hub.links["task-1"].clear()
        self.hub.session["status"] = "idle"
        self.hub.events.insert(0, dict(id="e2", at=WHEN, excerpt="Another request"))
        self.hub.writes.clear()
        self.assertEqual(self.sync()["skipped"], 1)
        self.assertFalse(self.hub.writes)

    def test_new_binding_supersedes_prior_ownership(self):
        self.assertEqual(self.sync()["claimed"], 1)
        self.hub.tasks["task-1"]["agents"][0]["released_at"] = WHEN
        self.hub.bind("replacement")
        self.hub.writes.clear()
        self.assertEqual(self.sync()["tracked"], 1)
        self.assertEqual([req[1] for _, req in self.hub.writes], ["tasks/replacement/links"])
        self.assertEqual(json.loads(self.path.read_text())[NAME]["tid"], "replacement")

    def test_owner_unlink_beats_missing_receipt(self):
        self.hub.drop = "claim"
        self.assertTrue(self.sync()["errors"])
        self.hub.tasks["task-1"]["agents"][0]["released_at"] = WHEN
        self.hub.writes.clear()
        self.sync()
        self.assertFalse(self.hub.writes)

    def test_human_unlink_or_completion_beats_new_input(self):
        self.sync()
        self.hub.tasks["task-1"]["agents"][0]["dismissed_at"] = WHEN
        self.hub.events.insert(0, dict(id="e3", at=WHEN, excerpt="Other request"))
        self.hub.writes.clear()
        self.assertEqual(self.sync()["skipped"], 1)
        self.assertFalse(self.hub.writes)
        self.path.unlink()
        self.hub.bind("old", done_at=WHEN)
        self.assertEqual(self.sync()["skipped"], 1)
        self.assertFalse(self.hub.writes)

    def test_shared_session_tracks_sources_without_claiming_or_writing_to_either(self):
        self.hub.bind("one")
        self.hub.bind("two")
        self.assertEqual(self.sync()["reference"], 1)
        self.assertEqual(json.loads(self.path.read_text())[NAME]["sources"], ["one", "two"])
        self.assertEqual(self.sync()["unchanged"], 1)
        self.hub.tasks.clear()
        self.assertEqual(self.sync()["skipped"], 1)
        self.assertFalse(self.hub.writes)

    def test_read_errors_block_writes(self):
        self.hub.partial = True
        with self.assertRaises(RuntimeError):
            self.sync()
        self.hub.partial = False
        self.hub.caps["bind_if_unlinked"] = False
        with self.assertRaises(RuntimeError):
            self.sync()
        self.hub.caps.update(manager="elsewhere", bind_if_unlinked=True)
        with self.assertRaises(RuntimeError):
            self.sync()
        self.assertFalse(self.hub.writes)

    def test_wrong_scope_and_non_owner_sessions_skipped(self):
        for flags in ({"assistant": True}, {"deleted": True}, {"archived": True}, {"is_subagent": True},
                      {"parent_session_id": "parent"}, {"folded_under": "other"}, {"manager": "other"},
                      {"started_by_persona": True}, {"title": "[automated] batch"}, {"starting": True}):
            with self.subTest(flags=flags):
                self.hub.session = dict(assignment(), manager=SCOPE, agent="codex", title="Sample")
                self.hub.session.update(flags)
                self.assertEqual(self.sync()["skipped"], 1)
                self.assertFalse(self.hub.writes)

    def test_error_summary_does_not_echo_details(self):
        def refuse(_path):
            raise ValueError("Sensitive example error body")
        self.hub.before_write = refuse
        stats = self.sync()
        self.assertTrue(stats["errors"])
        self.assertNotIn("Sensitive", json.dumps(stats))

    def test_sensitive_source_excerpt_and_identifier_filter(self):
        def row(snippet, **changes):
            entry = dict(mid=MID, sid=SID, at=WHEN, snippet=snippet, id="synthetic", n=1)
            entry.update(changes)
            return json.dumps(entry)
        rows = [row("API key is private"), row("Not selected", mid="other"),
                row("Invalid", sid="../target"), row("Invalid", sid=".."),
                row("New user@example.com in /example/subdir opened https://example.com/file")]
        reader = object.__new__(bridge.Hub)
        reader.cfg, reader.env = self.hub.cfg, {}
        with patch.object(bridge.subprocess, "run") as command:
            command.return_value.stdout = "\n".join(rows) + "\n"
            grouped = reader.recent()
            self.assertEqual(list(grouped), [(MID, SID)])
            events = grouped[MID, SID]["events"]
            self.assertEqual(events[0]["excerpt"], self.hub.cfg["hidden"])
            for value in ("example.com", "/example", "https"):
                self.assertNotIn(value, events[1]["excerpt"])
            self.assertIn("owner_typed", command.call_args.kwargs["input"])
            self.assertIn("owner_app", command.call_args.kwargs["input"])

    def test_disallowed_message_write_rejected_before_io(self):
        hub = object.__new__(bridge.Hub)
        hub.manager, hub.token, hub.url = SCOPE, "example", "http://localhost/api/v1/"
        with self.assertRaises(ValueError):
            hub.api("sessions/desktop/session1/messages", "POST", {})


if __name__ == "__main__":
    unittest.main()
