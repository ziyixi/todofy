"""The console reads one consistent story from Newsletter's own records."""

import concurrent.futures
import dataclasses
import datetime
import hashlib
import json
import sqlite3
import subprocess
import sys

import pytest
import ziyixi_proto.newsletter.ui.v1.archive_copy_pb as copy_pb
import ziyixi_proto.newsletter.ui.v1.archive_status_pb as archive_pb
import ziyixi_proto.newsletter.ui.v1.edition_pb as edition_pb
import ziyixi_proto.newsletter.ui.v1.model_call_pb as model_call_pb
import ziyixi_proto.newsletter.ui.v1.newsletter_ui_service_pb as service_pb
import ziyixi_proto.newsletter.ui.v1.overview_pb as overview_pb
import ziyixi_proto.newsletter.ui.v1.run_pb as run_pb
import ziyixi_proto.newsletter.ui.v1.source_catalog_pb as catalog_pb

import newsletter.console_api as console_api
import newsletter.console_read as console_read
import newsletter.console_views as views
import newsletter.monitoring_status as monitoring_status
import newsletter.notion_journal as notion_journal
import newsletter.settings as newsletter_settings
import newsletter.store as newsletter_store
import tests.support.console_world as console_world
import tests.support.workflow_state as workflow_state

KIND = run_pb.RunFailure_Kind
COPY = copy_pb.ArchiveCopy_State


@pytest.fixture
def world(tmp_path):
    built = console_world.build(tmp_path)
    built.store.db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    yield built
    built.close()


def _run(world, run_id):
    return world.reader.get_run(service_pb.GetRunRequest(name="runs/" + run_id))


def test_the_strip_shows_each_days_scheduled_run(world):
    overview = world.reader.overview(healthy=True)
    days = {day.issue_date: day for day in overview.days}
    assert len(overview.days) == 14
    assert overview.days[0].issue_date == "2026-10-29"
    assert days["2026-10-29"].run == "runs/" + console_world.RUN_29
    assert days["2026-10-28"].run_state == run_pb.Run_State.BLOCKED
    assert days["2026-10-28"].stop_reason == "no_publishable_content"
    assert days["2026-10-28"].failed_node == "selection"
    assert days["2026-10-28"].edition == ""
    assert (
        days["2026-10-27"].delivery_state
        == edition_pb.Delivery_State.PROVIDER_ACCEPTED
    )
    assert days["2026-10-20"] == overview_pb.DayStatus(issue_date="2026-10-20")
    # A later manual run does not take over the first page.
    assert overview.latest_run.name == "runs/" + console_world.RUN_29
    assert overview.latest_edition.kind == edition_pb.Edition_Kind.DAILY
    assert (
        overview.latest_edition.name == "editions/" + console_world.EDITION_29
    )


def test_a_replacement_run_takes_over_its_date(world):
    replacement = console_world.uid(9928)
    with world.store.transaction():
        world.store.db.execute(
            "INSERT INTO collection_runs SELECT ?, request_key||'-2',"
            " request_hash, 'collecting', json_set(body, '$.id', ?),"
            " instructions FROM collection_runs WHERE id=?",
            (replacement, replacement, console_world.RUN_28),
        )
    overview = world.reader.overview(healthy=True)
    days = {day.issue_date: day for day in overview.days}
    assert days["2026-10-28"].run == "runs/" + replacement
    assert days["2026-10-28"].run_state == run_pb.Run_State.RUNNING
    # The newest date still leads; both runs of the day are scheduled ones.
    assert overview.latest_run.name == "runs/" + console_world.RUN_29
    for run_id in (replacement, console_world.RUN_28):
        assert _run(world, run_id).trigger == run_pb.Run_Trigger.SCHEDULED


def test_the_daily_runs_are_the_strips_runs_in_short(world):
    overview = world.reader.overview(healthy=True)
    daily = world.reader.summarize_recent_days().runs
    assert [run.name for run in daily] == [
        day.run for day in overview.days if day.run
    ]
    for short in daily:
        full = world.reader.get_run(service_pb.GetRunRequest(name=short.name))
        assert short == dataclasses.replace(
            full,
            stories=tuple(
                dataclasses.replace(s, reason="") for s in full.stories
            ),
            dependencies=(),
            headlines=(),
            consensus_leads=(),
            reference=None,
            must_know_candidates=(),
        )
    ready = {run.issue_date: run for run in daily}["2026-10-27"]
    assert [n.item_count for n in ready.nodes if n.node_id == "discovery"] == [
        2
    ]
    assert [row.dropped_count for row in ready.funnel] == [7, 0]


def test_10_28_reads_as_a_selection_budget_overrun(world):
    run = _run(world, console_world.RUN_28)
    assert run.state == run_pb.Run_State.BLOCKED
    assert run.trigger == run_pb.Run_Trigger.SCHEDULED
    assert run.stop_reason == "no_publishable_content"
    assert run.failure == run_pb.RunFailure(
        node_id="selection",
        error_code="timeout",
        kind=KIND.NODE_BUDGET,
        elapsed_seconds=161.25,
        # The budget the run froze, never today's configuration.
        budget_seconds=150,
        model_call=f"runs/{console_world.RUN_28}/modelCalls/"
        + console_world.uid(7803),
    )
    nodes = {node.node_id: node for node in run.nodes}
    assert nodes["selection"].state == run_pb.RunNode_State.FAILED
    assert nodes["selection"].budget_seconds == 150
    assert nodes["story_plan"].state == run_pb.RunNode_State.PENDING
    assert nodes["discovery"].item_count == 2
    assert run.feeds == run_pb.FeedSummary(
        source_count=3,
        ok_count=2,
        failed_count=1,
        failures=(
            run_pb.SourceOutcome(
                source_id="synthetic-arxiv",
                issue_date="2026-10-28",
                code="timeout",
            ),
        ),
    )
    calls = world.reader.list_model_calls(
        service_pb.ListModelCallsRequest(parent=run.name)
    ).model_calls
    cut = calls[-1]
    assert cut.name == run.failure.model_call
    assert cut.state == model_call_pb.ModelCall_State.FAILED
    assert (cut.turn_count, cut.completed_turn_count, cut.partial) == (
        1,
        0,
        True,
    )
    # Recorded before purposes, times and failures were: absent, not zero.
    assert cut.failure_code == cut.purpose == ""
    assert cut.start_time is None and cut.router_requests == ()
    today = _run(world, console_world.RUN_29)
    budgets = {node.node_id: node.budget_seconds for node in today.nodes}
    assert budgets["selection"] == 420


def test_a_delivered_run_and_its_calls(world):
    run = _run(world, console_world.RUN_27)
    assert run.state == run_pb.Run_State.READY
    assert run.edition == "editions/" + console_world.EDITION_27
    assert run.delivery_state == edition_pb.Delivery_State.PROVIDER_ACCEPTED
    assert run.failure is None
    assert run.feeds is not None and run.feeds.seed_count == 7
    assert [s.result for s in run.stories] == ["approved", ""]
    assert run.usage == views.usage_totals(
        [dict(c) for c in _records(world, console_world.RUN_27)]
    )
    calls = world.reader.list_model_calls(
        service_pb.ListModelCallsRequest(parent=run.name)
    ).model_calls
    assert [c.purpose for c in calls] == [
        "discovery",
        "discovery",
        "selection",
        "writer",
        "reviewer",
    ]
    writer = calls[3]
    assert writer.reported_models == (console_world.REPORTED,)
    assert writer.router_requests == ("requests/" + console_world.uid(9714),)
    assert writer.start_time == "2026-10-27T14:05:31Z"
    kinds = [d.kind for d in run.dependencies]
    assert kinds == sorted(kinds)
    assert len(kinds) == 5


def test_an_unreadable_reference_is_not_a_feed_failure(world):
    def feeds(dependencies):
        return next(
            d for d in dependencies if d.kind == run_pb.Dependency_Kind.FEEDS
        )

    run = _run(world, console_world.RUN_27)
    before = (run.feeds, feeds(run.dependencies))
    overview = feeds(world.reader.overview(healthy=True).dependencies)
    reference = {
        "id": "synthetic-reference",
        "code": "http_error",
        "entries": 0,
        "accepted": 0,
        "seeds": 0,
        "truncated": False,
    }
    with world.store.transaction():
        world.store.db.execute(
            "UPDATE workflow_artifacts SET body=json_set(body,"
            "'$.sources[#]',json(?),'$.reference.source',?,"
            "'$.reference.code','http_error') "
            "WHERE node_id='feeds' AND json_type(body,'$.sources')='array'",
            (json.dumps(reference), reference["id"]),
        )
    run = _run(world, console_world.RUN_27)
    # Its own card says it is unavailable; the lead sources' counts stay.
    assert run.reference.state == run_pb.ReferenceCheck_State.UNAVAILABLE
    assert (run.feeds, feeds(run.dependencies)) == before
    assert feeds(world.reader.overview(healthy=True).dependencies) == overview


def _archive(reader):
    return reader.get_archive_status(
        service_pb.GetArchiveStatusRequest(name="archiveStatus")
    )


def _records(world, run_id):
    rows = world.store.db.execute(
        "SELECT body FROM model_usage WHERE scope_id=? ORDER BY rowid",
        (run_id,),
    ).fetchall()
    return [json.loads(row[0]) for row in rows]


def test_archived_daily_issues_show_their_leading_section(world):
    with world.store.transaction():
        world.store.db.execute(
            "UPDATE editions SET body=json_set(body,'$.draft.title',"
            "'每日简报','$.draft.sections[0].heading','合成第一篇') WHERE id=?",
            (console_world.EDITION_27,),
        )
    issue = next(
        item
        for item in _archive(world.reader).issues
        if item.edition.endswith(console_world.EDITION_27)
    )
    assert issue.title == "合成第一篇"


def test_every_state_an_archived_copy_can_have(world, tmp_path):
    editions = world.reader.list_editions(service_pb.ListEditionsRequest())
    states = {e.name.split("/")[1]: e.archive.state for e in editions.editions}
    assert states == {
        console_world.EDITION_29M: COPY.WAITING,
        console_world.EDITION_29: COPY.STORED,
        console_world.CORRECTION_27: COPY.OUTDATED,
        console_world.EDITION_27: COPY.STORED,
        console_world.EDITION_26: COPY.REMOVED,
        console_world.EDITION_25: COPY.RETRYING,
        console_world.EDITION_24: COPY.WAITING,
    }
    status = _archive(world.reader)
    assert status.enabled and not status.includes_personal
    # One issue at a time and all at once agree, and so do the counts.
    listed = {i.edition.split("/")[1]: i.copy.state for i in status.issues}
    assert listed == states
    assert [i.issue_date for i in status.issues] == sorted(
        (i.issue_date for i in status.issues), reverse=True
    )
    assert status.issue_counts == archive_pb.ArchiveCounts(
        stored_count=2,
        waiting_count=2,
        outdated_count=1,
        retrying_count=1,
        removed_count=1,
        last_store_time="2026-10-29T14:32:00Z",
    )
    assert (
        status.material_counts.stored_count,
        status.material_counts.waiting_count,
        status.material_counts.retrying_count,
    ) == (2, 1, 1)
    assert [
        (day.date, day.stored_count, day.waiting_count, day.failed_count)
        for day in status.material_days
    ] == [
        ("2026-10-29", 0, 1, 0),
        ("2026-10-28", 0, 0, 1),
        ("2026-10-27", 2, 0, 0),
    ]
    (failed,) = status.failed_materials
    assert failed.copy.error_code == "notes_archive_refused_413"
    assert failed.copy.next_retry_time == "2026-10-29T17:00:00Z"
    assert status.unprepared_count == 1
    off = console_world.build(tmp_path / "off", archive=False)
    try:
        listed = off.reader.list_editions(service_pb.ListEditionsRequest())
        assert {e.archive for e in listed.editions} == {None}
        assert not _archive(off.reader).enabled
        kinds = {
            d.kind: d.state
            for d in off.reader.overview(healthy=True).dependencies
        }
        assert (
            kinds[run_pb.Dependency_Kind.NOTES_ARCHIVE]
            == run_pb.Dependency_State.DISABLED
        )
    finally:
        off.close()


def test_a_copy_is_outdated_as_soon_as_its_issue_changes(world):
    with world.store.transaction():
        world.store.db.execute(
            "INSERT INTO notion_versions(entity_key,digest,blocks,chart) "
            "VALUES (?,'newer','[]','')",
            ("edition:" + console_world.EDITION_29,),
        )
    states = {
        issue.edition.split("/")[1]: issue.copy.state
        for issue in _archive(world.reader).issues
    }
    assert states[console_world.EDITION_29] == COPY.OUTDATED
    # The document is still there: its time stays.
    edition = world.reader.get_edition(
        service_pb.GetEditionRequest(
            name="editions/" + console_world.EDITION_29
        )
    )
    assert edition.archive == copy_pb.ArchiveCopy(
        state=COPY.OUTDATED, store_time="2026-10-29T14:32:00Z"
    )


def test_a_journal_without_the_consumers_table_is_all_waiting(world):
    with world.store.transaction():
        world.store.db.execute("DROP TABLE notes_archive")
    status = _archive(world.reader)
    assert {issue.copy.state for issue in status.issues} == {COPY.WAITING}
    assert status.material_counts.waiting_count == 4
    assert status.issue_counts.last_store_time is None


def test_edition_kinds_follow_the_journals_type_rules(world):
    journal = notion_journal.NotionJournal(world.store, include_personal=False)
    editions = world.reader.list_editions(
        service_pb.ListEditionsRequest()
    ).editions
    for edition in editions:
        identifier = edition.name.split("/")[1]
        fixture = world.store.get(identifier)["is_fixture"]
        run_id = edition.run.removeprefix("runs/")
        expected = edition_pb.Edition_Kind.DAILY
        if fixture:
            expected = edition_pb.Edition_Kind.TEST
        elif journal.is_verification(identifier):
            expected = edition_pb.Edition_Kind.CORRECTION
        elif not journal.is_daily_run(run_id, edition.issue_date):
            expected = edition_pb.Edition_Kind.TEST
        assert edition.kind == expected, identifier
    assert {e.kind for e in editions} == {
        edition_pb.Edition_Kind.DAILY,
        edition_pb.Edition_Kind.CORRECTION,
        edition_pb.Edition_Kind.TEST,
    }


def test_an_old_story_restart_still_links_its_runs(world):
    parent, child = console_world.RUN_28, console_world.RUN_29M
    workflow_state.restarted(world.store, (parent, child))
    assert _run(world, parent).replay_run == "runs/" + child
    assert _run(world, child).parent_run == "runs/" + parent
    runs = world.reader.list_runs(service_pb.ListRunsRequest()).runs
    assert [
        run.name for run in runs if run.trigger == run_pb.Run_Trigger.REPLAY
    ] == ["runs/" + child]


def test_the_full_edition_numbers_references_as_the_email_does(world):
    edition = world.reader.get_edition(
        service_pb.GetEditionRequest(
            name="editions/" + console_world.EDITION_27
        )
    )
    first = edition.sections[0].paragraphs[0]
    assert first.reference_numbers == (1, 2)
    # Untrusted text is kept as text, never interpreted.
    assert "<img src=x onerror=alert(1)>" in first.text
    assert [r.number for r in edition.references] == [1, 2, 3, 4]
    assert all(r.url.startswith("https://") for r in edition.references)
    assert edition.chart is not None
    assert edition.chart.points[1].missing_reason == "未公布"
    assert edition.recommended_reading.reference_number == 3
    assert edition.personal_digest.title == "今天与你有关"
    assert not edition.personal_digest.archive_included
    assert edition.delivery.verification_count == 1
    assert edition.config_revision == console_world.OLD_REVISION
    correction = world.reader.get_edition(
        service_pb.GetEditionRequest(
            name="editions/" + console_world.CORRECTION_27
        )
    )
    assert correction.corrected_edition == edition.name
    rendering = world.reader.get_edition_rendering(
        service_pb.GetEditionRenderingRequest(name=edition.name + "/rendering")
    )
    assert "cid:" not in rendering.html
    assert "data:image/png;base64," in rendering.html
    assert rendering.render_hash == edition.render_hash


def test_unknown_counts_and_latest_delivery_agree_with_monitoring(
    world, tmp_path
):
    overview = world.reader.overview(healthy=True)
    # The monitoring snapshot records what it saw; take it on a copy.
    copy = tmp_path / "copy.sqlite3"
    target = sqlite3.connect(copy)
    world.store.db.backup(target)
    target.close()
    store = newsletter_store.Store(copy, "live")
    try:
        observed = monitoring_status.snapshot(store)
        drain = store.deployment.status()
    finally:
        store.close()
    assert (
        overview.service.unknown_category_counts
        == (observed["unknown_by_kind"])
    )
    assert overview.service.unknown_count == sum(drain["unknown"].values())
    latest = observed["latest_delivery"]
    assert latest is not None
    assert overview.latest_delivery.delivery.update_time == views.timestamp(
        latest["time"]
    )
    assert (
        overview.latest_delivery.delivery.state
        == views.DELIVERY_STATES[latest["state"]]
    )
    assert overview.service.drain_state == (
        overview_pb.ServiceState_DrainState.ACTIVE
    )


def test_queued_and_in_flight_work_agree_with_the_gate(world):
    # Work in every state the gate counts, so a predicate that drifts from
    # drain.py changes a number here.
    db = world.store.db
    with world.store.transaction():
        db.execute(
            "UPDATE collection_runs SET state='collecting' WHERE id=?",
            (console_world.RUN_29M,),
        )
        db.execute(
            "UPDATE editions SET state='queued' WHERE id=?",
            (console_world.EDITION_24,),
        )
        db.execute(
            "UPDATE editions SET state='running' WHERE id=?",
            (console_world.EDITION_25,),
        )
        db.execute(
            "UPDATE editions SET body=json_set(body,'$.delivery_state',"
            "'submitting') WHERE id=?",
            (console_world.EDITION_26,),
        )
        db.execute(
            "INSERT INTO deployment_activities VALUES ('synthetic','run',"
            "'active')"
        )
        db.execute(
            "UPDATE workflow_attempts SET state='running' "
            "WHERE rowid=(SELECT MIN(rowid) FROM workflow_attempts)"
        )
    gate = world.store.deployment.status()
    service = world.reader.overview(healthy=True).service
    assert service.queued_count == sum(gate["queued"].values()) >= 2
    assert service.inflight_count == sum(gate["inflight"].values()) >= 4
    # The run counts stay the collection runs' own.
    assert service.running_run_count == 1


def test_a_stopping_engine_still_answers(world):
    world.store.deployment.close_admission()
    overview = world.reader.overview(healthy=False)
    assert overview.service.drain_state == (
        overview_pb.ServiceState_DrainState.DRAINING
    )
    assert not overview.service.worker_healthy
    world.store.deployment.reopen_admission()
    assert world.reader.overview(healthy=True).service.drain_state == (
        overview_pb.ServiceState_DrainState.ACTIVE
    )


def test_the_catalog_reads_the_active_bundle_and_recent_runs(world):
    catalog = world.reader.get_source_catalog(
        service_pb.GetSourceCatalogRequest(name="sourceCatalog")
    )
    assert catalog.config.state == catalog_pb.ConfigState_State.CURRENT
    assert catalog.config.revision_url.endswith(console_world.NEW_REVISION)
    assert [d.id for d in catalog.directions] == list(console_world.DIRECTIONS)
    assert catalog.directions[0].title == "AI / ML 候选发现"
    assert catalog.directions[0].latest_candidate_count == 3
    assert [s.id for s in catalog.sources][-1] == "synthetic-paused-feed"
    assert not catalog.sources[-1].enabled
    arxiv = catalog.sources[1]
    assert [o.issue_date for o in arxiv.recent] == [
        "2026-10-29",
        "2026-10-28",
        "2026-10-27",
        "2026-10-25",
        "2026-10-24",
    ]
    assert arxiv.recent[1].code == "timeout"
    assert arxiv.recent[1].entry_count is None
    selection = next(b for b in catalog.budgets if b.node_id == "selection")
    assert (selection.budget_seconds, selection.overrun_count) == (420, 1)
    assert selection.recent_max_seconds == 161.25
    assert [r.revision for r in catalog.config_history] == [
        console_world.NEW_REVISION,
        console_world.OLD_REVISION,
    ]
    assert catalog.editorial_limits["max_deep"] == 1
    assert catalog.history_candidate_count == 1


@pytest.mark.parametrize(
    "request_",
    [
        service_pb.ListRunsRequest(page_size=-1),
        service_pb.ListRunsRequest(page_token="next"),
        service_pb.ListEditionsRequest(month="2026-13"),
        service_pb.ListEditionsRequest(month="2026-1"),
        service_pb.ListEditionsRequest(month="october"),
        service_pb.SummarizeModelUsageRequest(first_issue_date="2026-10-32"),
        service_pb.SummarizeModelUsageRequest(last_issue_date="today"),
        service_pb.SummarizeModelUsageRequest(
            first_issue_date="2026-10-29", last_issue_date="2026-10-28"
        ),
        service_pb.ListModelCallsRequest(
            parent="runs/" + console_world.RUN_27, page_token="x"
        ),
    ],
)
def test_requests_outside_the_bounds_are_refused(world, request_):
    readers = {
        service_pb.ListRunsRequest: world.reader.list_runs,
        service_pb.ListEditionsRequest: world.reader.list_editions,
        service_pb.SummarizeModelUsageRequest: (
            world.reader.summarize_model_usage
        ),
        service_pb.ListModelCallsRequest: world.reader.list_model_calls,
    }
    with pytest.raises(console_read.ConsoleError, match="BAD_REQUEST"):
        readers[type(request_)](request_)


def test_every_run_is_listed_as_its_own_read_tells_it(world):
    runs = world.reader.list_runs(service_pb.ListRunsRequest()).runs
    assert len(runs) == 7
    assert runs[0].issue_date == "2026-10-29"
    listed = (
        *("name", "issue_date", "trigger", "state", "stop_reason"),
        *("create_time", "start_time", "end_time", "edition"),
        *("delivery_state", "failure", "usage"),
    )
    for run in runs:
        whole = world.reader.get_run(service_pb.GetRunRequest(name=run.name))
        # Summed in SQL here and in Python there, from the same calls.
        assert run == run_pb.Run(
            **{field: getattr(whole, field) for field in listed}
        )
    assert {run.failure.node_id for run in runs if run.failure} >= {"selection"}
    two = world.reader.list_runs(service_pb.ListRunsRequest(page_size=2))
    assert two.runs == runs[:2]


def test_a_month_of_editions_names_its_neighbours(world):
    october = world.reader.list_editions(service_pb.ListEditionsRequest())
    assert october.month == "2026-10"
    assert (october.earlier_month, october.later_month) == ("", "")
    empty = world.reader.list_editions(
        service_pb.ListEditionsRequest(month="2026-09")
    )
    assert empty.editions == ()
    assert (empty.month, empty.later_month) == ("2026-09", "2026-10")


def test_a_listed_issue_shows_each_story_with_its_source_and_chart(world):
    name = "editions/" + console_world.EDITION_27
    editions = world.reader.list_editions(service_pb.ListEditionsRequest())
    listed = next(e for e in editions.editions if e.name == name)
    whole = world.reader.get_edition(service_pb.GetEditionRequest(name=name))
    assert [s.heading for s in listed.sections] == list(listed.topics)
    for short, full in zip(listed.sections, whole.sections, strict=True):
        assert [p.text for p in short.paragraphs] == [full.paragraphs[0].text]
        assert short.reference_count == full.reference_count > 0
        assert short.lead_reference.url == full.lead_reference.url
        assert (short.lead_reference.number, short.chart.kind) == (
            0,
            full.chart.kind,
        )
    ports, model = whole.sections
    assert ports.lead_reference == whole.references[0]
    assert [p.decimal_value for p in ports.chart.points] == ["12.5", "8"]
    assert ports.chart.points[0].reference_numbers == (1,)
    assert model.chart.kind == "steps"


def test_model_calls_are_one_bounded_page(world):
    calls = world.reader.list_model_calls(
        service_pb.ListModelCallsRequest(
            parent="runs/" + console_world.RUN_27, page_size=1
        )
    )
    assert len(calls.model_calls) == 1


@pytest.mark.parametrize(
    "name", ["runs/" + console_world.uid(1), "runs/../x", "runs/a b"]
)
def test_unknown_names_are_not_found(world, name):
    with pytest.raises(console_read.ConsoleError, match="NOT_FOUND"):
        world.reader.get_run(service_pb.GetRunRequest(name=name))
    with pytest.raises(console_read.ConsoleError, match="NOT_FOUND"):
        world.reader.get_edition(
            service_pb.GetEditionRequest(
                name=name.replace("runs/", "editions/")
            )
        )


def test_usage_sums_a_range_and_draws_every_day(world):
    read = world.reader.summarize_model_usage
    week = read(
        service_pb.SummarizeModelUsageRequest(first_issue_date="2026-10-23")
    )
    assert world.reader.overview(healthy=True).week_usage == week.totals
    everything = read(service_pb.SummarizeModelUsageRequest())
    assert everything.first_issue_date == "2026-10-24"
    assert everything.last_issue_date == "2026-10-29"
    # The days are the whole history whatever the range, and add up to it.
    assert everything.days == week.days
    assert everything.totals.call_count == sum(
        day.usage.call_count for day in everything.days
    )
    # Calls recorded before purposes and times were kept their own rows.
    legacy = [
        n
        for n in everything.nodes
        if n.node_id == "selection" and not n.purpose
    ]
    assert legacy[0].timed_call_count == 0
    assert legacy[0].median_seconds is None
    day = read(
        service_pb.SummarizeModelUsageRequest(
            first_issue_date="2026-10-27", last_issue_date="2026-10-27"
        )
    )
    # Summed in SQL for the day and in Python for the range.
    (only,) = [d for d in day.days if d.issue_date == "2026-10-27"]
    assert only.usage == day.totals
    assert only.model == console_world.REPORTED


def test_a_missing_database_is_unavailable(tmp_path):
    settings = newsletter_settings.Settings(data_dir=tmp_path)
    reader = console_read.ConsoleReader(settings)
    with pytest.raises(console_read.ConsoleError, match="UNAVAILABLE"):
        reader.overview(healthy=True)


def test_a_database_without_optional_tables_reads_empty(tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    store = newsletter_store.Store(data / "newsletter.sqlite3", "mock")
    try:
        settings = newsletter_settings.Settings(data_dir=data)
        reader = console_read.ConsoleReader(
            settings,
            clock=lambda: datetime.datetime(2026, 10, 29, tzinfo=datetime.UTC),
        )
        overview = reader.overview(healthy=True)
        assert overview.latest_run is None and overview.latest_edition is None
        assert _archive(reader).issues == ()
        assert reader.list_runs(service_pb.ListRunsRequest()).runs == ()
    finally:
        store.close()


def test_routes_are_the_generated_bindings_under_the_prefix(tmp_path):
    reader = console_read.ConsoleReader(
        newsletter_settings.Settings(data_dir=tmp_path)
    )
    app = console_api.create_console_app(reader, None, lambda: True)
    routes = {
        (method, route.path)
        for route in app.routes
        for method in getattr(route, "methods", ())
    }
    assert routes == {
        ("GET", console_api.route_path(binding.path_template))
        for binding in service_pb.HTTP_BINDINGS
    }
    assert {path for _, path in routes} == {
        "/api/newsletter/v1/overview",
        "/api/newsletter/v1/runs",
        "/api/newsletter/v1/runs/{segment0}",
        "/api/newsletter/v1/runs:summarizeRecentDays",
        "/api/newsletter/v1/runs/{segment0}/modelCalls",
        "/api/newsletter/v1/runs:summarizeModelUsage",
        "/api/newsletter/v1/editions",
        "/api/newsletter/v1/editions/{segment0}",
        "/api/newsletter/v1/editions/{segment0}/rendering",
        "/api/newsletter/v1/sourceCatalog",
        "/api/newsletter/v1/archiveStatus",
    }
    assert app.openapi_url is None and app.docs_url is None


@pytest.mark.parametrize("template", ["/v1/runs", "/api/v2/runs"])
def test_only_api_v1_bindings_are_served(template):
    with pytest.raises(ValueError, match="binding prefix"):
        console_api.route_path(template)


def test_the_views_need_no_http_or_engine(tmp_path):
    subprocess.run(
        [
            sys.executable,
            "-c",
            "import newsletter.console_views, sys; "
            "assert 'fastapi' not in sys.modules; "
            "assert 'newsletter.app' not in sys.modules; "
            "assert 'newsletter.store' not in sys.modules",
        ],
        cwd=tmp_path,
        env={"PYTHONDONTWRITEBYTECODE": "1"},
        check=True,
        timeout=15,
    )


def _every_answer(reader):
    run = "runs/" + console_world.RUN_27
    edition = "editions/" + console_world.EDITION_27
    return [
        reader.overview(healthy=True),
        reader.list_runs(service_pb.ListRunsRequest()),
        reader.get_run(service_pb.GetRunRequest(name=run)),
        reader.summarize_recent_days(),
        reader.list_model_calls(service_pb.ListModelCallsRequest(parent=run)),
        reader.summarize_model_usage(service_pb.SummarizeModelUsageRequest()),
        reader.list_editions(service_pb.ListEditionsRequest()),
        reader.get_edition(service_pb.GetEditionRequest(name=edition)),
        reader.get_edition_rendering(
            service_pb.GetEditionRenderingRequest(name=edition + "/rendering")
        ),
        reader.get_source_catalog(
            service_pb.GetSourceCatalogRequest(name="sourceCatalog")
        ),
        _archive(reader),
    ]


def _state(world):
    path = world.settings.data_dir / "newsletter.sqlite3"
    files = sorted(world.settings.data_dir.iterdir())
    return (
        hashlib.sha256(path.read_bytes()).hexdigest(),
        [p.name for p in files],
        world.store.db.execute("PRAGMA data_version").fetchone()[0],
        world.store.db.execute(
            "SELECT COUNT(*) FROM deployment_activities"
        ).fetchone()[0],
        world.store.db.execute(
            "SELECT name FROM sqlite_master ORDER BY name"
        ).fetchall(),
    )


def test_reading_every_answer_changes_nothing(world):
    before = _state(world)
    _every_answer(world.reader)
    assert _state(world) == before


def test_the_connection_refuses_every_write(world):
    with world.reader.snapshot() as snap:
        assert snap.one("SELECT value FROM json_each('[1]')")[0] == 1
        for statement in (
            "INSERT INTO metadata VALUES ('x','y')",
            "UPDATE editions SET state='failed'",
            "DELETE FROM collection_runs",
            "CREATE TABLE monitoring_unknowns (x)",
            "PRAGMA journal_mode=DELETE",
            "PRAGMA query_only=OFF",
            "ATTACH DATABASE ':memory:' AS other",
        ):
            with pytest.raises(sqlite3.DatabaseError):
                snap.db.execute(statement)
    assert (
        world.store.db.execute(
            "SELECT COUNT(*) FROM metadata WHERE key='x'"
        ).fetchone()[0]
        == 0
    )


def test_reads_continue_beside_an_open_write_and_the_engines_lock(world):
    world.store.db.execute("BEGIN IMMEDIATE")
    world.store.db.execute(
        "UPDATE collection_runs SET state='failed' WHERE id=?",
        (console_world.RUN_29,),
    )
    with (
        world.store.lock,
        concurrent.futures.ThreadPoolExecutor(1) as pool,
    ):
        answers = pool.submit(_every_answer, world.reader).result(timeout=20)
    world.store.db.execute("ROLLBACK")
    assert answers[0].latest_run.state == run_pb.Run_State.READY


def test_one_answer_reads_one_snapshot(world):
    query = "SELECT COUNT(*) FROM metadata WHERE key='later'"
    with world.reader.snapshot() as snap:
        assert snap.one(query)[0] == 0
        world.store.db.execute("INSERT INTO metadata VALUES ('later','x')")
        assert snap.one(query)[0] == 0
    with world.reader.snapshot() as snap:
        assert snap.one(query)[0] == 1
