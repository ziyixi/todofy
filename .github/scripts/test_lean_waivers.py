"""Lean contract waivers only shrink: python3 -m unittest discover -s .github/scripts

This is part of rule LEAN-CONTRACT of tools/rules/rules.toml.

Every `contracts/*/exceptions.toml` file freezes known gaps that predated a Lean gate. A waiver may be deleted once
its gap is fixed (and the gate rejects stale waivers), but a new waiver or a new `exceptions.toml` file must never be
added to wave a gap past a Lean gate. `ALLOWED_WAIVERS` holds the shrink-only ceiling of existing waivers: any entry
outside it fails this check; removing a waiver passes and prints a hint to drop it from `ALLOWED_WAIVERS` too.

Standard library only.
"""

from __future__ import annotations

import sys
import tempfile
import tomllib
import unittest
from pathlib import Path

REPO = Path(__file__).absolute().parents[2]

# Shrink-only ceiling of pre-existing Lean contract waivers, keyed by repository-relative path.
# Never add an entry here to silence a new gap; fix the implementation gap instead.
ALLOWED_WAIVERS: dict[str, set[tuple[str, str]]] = {
    "contracts/backup-retention-v1/exceptions.toml": {
        ("backup.proven-copy", "model-router"),
    },
    "contracts/private-name-v1/exceptions.toml": {
        ("path", ".github/scripts/test_private_release_workflow.py"),
        ("path", ".github/scripts/test_private_lane_workflow.py"),
    },
}


def _parse_entry(entry: object, index: int, filename: str) -> tuple[tuple[str, str] | None, str | None]:
    """Parse one `[[waiver]]` table (either `(rule, subject, reason)` or `(path, why)`)."""
    if not isinstance(entry, dict):
        return None, f"{filename}: waiver #{index + 1} must be a table"
    if "path" in entry:
        path_val = entry.get("path")
        why = entry.get("why")
        if not isinstance(path_val, str) or not path_val.strip():
            return None, f"{filename}: waiver #{index + 1} is missing a non-empty `path`"
        if not isinstance(why, str) or not why.strip():
            return ("path", path_val), f"{filename}: waiver ({path_val}) is missing a non-empty `why`"
        return ("path", path_val), None
    rule = entry.get("rule")
    subject = entry.get("subject")
    reason = entry.get("reason")
    if not isinstance(rule, str) or not rule.strip():
        return None, f"{filename}: waiver #{index + 1} is missing a non-empty `rule`"
    if not isinstance(subject, str) or not subject.strip():
        return None, f"{filename}: waiver #{index + 1} is missing a non-empty `subject`"
    if not isinstance(reason, str) or not reason.strip():
        return (rule, subject), f"{filename}: waiver ({rule}, {subject}) is missing a non-empty `reason`"
    return (rule, subject), None


def read_waivers(path: Path) -> tuple[list[tuple[str, str]], list[str]]:
    """Read waiver keys from an `exceptions.toml` file and return any schema problems."""
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    raw = data.get("waiver", [])
    if not isinstance(raw, list):
        return [], [f"{path.name}: `waiver` must be a list of tables"]
    pairs: list[tuple[str, str]] = []
    problems: list[str] = []
    seen: set[tuple[str, str]] = set()
    for index, entry in enumerate(raw):
        key, problem = _parse_entry(entry, index, path.name)
        if problem is not None:
            problems.append(problem)
        if key is None:
            continue
        if key in seen:
            problems.append(f"{path.name}: duplicate waiver {key!r}")
        seen.add(key)
        pairs.append(key)
    return pairs, problems


def check_waivers(
    root: Path,
    allowed: dict[str, set[tuple[str, str]]] = ALLOWED_WAIVERS,
) -> tuple[list[str], list[str]]:
    """Return `(errors, tightened_hints)` across all `contracts/*/exceptions.toml` under `root`."""
    errors: list[str] = []
    hints: list[str] = []
    found_files: set[str] = set()
    for path in sorted(root.glob("contracts/*/exceptions.toml")):
        rel = path.relative_to(root).as_posix()
        found_files.add(rel)
        pairs, schema_problems = read_waivers(path)
        errors.extend(f"{rel}: {problem}" for problem in schema_problems)
        permitted = allowed.get(rel, set())
        for key in pairs:
            if key not in permitted:
                errors.append(
                    f"rule LEAN-CONTRACT: {rel} adds waiver {key!r}; contracts/*/exceptions.toml only shrinks — "
                    "fix the implementation gap instead of adding a waiver."
                )
        removed = sorted(permitted - set(pairs))
        for key in removed:
            hints.append(f"{rel}: waiver {key!r} removed; drop it from ALLOWED_WAIVERS to lock in the gain")
    for rel, permitted in sorted(allowed.items()):
        if rel not in found_files and permitted:
            hints.append(f"{rel}: file removed; drop it from ALLOWED_WAIVERS to lock in the gain")
    return errors, hints


class LeanWaiverRatchetTest(unittest.TestCase):
    """Failures here are rule LEAN-CONTRACT: contracts/*/exceptions.toml only shrinks."""

    def test_repository_waivers_stay_within_ceiling(self) -> None:
        errors, hints = check_waivers(REPO)
        if hints:
            print("\nlean waivers shrunk (keep the gain):\n" + "\n".join(hints), file=sys.stderr)
        self.assertEqual(errors, [], "\n".join(errors))

    def test_rejects_new_waiver_and_new_exceptions_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            existing = root / "contracts/backup-retention-v1/exceptions.toml"
            existing.parent.mkdir(parents=True)
            existing.write_text(
                '[[waiver]]\nrule = "backup.proven-copy"\nsubject = "model-router"\nreason = "existing"\n\n'
                '[[waiver]]\nrule = "backup.proven-copy"\nsubject = "watch"\nreason = "new gap"\n',
                encoding="utf-8",
            )
            extra = root / "contracts/other-v1/exceptions.toml"
            extra.parent.mkdir(parents=True)
            extra.write_text(
                '[[waiver]]\nrule = "other.rule"\nsubject = "app"\nreason = "excuse"\n',
                encoding="utf-8",
            )
            errors, _ = check_waivers(root)
        self.assertEqual(len(errors), 2)
        self.assertTrue(all("rule LEAN-CONTRACT" in err for err in errors))

    def test_passes_when_waiver_shrinks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            existing = root / "contracts/backup-retention-v1/exceptions.toml"
            existing.parent.mkdir(parents=True)
            existing.write_text("# all gaps fixed\n", encoding="utf-8")
            errors, hints = check_waivers(root)
        self.assertEqual(errors, [])
        self.assertGreaterEqual(len(hints), 1)

    def test_rejects_missing_reason_and_duplicate_waiver(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            existing = root / "contracts/backup-retention-v1/exceptions.toml"
            existing.parent.mkdir(parents=True)
            existing.write_text(
                '[[waiver]]\nrule = "backup.proven-copy"\nsubject = "model-router"\nreason = ""\n\n'
                '[[waiver]]\nrule = "backup.proven-copy"\nsubject = "model-router"\nreason = "dup"\n',
                encoding="utf-8",
            )
            errors, _ = check_waivers(root)
        self.assertEqual(len(errors), 2)


if __name__ == "__main__":
    unittest.main()
