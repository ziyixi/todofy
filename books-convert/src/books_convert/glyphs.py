"""Puts right what the file says about single letters: accents printed over others, and signs taller than their font."""

import re
import unicodedata
from typing import Any

import numpy as np
import pymupdf

from books_convert.letters import TALL
from books_convert.model import Box, Span

# Accents that a file prints as letters of their own, and the marks that join the letter they stand on.
_OVER = {
    "\u02dc": "\u0303",
    "\u02c6": "\u0302",
    "\u00af": "\u0304",
    "\u02c9": "\u0304",
    "\u02d9": "\u0307",
    "\u00a8": "\u0308",
    "\u02c7": "\u030c",
    "\u02d8": "\u0306",
    "\u00b4": "\u0301",
    "\u02da": "\u030a",
    "\u20d7": "\u20d7",
}
_BIG = re.compile(
    r"(^|\+)(cmex|mtex|txex|pxex|ntxex|newtxex|euex|yhcmex|esint|lmex|msex|mathex|fourier-math-ex"
    r"|stix.*(size|integral))|math ?extension",
    re.IGNORECASE,
)
# Dots to the point in the picture that tall signs are measured on.
_SCALE = 2


def join_accents(lines: list[dict[str, Any]]) -> None:
    """Move each accent onto the letter under it, in place."""
    accents = [c for line in lines for s in line["spans"] for c in s["chars"] if c["c"] in _OVER]
    if not accents:
        return
    letters = [
        (c, s["size"])
        for line in lines
        for s in line["spans"]
        for c in s["chars"]
        if c["c"].isalpha() and c["c"] not in _OVER
    ]
    for a in accents:
        x, y = (a["bbox"][0] + a["bbox"][2]) / 2, a["origin"][1]
        best, away = None, 1e9
        for c, size in letters:
            middle = (c["bbox"][0] + c["bbox"][2]) / 2
            if (abs(middle - x) < 0.36 * size and -0.8 * size < c["origin"][1] - y < 0.9 * size) or (
                -0.8 * size < y - c["origin"][1] < 0.2 * size and abs(middle - x) < 0.36 * size
            ):
                far = abs(middle - x) + 0.3 * abs(c["origin"][1] - y)
                if far < away:
                    best, away = c, far
        if best is not None:
            base = {"\u0131": "i", "\u0237": "j"}.get(best["c"], best["c"])
            best["c"] = unicodedata.normalize("NFC", base + _OVER[a["c"]])
            a["c"] = ""


def name_tall_signs(page: pymupdf.Page, lines: list[dict[str, Any]], flags: int) -> None:
    """Give tall signs without a meaning in the file the one their place in TeX's font has, in place."""
    unknown = [
        c for line in lines for s in line["spans"] if _BIG.search(s["font"]) for c in s["chars"] if c["c"] == "\ufffd"
    ]
    if not unknown:
        return
    codes = {}
    for block in page.get_text("rawdict", flags=flags | pymupdf.TEXT_CID_FOR_UNKNOWN_UNICODE)["blocks"]:
        for line in block.get("lines", []):
            for s in line["spans"]:
                if _BIG.search(s["font"]):
                    codes.update(
                        {(round(c["origin"][0]), round(c["origin"][1])): ord(c["c"][:1] or "\0") for c in s["chars"]}
                    )
    for c in unknown:
        c["c"] = TALL.get(codes.get((round(c["origin"][0]), round(c["origin"][1])), -1), "")


def is_big(span: Span) -> bool:
    """Whether a span is set in a font of tall brackets, sums and roots, whose boxes in the file are wrong."""
    return bool(_BIG.search(span.font))


class Ink:
    """Where a page is dark, drawn when it is first asked for."""

    def __init__(self, page: pymupdf.Page) -> None:
        self._page = page
        self._dark: np.ndarray | None = None

    @property
    def dark(self) -> np.ndarray:
        """The page as rows of dark and light dots."""
        if self._dark is None:
            pix = self._page.get_pixmap(matrix=pymupdf.Matrix(_SCALE, _SCALE), colorspace=pymupdf.csGRAY, alpha=False)
            self._dark = (
                np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.stride)[:, : pix.width] < 150
            )
        return self._dark

    def run(self, x0: float, x1: float, base: float) -> tuple[float, float] | None:
        """The rows from the first ink below `base` to the next empty one, between two edges."""
        height, width = self.dark.shape
        a = max(0, int(x0 * _SCALE) + 1)
        b = min(width, max(int(x1 * _SCALE), a + 1))
        rows = self.dark[:, a:b].any(axis=1) if b > a else np.zeros(height, dtype=bool)
        start = min(max(int(base * _SCALE), 0), height - 1)
        near = [y for y in range(start, min(start + 3 * _SCALE, height)) if rows[y]]
        if not near:
            return None
        top = low = near[0]
        while top > 0 and rows[top - 1]:
            top -= 1
        while low + 1 < height and rows[low + 1]:
            low += 1
        return top / _SCALE, (low + 1) / _SCALE

    def trim(self, box: Box, pad: float = 1.5) -> Box:
        """The box without its empty edges."""
        x, y = max(0, int(box[0] * _SCALE)), max(0, int(box[1] * _SCALE))
        part = self.dark[y : int(box[3] * _SCALE) + 1, x : int(box[2] * _SCALE) + 1]
        rows, cols = np.flatnonzero(part.any(axis=1)), np.flatnonzero(part.any(axis=0))
        if not len(rows):
            return box
        return (
            (x + int(cols[0])) / _SCALE - pad,
            max(box[1], (y + int(rows[0])) / _SCALE - pad),
            (x + int(cols[-1]) + 1) / _SCALE + pad,
            min(box[3], (y + int(rows[-1]) + 1) / _SCALE + pad),
        )


def measure_big(ink: Ink, spans: list[Span]) -> None:
    """Read the true height of tall signs, which hang below their origin, from the ink of the page."""
    for s in spans:
        if s.upright and is_big(s) and (rows := ink.run(s.x0, s.x1, s.base)):
            s.y0, s.y1 = rows
