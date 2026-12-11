"""Read private-name-v1's cases and write the real name into them, for each implementation's test.

The cases (built by PrivateName.lean, never committed) describe texts as pieces: context characters, the whole name in
a style, or a broken form of it (`head`, `tail`, `split`). Each answer is the same for any name of two or more ASCII
letters as long as no context character is one of its letters, so `render` checks that for the name it is given and
refuses otherwise. The name itself comes from the implementation under test (its own constant), never from here.

Standard library only.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

CONTRACT = "private-name-v1"
LEVELS = ("word", "substring")
STYLES = ("lower", "upper", "title", "alternating", "last-upper")


@dataclass(frozen=True)
class Case:
    id: int
    text: tuple[tuple[str, ...], ...]
    word: bool
    substring: bool

    def flags(self, level: str) -> bool:
        """Whether a scanner at `level` must flag this text."""
        if level not in LEVELS:
            raise ValueError(f"unknown level {level!r}")
        return self.word if level == "word" else self.substring


def load(path: str | Path) -> list[Case]:
    """The cases in the built cases.json."""
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if data.get("contract") != CONTRACT or not data.get("cases"):
        raise ValueError(f"{path} is not {CONTRACT}'s cases")
    return [
        Case(
            id=entry["id"],
            text=tuple(tuple(piece) for piece in entry["text"]),
            word=entry["word"],
            substring=entry["substring"],
        )
        for entry in data["cases"]
    ]


def styled(name: str, style: str) -> str:
    """The name in one of the cases' styles."""
    if style == "lower":
        return name.lower()
    if style == "upper":
        return name.upper()
    if style == "title":
        return name[:1].upper() + name[1:].lower()
    if style == "alternating":
        return "".join(char.upper() if index % 2 else char.lower() for index, char in enumerate(name))
    if style == "last-upper":
        return name[:-1].lower() + name[-1:].upper()
    raise ValueError(f"unknown style {style!r}")


def _check_name(name: str) -> None:
    if len(name) < 2 or not name.isascii() or not name.isalpha():
        raise ValueError("the cases hold for a name of two or more ASCII letters only")


def _check_context(name: str, context: str) -> None:
    if set(context.lower()) & set(name.lower()):
        raise ValueError("a context piece uses a letter of the name: the cases' answers would not hold for it")


def render(case: Case, name: str) -> str:
    """The case's text with `name` written in."""
    _check_name(name)
    out = []
    for piece in case.text:
        kind = piece[0]
        if kind == "lit":
            _check_context(name, piece[1])
            out.append(piece[1])
        elif kind == "name":
            out.append(styled(name, piece[1]))
        elif kind == "head":
            out.append(styled(name, piece[1])[:-1])
        elif kind == "tail":
            out.append(styled(name, piece[1])[1:])
        elif kind == "split":
            _check_context(name, piece[2])
            written = styled(name, piece[1])
            out.append(written[:1] + piece[2] + written[1:])
        else:
            raise ValueError(f"unknown piece {kind!r}")
    return "".join(out)


def contains(text: str, name: str) -> bool:
    """Level `substring`, with the real name: what a mask must leave none of."""
    return name.lower() in text.lower()


def mask_problem(case: Case, name: str, before: str, after: str) -> str | None:
    """Why `after` (a mask's output for `before`) breaks the contract, or None: no occurrence may be left, and a text
    without one comes back unchanged."""
    if contains(after, name):
        return "the name is still there"
    if not case.substring and after != before:
        return "a text without the name was changed"
    return None


def registry(path: str | Path) -> list[dict[str, str]]:
    """The implementations registered in implementations.json."""
    return list(json.loads(Path(path).read_text(encoding="utf-8"))["implementations"])
