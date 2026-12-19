#!/usr/bin/env bash
# The repo's checks. Exit 0 only when the branch is fit to review.
#
# The gate runs this script from the main checkout with the job's worktree as
# the working directory. Keep it fast, deterministic and non-interactive: no
# watch modes, no prompts, nothing that rewrites files.
#
# Run it yourself from the repo root: bash factory/checks.sh
set -euo pipefail

MIN_LINE=90    # % of statements covered
MIN_BRANCH=90  # % of branches covered

# Dev dependencies live in a per-checkout .venv (gitignored).
[ -x .venv/bin/python ] || python3 -m venv .venv
.venv/bin/pip install -q --disable-pip-version-check -r requirements-dev.txt
PY=.venv/bin/python

# Coverage data goes to a temp dir so the checkout isn't touched.
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
export COVERAGE_FILE="$TMP/.coverage"

echo "== syntax"
"$PY" -m py_compile server.py

echo "== tests"
"$PY" -m coverage run -m unittest discover -s tests

echo "== coverage"
"$PY" -m coverage report
"$PY" -m coverage json -q -o "$TMP/coverage.json"
"$PY" - "$TMP/coverage.json" "$MIN_LINE" "$MIN_BRANCH" <<'EOF'
import json, sys
totals = json.load(open(sys.argv[1]))["totals"]
min_line, min_branch = float(sys.argv[2]), float(sys.argv[3])
line = 100.0 * totals["covered_lines"] / totals["num_statements"] if totals["num_statements"] else 100.0
branch = 100.0 * totals["covered_branches"] / totals["num_branches"] if totals["num_branches"] else 100.0
print(f"line coverage {line:.1f}% (min {min_line:.0f}%), branch coverage {branch:.1f}% (min {min_branch:.0f}%)")
failed = [name for name, value, floor in (("line", line, min_line), ("branch", branch, min_branch)) if value < floor]
if failed:
    sys.exit(f"coverage below minimum: {', '.join(failed)}")
EOF
