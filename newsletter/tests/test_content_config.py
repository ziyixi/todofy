"""Test config transactions and run isolation without providers or mail."""

import copy
import json
import pathlib

import pytest

import newsletter.collection.repository as repository
import newsletter.config_cli as config_cli
import newsletter.content_config as content_config
import newsletter.contracts as contracts
import newsletter.settings as newsletter_settings
import newsletter.store as newsletter_store
import newsletter.workflow.pipeline as pipeline
import newsletter.workflow.researcher as researcher
import newsletter.workflow.state as newsletter_workflow_state
import tests.support.content as sample
import tests.support.researcher as tests_support_researcher


@pytest.fixture
def baseline():
    return sample.snapshot()


def resign(value):
    value["digest"] = contracts.content_hash(
        {key: value[key] for key in ("schema_version", "revision", "files")}
    )
    return value


def test_baseline_has_news_first_budget_and_all_eight_retrievals(baseline):
    assert baseline["editorial"] == {
        "max_public_items": 6,
        "max_research_items": 1,
        "max_deep": 2,
        "max_research_candidates": 10,
    }
    assert len(content_config.config_instructions(baseline["files"])) == 8
    assert content_config.validate_snapshot(baseline) == baseline
    assert len(json.dumps(baseline).encode()) < 768_000


@pytest.mark.parametrize(
    "name,value",
    [
        ("../policy/editorial.md", "invalid"),
        (".env", "secret"),
        ("discovery/../bad.md", "bad"),
        ("discovery/x.py", "pass"),
        ("templates/extra.html", "bad"),
        ("prompts/selection.md", "\x00invalid"),
        ("templates/edition.html.j2", "<script>alert(1)</script>"),
        ("editorial.yaml", "max_public_items: true"),
        ("editorial.yaml", "!!python/object:builtins.exec {}"),
        ("policy/editorial.md", "a" * 100_001),
    ],
)
def test_untrusted_files_fail_even_when_digest_is_valid(baseline, name, value):
    baseline["files"][name] = value
    with pytest.raises(content_config.ContentConfigError):
        content_config.validate_snapshot(resign(baseline))


@pytest.mark.parametrize(
    "field,value",
    [
        ("revision", "main"),
        ("schema_version", True),
        ("schema_version", 2),
        ("digest", "0" * 64),
        (
            "editorial",
            {
                "max_public_items": 6,
                "max_research_items": 5,
                "max_deep": 1,
                "max_research_candidates": 10,
            },
        ),
    ],
)
def test_invalid_manifest_rejected(baseline, field, value):
    baseline[field] = value
    with pytest.raises(content_config.ContentConfigError):
        content_config.validate_snapshot(baseline)


def test_duplicate_yaml_fields_rejected(baseline):
    text = baseline["files"]["editorial.yaml"]
    baseline["files"]["editorial.yaml"] = text + "max_public_items: 6\n"
    with pytest.raises(content_config.ContentConfigError):
        content_config.validate_snapshot(resign(baseline))


def test_provenance_changes_digest_even_for_identical_files(baseline):
    other = content_config.build_snapshot(baseline["files"], "b" * 40)
    assert other["digest"] != baseline["digest"]


def test_reject_missing_baseline_without_silent_fallback(tmp_path):
    with pytest.raises(content_config.ContentConfigError):
        content_config.load_active(tmp_path)


def test_failed_validation_and_failed_write_keep_old_release(
    tmp_path, baseline, monkeypatch
):
    content_config.install_snapshot(tmp_path, baseline)
    newer = content_config.build_snapshot(baseline["files"], "b" * 40)
    invalid = copy.deepcopy(newer)
    invalid["digest"] = "0" * 64
    with pytest.raises(content_config.ContentConfigError):
        content_config.install_snapshot(tmp_path, invalid)

    def fail_write(path, value):
        raise OSError("simulated atomic write failure")

    monkeypatch.setattr(content_config, "_atomic_json", fail_write)
    with pytest.raises(OSError, match="simulated atomic write failure"):
        content_config.install_snapshot(tmp_path, newer)
    assert content_config.load_active(tmp_path) == baseline


def test_same_version_is_no_write_and_returns_owned_copy(
    tmp_path, baseline, monkeypatch
):
    content_config.install_snapshot(tmp_path, baseline)

    def fail(*args):
        raise AssertionError("same revision must not be rewritten")

    monkeypatch.setattr(content_config, "_atomic_json", fail)
    content_config.install_snapshot(tmp_path, baseline)
    loaded = content_config.load_active(tmp_path)
    loaded["files"]["policy/editorial.md"] = "mutated"
    assert content_config.load_active(tmp_path) == baseline


@pytest.mark.parametrize("target", ["root", "escaped_bundle"])
def test_symlink_escape_is_never_followed(tmp_path, baseline, target):
    root = tmp_path / "config"
    content_config.install_snapshot(root, baseline)
    if target == "root":
        moved = tmp_path / "moved"
        root.rename(moved)
        root.symlink_to(moved, target_is_directory=True)
    else:
        moved = tmp_path / "outside.json"
        (root / "bundle.json").rename(moved)
        (root / "bundle.json").symlink_to(moved)
    with pytest.raises(content_config.ContentConfigError):
        content_config.load_active(root)


def test_kubernetes_configmap_dotdot_data_symlinks_are_loaded(
    tmp_path, baseline
):
    root = tmp_path / "settings-newsletter"
    version_dir = root / "..2026_12_27_01_36_43.123456789"
    version_dir.mkdir(parents=True)
    (version_dir / "bundle.json").write_text(
        contracts.canonical_json(baseline), encoding="utf-8"
    )
    (root / "..data").symlink_to(
        "..2026_12_27_01_36_43.123456789", target_is_directory=True
    )
    (root / "bundle.json").symlink_to("..data/bundle.json")
    assert content_config.load_active(root) == baseline


def test_load_with_fallback_uses_last_frozen_run_when_configmap_unavailable(
    tmp_path, baseline, caplog
):
    root = tmp_path / "config"
    content_config.install_snapshot(root, baseline)
    store = newsletter_store.Store(tmp_path / "state.sqlite3", "mock")
    try:
        state = newsletter_workflow_state.WorkflowState(store)
        settings = newsletter_settings.Settings(
            workflow_backend="dag", content_config_dir=root
        )
        instructions, snapshot = pipeline.freeze_workflow(
            settings, state, "2026-09-08"
        )
        runs = repository.RunRepository(store)
        runs.start(
            {"request_key": "fallback-seed", "issue_date": "2026-09-08"},
            instructions,
            workflow_snapshot=snapshot,
        )
        with caplog.at_level("INFO"):
            live = content_config.load_with_fallback(root, store=store)
        assert live.source == "configmap"
        assert live.snapshot == baseline

        # Remove bundle.json (empty/missing ConfigMap) to trigger fallback.
        (root / "bundle.json").unlink()
        caplog.clear()
        with caplog.at_level("WARNING"):
            fallback = content_config.load_with_fallback(root, store=store)
        assert fallback.source == "fallback"
        assert fallback.snapshot == baseline
        assert '"source":"fallback"' in caplog.text
        assert baseline["revision"] in caplog.text
        assert "policy/editorial.md" not in caplog.text

        # Corrupt bundle.json also falls back cleanly.
        (root / "bundle.json").write_text("{corrupt", encoding="utf-8")
        assert (
            content_config.load_with_fallback(root, store=store).source
            == "fallback"
        )
    finally:
        store.close()


def test_duplicate_json_key_cannot_hide_modified_provenance(tmp_path, baseline):
    path = tmp_path / "bundle.json"
    raw = json.dumps(baseline)
    path.write_text('{"revision":"hidden",' + raw[1:])
    with pytest.raises(content_config.ContentConfigError):
        content_config.read_snapshot(path)


def test_frozen_run_keeps_whole_config_a_while_next_run_gets_b(
    tmp_path, baseline
):
    root = tmp_path / "config"
    content_config.install_snapshot(root, baseline)
    store = newsletter_store.Store(tmp_path / "state.sqlite3", "mock")
    try:
        state = newsletter_workflow_state.WorkflowState(store)
        settings = newsletter_settings.Settings(
            workflow_backend="dag",
            content_config_dir=root,
        )
        instructions, snapshot = pipeline.freeze_workflow(
            settings, state, "2026-09-08"
        )
        assert snapshot["inputs"]["content_config"] == baseline
        assert (
            snapshot["inputs"]["model"],
            snapshot["inputs"]["writing_model"],
        ) == ("gpt-6.2-sol", "gpt-6.2-sol")
        assert snapshot["inputs"]["efforts"] == {
            "discovery": "low",
            "writer": "medium",
        }
        runs = repository.RunRepository(store)
        request = {
            "request_key": "config-isolation",
            "issue_date": "2026-09-08",
        }
        run = runs.start(request, instructions, workflow_snapshot=snapshot)
        files = dict(baseline["files"])
        files["discovery/02-science.md"] += "\nNew configuration direction."
        files["policy/editorial.md"] += "\nNew edition policy."
        files["templates/edition.html.j2"] = files[
            "templates/edition.html.j2"
        ].replace("THE DAILY BRIEF", "NEXT DAILY BRIEF")
        newer = content_config.build_snapshot(files, "b" * 40)
        content_config.install_snapshot(root, newer)
        next_instructions, next_snapshot = pipeline.freeze_workflow(
            settings, state, "2026-09-09"
        )
        assert next_snapshot["inputs"]["content_config"] == newer
        assert next_instructions != instructions
        assert runs.workflow_snapshot(run["id"]) == snapshot
        assert (
            runs.start(request, instructions, workflow_snapshot=snapshot)["id"]
            == run["id"]
        )
        assert runs.workflow_snapshot(run["id"]) == snapshot
        assert set(snapshot["inputs"]["content_config"]) == {
            "schema_version",
            "revision",
            "digest",
            "files",
            "editorial",
        }
    finally:
        store.close()


MODELS = """\
model: gpt-6.2-sol
writing_model: claude-sonnet-5-5
efforts:
  writer: high
  discovery: low
"""


def test_the_bundle_names_the_models_of_the_next_run(tmp_path, baseline):
    root = tmp_path / "config"
    settings = newsletter_settings.Settings(
        workflow_backend="dag", content_config_dir=root
    )
    store = newsletter_store.Store(tmp_path / "state.sqlite3", "mock")
    try:
        state = newsletter_workflow_state.WorkflowState(store)
        # Without an effort the frozen run names none: the model's default.
        plain = {
            **baseline["files"],
            content_config.MODELS_FILE: "model: models/first\n"
            "writing_model: models/first-writer\nefforts: {}\n",
        }
        content_config.install_snapshot(
            root, content_config.build_snapshot(plain, "b" * 40)
        )
        _, before = pipeline.freeze_workflow(settings, state, "2026-09-08")
        assert before["inputs"]["model"] == "models/first"
        assert before["inputs"]["writing_model"] == "models/first-writer"
        assert "efforts" not in before["inputs"]
        files = {**baseline["files"], content_config.MODELS_FILE: MODELS}
        content_config.install_snapshot(
            root, content_config.build_snapshot(files, "c" * 40)
        )
        _, after = pipeline.freeze_workflow(settings, state, "2026-09-09")
        assert after["inputs"]["model"] == "gpt-6.2-sol"
        assert after["inputs"]["writing_model"] == "claude-sonnet-5-5"
        assert after["inputs"]["efforts"] == {
            "discovery": "low",
            "writer": "high",
        }
        # The run already frozen keeps its own.
        assert before["inputs"]["model"] == "models/first"
    finally:
        store.close()


@pytest.mark.parametrize(
    "text",
    [
        MODELS.replace("model: gpt-6.2-sol\n", "", 1),
        MODELS + "batch: true\n",
        MODELS + "model: gpt-6.1-sol\n",
        MODELS.replace("  writer: high", "  writer: maximum"),
        MODELS.replace("  writer: high", "  editor: high"),
        MODELS.replace("  writer: high", "  writer: [high]"),
        MODELS.replace("gpt-6.2-sol", "'gpt 6.2; rm'"),
        MODELS.replace("gpt-6.2-sol", "&a gpt-6.2-sol"),
        MODELS.split("efforts:", maxsplit=1)[0],
        MODELS.split("efforts:", maxsplit=1)[0] + "efforts: high\n",
        "- model\n",
        "# nothing\n",
    ],
)
def test_invalid_models_fail_before_activation(baseline, text):
    baseline["files"][content_config.MODELS_FILE] = text
    with pytest.raises(content_config.ContentConfigError):
        content_config.validate_snapshot(resign(baseline))


def test_settings_read_only_the_directory_and_a_run_needs_one(
    tmp_path, monkeypatch
):
    monkeypatch.setenv(
        "NEWSLETTER_CONTENT_CONFIG_DIR", str(tmp_path / "config")
    )
    assert (
        newsletter_settings.Settings.from_env().content_config_dir
        == tmp_path / "config"
    )
    with pytest.raises(ValueError, match="legacy backend was removed"):
        newsletter_settings.Settings(
            content_config_dir=tmp_path / "config", workflow_backend="legacy"
        ).validate()
    store = newsletter_store.Store(tmp_path / "state.sqlite3", "mock")
    try:
        with pytest.raises(ValueError, match="published content config"):
            pipeline.freeze_workflow(
                newsletter_settings.Settings(),
                newsletter_workflow_state.WorkflowState(store),
                "2026-09-08",
            )
    finally:
        store.close()


def test_offline_cli_build_and_validate_do_not_touch_business_state(
    tmp_path, baseline, capsys
):
    source = tmp_path / "source"
    for name, value in baseline["files"].items():
        path = source / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value)
    output = tmp_path / "bundle.json"
    assert (
        config_cli.main(
            [
                "build",
                "--source",
                str(source),
                "--revision",
                "a" * 40,
                "--output",
                str(output),
            ]
        )
        == 0
    )
    assert config_cli.main(["validate", "--bundle", str(output)]) == 0
    assert content_config.read_snapshot(
        output
    ) == content_config.build_directory(source, "a" * 40)
    (source / ".env").write_text("SYNTHETIC_TOKEN=never-print-this")
    assert (
        config_cli.main(
            [
                "build",
                "--source",
                str(source),
                "--revision",
                "a" * 40,
                "--output",
                str(output),
            ]
        )
        == 1
    )
    assert "never-print-this" not in capsys.readouterr().err
    assert not list(tmp_path.glob("*.sqlite*"))


def test_sample_has_no_researcher_registry(baseline):
    # Tests that install the sample therefore fetch no feed and get no seeds.
    assert researcher.REGISTRY_FILE not in baseline["files"]


def test_researcher_registry_is_an_optional_validated_file(baseline):
    files = dict(baseline["files"])
    files[researcher.REGISTRY_FILE] = tests_support_researcher.registry(
        tests_support_researcher.source()
    )
    snapshot = content_config.build_snapshot(files, "a" * 40)
    assert content_config.validate_snapshot(snapshot) == snapshot
    assert researcher.REGISTRY_FILE in snapshot["files"]


@pytest.mark.parametrize(
    "name,value",
    [
        (
            "researcher.yaml",
            tests_support_researcher.registry(
                tests_support_researcher.source(direction="09-missing")
            ),
        ),
        (
            "researcher.yaml",
            tests_support_researcher.registry(
                tests_support_researcher.source(proxy="https://x.example")
            ),
        ),
        ("researcher.yaml", "version: 1\nsources:\n  - &a {id: a}\n"),
        (
            "discovery/_sources/researcher.yaml",
            tests_support_researcher.registry(
                tests_support_researcher.source()
            ),
        ),
    ],
)
def test_invalid_or_misplaced_registry_fails_before_activation(
    baseline, name, value
):
    baseline["files"][name] = value
    with pytest.raises(content_config.ContentConfigError):
        content_config.validate_snapshot(resign(baseline))


def test_authored_nodes_keep_the_time_their_model_turns_need():
    # Selection cannot continue on error: its timeout leaves nothing to send.
    # A brief is up to four Sol turns (write, review and one repair of each),
    # about a minute each at medium effort; a deep read is longer.
    source = pathlib.Path(__file__).resolve().parents[1] / "content-config"
    snapshot = content_config.build_directory(source, "a" * 40)
    assert researcher.REGISTRY_FILE in snapshot["files"]
    assert len(snapshot["files"]) < content_config.MAX_FILES
    assert {
        node.type: (node.on_error, node.params["timeout_seconds"])
        for node in content_config.config_definition(snapshot).nodes
        if node.type in {"api_feed", "selection", "story_brief", "story_deep"}
    } == {
        "api_feed": ("continue", 180),
        "selection": ("stop", 420),
        "story_brief": ("continue", 420),
        "story_deep": ("continue", 600),
    }
