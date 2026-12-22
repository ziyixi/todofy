"""Remote context identity and cleanup receipts across uncertain transport."""

import contextlib

import model_router_client as models
import pytest

import newsletter.drain as drain
import newsletter.errors as errors
import newsletter.store as storage
import tests.support.editor as editors


async def test_uncertain_create_keeps_durable_identity_until_remote_close(
    tmp_path, fake_router, monkeypatch
):
    database_path = tmp_path / "newsletter.sqlite3"

    async def lost_create(request):
        raise models.ModelRouterError("UNAVAILABLE")

    monkeypatch.setattr(fake_router, "create_conversation", lost_create)
    fake_router.close_error = models.ModelRouterError("UNAVAILABLE")
    with contextlib.closing(storage.Store(database_path, "live")) as store:
        with (
            store.deployment.activity("model"),
            pytest.raises(errors.EditorError, match="unavailable"),
        ):
            await editors.live_editor(
                tmp_path, open_patience_seconds=0.05, open_retry_seconds=0.02
            ).execute("{}", {}, "synthetic", tmp_path / "workspace")
        names = store.db.execute(
            "SELECT name,close_request_id FROM deployment_model_contexts "
            "WHERE state='open'"
        ).fetchall()
        # Each opening tried keeps its own identity: any may have been lost
        # on the way back rather than refused.
        assert len(names) > 1
        store.deployment.begin("release")
        with pytest.raises(drain.DrainError, match="deployment_busy"):
            store.deployment.freeze("release")

    with contextlib.closing(storage.Store(database_path, "live")) as store:
        store.deployment.recover()
        with pytest.raises(drain.DrainError, match="deployment_busy"):
            store.deployment.freeze("release")
        fake_router.close_error = None
        await store.deployment.confirm_closing(fake_router)
        assert not store.deployment.freeze("release")["busy"]


async def test_pending_cleanup_cannot_release_drain(
    tmp_path, fake_router, monkeypatch
):
    with contextlib.closing(
        storage.Store(tmp_path / "newsletter.sqlite3", "live")
    ) as store:
        with store.deployment.activity("model"):
            name = "conversations/synthetic-context"
            drain.register_model_context(name)
            drain.mark_uncertain()

        async def still_open(request):
            raise models.ModelRouterError("FAILED_PRECONDITION")

        monkeypatch.setattr(fake_router, "close_conversation", still_open)
        store.deployment.recover()
        await store.deployment.confirm_closing(fake_router)
        store.deployment.begin("release")
        with pytest.raises(drain.DrainError, match="deployment_busy"):
            store.deployment.freeze("release")
        # Its work died with the process, whatever became of the context.
        monkeypatch.undo()
        await store.deployment.confirm_closing(fake_router)
        frozen = store.deployment.freeze("release")
        assert frozen["unknown"]["interrupted_activities"] == 1
