"""Recover Markdown section headings from a PDF's typography.

Neither extractor this plugin routes to emits a heading: pdfminer's
``extract_text`` and markitdown's pdfplumber form renderer both produce plain
lines, so a report's ``2.1 Attention`` arrives as body text. Anything that
navigates the Markdown by its ``#`` lines -- a heading map, a chapter slicer --
then sees one undivided document.

The PDF still carries the signal: a section title is a short line set in a
face noticeably larger and/or bolder than the body. This module turns that
into headings in three steps, each separately testable:

1. :func:`classify_line` -- one line's text and font metrics -> is this a
   plausible heading, and how is it numbered. Pure.
2. :func:`find_headings` -- every run of the document -> headings with levels.
   Pure; needs the whole document because "body size" and "the style the
   numbered sections use" are document-wide facts.
3. :func:`mark_headings` -- prefix the matching lines of a page's extracted
   text with ``#``. Pure, and touches nothing else.

:func:`page_runs` is the only part that reads a PDF.

Throughout, a missed heading is preferred to a false one: a heading in the
middle of a paragraph cuts a chapter in two, while a missed one only leaves two
chapters joined -- which is where the document started.
"""

from __future__ import annotations

import re
from collections import Counter
from dataclasses import dataclass, replace
from typing import Any, Iterable, Sequence

# Typography thresholds -------------------------------------------------------
#
# LARGER: section titles in the common house styles sit at 1.2x the body or
# more (LaTeX article: 14.4/12 over 10pt; Word: 13-16 over 11pt). 1.15 admits
# those and stays clear of the rounding noise between two runs of body text.
_LARGER_RATIO = 1.15
# BOLD at body size counts down to this ratio: LaTeX sets "Abstract" in bold
# \small (0.9x), and a bold run a little smaller than the body is still a
# title, not a footnote.
_BOLD_MIN_RATIO = 0.85
# A title is "clearly the largest text on page 1" when it beats the next size
# on that page by this margin -- otherwise it is just one of several big lines.
_TITLE_MARGIN = 1.1
# Wrapped headings: consecutive same-style lines this close (in units of the
# font size, top to top) are one heading set over several lines. Single line
# spacing is ~1.2; a gap of a blank line is >2.
_WRAP_SPACING = 1.6
# A heading longer than this is a paragraph set in a heading face (a pull
# quote, a bold abstract), not a title.
_MAX_HEADING_LINES = 3
_MAX_HEADING_WORDS = 15
_MAX_LEVEL = 6

# Section numbering: "2", "2.1", "2.1.1", optional trailing dot, or an appendix
# letter followed by at least one number ("A.1"). Components are at most two
# digits, so a year ("2024 Annual Report") is not read as a section number.
_NUMBERING = re.compile(r"^(?P<num>(?:[1-9]\d?|[A-Z](?=\.\d))(?:\.\d{1,2}){0,5})\.?\s+(?P<title>\S.*)$")

# Captions and labels are set in heading faces often enough to need naming.
_CAPTION = re.compile(r"^(?:fig(?:ure)?|tab(?:le)?|algorithm|listing|eq(?:uation)?|exhibit|chart|plate)\.?\s*[A-Z]?\d", re.I)

# The unnumbered titles every report reuses. Set in heading typography -- even
# bold at body size, as LaTeX sets "Abstract" -- these are headings.
_NAMED_TITLES = {
    "abstract",
    "introduction",
    "background",
    "related work",
    "conclusion",
    "conclusions",
    "discussion",
    "limitations",
    "summary",
    "executive summary",
    "references",
    "bibliography",
    "acknowledgements",
    "acknowledgments",
    "acknowledgement",
    "acknowledgment",
    "appendix",
    "appendices",
    "contents",
    "table of contents",
    "preface",
    "foreword",
}
_APPENDIX = re.compile(r"^appendix\s+[A-Z0-9]{1,2}\b", re.I)

# Font names that mean bold. The subset prefix ("ABCDEF+") is stripped first.
# Covers the Base-14 and TrueType names ("Helvetica-Bold", "Arial-BoldMT"),
# weights ("Black", "Heavy", "Semibold", "DemiBold"), URW's Times clone
# ("NimbusRomNo9L-Medi", which is LaTeX's Times bold) and Computer Modern /
# cm-super bold extended ("CMBX12", "SFBX1000").
_BOLD_FONT = re.compile(r"bold|black|heavy|demi|-medi|medium|cmbx|sfbx|cmb\d", re.I)


def is_bold_font(fontname: str) -> bool:
    return bool(_BOLD_FONT.search(fontname.split("+", 1)[-1]))


@dataclass(frozen=True)
class TextRun:
    """One line's worth of text in a single style (size + weight).

    A visual line set in two styles -- a run-in bold "Abstract." followed by
    body text, or a heading in one column beside body text in the next --
    becomes two runs, so neither style is averaged into the other.
    """

    page: int
    top: float
    x0: float
    x1: float
    text: str
    size: float
    bold: bool


@dataclass(frozen=True)
class Candidate:
    """What one line's text and metrics say about it, before document context.

    ``depth`` is the section-number depth ("2" -> 1, "2.1" -> 2) or None when
    the line is unnumbered. ``named`` marks a conventional unnumbered title.
    """

    depth: int | None
    named: bool


@dataclass(frozen=True)
class Heading:
    page: int
    text: str
    level: int
    lines: int = 1


def _is_named(text: str) -> bool:
    bare = text.rstrip(".:").strip().lower()
    return bare in _NAMED_TITLES or bool(_APPENDIX.match(text))


def classify_line(text: str, size: float, bold: bool, body_size: float) -> Candidate | None:
    """Is a line with this text and typography a plausible section title?

    Typography is necessary but never sufficient, and how much else is needed
    depends on how strong the typography is:

    - numbered, LARGER than body -> heading at any depth;
    - numbered, BOLD at body size -> heading only below the top level ("2.1",
      not "2"): LaTeX sets \\subsubsection this way, but a bold "1 Collect the
      data" in running text is far more often an emphasised list item;
    - named ("Abstract", "References") in either -> heading;
    - anything else LARGER than body -> a candidate whose fate depends on the
      document (see :func:`find_headings`); bold-only -> never.

    Body typography is never a heading however the line starts, which is what
    keeps list items, equations and table cells out.
    """
    text = " ".join(text.split())
    if not text or body_size <= 0:
        return None

    larger = size >= body_size * _LARGER_RATIO
    bolder = bold and size >= body_size * _BOLD_MIN_RATIO
    if not (larger or bolder):
        return None

    if _CAPTION.match(text) or not any(ch.isalpha() for ch in text):
        return None
    if len(text.split()) > _MAX_HEADING_WORDS or text.endswith((",", ";")):
        return None

    if _is_named(text):
        return Candidate(depth=None, named=True)

    if text.endswith(":"):
        return None

    numbered = _NUMBERING.match(text)
    if numbered:
        title = numbered.group("title")
        if not title[0].isalpha():
            return None
        depth = numbered.group("num").count(".") + 1
        if not larger and depth == 1:
            return None
        return Candidate(depth=depth, named=False)

    # A title starts with a capital (or a digit, which the numbering above
    # already handled); lowercase is a sentence fragment in a large face.
    if larger and text[0].isupper():
        return Candidate(depth=None, named=False)
    return None


def _style(run: TextRun) -> tuple[float, bool]:
    return (round(run.size, 1), run.bold)


def _body_style(runs: Sequence[TextRun]) -> tuple[float, bool]:
    """The size (and weight) carrying the most characters in the document."""
    by_size: Counter[float] = Counter()
    bold_at: Counter[float] = Counter()
    for run in runs:
        chars = sum(1 for ch in run.text if not ch.isspace())
        by_size[round(run.size, 1)] += chars
        if run.bold:
            bold_at[round(run.size, 1)] += chars
    size, chars = by_size.most_common(1)[0]
    return size, bold_at[size] * 2 > chars


def _group_wrapped(runs: Sequence[TextRun]) -> list[list[TextRun]]:
    """Group runs into blocks: a heading wrapped over several lines is one block.

    The next line of a block is a later run on the same page, in the same
    style, one line-spacing below and horizontally overlapping -- found by
    search rather than adjacency, because on a two-column page the runs of the
    other column interleave with it in reading order.
    """
    taken: set[int] = set()
    blocks: list[list[TextRun]] = []
    for i, run in enumerate(runs):
        if i in taken:
            continue
        block = [run]
        taken.add(i)
        last = run
        for j in range(i + 1, len(runs)):
            nxt = runs[j]
            if nxt.page != last.page or nxt.top - last.top > _WRAP_SPACING * last.size:
                break
            if (
                j not in taken
                and _style(nxt) == _style(last)
                and nxt.top > last.top
                and nxt.x0 < last.x1
                and last.x0 < nxt.x1
            ):
                block.append(nxt)
                taken.add(j)
                last = nxt
        blocks.append(block)
    return blocks


def find_headings(runs: Sequence[TextRun]) -> list[Heading]:
    """The document's section headings, in reading order, with levels.

    ``runs`` must be in reading order (page, then top, then x).

    LEVEL comes from section NUMBERING where there is any, not from font-size
    rank: numbering states the hierarchy outright ("2.1.1" is depth 3 however
    it is set), whereas size ranks conflate levels -- LaTeX sets
    \\subsubsection at body size, so it would rank BELOW bold body text, and a
    title, an author line or a figure label inserts phantom ranks. Size rank is
    used only where nothing better exists: for unnumbered lines, which first
    borrow the depth of numbered sections set in the same style and, in a
    document with no numbered sections at all, take the rank of their size.

    The document title -- clearly the largest text on page 1 -- is level 1, as
    is every conventional named title (Abstract, References...), which are
    top-level by convention. So a numbered document has its title and its "1",
    "2", "3" all at ``#``.
    """
    if not runs:
        return []

    body_size, body_is_bold = _body_style(runs)
    if body_is_bold:
        # When the body itself is bold, bold distinguishes nothing.
        runs = [replace(r, bold=False) for r in runs]

    blocks = _group_wrapped(runs)
    classified: list[tuple[list[TextRun], str, Candidate]] = []
    for block in blocks:
        if len(block) > _MAX_HEADING_LINES:
            continue
        # Only the first line of a heading may be numbered. A numbered
        # continuation is the next heading set tight under this one, or a
        # list in heading type; either way the block is not one heading.
        if any(_NUMBERING.match(" ".join(r.text.split())) for r in block[1:]):
            continue
        text = " ".join(" ".join(r.text for r in block).split())
        head = block[0]
        candidate = classify_line(text, head.size, head.bold, body_size)
        if candidate is not None:
            classified.append((block, text, candidate))

    title_block = _title(runs, classified, body_size)

    # Depth used by numbered sections, per style: the evidence an unnumbered
    # line in that same style is a section title too.
    depth_by_style: dict[tuple[float, bool], Counter[int]] = {}
    for block, _, candidate in classified:
        if candidate.depth is not None:
            depth_by_style.setdefault(_style(block[0]), Counter())[candidate.depth] += 1
    numbered_document = bool(depth_by_style)

    # Unnumbered documents: rank the sizes of their (non-title) candidates.
    unnumbered_styles = sorted(
        {
            _style(block[0])
            for block, _, candidate in classified
            if candidate.depth is None and not candidate.named and block is not title_block
        },
        key=lambda s: (-s[0], not s[1]),
    )
    rank = {style: i + 1 for i, style in enumerate(unnumbered_styles)}

    headings: list[Heading] = []
    for block, text, candidate in classified:
        style = _style(block[0])
        if block is title_block or candidate.named:
            level: int | None = 1
        elif candidate.depth is not None:
            level = candidate.depth
        elif style in depth_by_style:
            level = depth_by_style[style].most_common(1)[0][0]
        elif numbered_document:
            # Large, unnumbered, and set unlike any numbered section: in a
            # document that numbers its sections, that is a figure label or a
            # pull quote far more often than a section.
            level = None
        else:
            level = rank[style]
        if level is not None:
            headings.append(Heading(block[0].page, text, min(level, _MAX_LEVEL), len(block)))
    return headings


def _title(
    runs: Sequence[TextRun],
    classified: Sequence[tuple[list[TextRun], str, Candidate]],
    body_size: float,
) -> list[TextRun] | None:
    """The block that is clearly the largest text on the first page, if any."""
    first_page = min(r.page for r in runs)
    sizes = sorted({round(r.size, 1) for r in runs if r.page == first_page}, reverse=True)
    if not sizes or sizes[0] < body_size * _LARGER_RATIO:
        return None
    if len(sizes) > 1 and sizes[0] < sizes[1] * _TITLE_MARGIN:
        return None
    at_top_size = [
        block
        for block, _, candidate in classified
        if block[0].page == first_page and round(block[0].size, 1) == sizes[0] and candidate.depth is None
    ]
    # Two separate blocks at the top size is a cover page, not a title.
    return at_top_size[0] if len(at_top_size) == 1 else None


def _squash(text: str) -> str:
    """Whitespace-free form: the two extractors space words differently, but
    agree on the characters."""
    return "".join(text.split())


def _match_at(lines: Sequence[str], start: int, target: str, max_pieces: int) -> int | None:
    """End index (inclusive) of the lines from ``start`` that spell ``target``.

    The heading may be spread over up to ``max_pieces`` whole non-blank lines,
    with blank lines between them: a wrapped heading is several lines, and
    pdfminer can put a section number in a text box of its own ("1", blank,
    "Introduction") when a narrow digit leaves a gap wider than its
    char_margin. Each piece must be a whole line and the pieces together must
    spell the heading exactly, so a heading sharing its line with body text is
    never matched.
    """
    if not lines[start].strip():
        return None
    spelled = ""
    pieces = 0
    for k in range(start, len(lines)):
        if not lines[k].strip():
            continue
        spelled += _squash(lines[k])
        pieces += 1
        if spelled == target:
            return k
        if pieces >= max_pieces or not target.startswith(spelled):
            return None
    return None


def mark_headings(text: str, headings: Iterable[Heading]) -> str:
    """Prefix the lines of ``text`` that are exactly a heading with ``#``.

    A heading is marked only where it is WHOLE lines of the extracted text
    (see :func:`_match_at`), and only when every such occurrence on the page is
    accounted for by a heading -- if "Results" is a heading once but appears as
    a line twice, which one is the heading cannot be told from text, so neither
    is marked. The lines of a marked heading become one ``#`` line; every other
    line is returned byte-for-byte.
    """
    lines = text.split("\n")
    wanted: dict[tuple[str, int], list[int]] = {}
    for heading in headings:
        wanted.setdefault((_squash(heading.text), heading.lines), []).append(heading.level)

    marked: dict[int, tuple[int, int]] = {}  # first line -> (last line, level)
    for (squashed, span), levels in wanted.items():
        if not squashed:
            continue
        # One piece more than pdfplumber's line count: the split-off number.
        matches = [
            (i, end) for i in range(len(lines)) if (end := _match_at(lines, i, squashed, span + 1)) is not None
        ]
        if len(matches) != len(levels):
            continue
        for (first, last), level in zip(matches, levels):
            if any(first <= other_last and other_first <= last for other_first, (other_last, _) in marked.items()):
                continue
            marked[first] = (last, level)

    out: list[str] = []
    i = 0
    while i < len(lines):
        if i in marked:
            last, level = marked[i]
            pieces = [line.strip() for line in lines[i : last + 1] if line.strip()]
            out.append("#" * level + " " + " ".join(pieces))
            i = last + 1
        else:
            out.append(lines[i])
            i += 1
    return "\n".join(out)


# Reading the PDF --------------------------------------------------------------

# The same font-relative word spacing the token repair uses, so a heading's
# words are split the way a reader sees them.
_X_TOLERANCE_RATIO = 0.1
_LINE_Y_TOLERANCE = 3.0


def page_runs(page: Any, page_index: int) -> list[TextRun]:
    """The page's text as single-style runs, in reading order.

    ``extra_attrs`` makes pdfplumber break a word wherever the font or size
    changes, so every word has one style; words are then clustered into lines
    against a running top (as the token repair does), and each line is cut
    wherever the style changes.
    """
    words = sorted(
        page.extract_words(
            x_tolerance_ratio=_X_TOLERANCE_RATIO,
            y_tolerance=_LINE_Y_TOLERANCE,
            extra_attrs=["size", "fontname"],
        ),
        key=lambda w: (w["top"], w["x0"]),
    )

    lines: list[list[Any]] = []
    top: float | None = None
    for word in words:
        if top is not None and abs(word["top"] - top) <= _LINE_Y_TOLERANCE:
            lines[-1].append(word)
        else:
            lines.append([word])
            top = word["top"]

    runs: list[TextRun] = []
    for line in lines:
        line.sort(key=lambda w: w["x0"])
        current: list[Any] = []
        for word in line:
            style = (round(word["size"], 1), is_bold_font(word["fontname"]))
            if current and style != (round(current[0]["size"], 1), is_bold_font(current[0]["fontname"])):
                runs.append(_to_run(current, page_index))
                current = []
            current.append(word)
        if current:
            runs.append(_to_run(current, page_index))
    return runs


def _to_run(words: list[Any], page_index: int) -> TextRun:
    return TextRun(
        page=page_index,
        top=min(w["top"] for w in words),
        x0=words[0]["x0"],
        x1=words[-1]["x1"],
        text=" ".join(w["text"] for w in words),
        size=float(words[0]["size"]),
        bold=is_bold_font(words[0]["fontname"]),
    )


def headings_by_page(headings: Iterable[Heading]) -> dict[int, list[Heading]]:
    by_page: dict[int, list[Heading]] = {}
    for heading in headings:
        by_page.setdefault(heading.page, []).append(heading)
    return by_page
