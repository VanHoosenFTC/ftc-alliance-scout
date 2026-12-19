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

ran=0

# ---- Python backend (until server.py is removed) ----
# Body left unindented so the heredoc's EOF terminator stays at column 0.
if [ -f server.py ]; then
ran=1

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
fi

# ---- JavaScript Worker ----
if [ -f package.json ]; then
  ran=1
  echo "== npm ci"
  npm ci --no-audit --no-fund --loglevel=error
  echo "== tests + coverage"
  # Minimums and the measured files are set here, not in vitest.config,
  # so a job can't lower them.
  npx vitest run --coverage \
    --coverage.include='src/**' \
    --coverage.thresholds.lines="$MIN_LINE" \
    --coverage.thresholds.branches="$MIN_BRANCH"
fi

[ "$ran" = 1 ] || { echo "no backend found: neither server.py nor package.json"; exit 1; }
