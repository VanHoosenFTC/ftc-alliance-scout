"""Tests for factory/bin/gate's flags: security_hits, dependency_changes and checks.md."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from helpers import load_script, make_repo

gate = load_script("gate")

PKG = json.dumps({
    "name": "app",
    "scripts": {"test": "vitest run"},
    "devDependencies": {"jsdom": "^31.3.0", "vitest": "^5.1.2"},
}, indent=2)


def pkg(**changes):
    data = json.loads(PKG)
    data.update(changes)
    return json.dumps(data, indent=2)


class SecurityHitsTest(unittest.TestCase):
    def rules(self, diff):
        return [rule for _, rule in gate.security_hits(diff)]

    def test_each_rule_hits(self):
        cases = {
            "+const EVENT_CODE = /^[A-Za-z0-9]{1,16}$/;": "regex literal",
            "+  const m = path.match(/abc/);": "regex literal",
            "+  return /x/;": "regex literal",
            "+  if (ok && x.test(y)) {": ".test(",
            '-  if (code === null) return json(400, { error: "Invalid event code." });': "400",
            "+  if (!safeEqual(a, b)) return;": "safeEqual",
            "+  const year = cfg.Season;": "season",
            "+  const p = url.searchParams.get('x');": "searchParams",
            "+  if (!EVENT_CODE) {": "EVENT_CODE",
            "+  code = decodeURIComponent(raw);": "decodeURIComponent",
            "-  for (const r of ROUTES) {": "ROUTES",
        }
        for line, rule in cases.items():
            with self.subTest(line=line):
                self.assertEqual(self.rules(line), [rule])

    def test_spec_lines_hit(self):
        diff = "\n".join([
            "+const EVENT_CODE = /^[A-Za-z0-9]{1,16}$/;",
            '-  if (code === null) return json(400, { error: "Invalid event code." });',
            "+  if (param !== null && !/^[0-9]+$/.test(param)) {",
            "+  if (request.method === \"GET\" && safeEqual(path, secret)) {",
        ])
        hits = gate.security_hits(diff)
        self.assertEqual(len(hits), 4)
        self.assertEqual(hits[1][0][0], "-")

    def test_removed_line_counts(self):
        self.assertEqual(self.rules("-const EVENT_CODE = 1;"), ["EVENT_CODE"])

    def test_no_validation_change(self):
        diff = "\n".join([
            "diff --git a/src/index.js b/src/index.js",
            "--- a/src/index.js",
            "+++ b/src/index.js",
            "@@ -1 +1 @@",
            "-// routes",
            "+// route table",
            "-  log.ms = Date.now() - start;",
            "+  log.totalMs = Date.now() - start;",
            "   const x = a / b;",
        ])
        self.assertEqual(gate.security_hits(diff), [])

    def test_headers_are_skipped(self):
        diff = "--- a/src/season.js\n+++ b/src/season.js\n@@ -1 +1 @@\n+x = 1;"
        self.assertEqual(gate.security_hits(diff), [])


class DependencyChangesTest(unittest.TestCase):
    def test_added_removed_changed(self):
        new = pkg(devDependencies={"vitest": "^5.2.0", "eslint": "^9.0.0"},
                  dependencies={"left-pad": "1.0.0"})
        self.assertEqual(gate.dependency_changes(PKG, new), [
            "dependencies left-pad: added 1.0.0",
            "devDependencies eslint: added ^9.0.0",
            "devDependencies jsdom: removed (was ^31.3.0)",
            "devDependencies vitest: ^5.1.2 → ^5.2.0",
        ])

    def test_removed_from_dependencies(self):
        old = pkg(dependencies={"a": "1"})
        self.assertEqual(gate.dependency_changes(old, PKG), ["dependencies a: removed (was 1)"])

    def test_scripts_only_and_reformatting_dont_fire(self):
        self.assertEqual(gate.dependency_changes(PKG, pkg(scripts={"test": "x"})), [])
        self.assertEqual(gate.dependency_changes(PKG, json.dumps(json.loads(PKG))), [])

    def test_missing_file_and_section(self):
        self.assertEqual(gate.dependency_changes(None, PKG), [
            "devDependencies jsdom: added ^31.3.0",
            "devDependencies vitest: added ^5.1.2",
        ])
        self.assertEqual(gate.dependency_changes(PKG, None)[0], "devDependencies jsdom: removed (was ^31.3.0)")
        self.assertEqual(gate.dependency_changes('{"name": "a"}', '{"devDependencies": {}}'), [])

    def test_invalid_json(self):
        self.assertEqual(gate.dependency_changes(PKG, "{", new_rev="HEAD"),
                         ["package.json is not valid JSON at HEAD"])
        self.assertEqual(gate.dependency_changes("[]", PKG, old_rev="abc123"),
                         ["package.json is not valid JSON at abc123"])


INDEX = "const ROUTES = [];\n// route table\nexport default {};\n"


class GitFlagsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def test_security_flag_from_git(self):
        make_repo(self.repo, {"src/index.js": INDEX},
                  {"src/index.js": INDEX.replace("export", "const EVENT_CODE = /^x$/;\nexport")})
        self.assertEqual(gate.security_changes(self.repo),
                         [("+const EVENT_CODE = /^x$/;", "regex literal")])

    def test_comment_change_doesnt_fire(self):
        make_repo(self.repo, {"src/index.js": INDEX},
                  {"src/index.js": INDEX.replace("route table", "the routes")})
        self.assertEqual(gate.security_changes(self.repo), [])

    def test_deleting_index_fires(self):
        make_repo(self.repo, {"src/index.js": "export default {};\n"}, {"src/index.js": None})
        self.assertEqual(gate.security_changes(self.repo)[0], ("D src/index.js", "deleted or renamed"))

    def test_dependencies_flag_from_git(self):
        make_repo(self.repo, {"package.json": PKG},
                  {"package.json": pkg(devDependencies={"jsdom": "^31.3.0", "vitest": "^5.1.2",
                                                        "eslint": "^9.0.0"})})
        self.assertEqual(gate.package_changes(self.repo), ["devDependencies eslint: added ^9.0.0"])

    def test_scripts_change_from_git_doesnt_fire(self):
        make_repo(self.repo, {"package.json": PKG}, {"package.json": pkg(scripts={"dev": "x"})})
        self.assertEqual(gate.package_changes(self.repo), [])


class ChecksMdTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.repo = root / "wt"
        self.repo.mkdir()
        make_repo(self.repo, {"a.txt": "a"}, {"b.txt": "b"})
        self.factory = root / "factory"
        self.round = self.factory / "jobs" / "001-x" / "round-1"
        self.round.mkdir(parents=True)
        (self.round.parent / "job.json").write_text(json.dumps({"worktree": str(self.repo), "round": 1}))

    def tearDown(self):
        self.tmp.cleanup()

    def run_gate(self, code, security, deps):
        with mock.patch.object(gate, "FACTORY", self.factory), \
             mock.patch.object(gate, "run_checks", return_value=(code, "log line", 1)), \
             mock.patch.object(gate, "security_changes", return_value=security), \
             mock.patch.object(gate, "package_changes", return_value=deps), \
             mock.patch("builtins.print"), \
             self.assertRaises(SystemExit) as exit_:
            gate.gate("001-x", merge=False)
        return exit_.exception.code, (self.round / "checks.md").read_text()

    def test_flags_dont_fail_a_pass(self):
        hits = [(f"+x = /a{i}/;", "regex literal") for i in range(25)]
        code, text = self.run_gate(0, hits, ["devDependencies eslint: added ^9.0.0"])
        self.assertEqual(code, 0)
        lines = text.splitlines()
        self.assertEqual(lines[0], "GATE: PASS")
        self.assertTrue(lines[1].startswith("COMMIT: "))
        self.assertEqual(lines[2], "FLAGS: security, dependencies")
        self.assertIn("- Flags: security (25 lines in src/index.js), dependencies (1 entry)", text)
        self.assertLess(text.index("## Protected paths"), text.index("## Flags"))
        self.assertLess(text.index("## Flags"), text.index("## checks.sh"))
        self.assertIn("- `+x = /a19/;` (regex literal)", text)
        self.assertNotIn("/a20/", text)
        self.assertIn("- ... and 5 more", text)
        self.assertIn("- devDependencies eslint: added ^9.0.0", text)

    def test_no_flags_dont_pass_a_fail(self):
        code, text = self.run_gate(1, [], [])
        self.assertEqual(code, 1)
        self.assertTrue(text.startswith("GATE: FAIL\n"))
        self.assertIn("FLAGS: none\n", text)
        self.assertIn("- Flags: none", text)
        self.assertIn("## Flags\nNone.", text)

    def test_long_and_backtick_lines(self):
        body = gate.flags_section([("+ " + "x" * 200, "season"), ("+a `b`", "400")], [])
        self.assertIn("`" + "+ " + "x" * 118 + "`", body)
        self.assertIn("`` +a `b` ``", body)


if __name__ == "__main__":
    unittest.main()
