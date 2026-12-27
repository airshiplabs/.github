"""Validate workflows and scripts without running project sync."""

from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[1]
subprocess.run(["actionlint"], cwd=root, check=True)
for script in sorted(root.glob("scripts/*.mjs")):
    subprocess.run(["node", "--check", script], check=True)
tests = sorted(root.glob("scripts/*.test.mjs"))
if not tests:
    raise SystemExit("No script tests found")
subprocess.run(["node", "--test", *tests], cwd=root, check=True)
