"""Shared delivery operation with durable reservations and explicit approval."""

import asyncio
import logging

import ziyixi_protos.newsletter.editorial_pb2 as editorial_pb2
import ziyixi_tracing

import newsletter.adapters as adapters
import newsletter.contracts as contracts
import newsletter.diagnostics as diagnostics
import newsletter.store as newsletter_store
import newsletter.types as types

_LOGGER = logging.getLogger(__name__)


async def send_edition(
    store: newsletter_store.Store,
    mail: adapters.MailAdapter,
    request: types.Payload,
    *,
    real_delivery: bool,
) -> types.EditionRecord:
    """Send an approved frozen edition at most once for its reservation.

    Unknown provider outcomes remain durable and cannot be blindly retried.

    Args:
        store: Sole owner of the open application database.
        mail: Selected mail provider; never constructed by this operation.
        request: Strict SendEditionRequest ProtoJSON including the exact hash.
        real_delivery: Whether fixture delivery must be rejected.

    Returns:
        The current frozen edition and its durable delivery outcome.

    Raises:
        storage.StoreError: Approval conflicts with the frozen edition/ledger.
        contracts.ContractError: The request violates the protobuf contract.
        BaseException: Cancellation/termination, after recording uncertainty.
    """
    with store.deployment.activity("delivery"):
        message = contracts.parse_message(
            request, editorial_pb2.SendEditionRequest
        )
        contracts.validate_request(message)
        value = contracts.to_dict(message)
        edition_id = value["id"]
        if real_delivery and store.get(edition_id)["is_fixture"]:
            raise newsletter_store.StoreError(
                "conflict", "Fixtures cannot be published"
            )
        edition, first = store.reserve_send(value)
        if not first:
            return edition
        try:
            async with asyncio.timeout(35):
                with ziyixi_tracing.step("edition.send", [edition_id]):
                    result = await mail.send(
                        edition, "newsletter-" + edition_id
                    )
            return store.finish(edition_id, **result)
        except adapters.AdapterError as error:
            return store.finish(
                edition_id,
                delivery_state="unknown" if error.ambiguous else "rejected",
                error_code=error.code,
            )
        except Exception as error:  # noqa: BLE001 - isolated external write outcome.
            diagnostics.record_failure(
                _LOGGER, phase="delivery", error=error, reference=edition_id
            )
            return store.finish(
                edition_id,
                delivery_state="unknown",
                error_code="delivery_unknown",
            )
        except BaseException:
            store.finish(
                edition_id,
                delivery_state="unknown",
                error_code="delivery_unknown",
            )
            raise
