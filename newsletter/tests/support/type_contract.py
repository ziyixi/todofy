"""State and result edits that the annotations accept or must refuse.

Nothing imports this module: `//newsletter/checks:mypy_test` type-checks it.
mypy runs with `warn_unused_ignores`, so when an annotation stops refusing a
line below, its ignore comment is unused and that check fails.
"""

import newsletter.adapters as adapters
import newsletter.store as newsletter_store
import newsletter.types as types


def accepted(
    store: newsletter_store.Store,
    rendered: types.RenderResult,
    review: types.ReviewResult,
) -> types.EditionRecord:
    """Record a known state with frozen results."""
    store.projection_result("packet", "unknown")
    return store.finish(
        "edition", state="ready", rendered=rendered, review=review
    )


async def sent(
    mail: adapters.MailAdapter, edition: types.EditionRecord
) -> types.DeliveryResult:
    """Send a stored edition under a stable key."""
    return await mail.send(edition, "stable-key")


def misspelled_states(store: newsletter_store.Store) -> None:
    """Refuse a delivery word as a state and the reverse."""
    store.finish("edition", state="sent")  # type: ignore[arg-type]
    store.finish("edition", delivery_state="delivered")  # type: ignore[arg-type]
    store.projection_result("packet", "retry")  # type: ignore[arg-type]


def unfrozen_results() -> tuple[types.DeliveryResult, types.RenderResult]:
    """Refuse an unknown delivery and a render without its digest."""
    delivery: types.DeliveryResult = {
        "delivery_state": "delivered",  # type: ignore[typeddict-item]
        "provider_message_id": "id",
    }
    rendered: types.RenderResult = {  # type: ignore[typeddict-item]
        "html": "body",
        "text": "body",
        "chart_png": "",
    }
    return delivery, rendered
