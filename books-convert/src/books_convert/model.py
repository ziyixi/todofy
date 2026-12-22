"""What the steps of a conversion hand to each other: styled runs of text, printed lines and blocks of a book."""

from dataclasses import dataclass, field

Box = tuple[float, float, float, float]


@dataclass(slots=True)
class Span:
    """A run of letters in one style on one baseline."""

    x0: float
    y0: float
    x1: float
    y1: float
    base: float
    font: str
    size: float
    color: int
    text: str
    bold: bool = False
    italic: bool = False
    mono: bool = False
    math: bool = False
    raised: bool = False
    upright: bool = True
    # The left edge of every letter, kept for code only: its columns are read from them.
    edges: list[float] = field(default_factory=list)
    link: str = ""
    # Letters over and under one bar of a fraction inside a sentence carry its number, those under it negated.
    fraction: int = 0

    @property
    def box(self) -> Box:
        return (self.x0, self.y0, self.x1, self.y1)


@dataclass(slots=True)
class Line:
    """The spans that share a baseline inside one column."""

    base: float
    spans: list[Span]
    x0: float = 0
    x1: float = 0
    y0: float = 0
    y1: float = 0
    size: float = 0
    text: str = ""

    def settle(self) -> "Line":
        """Derive the line's box, its size and its words from its spans."""
        self.spans.sort(key=lambda s: s.x0)
        ink = [s for s in self.spans if s.text.strip()] or self.spans
        self.x0, self.x1 = min(left(s) for s in ink), max(s.x1 for s in ink)
        self.y0, self.y1 = min(s.y0 for s in ink), max(s.y1 for s in ink)
        weight: dict[float, int] = {}
        # Code and formulas are often set in another size than the words around them.
        words = [s for s in ink if not s.mono and not s.math]
        if sum(len(s.text.strip()) for s in words) < 4:
            words = [s for s in ink if not s.mono] or ink
        for s in words:
            weight[s.size] = weight.get(s.size, 0) + len(s.text.strip())
        self.size = max(weight, key=lambda k: (weight[k], k))
        self.text = join_spans(self.spans).strip()
        return self

    def share(self, name: str) -> float:
        """How much of the line's ink has a style: mono, math, bold or italic."""
        total = hit = 0
        for s in self.spans:
            n = len(s.text.replace(" ", ""))
            total += n
            hit += n if getattr(s, name) else 0
        return hit / total if total else 0


@dataclass(slots=True)
class Cell:
    """One cell of a table: its text as HTML, whether it heads a column, and how far it reaches."""

    html: str
    head: bool = False
    cols: int = 1
    rows: int = 1
    page: int = 0


@dataclass(slots=True)
class Block:
    """A piece of the book in reading order. `kind` says which of the fields mean something."""

    kind: str  # p, li, more (a further paragraph of a list's item), h, code, table, fig, math, cap, foot, side
    page: int
    y: float
    html: str = ""
    level: int = 0
    mark: str = ""
    x: float = 0  # the left edge of its text, measured from the column's
    right: float = 0  # how far short of the column's right edge its last line ends
    size: float = 0
    rows: list[list[Cell]] = field(default_factory=list)
    code: list[str] = field(default_factory=list)
    image: str = ""
    width: float = 0
    height: float = 0
    words: str = ""
    caption: str = ""
    page_end: int = 0
    ident: str = ""
    bottom: float = 0
    top: bool = False  # nothing of the flow stands above it in its column

    def __post_init__(self) -> None:
        self.page_end = self.page_end or self.page


def left(s: Span) -> float:
    """Where a span's ink begins: a leading blank does not count."""
    lead = len(s.text) - len(s.text.lstrip())
    if not lead or lead == len(s.text):
        return s.x0
    if s.edges:
        return s.edges[lead]
    return s.x0 + (s.x1 - s.x0) * lead / len(s.text)


def is_cjk(c: str) -> bool:
    """Letters that are set without blanks between words, with their punctuation."""
    return (
        "\u2e80" <= c <= "\u9fff" or "\uac00" > c >= "\u3000" or "\uf900" <= c <= "\ufaff" or "\uff00" <= c <= "\uffef"
    )


def join_spans(spans: list[Span]) -> str:
    """The words of neighbouring spans, with a blank where the page shows a gap and the file holds none."""
    out = ""
    prev: Span | None = None
    for s in spans:
        if (
            prev is not None
            and s.x0 - prev.x1 > 0.16 * max(s.size, 6)
            and not out.endswith(" ")
            and not s.text.startswith(" ")
        ):
            out += " "
        out += s.text
        prev = s
    return out
