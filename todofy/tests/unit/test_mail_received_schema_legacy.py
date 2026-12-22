"""The generated mail.received.v1 schema (contracts/mail-received-v1/mail-received-v1.schema.json, from
proto/mailhero/webhook/v1/mail_received.proto) against the hand-written one it replaced
(contracts/mail-received-v1/legacy/, frozen), read with Python's re: the same verdict on every document of
tests/unit/mail_cases.py (every fixture and about 9,000 mutations of them).

The hand-written schema states UUIDs and times as JSON Schema formats (`uuid`, `date-time`); the generated one keeps
both formats and adds the patterns the wire codec checks. So the verdicts are compared with format assertion on, as
the schema means them: a validator that ignores formats now also refuses, through the patterns, an ID that is not a
UUID and a time that is not RFC 3339, which Todofy always refused; it accepts nothing the hand-written schema
refused (test_without_format_assertion_the_generated_schema_only_adds_the_formats_patterns).

"Not blank" (a subject or a text) is compared character by character over all of Unicode: the hand-written \\S, read
by Python's re as str.strip() reads it, against the generated Visible, Python's whitespace written out. In
ECMAScript's dialect the two differ on U+001C-U+001F, U+0085 and U+FEFF on purpose (mail_received.proto's header);
mail-hero/cloudflare/test/contract-schema-dialect.test.mjs holds that comparison.
"""

import datetime
import functools
import json
import re
from pathlib import Path
from typing import Any

import pytest
from ziyixi_proto.wire_json import WireJsonError

from tests import mail_contract
from tests.core_constants import parse_mail_event_wire
from tests.unit import mail_cases

jsonschema = pytest.importorskip("jsonschema", reason="dev dependency jsonschema is not installed")

LEGACY = mail_contract.CONTRACT / "legacy" / "mail-received-v1.schema.json"
DOCUMENTS = mail_cases.documents()

# A format checker that asserts `date-time` and `uuid`. jsonschema's own checks date-time only with the optional
# rfc3339-validator package, and reads a UUID through Python's uuid.UUID, which also takes braces and "urn:uuid:".
FORMATS = jsonschema.FormatChecker(formats=())
RFC3339 = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt]([0-9]{2}):([0-9]{2}):([0-9]{2})(\.[0-9]+)?([Zz]|[+-][0-9]{2}:[0-9]{2})"
)
UUID = re.compile(r"[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}")


@FORMATS.checks("date-time")
def rfc3339(value: object) -> bool:
    """RFC 3339's date-time: its shape, then a real date and time of day (leap seconds aside)."""
    if not isinstance(value, str):
        return True
    match = RFC3339.fullmatch(value)
    if match is None:
        return False
    try:
        year, month, day, hour, minute, second = (int(part) for part in match.groups()[:6])
        datetime.datetime(year, month, day, hour, minute, second, tzinfo=datetime.UTC)
    except ValueError:
        return False
    return True


@FORMATS.checks("uuid")
def uuid(value: object) -> bool:
    """RFC 9562's text form, any case."""
    return not isinstance(value, str) or UUID.fullmatch(value) is not None


def validator(path: Path, formats: bool = True) -> Any:
    schema = json.loads(path.read_text())
    return jsonschema.Draft202012Validator(schema, format_checker=FORMATS if formats else None)


GENERATED = validator(mail_contract.SCHEMA)
HAND_WRITTEN = validator(LEGACY)


@functools.cache
def verdicts(path: Path, formats: bool = True) -> list[bool]:
    """The schema's verdict on each of DOCUMENTS."""
    schema = validator(path, formats)
    return [schema.is_valid(document) for _, document in DOCUMENTS]


def test_the_corpus_covers_both_verdicts():
    accepted = verdicts(mail_contract.SCHEMA)
    assert len(DOCUMENTS) > 3000
    assert accepted.count(True) > 500 and accepted.count(False) > 1000


def test_the_generated_schema_gives_the_hand_written_verdict():
    both = zip(DOCUMENTS, verdicts(mail_contract.SCHEMA), verdicts(LEGACY), strict=True)
    assert [(label, new) for (label, _), new, old in both if new != old] == []


def test_without_format_assertion_the_generated_schema_only_adds_the_formats_patterns():
    generated, hand_written = verdicts(mail_contract.SCHEMA, formats=False), verdicts(LEGACY, formats=False)
    for (label, _), new, old, asserted in zip(DOCUMENTS, generated, hand_written, verdicts(LEGACY), strict=True):
        # Only the patterns of the formats tighten it, and only on what an asserting validator refused anyway.
        assert new == old or (old and not asserted), label


@pytest.mark.parametrize("name", list(mail_cases.fixtures()))
def test_every_fixture_validates_against_both(name):
    document = mail_cases.fixtures()[name]
    # sent_at_extended_year's year 10000 is not RFC 3339 (JavaScript's toISOString() of such a Date header): a
    # validator that asserts formats refuses it in both schemas; Todofy reads it as an unknown send time.
    asserted = name != "sent_at_extended_year"
    assert GENERATED.is_valid(document) == HAND_WRITTEN.is_valid(document) == asserted
    assert validator(mail_contract.SCHEMA, formats=False).is_valid(document)
    assert validator(LEGACY, formats=False).is_valid(document)


def test_not_blank_agrees_on_every_character():
    """A subject or a text alone, over all of Unicode (lone surrogates included); inside and around text, over the
    blocks with every whitespace and control character: two classes that agree on a character agree on it anywhere."""
    legacy = json.loads(LEGACY.read_text())["properties"]["message"]["anyOf"][0]["properties"]["subject"]["pattern"]
    generated = json.loads(mail_contract.SCHEMA.read_text())["properties"]["message"]["anyOf"][0]
    pattern = re.compile(generated["properties"]["subject"]["pattern"])
    assert legacy == "\\S"
    not_blank = re.compile(legacy)
    disagree = []
    for code in range(0x110000):
        char = chr(code)
        around = code < 0x3100 or 0xFE00 <= code < 0x10000
        for text in (char, f"a{char}b", f"{char}{char}a", f"a{char}", f"{char}\n") if around else (char,):
            if bool(pattern.search(text)) != bool(not_blank.search(text)):
                disagree.append(hex(code))
    assert disagree == []


INT32_MAX = 2**31 - 1


@pytest.mark.parametrize(
    ("fixture", "field"),
    [
        ("attachments_stored_and_omitted", "size"),
        ("truncated_webhook", "original_text_bytes"),
        ("attachments_metadata_limit", "attachments_omitted_count"),
    ],
)
def test_both_schemas_accept_integers_above_int32_which_todofy_refuses(fixture, field):
    """The one known gap between the published schema and Todofy, stated in mail-received-v1.md: the IDL's integers
    are int32 and Todofy's codec refuses a larger one ("shape"), while the schema, like the hand-written one, sets no
    maximum (its meaning stays the hand-written one's). No message Mail Hero can receive (25 MiB) has such a size."""
    for value, todofy_accepts in ((INT32_MAX, True), (INT32_MAX + 1, False)):
        document = json.loads(json.dumps(mail_cases.fixtures()[fixture]))
        target = document["message"]["attachments"][0] if field == "size" else document["message"]
        assert field in target
        target[field] = value
        assert GENERATED.is_valid(document) and HAND_WRITTEN.is_valid(document), value
        try:
            parse_mail_event_wire(json.dumps(document).encode())
        except WireJsonError:
            assert not todofy_accepts, value
        else:
            assert todofy_accepts, value
