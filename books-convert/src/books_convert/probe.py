"""Convert a made book of two pages where the service will run: the check that the image holds all it needs."""

import json
import tempfile
import threading
from pathlib import Path

import pymupdf

from books_convert.turn import Teller, convert_apart

WORDS = "The lamp stood by the window and the river ran below it all night long. "


def probe() -> int:
    """0 when the book came out whole."""
    with tempfile.TemporaryDirectory(prefix="probe-") as place:
        folder = Path(place)
        book = pymupdf.open()
        for _ in range(2):
            book.new_page().insert_textbox((72, 72, 500, 700), WORDS * 20, fontsize=11)
        book.save(folder / "file.pdf")
        (folder / "book").mkdir()
        # No shelf to tell how far it is: a probe has no network.
        teller = Teller(lambda percent: None, lambda: None)
        convert_apart(folder / "file.pdf", folder / "book", teller, threading.Event())
        said = json.loads((folder / "book/book.json").read_text())
        letters = len(WORDS.replace(" ", "")) * 40
    print(json.dumps({"event": "probe", "pages": said["pages"], "letters": said["n"]}))
    return 0 if said["pages"] == 2 and said["n"] >= letters else 1
