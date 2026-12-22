"""Connect durable workflow steps to frozen editions without sending."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping, Sequence
import datetime
import logging
import pathlib
import time

import newsletter.collection.instructions as newsletter_collection_instructions
import newsletter.collection.repository as repository
import newsletter.collection.source_guides as source_guides
import newsletter.content_config as content_config
import newsletter.contracts as contracts
import newsletter.diagnostics as diagnostics
import newsletter.editor as newsletter_editor
import newsletter.settings as newsletter_settings
import newsletter.store as store
import newsletter.types as types
import newsletter.workflow.definition as newsletter_workflow_definition
import newsletter.workflow.engine as newsletter_workflow_engine
import newsletter.workflow.publication as workflow_publication
import newsletter.workflow.repository as newsletter_workflow_repository
import newsletter.workflow.sources as sources
import newsletter.workflow.state as newsletter_workflow_state
import newsletter.workflow.story_nodes as story_nodes
import newsletter.workflow.story_recipe as story_recipe
import newsletter.workflow.threads as workflow_threads
import newsletter.workflow.types as newsletter_workflow_types

_LOGGER = logging.getLogger(__name__)


def freeze_workflow(
    settings: newsletter_settings.Settings,
    state: newsletter_workflow_state.WorkflowState,
    issue_date: str,
    *,
    reader_feedback: Sequence[Mapping[str, object]] = (),
) -> tuple[list[newsletter_collection_instructions.Instruction], types.Payload]:
    """Freeze the recipe, sources, history and policy for one issue date.

    ``reader_feedback`` is the owner's active feedback on topic choices
    (reader_notes.valid_feedback); it is frozen only when there is some, so a
    run without feedback freezes the same inputs as before.
    """
    configuration = (
        content_config.load_active(settings.content_config_dir)
        if settings.content_config_dir
        else None
    )
    definition = (
        content_config.config_definition(configuration)
        if configuration
        else newsletter_workflow_definition.load_definition(
            settings.workflow_file
        )
    )
    # Only topic recipes run; the whole-edition legacy recipe was retired.
    story_recipe.validate_story_recipe(definition)
    instructions = (
        content_config.config_instructions(configuration["files"])
        if configuration
        else source_guides.load_discovery_instructions(settings.discovery_dir)
    )
    policy = {}
    for name in ("editorial.md", "reader-profile.md"):
        if configuration:
            policy[name] = configuration["files"]["policy/" + name]
            continue
        filename = "story-editorial.md" if name == "editorial.md" else name
        path = newsletter_editor.POLICY_DIR / filename
        if (
            path.is_symlink()
            or not path.is_file()
            or path.stat().st_size > 100_000
        ):
            raise ValueError("Invalid editorial policy")
        policy[name] = path.read_text(encoding="utf-8")
    models = content_config.run_models(settings, configuration)
    editions = [
        {
            "issue_date": e["issue_date"],
            "title": e.get("draft", {}).get("title", ""),
        }
        for e in state.store.recent_history()
    ]
    publications = workflow_publication.PublicationRepository(state.store)
    published = publications.published_stories(
        issue_date, workflow_threads.THREAD_DAYS
    )
    threads = workflow_threads.build(
        published,
        state.candidates(
            {item for story in published for item in story["candidate_ids"]}
        ),
        issue_date,
    )
    return instructions, {
        "definition": definition.snapshot(),
        "inputs": {
            "issue_date": issue_date,
            "instructions": [item.snapshot() for item in instructions],
            "history": state.history(issue_date),
            "pending_stories": publications.pending_history(issue_date),
            # Prompts read these compact views; dedup keeps the full history.
            "threads": threads,
            "recent_candidates": state.recent(issue_date),
            "editions": editions,
            "policy": policy,
            **(
                {"reader_feedback": [dict(item) for item in reader_feedback]}
                if reader_feedback
                else {}
            ),
            "started_at": datetime.datetime.now(datetime.UTC).isoformat(),
            "timeout_seconds": settings.workflow_timeout_seconds,
            "model": models.model,
            "writing_model": models.writing_model,
            **({"efforts": dict(models.efforts)} if models.efforts else {}),
            **(
                {
                    "batch": True,
                    "batch_patience_seconds": settings.batch_patience_seconds,
                }
                if settings.batch
                else {}
            ),
            **({"content_config": configuration} if configuration else {}),
        },
    }


# The last part of a batch run's budget, when no new batch wait starts and
# every pending turn reruns streamed (several streamed stages fit in it).
BATCH_STREAMED_RESERVE_SECONDS = 2400
# The widest map of the topic recipe (briefs), all submitted together.
MAX_MAP_CONCURRENCY = 12

# Finite run code for stored work the retired legacy paths would have resumed.
RETIRED_WORKFLOW = "legacy_workflow_retired"


class DagPipeline:
    """Bridge durable topic-recipe execution to frozen editions.

    Only runs frozen with a topic recipe execute. Runs of the retired legacy
    collection backend (no frozen graph) or of the whole-edition recipe keep
    their receipts for reading and preview; an unfinished one is closed with
    RETIRED_WORKFLOW instead of being resumed by code that no longer exists.
    """

    def __init__(
        self,
        runs: repository.RunRepository,
        workspace: pathlib.Path,
        *,
        editor: newsletter_editor.ModelEditor,
        packet_projection: bool = True,
    ) -> None:
        self.runs = runs
        self.workspace = workspace
        self.editor = editor
        # False when the worker skips per-packet projection (dual-database
        # Notion), so a pending packet projection will never be resolved.
        self.packet_projection = packet_projection
        self.repository = newsletter_workflow_repository.WorkflowRepository(
            runs.store
        )
        self.state = newsletter_workflow_state.WorkflowState(runs.store)
        self.publications = workflow_publication.PublicationRepository(
            runs.store
        )

    def has_priority_work(self) -> bool:
        """Keep optional Notion mirroring outside publication deadlines."""
        for run in self.runs.queued_collecting():
            snapshot = self.runs.workflow_snapshot(run["id"])
            if snapshot is not None and story_recipe.is_story_recipe(
                newsletter_workflow_definition.parse_definition(
                    snapshot["definition"]
                )
            ):
                return True
        return False

    def recover(self) -> None:
        """Recover interrupted attempts without replaying provider work."""
        self.repository.recover()

    def receipt(self, run_id: str) -> types.Payload:
        """Read collection, workflow, usage and publication receipts."""
        run = self.runs.get(run_id)
        snapshot = self.runs.workflow_snapshot(run_id)
        if snapshot is None:
            return run
        if self.repository.exists(run_id):
            run["workflow"] = self.progress(run_id)
        else:
            definition = newsletter_workflow_definition.parse_definition(
                snapshot["definition"]
            )
            run["workflow"] = {
                "id": definition.id,
                "definition_hash": definition.digest,
                "state": "queued",
                "nodes": [],
            }
        run["usage"] = self.state.usage(run_id)
        publication = self.publications.get_publication(run_id)
        if publication is not None:
            run["publication"] = publication["coverage"]
        return run

    def progress(self, run_id: str) -> types.Payload:
        """Read graph progress and its separately frozen repair continuation."""
        progress = self.graph_progress(run_id)
        repair = self.state.repair(run_id)
        if repair:
            try:
                continuation = self.graph_progress(repair["child_run_id"])
            except newsletter_workflow_repository.WorkflowError:
                definition = newsletter_workflow_definition.parse_definition(
                    repair["snapshot"]["definition"]
                )
                continuation = {
                    "id": definition.id,
                    "definition_hash": definition.digest,
                    "state": "queued",
                    "nodes": [],
                }
            progress["continuations"] = [continuation]
        return progress

    def graph_progress(self, run_id: str) -> types.Payload:
        """Describe persisted node outcomes and completed item counts."""
        run = self.repository.get(run_id)
        definition = newsletter_workflow_definition.parse_definition(
            self.repository.snapshot(run_id)["definition"]
        )
        nodes = []
        for node in definition.nodes:
            state = run["nodes"][node.id]
            nodes.append(
                {
                    "id": node.id,
                    "type": node.type,
                    "state": state["state"],
                    "completed_items": sum(
                        item["state"] == "succeeded" for item in state["items"]
                    ),
                    "failed_items": sum(
                        item["state"] in {"failed", "unknown"}
                        for item in state["items"]
                    ),
                    "error_code": state["error_code"],
                }
            )
        count = 0
        for node in definition.nodes:
            if (
                node.type == "deduplicate"
                and run["nodes"][node.id]["state"] == "succeeded"
            ):
                count = len(
                    self.repository.output(run_id, node.id)["candidates"]
                )
        return {
            "id": definition.id,
            "definition_hash": definition.digest,
            "state": run["state"],
            "nodes": nodes,
            "candidate_count": count,
            "research_count": sum(
                n["completed_items"]
                for n in nodes
                if n["type"] in {"research", "story_brief", "story_deep"}
            ),
        }

    async def collect_next(self) -> bool:
        """Advance one claimed collection run within its frozen deadline."""
        claimed = self.runs.claim(resume=True)
        if claimed is None:
            return False
        run, _ = claimed
        snapshot = self.runs.workflow_snapshot(run["id"])
        try:
            if snapshot is None or not story_recipe.is_story_recipe(
                definition := newsletter_workflow_definition.parse_definition(
                    snapshot["definition"]
                )
            ):
                self.runs.update(
                    run["id"], state="blocked", error_code=RETIRED_WORKFLOW
                )
                return True
            story_recipe.validate_story_recipe(definition)
            execution_id = run["id"]
            status = self.repository.start(
                execution_id, definition, snapshot["inputs"]
            )
            # A crash may leave completed artifacts without an edition receipt.
            # Recover that local, idempotent tail even after the model deadline.
            if self.finish_graph(run, definition, status):
                return True
            elapsed = (
                datetime.datetime.now(datetime.UTC)
                - datetime.datetime.fromisoformat(
                    snapshot["inputs"]["started_at"]
                )
            ).total_seconds()
            remaining = snapshot["inputs"]["timeout_seconds"] - elapsed
            if remaining <= 0:
                self.publish_available(
                    run, definition, reason="workflow_deadline"
                )
                return True
            # The frozen run's model, not a newly edited setting, owns this
            # attempt.
            # Runs frozen before the writing model existed use one model.
            batch = snapshot["inputs"].get("batch", False)
            editor = newsletter_editor.ModelEditor(
                self.editor.client,
                model=snapshot["inputs"]["model"],
                writing_model=snapshot["inputs"].get("writing_model"),
                # Runs frozen before efforts existed send none.
                efforts=snapshot["inputs"].get("efforts"),
                timeout_seconds=900,
                batch=batch,
                **(
                    {
                        "batch_patience_seconds": snapshot["inputs"][
                            "batch_patience_seconds"
                        ],
                        # Leave the run's tail to streamed turns so a slow
                        # queue still ends in an edition on time.
                        "batch_until": time.time()
                        + remaining
                        - BATCH_STREAMED_RESERVE_SECONDS,
                    }
                    if batch
                    else {}
                ),
            )
            handlers = story_nodes.StoryNodes(
                self.runs.store, definition, editor, self.workspace
            )
            engine = newsletter_workflow_engine.WorkflowEngine(
                self.repository,
                {node.type: handlers for node in definition.nodes},
                # Batch turns wait mostly in the provider's queue: one map's
                # items wait together.
                map_concurrency=MAX_MAP_CONCURRENCY if batch else 1,
            )
            try:
                async with asyncio.timeout(remaining):
                    await engine.step(execution_id)
            except TimeoutError:
                self.publish_available(
                    run, definition, reason="workflow_deadline"
                )
                return True
            status = self.repository.get(execution_id)
            self.finish_graph(run, definition, status)
            return True
        except asyncio.CancelledError:
            raise
        except TimeoutError:
            self.runs.update(
                run["id"], state="blocked", error_code="workflow_deadline"
            )
        except store.StoreError as error:
            if error.code != "busy":
                self.runs.update(
                    run["id"], state="failed", error_code="workflow_storage"
                )
        except Exception as exc:  # noqa: BLE001
            # Isolate this run or optional tail without logging payloads.
            diagnostics.record_failure(
                _LOGGER,
                phase="workflow_collect",
                error=exc,
                reference=run["id"],
            )
            self.runs.update(
                run["id"], state="failed", error_code="workflow_invalid_result"
            )
        return True

    def finish_graph(
        self,
        run: types.Payload,
        definition: newsletter_workflow_definition.WorkflowDefinition,
        status: newsletter_workflow_types.WorkflowRun,
    ) -> bool:
        """Finish a terminal graph using only its durable result artifacts."""
        frozen = self.publications.get_publication(run["id"])
        if frozen is not None or status["state"] in {
            "failed",
            "unknown",
            "succeeded",
        }:
            self.publish_available(
                run,
                definition,
                reason="completed"
                if status["state"] == "succeeded"
                else "research_interrupted",
            )
            return True
        return False

    def publish_available(
        self,
        run: types.Payload,
        definition: newsletter_workflow_definition.WorkflowDefinition,
        *,
        reason: str,
    ) -> None:
        """Publish approved units locally without another model pass."""
        try:
            if not self.publications.plan(run["id"]):
                raise workflow_publication.PublicationError(
                    "no_publishable_content"
                )
            snapshot = self.runs.workflow_snapshot(run["id"])
            config = (
                snapshot["inputs"].get("content_config") if snapshot else None
            )
            result = story_nodes.freeze_publication(
                self.publications,
                run["id"],
                run["issue_date"],
                reason=reason,
                max_features=config["editorial"]["max_deep"] if config else 2,
            )
        except workflow_publication.PublicationError as error:
            self.runs.update(run["id"], state="blocked", error_code=error.code)
            return
        required = adopted_packets(result["draft"], result.get("figures", ()))
        edition = self.runs.store.prepare(
            {
                "request_key": "collection:" + run["id"],
                "issue_date": run["issue_date"],
                "packet_ids": [packet["id"] for packet in result["packets"]],
            },
            workflow_binding={
                "run_id": run["id"],
                "result": {
                    "draft": result["draft"],
                    "review": result["review"],
                },
                "required_packets": required,
                "projection_required": False,
            },
        )
        self.runs.store.finish(edition["id"], publication=result["coverage"])
        self.runs.update(
            run["id"], state="editing", edition_id=edition["id"], error_code=""
        )
        try:
            self.archive_candidates(
                run, definition, required, result["packets"]
            )
        except Exception as exc:  # noqa: BLE001
            # Isolate this run or optional tail without logging payloads.
            diagnostics.record_failure(
                _LOGGER,
                phase="workflow_archive",
                error=exc,
                reference=run["id"],
            )
            self.state.archive_result(
                run["id"], error_code="candidate_archive_failed"
            )

    def archive_candidates(
        self,
        run: types.Payload,
        definition: newsletter_workflow_definition.WorkflowDefinition,
        required: list[str],
        packets: list[types.Payload],
    ) -> None:
        """Archive selected-topic provenance independently of publication."""
        node = next(
            node for node in definition.nodes if node.type == "deduplicate"
        )
        candidates = self.repository.output(run["id"], node.id)["candidates"]
        if not candidates:
            return
        source_keys = set().union(
            *(
                sources.identity_keys({"url": source["url"]})
                for packet in packets
                if packet["id"] in required
                for source in packet["content"]["sources"]
            )
        )
        used = [
            c["id"]
            for c in candidates
            if sources.identity_keys(c) & source_keys
        ]
        self.state.mark(
            used, "used", "本期正文引用关联的公开来源；不推断读者点击偏好。"
        )
        rows = [
            f"本期 {len(candidates)} 条候选。以下为发现元数据，"
            "不是已验证研究结论；邮件只采用部分深读材料。"
        ]
        for index, candidate in enumerate(candidates, 1):
            status = (
                "本期关联采用" if candidate["id"] in used else "候选/继续观察"
            )
            rows.append(
                f"{index}. [{status}] {candidate['title'][:180]}\n"
                f"{candidate['summary'][:600]}\n"
                f"为何现在关注：{candidate['why_now'][:300]}\n"
                f"见来源 {index}；发现元数据尚非结论。"
            )
        body = {
            "title": run["issue_date"] + " · 今日选题池",
            "body": "\n\n".join(rows),
            "sources": [
                {
                    "id": "candidate-" + str(i),
                    "title": c["title"][:500],
                    "url": c["url"],
                    "excerpt": "发现元数据；未在此页认证研究结论。",
                    "access_scope": "metadata",
                    "published_at": c["published_at"],
                }
                for i, c in enumerate(candidates, 1)
            ],
            "tags": ["candidate-index", "unverified", "workflow"],
        }
        contracts.validate_packet_body(body)
        packet = self.runs.store.put_packet(
            {
                "request_key": run["id"] + ":candidate-index",
                "workflow_id": "candidate-index",
                "content": body,
            },
            "workflow-index",
        )
        self.state.archive_result(run["id"], packet_id=packet["id"])

    def advance(self) -> bool:
        """Advance frozen editions through publication barriers."""
        changed = False
        for run in self.runs.active():
            if self.runs.workflow_snapshot(run["id"]) is None:
                # The retired collection backend gated these on legacy
                # Notion projection. Close them instead of waiting forever.
                self.runs.update(
                    run["id"], state="blocked", error_code=RETIRED_WORKFLOW
                )
                changed = True
                continue
            if run["state"] != "editing" or not run["edition_id"]:
                continue
            edition = self.runs.store.get(run["edition_id"])
            if edition["state"] in {"failed", "blocked"}:
                self.runs.update(
                    run["id"],
                    state=edition["state"],
                    error_code=edition.get(
                        "error_code", "workflow_editor_failed"
                    ),
                )
                changed = True
                continue
            if edition["state"] != "ready":
                continue
            binding = self.state.edition(edition["id"])
            if binding is not None and binding["projection_required"] is False:
                try:
                    self.state.assert_publishable(edition["id"])
                except store.StoreError:
                    self.runs.update(
                        run["id"],
                        state="blocked",
                        error_code="publication_evidence_invalid",
                    )
                else:
                    self.runs.update(run["id"], state="ready")
                changed = True
                continue
            # Editions frozen by the retired whole-edition recipe still gate
            # on the worker's per-packet projection of every adopted packet.
            # No real Notion adapter remains for it: the disabled policy
            # records each packet as done, and dual-database deployments skip
            # the projection entirely.
            states = self.runs.projection_states(
                binding["required_packets"] if binding else []
            )
            if not states or any(
                state in {"failed", "unknown"} for state in states
            ):
                self.runs.update(
                    run["id"],
                    state="blocked",
                    error_code="notion_projection_unconfirmed",
                )
                changed = True
            elif not self.packet_projection and any(
                state == "pending" for state in states
            ):
                # Nothing will ever project these packets, so close the run
                # like a snapshotless one instead of letting it wait forever.
                self.runs.update(
                    run["id"], state="blocked", error_code=RETIRED_WORKFLOW
                )
                changed = True
            elif all(state == "done" for state in states):
                self.runs.update(run["id"], state="ready")
                changed = True
        return changed


def adopted_packets(
    draft: types.Payload, figures: Sequence[types.Payload] = ()
) -> list[str]:
    """Return every packet cited by body text, charts or reading cards."""
    references = [
        ref
        for section in draft["sections"]
        for paragraph in section["paragraphs"]
        for ref in paragraph["citations"]
    ]
    references += [
        ref
        for chart in [
            draft.get("chart", {}),
            *(item["chart"] for item in figures),
        ]
        for point in chart.get("points", [])
        for ref in point["citations"]
    ]
    if draft.get("recommended_reading"):
        references.append(draft["recommended_reading"]["citation"])
        references.extend(
            draft["recommended_reading"].get("supporting_citations", [])
        )
    return sorted({ref.split("/", 1)[0] for ref in references})
