"""Local synthetic state only. No command can reach the user's systemd instance."""
from copy import deepcopy
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

if __package__:
    from . import guard
else:
    import guard


class GuardTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.root = self.folder / "guard"
        self.root.mkdir(mode=0o700)
        self.config = self.folder / "config.json"
        self.current = int(time.time())
        self.actions = []
        self.units = {}
        self.cfg = {}
        for kind in guard.KINDS:
            name = "persona-example-" + kind
            timer = name + ".timer"
            service = name + ".service"
            self.units[timer] = dict(Id=timer, LoadState="loaded", NeedDaemonReload="no", Unit=service,
                                     ActiveState="active", SubState="waiting", UnitFileState="enabled", Result="success")
            self.units[service] = dict(Id=service, LoadState="loaded", NeedDaemonReload="no", Type="oneshot",
                                       ActiveState="inactive", SubState="dead", Result="success")
            self.cfg[kind] = dict(timer=timer, max_age_seconds=180, enabled=True, file=str(self.folder / (kind + ".json")))
        self.write_config()
        self.fresh()
        intercept = patch.object(guard.subprocess, "run", side_effect=self.systemctl)
        self.commands = intercept.start()
        self.addCleanup(intercept.stop)
        self.timer = self.units[self.cfg["intake"]["timer"]]
        self.service = self.units[self.timer["Unit"]]
        self.intake = Path(self.cfg["intake"]["file"])
        self.checks = Path(self.cfg["checks"]["file"])

    def write_config(self):
        self.config.write_text(json.dumps(self.cfg))
        self.config.chmod(0o600)

    def fresh(self):
        for kind in guard.KINDS:
            path = Path(self.cfg[kind]["file"])
            body = dict(checked_at=self.current, errors=[]) if kind == "intake" else dict(events=[], issues={})
            path.write_text(json.dumps(body))
            os.utime(path, (self.current, self.current))

    def systemctl(self, cmd, **kwargs):
        self.assertEqual(cmd[:3], ["/usr/bin/systemctl", "--user", "--no-pager"])
        unit = cmd[-1]
        self.assertIn(unit, self.units)
        if cmd[3] == "show":
            values = self.units[unit]
            out = "\n".join(k + "=" + v for k, v in values.items())
            return subprocess.CompletedProcess(cmd, 0, stdout=out)
        self.assertEqual(cmd[3:-1], ["--no-block", "--job-mode=fail", "start"])
        self.actions.append(unit)
        return subprocess.CompletedProcess(cmd, 0, stdout="")

    def scan(self, apply=True):
        return guard.run(self.config, self.root, apply, lambda: self.current)

    def test_preview_never_starts_or_writes(self):
        self.intake.unlink()
        result = self.scan(False)
        self.assertEqual(result["units"]["intake"]["would_start"], "service")
        self.assertFalse(self.actions)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_healthy_and_real_task_alert_are_not_service_failures(self):
        self.checks.write_text(json.dumps(dict(issues={"task/example": "failure"}, events=[])))
        self.assertEqual(self.scan()["units"]["checks"]["status"], "healthy")
        self.assertFalse(self.actions)
        self.assertNotIn("task/example", (self.root / "guard-latest.json").read_text())

    def test_failed_timer_is_started_alone(self):
        self.timer.update(ActiveState="failed", SubState="failed", Result="resources")
        self.assertEqual(self.scan()["units"]["intake"]["action"], "requested")
        self.assertEqual(self.actions, [self.timer["Id"]])

    def test_enabled_timer_after_service_failure(self):
        self.service.update(ActiveState="failed", Result="exit-code")
        self.scan()
        self.assertEqual(self.actions, [self.timer["Unit"]])

    def test_stale_timestamp_wins_over_recent_file(self):
        self.intake.write_text(json.dumps(dict(checked_at=self.current - 181, errors=[])))
        self.scan()
        self.assertEqual(self.actions, [self.timer["Unit"]])

    def test_second_service_has_its_own_heartbeat(self):
        os.utime(self.checks, (0, 0))
        self.scan()
        self.assertEqual(self.actions, ["persona-example-checks.service"])

    def test_stopped_disabled_expired_and_inflight_cannot_be_started(self):
        self.intake.unlink()
        for fields in (dict(ActiveState="inactive", SubState="dead"), dict(SubState="elapsed"),
                       dict(UnitFileState="masked"), dict(UnitFileState="disabled"),
                       dict(NeedDaemonReload="yes"), dict(Job="47"), dict(Unit="unrelated.service")):
            with self.subTest(fields=fields), patch.dict(self.timer, fields):
                self.scan()
                self.assertFalse(self.actions)
        for fields in (dict(ActiveState="active"), dict(ActiveState="activating"),
                       dict(Type="simple"), dict(LoadState="masked"), dict(Job="12")):
            with self.subTest(fields=fields), patch.dict(self.service, fields):
                self.scan()
                self.assertFalse(self.actions)
        for change in (dict(enabled=False), dict(paused=True), dict(until=self.current)):
            with self.subTest(change=change), patch.dict(self.cfg["intake"], change):
                self.write_config()
                self.scan()
                self.assertFalse(self.actions)

    def test_maintenance_wins_during_recheck(self):
        self.intake.unlink()
        original = guard.inspect
        def late_pause(kind, *args):
            result = original(kind, *args)
            if kind == "intake":
                (self.root / "intake.pause").touch()
            return result
        with patch.object(guard, "inspect", side_effect=late_pause):
            self.assertEqual(self.scan()["units"]["intake"]["action"], "withdrawn")
        self.assertFalse(self.actions)

    def test_expiry_during_last_probe_blocks_dispatch(self):
        self.intake.unlink()
        self.cfg["intake"]["until"] = self.current + 1
        self.write_config()
        original = guard.inspect
        calls = []
        def expire(kind, *args):
            result = original(kind, *args)
            if kind == "intake":
                calls.append(kind)
                if len(calls) == 2:
                    self.current += 1
            return result
        with patch.object(guard, "inspect", side_effect=expire):
            self.assertEqual(self.scan()["units"]["intake"]["action"], "withdrawn")
        self.assertFalse(self.actions)

    def test_maintenance_and_resume(self):
        self.intake.unlink()
        pause = self.root / "intake.pause"
        pause.touch()
        self.scan()
        self.assertFalse(self.actions)
        pause.unlink()
        self.scan()
        self.assertEqual(self.actions, [self.timer["Unit"]])

    def test_persistent_backoff_coalesces_changes_and_limits_tries(self):
        self.intake.unlink()
        self.assertEqual([item["event"] for item in self.scan()["events"]], ["alert", "attempt"])
        self.intake.write_text("invalid")
        self.assertEqual(self.scan()["events"], [])
        self.current += 59
        self.scan()
        self.assertEqual(len(self.actions), 1)
        self.current += 1
        self.scan()
        self.current += 300
        self.fresh()
        self.intake.write_text('{"errors":["private error"]}')
        report = self.scan()
        self.assertEqual([event["event"] for event in report["events"]], ["attempt", "limit_reached"])
        self.current += 3000
        self.fresh()
        self.intake.unlink()
        self.assertEqual(self.scan()["events"], [])
        self.assertEqual(self.actions, [self.timer["Unit"]] * 3)
        self.fresh()
        self.assertEqual([event["event"] for event in self.scan()["events"]], ["recovered"])
        self.intake.unlink()
        self.scan()
        self.assertEqual(len(self.actions), 4)
        self.assertNotIn("private error", (self.root / "guard-state.json").read_text())

    def test_lost_ack_reserves_the_attempt_and_fails_closed(self):
        self.intake.unlink()
        def lost(cmd, **kwargs):
            result = self.systemctl(cmd, **kwargs)
            if cmd[3] == "--no-block":
                raise subprocess.TimeoutExpired(cmd, 8)
            return result
        self.commands.side_effect = lost
        self.assertEqual(self.scan()["units"]["intake"]["action"], "unconfirmed")
        self.scan()
        self.assertEqual(len(self.actions), 1)

    def test_bad_config_or_state_cannot_start_other_units(self):
        original = deepcopy(self.cfg)
        for timer in ("outside.timer", "unauthorized.service", "--intake.timer", "../intake.timer", "x intake.timer"):
            self.cfg["intake"]["timer"] = timer
            self.write_config()
            with self.assertRaises(ValueError):
                self.scan()
        self.cfg = original
        self.write_config()
        self.intake.unlink()
        (self.root / "guard-state.json").write_text("invalid")
        with self.assertRaises(ValueError):
            self.scan()
        self.assertFalse(self.actions)

    def test_bounded_output(self):
        with patch.object(guard, "KEEP", 4):
            for _ in range(3):
                self.intake.unlink()
                self.scan()
                self.fresh()
                self.scan()
        path = self.root / "guard-state.json"
        self.assertEqual(len(json.loads(path.read_text())["history"]), 4)
        self.assertEqual(path.stat().st_mode & 0o077, 0)


if __name__ == "__main__":
    unittest.main()
