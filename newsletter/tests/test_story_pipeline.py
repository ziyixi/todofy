"""Test durable publication with synthetic stories, without models or mail.

These tests deliberately fail the topic DAG after saving a checked brief. Runs
stored with the retired all-or-nothing recipe are only read and retired.
"""

import asyncio
import copy

import pytest

import newsletter.contracts as contracts
import newsletter.editor as editor
import newsletter.settings as settings
import newsletter.store as store
import newsletter.todofy as todofy
import newsletter.workflow.content as content
import newsletter.workflow.engine as newsletter_workflow_engine
import newsletter.workflow.nodes as newsletter_workflow_nodes
import newsletter.workflow.pipeline as pipeline
import newsletter.workflow.publication as newsletter_workflow_publication
import newsletter.workflow.sources as sources
import newsletter.workflow.story_editor as story_editor
import newsletter.workflow.story_nodes as story_nodes
import newsletter.workflow.threads as threads
import tests.support.publication as tests_support_publication
import tests.support.workflow_content as workflow_content


def seed_checkpoint(rig, *, approved=True):
    rig.publications.save_plan(
        rig.run["id"], tests_support_publication.DAY, rig.tasks
    )
    value = tests_support_publication.result(content=approved)
    rig.store.save_workflow_supplements(rig.run["id"], value["packets"])
    rig.publications.save(
        rig.run["id"],
        rig.tasks[0],
        "brief",
        value,
        issue_date=tests_support_publication.DAY,
    )
    return value


def start_deep_attempt(rig):
    """Create a valid interrupted/failed attempt without SQL status surgery."""
    repository = rig.pipeline.repository
    outputs = {
        "history": {"candidates": [], "editions": []},
        "api_feed": {"candidates": []},
        "deduplicate": {"candidates": []},
        "selection": {"research_tasks": rig.tasks},
        "story_plan": {"brief_tasks": rig.tasks, "deep_tasks": rig.tasks[:1]},
    }
    for node in rig.definition.nodes:
        if node.type == "story_deep":
            repository.expand_map(rig.run["id"], node.id, rig.tasks[:1])
            attempt = repository.claim(
                rig.run["id"], node.id, rig.tasks[0]["id"], {}
            )
            assert attempt
            rig.runs.update(rig.run["id"], state="collecting")
            return attempt
        if node.map:
            repository.expand_map(rig.run["id"], node.id, [])
            continue
        attempt = repository.claim(rig.run["id"], node.id, "", {})
        assert attempt
        repository.finish(attempt, "succeeded", outputs[node.type])
    raise AssertionError("New topic recipe has no deep stage")


def assert_partial_publication(rig):
    run = rig.runs.get(rig.run["id"])
    assert run["state"] == "editing", run
    assert run["edition_id"] and not run["error_code"]
    published = rig.publications.get_publication(run["id"])
    assert [
        story["story_id"] for story in published["coverage"]["stories"]
    ] == [selected["id"] for selected in rig.tasks]
    assert [
        story["disposition"] for story in published["coverage"]["stories"]
    ] == [
        "brief",
        "deferred",
        "deferred",
    ]
    assert "Synthetic result 1" in str(published["draft"])
    assert "Synthetic research question 2" not in str(published["draft"])
    binding = rig.pipeline.state.edition(run["edition_id"])
    assert binding["projection_required"] is False
    assert binding["result"]["review"]["passed"] is True
    edition = rig.store.get(run["edition_id"])
    assert edition["publication"] == published["coverage"]
    assert edition["delivery_state"] == "not_requested"
    return edition, published


@pytest.mark.parametrize("ending", ["authentication", "restart"])
def test_terminal_deep_attempt_preserves_brief_and_dispositions(
    rig_factory, ending
):
    rig = rig_factory()
    checkpoint = seed_checkpoint(rig)
    attempt = start_deep_attempt(rig)
    if ending == "authentication":
        # An expired shared login is fatal even on an optional map.
        rig.pipeline.repository.finish(
            attempt, "failed", error_code="authentication"
        )
    else:
        # A read-only attempt cut off by a restart is a known failure.
        assert rig.pipeline.repository.recover() == 1
    status = rig.pipeline.repository.get(rig.run["id"])
    assert status["state"] == "failed"
    attempts = copy.deepcopy(rig.pipeline.repository.attempts(rig.run["id"]))
    assert rig.pipeline.finish_graph(rig.run, rig.definition, status)
    assert_partial_publication(rig)
    assert rig.publications.results(rig.run["id"]) == [checkpoint]
    assert rig.pipeline.repository.attempts(rig.run["id"]) == attempts


@pytest.mark.asyncio
async def test_timeout_during_a_step_publishes_the_checkpoint(
    rig_factory, monkeypatch
):
    rig = rig_factory()
    seed_checkpoint(rig)

    async def expired(*_args, **_kwargs):
        raise TimeoutError

    monkeypatch.setattr(
        newsletter_workflow_engine.WorkflowEngine, "step", expired
    )
    assert await rig.pipeline.collect_next()
    assert_partial_publication(rig)


@pytest.mark.asyncio
async def test_busy_render_queue_preserves_the_frozen_tail_for_reentry(
    rig_factory, monkeypatch
):
    rig = rig_factory(expired=True)
    seed_checkpoint(rig)
    run_id = rig.run["id"]

    def full(*_args, **_kwargs):
        raise store.StoreError("busy", "synthetic full queue")

    with monkeypatch.context() as patch:
        patch.setattr(rig.store, "prepare", full)
        assert await rig.pipeline.collect_next()
    assert rig.runs.get(run_id)["state"] == "collecting"
    frozen = rig.publications.get_publication(run_id)
    assert frozen is not None
    status = rig.pipeline.repository.get(run_id)
    assert rig.pipeline.finish_graph(rig.run, rig.definition, status)
    assert_partial_publication(rig)
    assert rig.publications.get_publication(run_id) == frozen


def test_interrupted_workflow_queues_again_and_keeps_a_terminal_request_key(
    rig_factory,
):
    rig = rig_factory()
    run_id = rig.run["id"]
    assert rig.runs.claim()
    rig.runs.recover()
    assert rig.runs.get(run_id)["state"] == "queued"
    rig.runs.update(run_id, state="blocked", error_code="workflow_deadline")
    repeated = rig.runs.start(
        rig.request, rig.instructions, workflow_snapshot=rig.snapshot
    )
    assert (repeated["id"], repeated["state"]) == (run_id, "blocked")


@pytest.mark.asyncio
async def test_expired_budget_publishes_saved_brief_without_models(
    rig_factory,
):
    rig = rig_factory(expired=True)
    seed_checkpoint(rig)
    frozen = copy.deepcopy(rig.snapshot)
    assert await rig.pipeline.collect_next()
    assert_partial_publication(rig)
    assert rig.runs.workflow_snapshot(rig.run["id"]) == frozen
    assert not rig.pipeline.repository.attempts(rig.run["id"])


@pytest.mark.asyncio
@pytest.mark.parametrize("has_unapproved_result", [False, True])
async def test_unverified_content_remains_blocked_without_mail(
    rig_factory, has_unapproved_result
):
    rig = rig_factory(expired=True)
    if has_unapproved_result:
        seed_checkpoint(rig, approved=False)
    else:
        rig.publications.save_plan(
            rig.run["id"], tests_support_publication.DAY, rig.tasks
        )
    assert await rig.pipeline.collect_next()
    run = rig.runs.get(rig.run["id"])
    assert run["state"] == "blocked"
    assert run["error_code"] == "no_publishable_content"
    assert not run["edition_id"]
    assert rig.publications.get_publication(run["id"]) is None
    assert (
        rig.store.db.execute("SELECT COUNT(*) FROM editions").fetchone()[0] == 0
    )
    assert rig.store.db.execute("SELECT COUNT(*) FROM sends").fetchone()[0] == 0
    assert len(rig.publications.pending_history("2026-09-07")) == 3


@pytest.mark.asyncio
async def test_a_local_publication_is_reserved_once(
    rig_factory,
):
    rig = rig_factory(expired=True)
    seed_checkpoint(rig)
    assert await rig.pipeline.collect_next()
    edition, _ = assert_partial_publication(rig)
    assert await rig.worker.step()  # Frozen edition rendering, no model.
    ready = rig.store.get(edition["id"])
    assert ready["state"] == "ready"
    assert rig.pipeline.advance()
    run = rig.runs.get(rig.run["id"])
    assert run["state"] == "ready", run
    requested = {
        "id": ready["id"],
        "request_key": "send-test",
        "expected_render_hash": ready["rendered"]["render_hash"],
    }
    assert rig.store.reserve_send(requested)[1]
    assert not rig.store.reserve_send(requested)[1]
    assert rig.store.db.execute("SELECT COUNT(*) FROM sends").fetchone()[0] == 1
    assert rig.runs.get(rig.run["id"])["state"] == "ready"


@pytest.mark.asyncio
async def test_frozen_publication_reentry_rejects_late_content(
    rig_factory,
):
    rig = rig_factory(expired=True)
    seed_checkpoint(rig)
    assert await rig.pipeline.collect_next()
    edition, original = assert_partial_publication(rig)
    frozen_hash = contracts.content_hash(original)
    rig.pipeline.publish_available(
        rig.runs.get(rig.run["id"]), rig.definition, reason="completed"
    )
    again = rig.runs.get(rig.run["id"])
    assert again["edition_id"] == edition["id"]
    assert (
        contracts.content_hash(rig.publications.get_publication(rig.run["id"]))
        == frozen_hash
    )
    assert (
        rig.runs.start(
            rig.request, rig.instructions, workflow_snapshot=rig.snapshot
        )["id"]
        == rig.run["id"]
    )
    assert (
        rig.store.db.execute("SELECT COUNT(*) FROM editions").fetchone()[0] == 1
    )
    assert not rig.pipeline.repository.attempts(rig.run["id"])
    with pytest.raises(store.StoreError):
        rig.publications.save(
            rig.run["id"],
            rig.tasks[0],
            "deep",
            tests_support_publication.result(mode="deep"),
            issue_date=tests_support_publication.DAY,
        )


@pytest.mark.asyncio
async def test_stored_legacy_recipe_run_is_retired_not_resumed(rig_factory):
    rig = rig_factory(legacy=True)
    seed_checkpoint(rig)
    frozen = copy.deepcopy(rig.runs.workflow_snapshot(rig.run["id"]))
    assert await rig.pipeline.collect_next()
    run = rig.runs.get(rig.run["id"])
    assert (run["state"], run["error_code"]) == (
        "blocked",
        pipeline.RETIRED_WORKFLOW,
    )
    assert not run["edition_id"]
    assert rig.publications.get_publication(run["id"]) is None
    assert not rig.pipeline.repository.attempts(rig.run["id"])
    # The stored receipt stays readable.
    assert rig.runs.workflow_snapshot(rig.run["id"]) == frozen
    assert rig.pipeline.receipt(rig.run["id"])["workflow"]["id"] == (
        "daily-newsletter"
    )


@pytest.mark.asyncio
async def test_interrupted_handler_checkpoint_remains_publishable(
    rig_factory, monkeypatch
):
    rig = rig_factory()
    rig.publications.save_plan(
        rig.run["id"], tests_support_publication.DAY, rig.tasks
    )
    checked = tests_support_publication.result()
    calls = []

    async def interrupted_after_checkpoint(self, **kwargs):
        calls.append(kwargs["task"]["id"])
        assert kwargs["is_fixture"] is True
        kwargs["on_checkpoint"](checked)
        # The review was already approved and durably saved before a later
        # optional component/provider operation stopped completing.
        raise TimeoutError()

    monkeypatch.setattr(
        story_editor.StoryEditor, "prepare", interrupted_after_checkpoint
    )
    nodes = story_nodes.StoryNodes(
        rig.store, rig.definition, editor.MockEditor(), rig.path / "jobs"
    )
    context = newsletter_workflow_engine.NodeContext(
        run_id=rig.run["id"],
        node_id="briefs",
        item_id=rig.tasks[0]["id"],
        params={},
        inputs={"candidates": {"candidates": []}},
        run_inputs=rig.snapshot["inputs"],
        item=rig.tasks[0],
    )
    with pytest.raises(TimeoutError):
        await nodes.execute(
            "story_brief", context, rig.path / "story-workspace"
        )
    assert rig.publications.results(rig.run["id"]) == [checked]
    assert (
        rig.store.db.execute("SELECT COUNT(*) FROM packets").fetchone()[0] == 1
    )
    rig.pipeline.publish_available(rig.run, rig.definition, reason="deadline")
    assert_partial_publication(rig)
    assert calls == [rig.tasks[0]["id"]]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("deep_reason", "expected_error"),
    [
        ("approved", ""),
        ("invalid_output", "invalid_output"),
        ("editor_unavailable", "unavailable"),
        ("withheld", ""),
        ("confirmed_signal", ""),
    ],
)
async def test_default_graph_freezes_briefs_before_deepening_and_render(
    rig_factory, monkeypatch, deep_reason, expected_error
):
    rig = rig_factory()
    candidates = [
        {
            "id": f"candidate-{number}",
            "title": f"Synthetic discovery {number}",
            "summary": "Synthetic discovery metadata, not reviewed evidence.",
            "why_now": "Synthetic new result.",
            "url": f"https://example.org/research/{number}",
            "published_at": tests_support_publication.DAY,
        }
        for number in range(1, 4)
    ]
    calls = []

    async def synthetic_discovery(self, kind, ctx, path):
        if kind == "history":
            return {"candidates": [], "editions": [], "watchlist": []}
        if kind == "api_feed":
            return {"candidates": []}
        if kind in {"discovery", "deduplicate"}:
            return {"candidates": copy.deepcopy(candidates)}
        if kind == "selection":
            return {"research_tasks": copy.deepcopy(rig.tasks)}
        raise AssertionError(
            "Topic graph must not invoke legacy composition or "
            "whole-issue review"
        )

    async def synthetic_story(self, **kwargs):
        selected, mode = kwargs["task"], kwargs["mode"]
        number = int(selected["id"].rsplit("-", 1)[1])
        calls.append((mode, selected["id"]))
        if mode == "deep":
            assert calls[:3] == [("brief", item["id"]) for item in rig.tasks]
            assert kwargs["prior"]["mode"] == "brief"
            assert kwargs["prior"]["content"]["story_id"] == selected["id"]
            assert kwargs["packets"] == kwargs["prior"]["packets"]
        else:
            assert kwargs["prior"] is None
        assert kwargs["is_fixture"] is True
        value = tests_support_publication.result(
            number,
            mode,
            content=mode == "brief" or deep_reason == "approved",
            signal=mode == "deep" and deep_reason == "confirmed_signal",
            reason="approved" if mode == "brief" else deep_reason,
        )
        kwargs["on_checkpoint"](value)
        return value

    monkeypatch.setattr(
        newsletter_workflow_nodes.EditorialNodes, "execute", synthetic_discovery
    )
    monkeypatch.setattr(story_editor.StoryEditor, "prepare", synthetic_story)
    for _ in range(60):
        if rig.runs.get(rig.run["id"])["state"] == "ready":
            break
        assert await rig.worker.step()
    run = rig.runs.get(rig.run["id"])
    assert run["state"] == "ready", run
    # The sample configuration asks for two deep reads at most.
    assert calls == [("brief", item["id"]) for item in rig.tasks] + [
        ("deep", item["id"]) for item in rig.tasks[:2]
    ]
    assert (
        len(rig.publications.results(run["id"])) == 5
    )  # Duplicate callback/final save is idempotent.
    assert [
        result
        for result in rig.publications.results(run["id"])
        if result["mode"] == "brief"
    ] == [
        tests_support_publication.result(number, reason="approved")
        for number in range(1, 4)
    ]
    graph = rig.pipeline.repository.get(run["id"])
    assert graph["state"] == "succeeded"
    assert len(graph["nodes"]) == 9
    technical_failure = bool(expected_error)
    deep = graph["nodes"]["deep"]
    assert deep["state"] == ("skipped" if technical_failure else "succeeded")
    assert deep["degraded"] is technical_failure
    assert deep["error_code"] == (
        "partial_failure" if technical_failure else ""
    )
    deep_attempts = [
        attempt
        for attempt in rig.pipeline.repository.attempts(run["id"])
        if attempt["node_id"] == "deep"
    ]
    assert [attempt["state"] for attempt in deep_attempts] == [
        "failed" if technical_failure else "succeeded"
    ] * 2
    assert [attempt["error_code"] for attempt in deep_attempts] == [
        expected_error
    ] * 2
    progress = next(
        node
        for node in rig.pipeline.receipt(run["id"])["workflow"]["nodes"]
        if node["id"] == "deep"
    )
    assert progress["failed_items"] == (2 if technical_failure else 0)
    assert progress["error_code"] == deep["error_code"]
    edition = rig.store.get(run["edition_id"])
    assert edition["state"] == "ready"
    assert [
        story["disposition"] for story in edition["publication"]["stories"]
    ] == (
        ["deep", "deep", "brief"]
        if deep_reason == "approved"
        else ["brief"] * 3
    )
    assert edition["publication"]["mode"] == "complete"
    assert "Synthetic result 1" in edition["rendered"]["text"]
    assert "Synthetic result 2" in edition["rendered"]["text"]
    assert "Synthetic result 3" in edition["rendered"]["text"]
    assert rig.store.db.execute("SELECT COUNT(*) FROM sends").fetchone()[0] == 0
    attempts = copy.deepcopy(rig.pipeline.repository.attempts(run["id"]))
    frozen = copy.deepcopy(rig.publications.get_publication(run["id"]))
    assert not await rig.worker.step()
    assert len(calls) == 5
    assert rig.pipeline.repository.attempts(run["id"]) == attempts
    assert rig.publications.get_publication(run["id"]) == frozen


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "match", ["candidate_id", "arxiv_url", "doi_url", "identity_title"]
)
async def test_unfinished_source_survives_history_without_false_novelty(
    rig_factory, match
):
    rig = rig_factory()
    pending_candidate = workflow_content.candidate(
        title="A synthetic unfinished controlled study",
        doi="10.1234/unfinished",
        published_at=tests_support_publication.DAY,
        version="v2",
    )
    covered_candidate = workflow_content.candidate(
        title="A different synthetic already delivered deep study",
        doi="10.1234/delivered",
        url="https://arxiv.org/abs/2609.00002v2",
        published_at=tests_support_publication.DAY,
        version="v2",
    )
    for candidate in (pending_candidate, covered_candidate):
        candidate["id"] = sources.candidate_id(candidate)
    alias = {
        **pending_candidate,
        "id": "older-source-alias",
        "title": "An older alias of the unfinished study",
        "url": "https://doi.org/10.1234/unfinished",
    }
    # Alias first proves that a candidate-ID match propagates to older DOI/URL
    # identities, regardless of the order in the frozen historical snapshot.
    rig.pipeline.state.remember(
        [alias, pending_candidate, covered_candidate],
        tests_support_publication.DAY,
    )
    if match == "arxiv_url":
        source_url = "https://arxiv.org/pdf/2609.00001v2"
    elif match == "doi_url":
        source_url = "https://doi.org/10.1234/unfinished"
    else:
        source_url = "https://example.org/discovery-route"
    selected = tests_support_publication.task(
        candidate_ids=[pending_candidate["id"]]
        if match == "candidate_id"
        else ["old-selection-id"],
        source_urls=[source_url],
        question=pending_candidate["title"]
        if match == "identity_title"
        else tests_support_publication.task()["question"],
    )
    covered_task = tests_support_publication.task(
        2,
        candidate_ids=[covered_candidate["id"]],
        source_urls=[covered_candidate["url"]],
    )
    previous_tasks = [selected, covered_task]
    approved_deep = tests_support_publication.result(2, "deep")
    rig.publications.save_plan(
        "previous-issue", tests_support_publication.DAY, previous_tasks
    )
    rig.publications.save(
        "previous-issue",
        covered_task,
        "deep",
        approved_deep,
        issue_date=tests_support_publication.DAY,
    )
    previous = newsletter_workflow_publication.assemble(
        "previous-issue",
        tests_support_publication.DAY,
        previous_tasks,
        [approved_deep],
    )
    rig.publications.record_publication(
        "previous-issue",
        tests_support_publication.DAY,
        previous_tasks,
        previous,
    )
    tests_support_publication.delivery_receipt(
        rig.publications, "previous-issue", previous
    )

    next_day = "2026-09-07"
    _, snapshot = pipeline.freeze_workflow(
        settings.Settings(
            data_dir=rig.path, content_config_dir=rig.path / "config"
        ),
        rig.pipeline.state,
        next_day,
    )
    original_inputs = copy.deepcopy(snapshot["inputs"])
    assert len(snapshot["inputs"]["pending_stories"]) == 1
    assert (
        snapshot["inputs"]["pending_stories"][0]["story_id"] == selected["id"]
    )
    nodes = story_nodes.StoryNodes(
        rig.store, rig.definition, editor.MockEditor(), rig.path / "followup"
    )

    def context(node_id, inputs, item=None):
        return newsletter_workflow_engine.NodeContext(
            run_id="next-day",
            node_id=node_id,
            item_id=item["id"] if item else "",
            params={},
            inputs=inputs,
            run_inputs=snapshot["inputs"],
            item=item,
        )

    history = await nodes.execute(
        "history", context("history", {}), rig.path / "history"
    )
    assert [candidate["id"] for candidate in history["candidates"]] == [
        covered_candidate["id"]
    ]
    assert (
        history["watchlist"][0]["issue_date"] == tests_support_publication.DAY
    )
    assert "不是新发表或新版本" in history["watchlist"][0]["summary"]
    chosen = tests_support_publication.task(
        candidate_ids=[pending_candidate["id"]],
        source_urls=[pending_candidate["url"]],
    )
    engine = workflow_content.Engine(
        (
            workflow_content.discovered(pending_candidate, covered_candidate),
            {pending_candidate["url"], covered_candidate["url"]},
            True,
        ),
        (workflow_content.planned(chosen), set(), False),
    )
    nodes.content = content.ContentPreparation(engine)
    instruction = rig.instructions[0].snapshot()
    found = await nodes.execute(
        "discovery",
        context(
            "discovery",
            {"history": history, "feeds": {"candidates": []}},
            instruction,
        ),
        rig.path / "next-discovery",
    )
    assert [candidate["id"] for candidate in found["candidates"]] == [
        pending_candidate["id"]
    ]
    assert (
        found["candidates"][0]["published_at"] == tests_support_publication.DAY
    )
    assert found["candidates"][0]["version"] == "v2"
    # Ordinary same-pool deduplication is unchanged even when two discovery
    # directions both rediscover the permissible unfinished investigation.
    pool = await nodes.execute(
        "deduplicate",
        context(
            "candidates",
            {"history": history, "discovery": [found, copy.deepcopy(found)]},
        ),
        rig.path / "next-pool",
    )
    assert len(pool["candidates"]) == 1
    selected_again = await nodes.execute(
        "selection",
        context("selection", {"history": history, "candidates": pool}),
        rig.path / "next-selection",
    )
    assert selected_again["research_tasks"] == [chosen]
    assert len(engine.calls) == 2
    # Prompts show the compact index, which also drops reopened topics, and
    # the delivered deep story as a thread; deferred topics are no thread.
    for prompt, _, _, _ in engine.calls:
        assert prompt["history_untrusted"] == [
            {
                "title": covered_candidate["title"],
                "seen": tests_support_publication.DAY,
                "status": "seen",
            }
        ]
        assert [
            (thread["times"], thread["urls"])
            for thread in prompt["threads_untrusted"]
        ] == [(1, [covered_task["source_urls"][0]])]
    assert engine.calls[1][0]["candidate_threads"] == {}
    assert (
        engine.calls[1][0]["candidates_untrusted"][0]["published_at"]
        == tests_support_publication.DAY
    )
    assert snapshot["inputs"] == original_inputs

    # Only the new story recipe opts unfinished topics out of covered history.
    # The generic/legacy boundary still suppresses unchanged historical sources.
    legacy_history = await newsletter_workflow_nodes.EditorialNodes.execute(
        nodes, "history", context("history", {}), rig.path / "legacy-history"
    )
    assert len(legacy_history["candidates"]) == 3
    legacy_found = content.parse_discovery(
        workflow_content.discovered(pending_candidate),
        {pending_candidate["url"]},
        True,
        instruction["id"],
        next_day,
        history=legacy_history["candidates"],
    )
    assert legacy_found.candidates == []


@pytest.mark.asyncio
async def test_render_restart_reuses_edition_and_personal_digest(
    rig_factory, monkeypatch
):
    rig = rig_factory(expired=True)
    seed_checkpoint(rig)
    assert await rig.pipeline.collect_next()
    edition, publication = assert_partial_publication(rig)
    binding = copy.deepcopy(rig.pipeline.state.edition(edition["id"]))
    assert rig.store.claim()[0]["id"] == edition["id"]
    personal = todofy.unavailable_digest()
    rig.store.finish(edition["id"], personal_digest=personal)
    rig.store.recover()
    rig.runs.recover()
    rig.pipeline.recover()
    assert rig.store.get(edition["id"])["state"] == "queued"

    async def no_second_todofy(edition):
        raise AssertionError(
            "Completed private summary must not be regenerated on local resume"
        )

    monkeypatch.setattr(rig.worker, "personal_digest", no_second_todofy)
    assert await rig.worker.step()
    assert rig.pipeline.advance()
    ready = rig.store.get(edition["id"])
    assert ready["state"] == "ready"
    assert ready["personal_digest"] == personal
    assert rig.runs.get(rig.run["id"])["state"] == "ready"
    assert rig.pipeline.state.edition(edition["id"]) == binding
    assert rig.publications.get_publication(rig.run["id"]) == publication
    assert (
        rig.store.db.execute("SELECT COUNT(*) FROM editions").fetchone()[0] == 1
    )
    assert not rig.pipeline.repository.attempts(rig.run["id"])


@pytest.mark.asyncio
async def test_graceful_cancellation_during_render_uses_same_safe_resume_policy(
    rig_factory, monkeypatch
):
    rig = rig_factory(expired=True)
    seed_checkpoint(rig)
    assert await rig.pipeline.collect_next()
    edition, _ = assert_partial_publication(rig)
    entered = asyncio.Event()
    original = asyncio.to_thread
    personal_calls = []

    async def personal(edition):
        personal_calls.append(edition["id"])
        return todofy.unavailable_digest()

    async def paused_render(*args, **kwargs):
        entered.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(rig.worker, "personal_digest", personal)
    monkeypatch.setattr("newsletter.worker.asyncio.to_thread", paused_render)
    work = asyncio.create_task(rig.worker.step())
    await asyncio.wait_for(entered.wait(), 2)
    work.cancel()
    with pytest.raises(asyncio.CancelledError):
        await work
    assert rig.store.get(edition["id"])["state"] == "queued"
    assert "personal_digest" in rig.store.get(edition["id"])
    monkeypatch.setattr("newsletter.worker.asyncio.to_thread", original)
    assert await rig.worker.step()
    assert rig.store.get(edition["id"])["state"] == "ready"
    assert personal_calls == [edition["id"]]


@pytest.mark.parametrize("interruption", ["crash", "cancel"])
@pytest.mark.parametrize(
    "unsafe",
    [
        "legacy_policy",
        "missing_publication",
        "wrong_publication_date",
        "changed_publication",
        "changed_binding",
        "missing_evidence",
        "changed_evidence",
        "unknown_send",
        "unknown_without_row",
        "same_date_send",
        "render_already_frozen",
        "already_failed",
    ],
)
def test_render_recovery_keeps_evidence_legacy_and_send_guards(
    rig_factory, interruption, unsafe
):
    rig = rig_factory(expired=True)
    seed_checkpoint(rig)
    asyncio.run(rig.pipeline.collect_next())
    edition, _ = assert_partial_publication(rig)
    rig.store.claim()
    identifier = edition["id"]
    if unsafe == "legacy_policy":
        rig.store.db.execute(
            "UPDATE workflow_editions SET projection_required=1"
        )
    elif unsafe == "missing_publication":
        rig.store.db.execute("DELETE FROM publication_snapshots")
    elif unsafe == "wrong_publication_date":
        rig.store.db.execute(
            "UPDATE publication_snapshots SET issue_date='2026-09-07'"
        )
    elif unsafe == "changed_publication":
        rig.store.db.execute(
            "UPDATE publication_snapshots SET digest='incorrect'"
        )
    elif unsafe == "changed_binding":
        rig.store.db.execute("UPDATE workflow_editions SET editor_result='{}'")
    elif unsafe == "missing_evidence":
        rig.store.db.execute("DELETE FROM packets")
    elif unsafe == "changed_evidence":
        rig.store.db.execute("UPDATE packets SET body='{}'")
    elif unsafe == "unknown_without_row":
        # The edition records the attempt even without its send row.
        rig.store.finish(identifier, delivery_state="unknown")
    elif unsafe in {"unknown_send", "same_date_send"}:
        rig.store.db.execute(
            "INSERT INTO sends VALUES(?,?,?,?)",
            (
                tests_support_publication.DAY,
                identifier if unsafe == "unknown_send" else "other-edition",
                "test-send",
                "frozen-hash",
            ),
        )
        if unsafe == "unknown_send":
            rig.store.finish(identifier, delivery_state="unknown")
    elif unsafe == "render_already_frozen":
        rig.store.finish(
            identifier,
            rendered={
                "html": "frozen",
                "text": "frozen",
                "chart_png": "",
                "render_hash": "hash",
            },
        )
    else:
        rig.store.finish(
            identifier, state="failed", error_code="editor_invalid_result"
        )
    if interruption == "crash":
        rig.store.recover()
    else:
        rig.store.interrupt_preparation(identifier)
    rejected = rig.store.get(identifier)
    assert rejected["state"] == "failed"
    if unsafe == "unknown_send":
        assert rejected["delivery_state"] == "unknown"
    if unsafe == "already_failed":
        assert rejected["error_code"] == "editor_invalid_result"
    if unsafe == "render_already_frozen":
        assert rejected["rendered"]["render_hash"] == "hash"


THREAD_ISSUE = "2026-10-20"
THREAD_DIRECTION = {
    "id": "03-world",
    "text": "Synthetic direction",
    "digest": "a" * 64,
}


def thread_nodes(rig):
    nodes = story_nodes.StoryNodes(
        rig.store, rig.definition, editor.MockEditor(), rig.path / "threads"
    )
    return nodes, rig.path / "thread-nodes"


def thread_context(node_id, inputs, run_inputs, item=None):
    return newsletter_workflow_engine.NodeContext(
        run_id="threads",
        node_id=node_id,
        item_id=item["id"] if item else "",
        params={},
        inputs=inputs,
        run_inputs=run_inputs,
        item=item,
    )


@pytest.mark.asyncio
async def test_threads_replace_history_in_prompts_and_annotate_the_pool(
    rig_factory,
):
    nodes, workspace = thread_nodes(rig_factory())
    remembered = workflow_content.candidate(
        id="remembered",
        title="A synthetic report already pooled last week",
        url="https://example.org/remembered",
        published_at="2026-10-15",
    )
    nodes.state.remember([remembered], "2026-10-15")
    published = threads.build(
        [
            {
                "issue_date": "2026-10-16",
                "title": "合成选题",
                "candidate_ids": ["remembered"],
                "source_urls": [remembered["url"]],
            }
        ],
        {"remembered": remembered},
        THREAD_ISSUE,
    )
    key = published[0]["thread_key"]
    # An earlier follow-up already reused the key as its event_key.
    earlier = workflow_content.candidate(
        id="earlier",
        title="A synthetic first follow-up of the published event",
        url="https://example.org/earlier",
        event_key=key,
        published_at="2026-10-17",
    )
    nodes.state.remember([earlier], "2026-10-17")
    run_inputs = {
        "issue_date": THREAD_ISSUE,
        "history": nodes.state.history(THREAD_ISSUE),
        "editions": [],
        "threads": published,
        "recent_candidates": nodes.state.recent(THREAD_ISSUE),
    }
    # A new development dated the same day as the earlier follow-up: the
    # shared thread key must not make code drop it as a repeat.
    follow_up = workflow_content.candidate(
        title="A synthetic later development of the same event",
        url="https://example.org/follow-up",
        event_key=key,
        published_at="2026-10-17",
        direction="03-world",
    )
    follow_up["id"] = sources.candidate_id(follow_up)
    # Nor does it drop an undated one, or merge two in one batch; repeats
    # are still found by URL, DOI, title or a model's own event_key.
    undated = workflow_content.candidate(
        title="A synthetic undated reaction to the same event",
        url="https://example.org/undated",
        event_key=key,
        published_at="",
    )
    assert sources.deduplicate_candidates(
        [follow_up, undated, earlier], run_inputs["history"]
    ) == [follow_up, undated]
    plan = workflow_content.task(
        candidate_ids=[follow_up["id"]], source_urls=[follow_up["url"]]
    )
    engine_fake = workflow_content.Engine(
        (
            workflow_content.discovered(follow_up, remembered),
            {follow_up["url"], remembered["url"]},
            True,
        ),
        (workflow_content.planned(plan), set(), False),
    )
    nodes.content = content.ContentPreparation(engine_fake)
    history = await nodes.execute(
        "history",
        thread_context("history", {}, run_inputs),
        workspace / "history",
    )
    found = await nodes.execute(
        "discovery",
        thread_context(
            "discovery",
            {"history": history, "feeds": {"candidates": []}},
            run_inputs,
            THREAD_DIRECTION,
        ),
        workspace / "discovery",
    )
    # The full records still deduplicate: the unchanged repeat is dropped.
    assert [c["id"] for c in found["candidates"]] == [follow_up["id"]]
    pool = await nodes.execute(
        "deduplicate",
        thread_context(
            "candidates", {"history": history, "discovery": [found]}, run_inputs
        ),
        workspace / "pool",
    )
    assert pool["threads"] == {
        follow_up["id"]: {
            "thread_key": key,
            "last_published": "2026-10-16",
            "times_14d": 1,
        }
    }
    selected = await nodes.execute(
        "selection",
        thread_context(
            "selection", {"history": history, "candidates": pool}, run_inputs
        ),
        workspace / "selection",
    )
    assert selected["research_tasks"] == [plan]
    (discovery, _, rules, _), (selection, _, choice_rules, _) = (
        engine_fake.calls
    )
    index = [
        {
            "title": earlier["title"],
            "seen": "2026-10-17",
            "status": "seen",
            "event_key": key,
        },
        {
            "title": remembered["title"],
            "seen": "2026-10-15",
            "status": "seen",
        },
    ]
    for prompt in (discovery, selection):
        assert prompt["history_untrusted"] == index
        assert prompt["threads_untrusted"] == threads.prompt_threads(published)
    assert selection["candidate_threads"] == pool["threads"]
    assert "event_key逐字填它的thread_key" in rules
    assert "candidate_threads" in choice_rules
    # Unclassified runs have no change_basis field to write the change in.
    assert "在why_now写明" in rules and "change_basis" not in rules
    # Unfinished topics keep their own follow-up rule over the thread rule.
    assert "未完成调查不受本段限制" in rules
    assert "未完成调查对应的候选不受本段限制" in choice_rules
    dispositions = {
        row["id"]: row["disposition"]
        for row in nodes.state.history("2026-10-21")
    }
    assert dispositions == {
        "remembered": "seen",
        "earlier": "seen",
        follow_up["id"]: "researched",
    }


@pytest.mark.asyncio
async def test_runs_frozen_before_threads_keep_their_full_history_prompt(
    rig_factory,
):
    nodes, workspace = thread_nodes(rig_factory())
    remembered = workflow_content.candidate(
        id="remembered", url="https://example.org/remembered"
    )
    nodes.state.remember([remembered], "2026-10-15")
    nodes.state.mark(["remembered"], "watch", "legacy")
    run_inputs = {
        "issue_date": THREAD_ISSUE,
        "history": nodes.state.history(THREAD_ISSUE),
        "editions": [],
    }
    pooled = workflow_content.candidate(
        id="pooled",
        title="A synthetic pooled candidate of a legacy run",
        url="https://example.org/pooled",
    )
    plan = workflow_content.task(
        candidate_ids=["pooled"], source_urls=[pooled["url"]]
    )
    engine_fake = workflow_content.Engine(
        (workflow_content.discovered(), set(), True),
        (workflow_content.planned(plan), set(), False),
    )
    nodes.content = content.ContentPreparation(engine_fake)
    history = await nodes.execute(
        "history",
        thread_context("history", {}, run_inputs),
        workspace / "history",
    )
    assert set(history) == {"candidates", "editions", "watchlist"}
    await nodes.execute(
        "discovery",
        thread_context(
            "discovery",
            {"history": history, "feeds": {"candidates": []}},
            run_inputs,
            THREAD_DIRECTION,
        ),
        workspace / "discovery",
    )
    prompt, _, rules, _ = engine_fake.calls[0]
    assert prompt["history_untrusted"] == content.public_context(
        run_inputs["history"]
    )
    assert prompt["watchlist_untrusted"][0]["id"] == "remembered"
    assert "threads_untrusted" not in prompt
    assert "thread_key" not in rules
    await nodes.execute(
        "selection",
        thread_context(
            "selection",
            {"history": history, "candidates": {"candidates": [pooled]}},
            run_inputs,
        ),
        workspace / "selection",
    )
    selection, _, choice_rules, _ = engine_fake.calls[1]
    assert selection["history_untrusted"] == prompt["history_untrusted"]
    assert not {"threads_untrusted", "candidate_threads"} & set(selection)
    assert choice_rules == content._SELECTION


@pytest.mark.asyncio
async def test_a_pool_no_selection_judged_stays_new_for_the_next_run(
    rig_factory,
):
    nodes, workspace = thread_nodes(rig_factory())
    found = workflow_content.candidate(
        title="A synthetic vote reported on the day the model was down",
        url="https://example.org/vote",
        published_at=THREAD_ISSUE,
    )
    found["id"] = sources.candidate_id(found)
    plan = workflow_content.task(
        candidate_ids=[found["id"]], source_urls=[found["url"]]
    )

    class Down:
        async def execute(self, *_):
            raise newsletter_workflow_engine.NodeError("rate_limit")

    async def run(issue_date, model):
        nodes.content = content.ContentPreparation(model)
        run_inputs = {
            "issue_date": issue_date,
            "history": nodes.state.history(issue_date),
            "editions": [],
        }
        pool = await nodes.execute(
            "deduplicate",
            thread_context(
                "candidates",
                {
                    "history": {
                        "candidates": run_inputs["history"],
                        "editions": [],
                        "watchlist": [],
                    },
                    "discovery": [{"candidates": [found]}],
                },
                run_inputs,
            ),
            workspace / issue_date / "pool",
        )
        await nodes.execute(
            "selection",
            thread_context("selection", {"candidates": pool}, run_inputs),
            workspace / issue_date / "selection",
        )

    with pytest.raises(newsletter_workflow_engine.NodeError):
        await run(THREAD_ISSUE, Down())
    # The next day still offers it: nobody has compared it with anything yet.
    assert nodes.state.recent("2026-10-21") == []
    answer = (workflow_content.planned(plan), set(), False)
    await run("2026-10-21", workflow_content.Engine(answer))
    (known,) = nodes.state.history("2026-10-22")
    assert (known["id"], known["first_seen"], known["disposition"]) == (
        found["id"],
        "2026-10-21",
        "researched",
    )
