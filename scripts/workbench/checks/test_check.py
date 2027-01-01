import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest


def at(offset):
    return (dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=offset)).isoformat()


class ChecksTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.state = self.root / "state"
        self.script = self.root / "probe.py"
        self.marker = self.root / "marker"

    def write(self, filename, data):
        path = self.root / filename
        path.write_text(json.dumps(data))
        path.chmod(0o600)

    def inspect(self, *names):
        cmd = [sys.executable, "-B", str(Path(__file__).with_name("check.py")), "--state", str(self.state)]
        for name in names:
            cmd.extend(["--" + name, str(self.root / name)])
        return json.loads(subprocess.check_output(cmd, timeout=8))

    def test_native_failure_is_counted_once_across_reads(self):
        task = dict(id="weekly", enabled=True, last_phase="failed", last_run=at(-500))
        self.write("tasks", {"tasks": [task]})
        for _ in range(2):
            self.assertFalse(self.inspect("tasks")["events"])
        task.update(last_run=at(-200))
        self.write("tasks", {"tasks": [task]})
        self.assertEqual(self.inspect("tasks")["issues"], {"tasks/weekly": "consecutive_failures"})
        self.assertFalse(self.inspect("tasks")["events"])
        task.update(last_run=at(-10), last_phase="succeeded")
        self.write("tasks", {"tasks": [task]})
        self.assertEqual(self.inspect("tasks")["events"][0]["event"], "recovered")
        self.assertFalse(self.inspect("tasks")["events"])

    def test_history_corrects_double_count_without_dropping_real_attempts(self):
        task = dict(id="report", enabled=True, last_phase="failed", last_run="2026-06-01T01:00:00.000001Z")
        self.write("tasks", {"tasks": [task]})
        records = [dict(id="a", ref_id="report", at="2026-06-01T01:00:00.000990Z", phase="failed")]
        self.write("runs", {"runs": records})
        self.assertEqual(self.inspect("tasks", "runs")["issues"], {})
        records.append(dict(id="b", ref_id="report", at=records[0]["at"], phase="failed"))
        self.write("runs", {"runs": records})
        self.assertEqual(self.inspect("tasks", "runs")["issues"]["tasks/report"], "consecutive_failures")
        state = json.loads(self.state.read_text())
        state["tasks/report"]["failures"] = 21
        self.write("state", state)
        self.assertFalse(self.inspect("tasks", "runs")["events"])
        self.assertEqual(json.loads(self.state.read_text())["tasks/report"]["failures"], 2)

    def test_older_success_does_not_clear_newer_incident(self):
        self.write("tasks", {"tasks": [dict(id="report", enabled=True)]})
        failed = dict(id="bad", ref_id="report", at=at(-120), phase="failed")
        older = dict(id="old", ref_id="report", at=at(-240), phase="failed")
        self.write("runs", {"runs": [failed, older]})
        self.assertTrue(self.inspect("tasks", "runs")["events"])
        self.write("runs", {"runs": [failed, dict(older, phase="succeeded")]})
        self.assertFalse(self.inspect("tasks", "runs")["events"])
        self.assertIn("tasks/report", self.inspect("tasks", "runs")["issues"])

    def test_rule_change_cancels_previous_expectation(self):
        self.write("state", {"tasks/report": {"due": time.time() - 500}})
        self.write("tasks", {"tasks": [dict(id="report", enabled=True, armed_at=at(-60), next_run=at(500))]})
        self.assertFalse(self.inspect("tasks")["issues"])

    def test_native_history_with_uncertain_delivery(self):
        self.write("tasks", {"tasks": [{"id": "check", "enabled": True}]})
        rows = [dict(id=str(i), ref_id="check", at=at(-i * 100), status="failed") for i in (1, 2)]
        self.write("runs", {"runs": rows})
        self.assertEqual(self.inspect("tasks", "runs")["issues"]["tasks/check"], "consecutive_failures")
        latest = dict(id="recent", ref_id="check", at=at(-5), status="ok", phase="succeeded", delivery_unknown=True)
        self.write("runs", {"run_states": [latest] + rows, "runs": rows})
        self.assertFalse(self.inspect("tasks", "runs")["events"])
        latest.pop("delivery_unknown")
        self.write("runs", {"run_states": [latest] + rows})
        self.assertEqual(self.inspect("tasks", "runs")["events"][0]["event"], "recovered")

    def test_only_expected_occurrences_and_no_execution_from_snapshot(self):
        self.script.write_text("open('marker', 'w').close()")
        due = at(-180)
        rows = [dict(id="overdue", enabled=True, next_run=due, script=str(self.script)),
                dict(id="off", enabled=False, next_run=due),
                dict(id="expired", enabled=True, until=at(-80), next_run=due),
                dict(id="running", enabled=True, last_phase="running", last_phase_at=at(-230), next_run=due),
                dict(id="skipped", enabled=True, next_run=due, skip_next_at=due)]
        self.write("tasks", {"tasks": rows, "checks": [dict(id="fake", enabled=True, script=str(self.script))]})
        self.write("watches", {"watches": [dict(id="active", status="active", last_triggered_at=at(-99999)),
                                          dict(id="paused", status="paused"), dict(id="done", status="completed")]})
        self.assertEqual(self.inspect("tasks", "watches")["issues"], {"tasks/overdue": "possible_miss"})
        rows[0]["next_run"] = at(900)
        self.write("tasks", {"tasks": rows})
        self.assertEqual(self.inspect("tasks", "watches")["issues"], {"tasks/overdue": "possible_miss"})
        rows[0]["enabled"] = False
        self.write("tasks", {"tasks": rows})
        self.assertFalse(self.inspect("tasks", "watches")["events"])
        self.assertFalse(self.marker.exists())

    def test_expired_snapshots_and_invalid_sources(self):
        self.write("tasks", {"tasks": []})
        os.utime(self.root / "tasks", (time.time() - 900,) * 2)
        self.assertEqual(self.inspect("tasks")["issues"]["source/tasks"], "stale_snapshot")
        self.assertFalse(self.inspect("tasks")["events"])
        self.write("tasks", {})
        self.assertEqual(self.inspect("tasks")["issues"]["source/tasks"], "unavailable")
        self.write("tasks", {"tasks": []})
        self.assertEqual(self.inspect("tasks")["events"][0]["event"], "recovered")

    def test_managed_retry_due_and_single_instance(self):
        self.script.write_text("from pathlib import Path\np=Path('marker')\nok=p.exists()\np.open('a').write('x')\nraise SystemExit(0 if ok else 1)")
        self.write("allowlist", {"checks": [dict(id="probe", enabled=True, script=str(self.script), retries=1)]})
        with Path(str(self.state) + ".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertEqual(self.inspect("allowlist")["skipped"], "busy")
            self.assertFalse(self.marker.exists())
        self.assertFalse(self.inspect("allowlist")["issues"])
        self.assertFalse(self.inspect("allowlist")["issues"])
        self.assertEqual(self.marker.read_text(), "xx")

    def test_managed_disabled_expired_and_untrusted(self):
        self.script.write_text("open('marker', 'w').close()")
        job = dict(id="probe", enabled=True, script=str(self.script))
        for edits in ({"enabled": False}, {"until": at(-1)}):
            self.write("allowlist", {"checks": [dict(job, **edits)]})
            self.assertFalse(self.inspect("allowlist")["issues"])
        self.write("allowlist", {"checks": [job]})
        self.script.chmod(0o666)
        self.assertEqual(self.inspect("allowlist")["issues"]["allowlist/probe"], "invalid_check")
        self.assertFalse(self.marker.exists())

    def test_remove_during_attempt_prevents_retry(self):
        self.write("allowlist", {"checks": [dict(id="probe", enabled=True, script=str(self.script), retries=2)]})
        self.script.write_text("""from pathlib import Path
Path('marker').open('a').write('x')
Path('allowlist').write_text('{"checks":[]}')
raise SystemExit(1)
""")
        self.assertFalse(self.inspect("allowlist")["events"])
        self.assertEqual(self.marker.read_text(), "x")

    def test_timeout_and_bounded_retry(self):
        job = dict(id="probe", enabled=True, script=str(self.script), timeout_seconds=1)
        self.script.write_text("import time\ntime.sleep(10)")
        self.write("allowlist", {"checks": [job]})
        self.assertEqual(self.inspect("allowlist")["issues"]["allowlist/probe"], "timeout")
        self.write("allowlist", {"checks": [dict(job, retries=4)]})
        self.assertEqual(self.inspect("allowlist")["issues"]["allowlist/probe"], "invalid_check")


if __name__ == "__main__":
    unittest.main()
