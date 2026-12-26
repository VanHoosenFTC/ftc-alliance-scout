"""Shared helpers for the factory script tests: load an extensionless script, build a git repo."""

import subprocess
import sys
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path

BIN = Path(__file__).resolve().parents[1] / "bin"
sys.dont_write_bytecode = True


def load_script(name):
    """Import factory/bin/<name> as a module without running its main()."""
    loader = SourceFileLoader(f"factory_{name}", str(BIN / name))
    module = module_from_spec(spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


def git(repo, *args):
    return subprocess.run(["git", "-c", "user.name=test", "-c", "user.email=test@example.invalid",
                           "-c", "commit.gpgsign=false", *args],
                          cwd=repo, check=True, capture_output=True, text=True).stdout


def make_repo(repo, base_files, head_files):
    """A repo whose origin/main holds base_files, with one commit on top that applies head_files.

    A value of None in head_files deletes that file.
    """
    git(repo, "init", "-q")
    for files in (base_files, head_files):
        for name, text in files.items():
            path = Path(repo) / name
            if text is None:
                git(repo, "rm", "-q", name)
                continue
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
            git(repo, "add", name)
        git(repo, "commit", "-q", "--allow-empty", "-m", "commit")
        if files is base_files:
            git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
