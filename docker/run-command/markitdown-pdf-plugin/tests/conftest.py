"""PDF fixtures built at run time, so the suite carries no binary blobs."""

import pytest
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

FONT = "Helvetica"
SIZE = 10

PROSE = "We describe the architecture and ablations of the proposed system"

# Words are drawn individually with a 2.0pt gap and no space glyphs, which is
# how the PDFs that triggered this bug are laid out. The gap sits in the window
# where the two extractors genuinely disagree: pdfplumber's default
# x_tolerance is 3pt, so it fuses the words into one token, while pdfminer's
# word_margin still resolves them. Below ~1.5pt pdfminer fuses them too and the
# fixture would no longer distinguish the extractors; above ~3pt pdfplumber
# stops fusing and the bug would not reproduce.
WORD_GAP = 2.0

TABLE_ROWS = [
    ["Model", "Acc", "F1", "Time"],
    ["base", "81.2", "0.79", "12m"],
    ["large", "84.5", "0.83", "31m"],
    ["xl", "86.1", "0.85", "64m"],
    ["xxl", "87.0", "0.86", "99m"],
    ["ours", "88.3", "0.88", "41m"],
]
_TABLE_COLUMN_X = [72, 200, 330, 460]


def _draw_table_grid(c, top=700):
    """Draw the table with ruling lines, as the reports this targets do.

    The rules are not decoration: locating a table by its lines is what lets
    its prose be separated from it. A borderless table is a documented limit
    (see the plugin README), covered by its own test below.
    """
    c.setFont(FONT, SIZE)
    for row_idx, row in enumerate(TABLE_ROWS):
        y = top - 20 * row_idx
        for x, cell in zip(_TABLE_COLUMN_X, row):
            c.drawString(x, y, cell)

    left, right = _TABLE_COLUMN_X[0] - 6, _TABLE_COLUMN_X[-1] + 60
    bottom, header = top - 20 * (len(TABLE_ROWS) - 1), top
    for y in (header + 14, header - 6, bottom - 6):
        c.line(left, y, right, y)
    for x in [c0 - 6 for c0 in _TABLE_COLUMN_X] + [right]:
        c.line(x, header + 14, x, bottom - 6)


def _draw_table(c):
    """A page the form/table classifier accepts: >=3 short-celled columns."""
    _draw_table_grid(c)
    c.showPage()


def _draw_borderless_table(c):
    """The same table with no ruling lines — the documented limit."""
    c.setFont(FONT, SIZE)
    for row_idx, row in enumerate(TABLE_ROWS):
        y = 700 - 20 * row_idx
        for x, cell in zip(_TABLE_COLUMN_X, row):
            c.drawString(x, y, cell)
    c.showPage()


def _draw_prose(c):
    """A page of prose that pdfplumber fuses and pdfminer reads correctly."""
    c.setFont(FONT, SIZE)
    x, y = 72, 700
    for word in PROSE.split():
        c.drawString(x, y, word)
        x += c.stringWidth(word, FONT, SIZE) + WORD_GAP
    c.showPage()


def _draw_table_with_prose(c):
    """A table AND prose on one page — the layout a real report actually uses.

    This page classifies as form/table, so it keeps pdfplumber. Its prose is
    therefore extracted by glyph geometry too, which is where the fusing that
    survives page-level routing comes from.
    """
    _draw_table_grid(c)
    x, y = 72, 540
    for word in PROSE.split():
        c.drawString(x, y, word)
        x += c.stringWidth(word, FONT, SIZE) + WORD_GAP
    c.showPage()


# A paper laid out the way the reports that lost their headings are: section
# titles are short lines set in a larger and/or bold face, body text is set in
# one regular face. Each entry is (text, font, size); None is a body line.
#
# Body lines are deliberately wider than 55% of the page and longer than 60
# characters, which is markitdown's own test for "paragraph, not table row" --
# a short line of several words reads to its classifier as table columns.
BOLD = "Helvetica-Bold"
_PAPER_PAGE = [
    ("A Study of Hybrid Attention", BOLD, 18),
    ("Jane Doe", FONT, 12),
    ("Abstract", BOLD, SIZE),
    ("We describe the architecture and ablations of the proposed system and report its", FONT, SIZE),
    ("results on twelve benchmarks across three model scales, with every setting released.", FONT, SIZE),
    ("1 Introduction", BOLD, 14),
    ("Large language models are trained on large corpora and evaluated on many tasks at once.", FONT, SIZE),
    ("3 epochs were enough to converge on every benchmark that we tried during this work.", FONT, SIZE),
    ("1.1 Background", BOLD, 12),
    ("Attention is computed over the full context for every token, which is quadratic in cost.", FONT, SIZE),
    # A caption set exactly like a subsection title: only the caption rule
    # keeps it out, not its typography.
    ("Figure 1: Overview of the hybrid layer stack", BOLD, 12),
    ("1.1.1 Prior Work", BOLD, SIZE),
    ("2 of the earlier systems interleave linear and full attention layers at a fixed ratio.", FONT, SIZE),
]
_PAPER_CONTINUED_PAGE = [
    ("2 Method", BOLD, 14),
    ("The model replaces three of every four attention layers with gated delta network layers.", FONT, SIZE),
    ("2.1 Training Setup", BOLD, 12),
    ("We train on a mixture of web text, code and mathematics for a total of thirty days now.", FONT, SIZE),
    ("References", BOLD, 14),
    ("[1] A. Author. A paper about attention and the many ways of computing it. Journal, 2024.", FONT, SIZE),
]

# The headings the two paper pages must convert to, in order, as (text, level).
PAPER_HEADINGS = [
    ("A Study of Hybrid Attention", 1),
    ("Abstract", 1),
    ("1 Introduction", 1),
    ("1.1 Background", 2),
    ("1.1.1 Prior Work", 3),
    ("2 Method", 1),
    ("2.1 Training Setup", 2),
    ("References", 1),
]
PAPER_BODY = [text for text, font, _ in _PAPER_PAGE + _PAPER_CONTINUED_PAGE if font == FONT and text != "Jane Doe"]

# The heading drawn above the table on a "table+heading" page.
TABLE_PAGE_HEADING = ("1.2 Results", 2)


def _draw_lines(c, lines, top=720):
    y = top
    for text, font, size in lines:
        if font == BOLD:
            y -= 10  # headings are set off by space above, as in print
        c.setFont(font, size)
        c.drawString(72, y, text)
        y -= size + 6
    c.showPage()


def _draw_paper(c):
    _draw_lines(c, _PAPER_PAGE)


def _draw_paper_continued(c):
    _draw_lines(c, _PAPER_CONTINUED_PAGE)


def _draw_table_with_heading(c):
    """A table page whose section title sits above the table.

    The page classifies as form/table, so its text comes from markitdown's
    pdfplumber renderer, not pdfminer -- the second extraction path."""
    text, _ = TABLE_PAGE_HEADING
    c.setFont(BOLD, 12)
    c.drawString(72, 740, text)
    _draw_table_grid(c)
    c.showPage()


def _build(path, pages):
    c = canvas.Canvas(str(path), pagesize=letter)
    for page in pages:
        {
            "table": _draw_table,
            "prose": _draw_prose,
            "table+prose": _draw_table_with_prose,
            "borderless+prose": _draw_borderless_table,
            "paper": _draw_paper,
            "paper-continued": _draw_paper_continued,
            "table+heading": _draw_table_with_heading,
        }[page](c)
    c.save()
    return path


@pytest.fixture
def make_pdf(tmp_path):
    """Build a PDF from a page recipe, e.g. ``make_pdf("table", "prose")``."""
    counter = iter(range(1000))

    def _make(*pages):
        return _build(tmp_path / f"fixture-{next(counter)}.pdf", pages)

    return _make
