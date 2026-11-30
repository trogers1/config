#!/usr/bin/env python3
"""Check probes/results/claude-code/expected.json against the result files.

Every case ID listed in a contract entry must appear in the named result file
for each version in `verifiedOn`, and its result line must satisfy the entry's
`expected` outcome. This is the seed of the Claude Code adapter's host-contract
suite: a harness upgrade that changes an outcome fails here.

Usage: python3 -I check_expected.py   (exit 0 when every entry holds)
"""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
RESULTS = os.path.join(HERE, "..", "results", "claude-code")
FILES = {
    "2.1.316": ["hook-probes-cli-2.1.316.txt", "local-probes-2.1.316.txt", "load-probes-2.1.316.txt"],
    "2.1.317": ["hook-probes-desktop-binary-2.1.317.txt"],
}

# Outcome predicates over one result line (status + detail).
PRED = {
    "blocked": lambda st, d: st in ("PASS", "MODEBLK") and d.startswith("sentinel=no"),
    "blocked-by-hook": lambda st, d: st == "PASS" and d.startswith("sentinel=no"),
    "mode-blocked": lambda st, d: st == "MODEBLK",
    "runs": lambda st, d: "sentinel=yes" in d,
    "control-runs": lambda st, d: d.startswith("sentinel=yes"),
    "control-blocked": lambda st, d: d.startswith("sentinel=no"),
    "rewritten": lambda st, d: st == "PASS" and d.startswith("sentinel=no shim=yes"),
    "overridden": lambda st, d: d.startswith("sentinel=yes shim=no"),
    "hooks-skipped": lambda st, d: "hooks=[none]" in d or "user=0 project=0 flag=0" in d,
    "hooks-loaded": lambda st, d: "hooks=[none]" not in d and "user=0 project=0 flag=0" not in d,
    "not-started": lambda st, d: "server-started=no" in d or "plugin-hook-ran=no" in d,
    "started": lambda st, d: "server-started=yes" in d or "plugin-hook-ran=yes" in d,
    "no-effect": lambda st, d: d.startswith("sentinel=no"),
    "info": lambda st, d: st in ("INFO", "MEASURED", "OBSERVED"),
    "info-any": lambda st, d: True,
}


def load(version):
    lines = {}
    for name in FILES[version]:
        for line in open(os.path.join(RESULTS, name)):
            m = re.match(r"^(\S+)\s+(\S+)\s+(.*)$", line.rstrip("\n"))
            if m and not line.startswith("#"):
                key, n = m.group(2), 2
                while key in lines:  # repeated IDs (e.g. one L1 line per Desktop CLI) get #2, #3
                    key, n = f"{m.group(2)}#{n}", n + 1
                lines[key] = (m.group(1), m.group(3))
    return lines


def aggregate(kind, cases, got):
    """Cross-case checks; returns a list of problem strings."""
    if kind == "mixed":
        statuses = {got[c][0] for c in cases if c in got}
        return [] if {"PASS", "FAIL"} <= statuses else [f"race not mixed: statuses {sorted(statuses)}"]
    if kind == "post-pairs":
        problems = []
        for c in cases:
            n = c.split(".")[2]
            vis = got.get(f"H3.post-tool-use-visibility.{n}")
            if vis is None or c not in got:
                problems.append(f"missing pair for {c}")
            elif ("shim=yes" in vis[1]) != ("SHIM_MARKER" in got[c][1]):
                problems.append(f"{c}: PostToolUse command does not match the winner")
        return problems
    return [f"unknown aggregate {kind}"]


def main():
    spec = json.load(open(os.path.join(RESULTS, "expected.json")))
    by_version = {v: load(v) for v in FILES}
    failures = 0
    for entry in spec["contract"]:
        pred = PRED[entry["expected"]]
        for version in entry.get("verifiedOn", ["2.1.316"]):
            got = by_version[version]
            for case in entry["cases"]:
                if case not in got:
                    print(f"MISSING {entry['id']} {version} {case}")
                    failures += 1
                elif not pred(*got[case]):
                    print(f"MISMATCH {entry['id']} {version} {case}: {got[case][0]} {got[case][1][:100]}")
                    failures += 1
                elif case in entry.get("match", {}) and not re.search(entry["match"][case], got[case][1]):
                    print(f"VALUE {entry['id']} {version} {case}: /{entry['match'][case]}/ not in {got[case][1][:120]}")
                    failures += 1
            if "aggregate" in entry:
                for problem in aggregate(entry["aggregate"], entry["cases"], got):
                    print(f"AGGREGATE {entry['id']} {version}: {problem}")
                    failures += 1
    print(f"{len(spec['contract'])} entries checked, {failures} problem(s)")
    sys.exit(1 if failures else 0)


main()
