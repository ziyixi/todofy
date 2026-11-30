"""Explicit, immutable runner identities without a service-specific environment prefix."""

import os
import unittest
from dataclasses import FrozenInstanceError
from unittest.mock import patch

from research_datasets import WeeklyRunContext, weekly_run_context

ENVIRONMENT = {
    "RESEARCH_RUN_ID": "scheduled-run",
    "RESEARCH_VERSION_ID": "model-v2",
    "RESEARCH_DATASET_ID": "fixed-dataset",
    "RESEARCH_NOTEBOOK_SHA256": "a" * 64,
    "RESEARCH_NOTEBOOK_REVISION": "2",
}


class WeeklyContextTests(unittest.TestCase):
    def test_manual_notebooks_have_no_assigned_context(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(weekly_run_context())

    def test_context_is_frozen_and_keeps_exact_runner_identity(self):
        with patch.dict(os.environ, ENVIRONMENT, clear=True):
            context = weekly_run_context()
        self.assertEqual(
            context,
            WeeklyRunContext(
                "scheduled-run", "model-v2", "fixed-dataset", "a" * 64, 2, None
            ),
        )
        with self.assertRaises(FrozenInstanceError):
            context.run_id = "other"

    def test_companion_context_preserves_its_explicit_role(self):
        with patch.dict(
            os.environ,
            {**ENVIRONMENT, "RESEARCH_COMPANION_ROLE": "feature_importance"},
            clear=True,
        ):
            self.assertEqual(weekly_run_context().companion_role, "feature_importance")

    def test_partial_or_invalid_assigned_context_is_not_treated_as_manual(self):
        for changes in (
            {"RESEARCH_VERSION_ID": ""},
            {"RESEARCH_DATASET_ID": "../other"},
            {"RESEARCH_NOTEBOOK_SHA256": "wrong"},
            {"RESEARCH_NOTEBOOK_REVISION": "0"},
            {"RESEARCH_NOTEBOOK_REVISION": "1001"},
            {"RESEARCH_COMPANION_ROLE": "unknown"},
        ):
            with (
                self.subTest(changes=changes),
                patch.dict(os.environ, {**ENVIRONMENT, **changes}, clear=True),
                self.assertRaises(ValueError),
            ):
                weekly_run_context()


if __name__ == "__main__":
    unittest.main()
