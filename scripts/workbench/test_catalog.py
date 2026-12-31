"""All examples use invented tasks and local files."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import catalog

NOW = "2026-02-01T00:00:00Z"


def session(key, **changes):
    return {"key": key, "machine": key.split("/")[0], "space": "sample", "title": "General",
            "topics": [], "status": "idle", "usable": True, "last_user_at": NOW, **changes}


def sample():
    return {
        "version": 1,
        "sessions": [session("desk/a"), session("desk/b"), session("desk/c"),
                     session("side/a", space="other", title="Check notebooks", topics=["notebook"])],
        "tasks": [
            {"id": "T-12", "title": "Check notebooks", "state": "open", "topics": ["notebook"],
             "space": "sample", "sessions": ["desk/b", "desk/a"], "primary": "desk/a", "links": ["T-19"]},
            {"id": "T-19", "title": "Inspect covers", "state": "open", "topics": ["covers"],
             "space": "sample", "sessions": ["desk/c"], "primary": "desk/c", "links": ["T-12"]},
        ],
    }


def route(data, query="notebook", space="sample", **options):
    return catalog.route(data, space, query, as_of=NOW, **options)


class CatalogTests(unittest.TestCase):
    def test_alias_is_a_lookup_hint_never_an_identity(self):
        data = sample()
        for row in data["sessions"][:2]:
            row["alias"] = "desk-7"
        data["sessions"][0]["last_user_at"] = None
        found = route(data, "desk-7")
        self.assertEqual(found["recommendation"], "reference")
        self.assertEqual({r["key"] for r in found["candidates"]}, {"desk/a", "desk/b"})
        self.assertTrue(all(r["recommendation"] == "reference" for r in found["candidates"]))
        self.assertEqual(route(data, "desk/b")["candidates"][0]["key"], "desk/b")

    def test_validation(self):
        self.assertEqual(catalog.validate(sample()), {"valid": True, "tasks": 2, "sessions": 4})
        for name in ("tasks", "sessions"):
            data = sample()
            data[name].append(data[name][0])
            with self.assertRaisesRegex(ValueError, "duplicated"):
                catalog.validate(data)

    def test_bad_values(self):
        for collection, changes in (
            ("tasks", {"links": ["missing"]}), ("tasks", {"sessions": ["desk/a", "absent"]}),
            ("tasks", {"links": ["T-12"]}), ("tasks", {"primary": "desk/c"}),
            ("tasks", {"sessions": ["desk/a", "desk/a"]}), ("tasks", {"sessions": ["desk/a", "side/a"]}),
            ("sessions", {"machine": "absent"}), ("sessions", {"status": "pending"}),
            ("sessions", {"last_user_at": "2026-01-01"}), ("sessions", {"usable": 1}),
            ("sessions", {"topics": "plain text"}),
        ):
            with self.subTest(collection=collection, changes=changes), self.assertRaises(ValueError):
                data = sample()
                data[collection][0].update(changes)
                catalog.validate(data)

    def test_priority_and_one_hop(self):
        result = route(sample(), "Please continue T-12")
        self.assertEqual(result["recommendation"], "reuse")
        rows = result["candidates"]
        self.assertEqual([row["key"] for row in rows], ["desk/a", "desk/b", "desk/c"])
        self.assertEqual(rows[0]["task_ids"], ["T-12"])
        self.assertIn("primary", rows[0]["reasons"])
        self.assertEqual(rows[-1]["recommendation"], "reference")
        self.assertEqual(route(sample(), "T-12 desk/b")["candidates"][0]["key"], "desk/b")
        self.assertEqual(route(sample(), "T-123")["recommendation"], "new")

    def test_isolation_no_fallback(self):
        self.assertEqual(route(sample(), space="unknown"), {"recommendation": "new", "candidates": []})
        self.assertEqual(route(sample(), "side/a")["candidates"], [])
        self.assertEqual(route(sample(), "unrelated phrase")["recommendation"], "new")
        self.assertNotIn("side/a", json.dumps(route(sample(), "CHECK NOTEBOOKS")))

    def test_reference_only(self):
        for status in sorted(catalog.STATUSES - {"idle"}):
            data = sample()
            data["sessions"][0]["status"] = status
            self.assertEqual(route(data, "desk/a")["recommendation"], "reference", status)
        data = sample()
        data["sessions"][0]["usable"] = False
        self.assertEqual(route(data)["recommendation"], "reference")

    def test_old_or_unreliable_timestamps(self):
        data = sample()
        target = data["sessions"][0]
        target["last_user_at"] = "2026-01-18T08:00:00+08:00"
        self.assertEqual(route(data, "desk/a")["recommendation"], "reuse")
        target["last_user_at"] = "2026-01-17T23:59:59Z"
        stale = route(data, "desk/a")["candidates"][0]
        self.assertEqual(stale["recommendation"], "reference")
        self.assertIn("stale", stale["reasons"])
        self.assertEqual(route(data)["candidates"][0]["key"], "desk/b")
        self.assertEqual(route(data, "desk/a", max_age_days=15)["recommendation"], "reuse")
        for unknown in (None, "2026-02-02T00:00:00Z"):
            target["last_user_at"] = unknown
            self.assertEqual(route(data, "desk/a")["recommendation"], "reference")

    def test_unicode_and_ambiguous_targets(self):
        data = sample()
        data["tasks"][0]["topics"] = ["\u6982\u8981"]
        self.assertEqual(route(data, "\u68c0\u67e5\u6982\u8981")["recommendation"], "reuse")
        self.assertEqual(route(data, "Check")["recommendation"], "reference")
        data["tasks"][0]["primary"] = None
        self.assertEqual(route(data, "T-12")["recommendation"], "reference")

    def test_filter_mixed_terms_and_stable_links(self):
        data = sample()
        data["tasks"][0]["title"] = "Notebook\u5c01\u9762\u7d20\u6750\u6838\u5bf9"
        query = "noteBook \u7d20\u6750"
        subset = catalog.filter_snapshot(data, "sample", query)
        self.assertTrue(catalog.validate(subset)["valid"])
        self.assertEqual([row["key"] for row in subset["sessions"]], ["desk/a", "desk/b"])
        self.assertEqual([row["id"] for row in subset["tasks"]], ["T-12"])
        self.assertEqual(subset["tasks"][0]["links"], [])
        self.assertEqual(data["tasks"][0]["links"], ["T-19"])
        self.assertEqual(route(data, query)["candidates"][0]["key"], "desk/a")
        data["sessions"].reverse()
        data["tasks"].reverse()
        self.assertEqual(catalog.filter_snapshot(data, "sample", query), subset)
        self.assertEqual(catalog.filter_snapshot(data, "sample", "\u7d20\u6750"), subset)
        self.assertEqual(catalog.filter_snapshot(data, "sample", "desk/a"), subset)
        self.assertEqual(catalog.filter_snapshot(data, "sample", "T-12"), subset)
        self.assertEqual(catalog.filter_snapshot(data, "sample", "unrelated"),
                         {"version": 1, "sessions": [], "tasks": []})

    def test_cli_read_only(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "sample.json"
            initial = json.dumps(sample()).encode()
            path.write_bytes(initial)
            def run(command, *args):
                return subprocess.run([sys.executable, "-B", str(Path(__file__).with_name("catalog.py")),
                                       command, str(path), *args], capture_output=True, text=True, check=False)
            self.assertTrue(json.loads(run("validate").stdout)["valid"])
            subset = json.loads(run("filter", "--space", "sample", "--query", "T-19").stdout)
            self.assertEqual([s["key"] for s in subset["sessions"]], ["desk/c"])
            result = run("route", "--space", "sample", "--query", "Check notebooks", "--as-of", NOW)
            self.assertEqual(json.loads(result.stdout)["recommendation"], "reuse")
            self.assertEqual(path.read_bytes(), initial)
            self.assertEqual(list(path.parent.iterdir()), [path])
            path.write_text('{"version":1,"version":1,"sessions":[],"tasks":[]}', encoding="utf-8")
            self.assertEqual(run("validate").returncode, 2)


if __name__ == "__main__":
    unittest.main()
