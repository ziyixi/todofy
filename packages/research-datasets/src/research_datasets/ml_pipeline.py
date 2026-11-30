"""Read the immutable weekly attempt assigned by the experiment runner."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass

_IDENTITY = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")


@dataclass(frozen=True)
class WeeklyRunContext:
    run_id: str
    version_id: str
    dataset_id: str
    notebook_sha256: str
    revision: int
    companion_role: str | None


def weekly_run_context() -> WeeklyRunContext | None:
    """Return the assigned identity, or None for a manually launched notebook."""
    run_id = os.environ.get("RESEARCH_RUN_ID")
    if run_id is None:
        return None
    version_id = os.environ.get("RESEARCH_VERSION_ID", "")
    dataset_id = os.environ.get("RESEARCH_DATASET_ID", "")
    notebook_sha256 = os.environ.get("RESEARCH_NOTEBOOK_SHA256", "")
    revision = os.environ.get("RESEARCH_NOTEBOOK_REVISION", "")
    role = os.environ.get("RESEARCH_COMPANION_ROLE")
    if (
        not all(
            _IDENTITY.fullmatch(value) for value in (run_id, version_id, dataset_id)
        )
        or not re.fullmatch(r"[a-f0-9]{64}", notebook_sha256)
        or not re.fullmatch(r"[1-9][0-9]{0,3}", revision)
        or not 1 <= int(revision) <= 1000
        or role
        not in {
            None,
            "feature_importance",
            "diagnostics_plots",
            "architecture_attribution",
        }
    ):
        raise ValueError("Invalid weekly run identity")
    return WeeklyRunContext(
        run_id, version_id, dataset_id, notebook_sha256, int(revision), role
    )
