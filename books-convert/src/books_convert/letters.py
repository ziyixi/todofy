"""Letters as the file spells them, and as a reader expects them."""

import re
import unicodedata

# Ligatures and look-alikes that fonts put in place of plain letters; blanks of every width become one.
_PLAIN = str.maketrans(
    {
        "\ufb00": "ff",
        "\ufb01": "fi",
        "\ufb02": "fl",
        "\ufb03": "ffi",
        "\ufb04": "ffl",
        "\ufb05": "ft",
        "\ufb06": "st",
        "\u00a0": " ",
        "\u2002": " ",
        "\u2003": " ",
        "\u2009": " ",
        "\u200a": " ",
        "\u202f": " ",
        "\u200b": "",
        "\ufeff": "",
        "\u00ad": "-",
        "\u2010": "-",
        "\u2011": "-",
        "\ufffd": "",
        "\uffff": " ",
        "\t": " ",
        "\n": " ",
        "\r": " ",
    }
)
# Letters that Linux Libertine and its kin keep in the private range: ligatures, small capitals, old-style figures.
_PRIVATE = {
    0xE039: "ft",
    0xE03A: "ck",
    0xE03B: "ch",
    0xE03C: "tt",
    0xE048: "Qu",
    0xE049: "Th",
    0xE050: "&",
    0xE06D: "-",
    0xE0E0: "f",
}
_PRIVATE |= {0xE051 + i: chr(65 + i) for i in range(26)} | {0xE118 + i: str(i) for i in range(10)}
# The pieces of tall brackets.
_PRIVATE |= dict(
    zip(
        [*range(0xF8EB, 0xF8F5), *range(0xF8F6, 0xF8FF)],
        "\u239b\u239c\u239d\u23a1\u23a2\u23a3\u23a7\u23a8\u23a9\u23aa\u239e\u239f\u23a0\u23a4\u23a5\u23a6\u23ab\u23ac\u23ad",
        strict=True,
    )
)
# The place of a letter in TeX's font of tall signs, for files that do not say what it means.
TALL = dict(
    enumerate(
        "()[]\u230a\u230b\u2308\u2309{}\u27e8\u27e9|\u2016/\\()()[]\u230a\u230b\u2308\u2309{}\u27e8\u27e9/\\()[]\u230a\u230b\u2308\u2309{}\u27e8\u27e9/\\/\\"
    )
)
TALL |= dict(
    enumerate(
        "\u27e8\u27e9\u2294\u2294\u222e\u222e\u2299\u2299\u2295\u2295\u2297\u2297\u2211\u220f\u222b\u222a\u2229\u228e\u2227\u2228\u2211\u220f\u222b\u222a\u2229\u228e\u2227\u2228\u2210\u2210",
        0x44,
    )
)
TALL |= {0x68: "[", 0x69: "]", 0x6E: "{", 0x6F: "}", **dict.fromkeys(range(0x70, 0x75), "\u221a")}
_ACCENTS = {
    "\u00b4": "\u0301",
    "`": "\u0300",
    "\u02c6": "\u0302",
    "\u00a8": "\u0308",
    "\u02dc": "\u0303",
    "\u00b8": "\u0327",
}
_ACCENTED = re.compile("([\u00b4\u02c6\u00a8\u02dc]) ?([A-Za-z\u0131])")


def plain(text: str) -> str:
    """The text with ligatures, odd blanks and stray control letters replaced."""
    text = text.translate(_PLAIN).translate(_PRIVATE)
    text = "".join(c for c in text if c >= " " and not "\ud800" <= c <= "\uf8ff")
    if any(a in text for a in "\u00b4\u02c6\u00a8\u02dc"):
        # TeX sets an accent as its own letter in front of the one it belongs to.
        text = _ACCENTED.sub(lambda m: unicodedata.normalize("NFC", m[2].replace("\u0131", "i") + _ACCENTS[m[1]]), text)
    return text


def key(text: str) -> str:
    """What two printings of one phrase share: its letters and digits."""
    return re.sub(r"[^\w]+|_", "", unicodedata.normalize("NFKC", text)).lower()


_NUMBER = re.compile(r"^(chapter|part|appendix)?\s*([\dA-Z]{1,3}|[IVXLC]+)([.\d]*)[.:]?\s+", re.IGNORECASE)


def name_key(title: str) -> str:
    """What two printings of one heading share when only one of them carries its number."""
    return key(_NUMBER.sub("", title))


_SCRIPT = {
    "B": "\u212c",
    "E": "\u2130",
    "F": "\u2131",
    "H": "\u210b",
    "I": "\u2110",
    "L": "\u2112",
    "M": "\u2133",
    "R": "\u211b",
}
_DOUBLE = {"C": "\u2102", "H": "\u210d", "N": "\u2115", "P": "\u2119", "Q": "\u211a", "R": "\u211d", "Z": "\u2124"}
_SCRIPT_FONT = re.compile(r"(^|\+)(cmb?sy|lmmathsymbols|rsfs|txb?sy|pxsy|eus)", re.IGNORECASE)
_DOUBLE_FONT = re.compile(r"(^|\+)(msbm|bbm|dsrom|bbold)", re.IGNORECASE)


def letter_shapes(text: str, font: str) -> str:
    """Capitals of the script and double-struck fonts as the letters they show, which the file calls plain ones."""
    if _SCRIPT_FONT.search(font):
        return "".join(_SCRIPT.get(c, chr(0x1D49C + ord(c) - 65)) if "A" <= c <= "Z" else c for c in text)
    if _DOUBLE_FONT.search(font):
        return "".join(_DOUBLE.get(c, chr(0x1D538 + ord(c) - 65)) if "A" <= c <= "Z" else c for c in text)
    return text
