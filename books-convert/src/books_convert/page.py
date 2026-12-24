"""From one page of the file to its blocks."""

from collections.abc import Callable
from dataclasses import replace

from books_convert.columns import Item, edges_of, gutters, lines_between, reading_order, side_of
from books_convert.flow import Flow, Tools, contents_lines
from books_convert.formulas import cut_number, displays, mark_fractions
from books_convert.model import Block, Box, Line, Span
from books_convert.read import Page
from books_convert.shapes import sort_shapes, within, within_box
from books_convert.styles import cell_text
from books_convert.survey import is_furniture
from books_convert.tables import Table, areas, build, is_dense


def _figure(box: Box, page: Page, spans: list[Span], crop: Callable[[int, Box], str]) -> Block:
    inner = [s for s in spans if within(s, box)]
    words = " ".join(s.text.strip() for s in inner if s.text.strip())
    area = (max(0, box[0] - 3), max(0, box[1] - 3), min(page.width, box[2] + 3), min(page.height, box[3] + 3))
    return Block(
        "fig",
        page.number,
        box[1],
        image=crop(page.number, area),
        width=area[2] - area[0],
        height=area[3] - area[1],
        words=words,
        bottom=box[3],
    )


def _tables(page: Page, body: list[Span], tools: Tools) -> list[tuple[Table, Block]]:
    shapes = sort_shapes(page, tools.seen)
    out = []
    for box in areas(shapes, body, tools.seen):
        table = build(box, body, shapes, tools.seen, lambda lines: cell_text(lines, tools.seen, tools.joiner))
        if table.rows:
            out.append((table, Block("table", page.number, box[1], rows=table.rows, bottom=box[3])))
        elif box in shapes.grids or is_dense(table, tools.seen):
            # Columns that cannot be told apart are shown as they were printed.
            out.append((table, _figure(box, page, body, tools.crop)))
    return out


def _drawn_bullets(page: Page, spans: list[Span], figures: list[Box]) -> list[Span]:
    """Bullets that a book draws as small squares and disks instead of printing a sign."""
    out = []
    for d in page.drawings:
        w, h = d.box[2] - d.box[0], d.box[3] - d.box[1]
        if (
            not (1.2 < w < 7 and 0.6 < w / max(h, 0.1) < 1.7)
            or d.fill is None
            or any(within_box(d.box, f) for f in figures)
        ):
            continue
        middle = (d.box[1] + d.box[3]) / 2
        first = next(
            (s for s in spans if 1 < s.x0 - d.box[2] < 2.2 * s.size and s.y0 < middle < s.base + 1 and s.text.strip()),
            None,
        )
        if first is not None and not any(
            s.x1 > d.box[0] - 30 and s.x1 <= d.box[0] + 1 and abs(s.base - first.base) < 2 for s in spans
        ):
            out.append(
                replace(
                    first,
                    x0=d.box[0],
                    x1=d.box[2],
                    text="\u25aa",
                    link="",
                    edges=[],
                    bold=False,
                    italic=False,
                    mono=False,
                    math=False,
                )
            )
    return out


def _formulas(
    lines: list[Line], items: list[Item], cuts: list[float], page: Page, tools: Tools
) -> list[tuple[Block, list[Line]]]:
    """The formulas of each column as pictures of the page, their number set apart."""
    seen, out = tools.seen, []
    whole = seen.edges.get((page.number - 1) % 2, (72.0, 540.0))
    sides: dict[int | None, list[Line]] = {}
    for li in lines:
        sides.setdefault(side_of((li.x0, li.y0, li.x1, li.y1), cuts), []).append(li)
    for side, column in sides.items():
        if not cuts:
            column = [li for li in column if li.x1 > whole[0] and li.x0 < whole[1]]
        if not column:
            continue
        limits = [min(li.x0 for li in lines), *cuts, max(li.x1 for li in lines)]
        x0, x1 = edges_of(
            [Item((0, 0, 0, 0), line=li) for li in column],
            whole if not cuts or side is None else (limits[side], limits[side + 1]),
        )
        for box, group in displays(column, x0, x1, seen):
            words = " ".join(li.text for li in group)
            number, box = cut_number(group, box, seen)
            others = [li for li in column if li not in group]
            top = max((li.base + 0.24 * li.size for li in others if li.base < box[1] + 0.5 * li.size), default=0.0)
            foot = min(
                (li.base - 0.76 * li.size for li in others if li.base - 0.4 * li.size > box[3] - 3), default=page.height
            )
            area = (
                box[0] - 2,
                max(box[1] - 1.5, min(top, box[1] + 3)),
                box[2] + 2,
                min(box[3] + 1.5, max(foot, box[3] - 3)),
            )
            area = page.ink.trim(area)
            image = tools.crop(page.number, area)
            block = Block(
                "math",
                page.number,
                area[1],
                image=image,
                x=area[0],
                width=area[2] - area[0],
                height=area[3] - area[1],
                words=words,
                bottom=area[3],
                mark=number,
            )
            out.append((block, group))
    return out


def _hangs(span: Span, body: list[Span]) -> bool:
    """Whether a mark stands beyond the text's edge because its line ends there, as Chinese commas do."""
    if any(c.isalnum() for c in span.text):
        return False
    return any(abs(s.base - span.base) < 2 and -1 < span.x0 - s.x1 < 0.5 * span.size for s in body if s is not span)


def page_blocks(page: Page, tools: Tools) -> list[Block]:
    """The page's blocks in reading order. The page's own furniture is set apart, for the count of words."""
    seen = tools.seen
    body: list[Span] = []
    for s in page.spans:
        (page.furniture if is_furniture(seen, s, page.number - 1) else body).append(s)
    # Too little text to pick an orientation reliably. Keep the page and its searchable words together.
    if body and not any(span.upright for span in body):
        return [_figure((0, 0, page.width, page.height), page, body, tools.crop)]
    shapes = sort_shapes(replace(page, spans=body), seen)
    items: list[Item] = []
    for box in shapes.figures:
        items.append(Item(box, thing=_figure(box, page, body, tools.crop)))
        body = [s for s in body if not within(s, box)]
    for table, block in _tables(replace(page, spans=body), body, tools):
        items.append(Item(table.box, thing=block))
        taken = {id(s) for s in table.spans}
        body = [s for s in body if id(s) not in taken]
    body += _drawn_bullets(page, body, shapes.figures)
    # Sideways body text left on a mixed page counts as lost, unlike real running heads.
    body = [s for s in body if s.upright]
    mark_fractions(body, [d.box for d in page.drawings if d.plain], seen)
    cuts = gutters(body, seen, page.number)
    text = seen.edges.get((page.number - 1) % 2, (72.0, 540.0))
    # Notes in the margin keep to their own lines.
    before = any(s.x1 < text[0] - 1 for s in body)
    beside = any(s.x0 > text[1] + 1 and not _hangs(s, body) for s in body)
    margins = [] if cuts else [x for x, there in ((text[0] - 2, before), (text[1] + 2, beside)) if there]
    lines: list[Line] = lines_between(body, sorted([*cuts, *margins]), seen)
    # An index at the end looks the same, and is no contents.
    if page.number <= max(40, seen.pages // 8):
        printed = contents_lines(lines, tools.outline)
        if printed:
            page.furniture.extend(span for line in printed for span in line.spans)
            lines = [line for line in lines if line not in printed]
    for block, group in _formulas(lines, items, cuts, page, tools):
        items.append(Item((block.x, block.y, block.x + block.width, block.bottom), thing=block))
        lines = [li for li in lines if li not in group]
    items += [Item((li.x0, li.y0, li.x1, li.y1), line=li) for li in lines]
    flow = Flow(tools, page.number)
    for column in reading_order(items, cuts, page.number, seen):
        flow.column(column)
    return flow.out
