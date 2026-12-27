"""Tests for factory/bin/job's handling of the gate's flags."""

import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from helpers import load_script

job_mod = load_script("job")

SHA = "a" * 40


def checks(verdict="PASS", flags="none", body=""):
    return f"GATE: {verdict}\nCOMMIT: {SHA}\nFLAGS: {flags}\n\n## Summary\n- x\n\n## Flags\n{body or 'None.'}\n\n## checks.sh\nok\n"


DEPS_BODY = ("### dependencies\npackage.json dependency entries changed:\n\n"
             "- devDependencies eslint: added ^9.0.0\n- devDependencies vitest: ^5.1.2 → ^5.2.0")


class JobFlagsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.jobs = Path(self.tmp.name)
        self.dir = self.jobs / "001-x"
        (self.dir / "round-1").mkdir(parents=True)
        self.calls = []
        fake_git = lambda job, *args, check=True: SimpleNamespace(stdout=SHA + "\n", returncode=0)
        record = lambda *args, **kw: self.calls.append(args)
        for name, value in (("JOBS", self.jobs), ("git", fake_git), ("gh", record), ("comment", record),
                            ("label", record), ("cost_usd", lambda job: 0.0),
                            ("gh_json", lambda *a: {"isDraft": False, "state": "OPEN"})):
            patcher = mock.patch.object(job_mod, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(self.tmp.cleanup)

    def job(self, stage, reviewers):
        return {"id": "001-x", "issue": 9, "stage": stage, "round": 1, "round_limit": 3,
                "worktree": self.tmp.name, "branch": "factory/001-x", "pr": 5,
                "agents": {"reviewers": dict(reviewers)}, "reviews": {}, "gate": None,
                "intake": None, "ended": None}

    def write(self, name, text):
        (self.dir / name).write_text(text)

    def test_checks_flags(self):
        path = self.dir / "round-1" / "checks.md"
        self.assertEqual(job_mod.checks_flags(path), [])
        path.write_text(checks(flags="none"))
        self.assertEqual(job_mod.checks_flags(path), [])
        path.write_text(checks(flags="security, dependencies"))
        self.assertEqual(job_mod.checks_flags(path), ["security", "dependencies"])
        path.write_text(f"GATE: PASS\nCOMMIT: {SHA}\n\n## Summary\n")
        self.assertEqual(job_mod.checks_flags(path), [])

    def test_flag_entries(self):
        path = self.dir / "round-1" / "checks.md"
        path.write_text(checks(flags="security, dependencies",
                               body="### security\nlines:\n\n- `+x` (400)\n\n" + DEPS_BODY))
        self.assertEqual(job_mod.flag_entries(path, "dependencies"),
                         ["devDependencies eslint: added ^9.0.0", "devDependencies vitest: ^5.1.2 → ^5.2.0"])
        self.assertEqual(job_mod.flag_entries(path, "security"), ["`+x` (400)"])

    def test_security_flag_adds_reviewer(self):
        self.write("round-1/checks.md", checks(flags="security"))
        job = self.job("gate", {"code": "sonnet", "ux": "sonnet", "ui": "haiku"})
        with mock.patch.object(job_mod, "note") as note:
            job_mod.advance(job, "review")
        self.assertEqual(job["agents"]["reviewers"],
                         {"code": "sonnet", "ux": "sonnet", "ui": "haiku", "security": "opus"})
        self.assertEqual(job["reviews"]["security"], "pending")
        self.assertIn("security flag", note.call_args[0][0])
        self.assertEqual(job["stage"], "review")

    def test_security_reviewer_already_present(self):
        self.write("round-1/checks.md", checks(flags="security"))
        reviewers = {"code": "sonnet", "security": "opus"}
        job = self.job("gate", reviewers)
        with mock.patch.object(job_mod, "note") as note:
            job_mod.advance(job, "review")
        self.assertEqual(job["agents"]["reviewers"], reviewers)
        note.assert_not_called()

    def test_no_security_flag_adds_nothing(self):
        self.write("round-1/checks.md", checks(flags="dependencies"))
        job = self.job("gate", {"code": "sonnet"})
        job_mod.advance(job, "review")
        self.assertEqual(job["agents"]["reviewers"], {"code": "sonnet"})

    def test_dependencies_flag_refuses_merging(self):
        self.write("decision.md", "APPROVE\n\nok\n")
        self.write("round-1/checks.md", checks(flags="dependencies", body=DEPS_BODY))
        with self.assertRaisesRegex(job_mod.Refused, "human must merge"):
            job_mod.advance(self.job("approve", {"code": "sonnet"}), "merging")

    def test_approve_merging_without_flag(self):
        self.write("decision.md", "APPROVE\n\nok\n")
        self.write("round-1/checks.md", checks())
        job = job_mod.advance(self.job("approve", {"code": "sonnet"}), "merging")
        self.assertEqual(job["stage"], "merging")

    def test_cmd_merge_escalates_dependencies(self):
        self.write("decision.md", "APPROVE\n\nok\n")
        self.write("round-1/checks.md", checks(flags="dependencies", body=DEPS_BODY))
        job = self.job("approve", {"code": "sonnet"})
        with mock.patch("builtins.print"):
            job_mod.cmd_merge(job)
        self.assertEqual(job["stage"], "needs-human")
        decision = (self.dir / "decision.md").read_text()
        self.assertTrue(decision.startswith("ESCALATE\n"))
        self.assertIn("package.json dependencies", decision)
        self.assertIn("- devDependencies eslint: added ^9.0.0", decision)
        self.assertFalse(any("merge" in c for c in self.calls))
        posted = [c for c in self.calls if c[:2] == ("pr", 5)]
        self.assertIn("Factory: needs a human", posted[0][2])

    def test_cmd_merge_stops_on_flagged_merge_checks(self):
        self.write("round-1/checks.md", checks())
        self.write("round-1/merge-checks.md", checks(flags="dependencies", body=DEPS_BODY))
        job = self.job("merging", {"code": "sonnet"})
        gate_run = subprocess.CompletedProcess([], 0, stdout="GATE: PASS", stderr="")
        with mock.patch.object(job_mod.subprocess, "run", return_value=gate_run), \
             mock.patch("builtins.print"):
            job_mod.cmd_merge(job)
        self.assertEqual(job["stage"], "needs-human")
        self.assertIn("devDependencies vitest: ^5.1.2 → ^5.2.0", (self.dir / "decision.md").read_text())
        self.assertFalse(any("merge" in c for c in self.calls))
        self.assertTrue(json.loads((self.dir / "job.json").read_text())["stage"] == "needs-human")


if __name__ == "__main__":
    unittest.main()
