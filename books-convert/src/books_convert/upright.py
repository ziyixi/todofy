"""Use the same page orientation for layout and for its pictures."""

from collections import Counter

import pymupdf

_TURNS = {(1, 0): 0, (0, -1): 90, (-1, 0): 180, (0, 1): 270}


def _angle(page: pymupdf.Page) -> int:
    """A handful of marginal letters cannot override the rotation specified by the PDF."""
    votes: Counter[int] = Counter()
    for block in page.get_text("dict", flags=pymupdf.TEXT_MEDIABOX_CLIP)["blocks"]:
        for line in block.get("lines", []):
            x, y = line["dir"]
            angle = _TURNS.get((round(x), round(y)))
            if angle is not None:
                votes[angle] += sum(not c.isspace() for span in line["spans"] for c in span["text"])
    angle, count = votes.most_common(1)[0] if votes else (0, 0)
    return angle if count >= 20 else page.rotation


def turn(page: pymupdf.Page, angle: int) -> None:
    """Apply a quarter-turn to this in-memory page, including links and drawing coordinates."""
    page.set_rotation(angle)
    page.remove_rotation()


def straighten(doc: pymupdf.Document) -> dict[int, int]:
    """Record the turns to repeat when the file is opened again for rendering."""
    turned: dict[int, int] = {}
    for index, page in enumerate(doc):
        angle = _angle(page)
        if page.rotation or angle:
            turn(page, angle)
            turned[index] = angle
    return turned
