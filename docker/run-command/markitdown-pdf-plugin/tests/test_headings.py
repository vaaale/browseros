"""Section headings are recovered from the PDF's own typography.

The reproduction: a 2.3 MB technical report converted to 131 KB of Markdown
with ZERO lines starting with ``#``. Its section titles came out as plain lines

    2 Model Architecture
    2.1 Attention
    2.1.1 GDN Hybrid Architecture

because neither extractor this plugin routes to -- pdfminer's ``extract_text``
nor markitdown's pdfplumber form renderer -- emits a heading. Downstream, the
Knowledge Base ingest builds a document's heading map from ``#`` lines and
writes each chapter as a verbatim slice between headings; with no headings it
could express no chapter boundary at all, and fell back to re-typing the whole
130K-character document to insert the markers itself.

These tests pin the heading DECISION on synthetic line/font data. The
end-to-end tests at the bottom drive the real ``MarkItDown().convert()`` over
PDFs generated at run time, through both extraction paths.

Run:  npm run test:python
"""

import io
import re

import pdfminer.high_level
from markitdown import MarkItDown
from markitdown.converters._pdf_converter import _merge_partial_numbering_lines

from conftest import PAPER_BODY, PAPER_HEADINGS, TABLE_PAGE_HEADING
from markitdown_pdf_page_routing._headings import (
    Candidate,
    Heading,
    TextRun,
    classify_line,
    find_headings,
    mark_headings,
)

BODY = 10.0


# classify_line: one line's text + font metrics -> heading candidate or None --


def test_numbered_titles_take_their_depth_from_the_numbering():
    assert classify_line("2 Model Architecture", 14.4, True, BODY) == Candidate(depth=1, named=False)
    assert classify_line("2.1 Attention", 12.0, True, BODY) == Candidate(depth=2, named=False)
    # Body-sized but bold: LaTeX sets \subsubsection exactly like this.
    assert classify_line("2.1.1 GDN Hybrid Architecture", 10.0, True, BODY) == Candidate(depth=3, named=False)
    # A trailing dot after the number is a common house style.
    assert classify_line("3. Optimization", 14.4, True, BODY) == Candidate(depth=1, named=False)
    # Appendix sections number with a letter.
    assert classify_line("A.1 Hyperparameters", 12.0, True, BODY) == Candidate(depth=2, named=False)


def test_body_typography_never_makes_a_heading_however_it_is_numbered():
    # List items, equations, table cells: they start with a number but are set
    # in the body font, and that is what separates them from a section title.
    assert classify_line("1 Collect the training data", BODY, False, BODY) is None
    assert classify_line("2.1 Attention", BODY, False, BODY) is None
    assert classify_line("3.5 GHz is the clock rate", BODY, False, BODY) is None
    assert classify_line("Introduction", BODY, False, BODY) is None


def test_a_bold_body_sized_line_numbered_at_the_top_level_is_a_list_item():
    # "1 Something" in bold body text is far more often an emphasised list
    # item than a top-level section, which every common style sets larger.
    assert classify_line("1 Collect the training data", BODY, True, BODY) is None


def test_captions_are_not_headings_even_in_heading_typography():
    for caption in ("Figure 3: Overview of the model", "Fig. 2 Loss curves", "Table 2 Results", "Algorithm 1 Training"):
        assert classify_line(caption, 12.0, True, BODY) is None, caption


def test_numbers_alone_are_not_headings():
    # Page numbers, chapter-opening numerals, large figure labels.
    assert classify_line("12", 14.4, True, BODY) is None
    assert classify_line("2.1", 14.4, True, BODY) is None
    assert classify_line("2024 Annual Report", 14.4, True, BODY) is None


def test_a_sentence_in_heading_typography_is_not_a_heading():
    long_line = "2.1 " + " ".join(["word"] * 20)
    assert classify_line(long_line, 14.4, True, BODY) is None
    assert classify_line("2.1 As we show below,", 14.4, True, BODY) is None


def test_conventional_unnumbered_titles_need_only_heading_typography():
    assert classify_line("Abstract", BODY, True, BODY) == Candidate(depth=None, named=True)
    assert classify_line("References", 14.4, False, BODY) == Candidate(depth=None, named=True)
    assert classify_line("Acknowledgements", 12.0, True, BODY) == Candidate(depth=None, named=True)
    assert classify_line("Appendix B: Proofs", 14.4, True, BODY) == Candidate(depth=None, named=True)


def test_other_unnumbered_lines_are_candidates_only_when_larger_than_body():
    assert classify_line("Scaling Behaviour", 14.4, True, BODY) == Candidate(depth=None, named=False)
    # Bold body-sized and unnamed: bold table headers, labels, run-in
    # emphasis. Too common to read as a heading on typography alone.
    assert classify_line("Scaling Behaviour", BODY, True, BODY) is None


# find_headings: the whole document's runs -> headings with levels -----------


def _run(page, top, text, size=BODY, bold=False, x0=72.0):
    return TextRun(page=page, top=top, x0=x0, x1=x0 + 6 * len(text), text=text, size=size, bold=bold)


def _body(page, top, text):
    return _run(page, top, text)


def _numbered_paper():
    runs = [
        _run(0, 72, "A Study of Hybrid Attention", size=17.2, bold=True),
        _run(0, 110, "Jane Doe and John Roe", size=12.0),
        _run(0, 140, "Abstract", size=BODY, bold=True),
        _body(0, 155, "We describe the architecture and ablations of the proposed system and"),
        _body(0, 167, "report results on twelve benchmarks across three model scales today."),
        _run(0, 200, "1 Introduction", size=14.4, bold=True),
        _body(0, 220, "Large models are trained on large corpora and evaluated on many tasks."),
        _body(0, 232, "3 epochs were enough to converge on every benchmark we tried here."),
        _run(1, 72, "2 Model Architecture", size=14.4, bold=True),
        _body(1, 92, "The model interleaves two attention mechanisms throughout its depth."),
        _run(1, 120, "2.1 Attention", size=12.0, bold=True),
        _body(1, 140, "Attention is computed over the full context for every token we see."),
        _run(1, 170, "2.1.1 GDN Hybrid Architecture", size=BODY, bold=True),
        _body(1, 185, "Gated delta networks replace three of every four attention layers."),
        _run(1, 215, "Figure 1: Overview of the hybrid layer stack", size=12.0, bold=True),
        _run(1, 260, "Scaling Behaviour", size=14.4, bold=True),
        _body(1, 280, "We have not evaluated the model beyond a context of one million tokens."),
        _run(2, 72, "References", size=14.4, bold=True),
        _body(2, 92, "[1] A. Author. A paper about attention. 2024."),
    ]
    # Body text dominates any real document; weight it so the measured body
    # size is unambiguous, as it is in practice.
    runs += [_body(3, 72 + 12 * i, "Filler body text that makes the body size the most common one.") for i in range(30)]
    return runs


def test_a_numbered_paper_yields_exactly_its_section_titles_at_their_levels():
    headings = find_headings(_numbered_paper())

    assert [(h.page, h.text, h.level) for h in headings] == [
        (0, "A Study of Hybrid Attention", 1),
        (0, "Abstract", 1),
        (0, "1 Introduction", 1),
        (1, "2 Model Architecture", 1),
        (1, "2.1 Attention", 2),
        (1, "2.1.1 GDN Hybrid Architecture", 3),
        # Unnumbered and not a conventional name, but set exactly like the
        # numbered top-level sections.
        (1, "Scaling Behaviour", 1),
        (2, "References", 1),
    ]


def test_a_large_label_unlike_any_numbered_section_is_not_a_heading():
    # Diagram text ("Top-k Selector") is often large; in a document that
    # numbers its sections, an unnumbered large line in a style no numbered
    # section uses is not trusted.
    runs = _numbered_paper() + [_run(2, 300, "Top-k Selector", size=16.0, bold=False)]

    assert "Top-k Selector" not in [h.text for h in find_headings(runs)]


def test_an_unnumbered_document_ranks_its_heading_sizes():
    runs = [
        _run(0, 72, "Quarterly Operations Report", size=20.0, bold=True),
        _run(0, 120, "Overview", size=16.0, bold=True),
        _body(0, 140, "Revenue grew in every region during the quarter under review here."),
        _run(0, 170, "Regional Results", size=13.0, bold=True),
        _body(0, 190, "The northern region led growth for the third consecutive quarter."),
        _run(1, 72, "Outlook", size=16.0, bold=True),
        _body(1, 92, "We expect growth to continue into the next fiscal year as planned."),
    ]
    runs += [_body(2, 72 + 12 * i, "Filler body text that makes the body size the most common one.") for i in range(30)]

    assert [(h.text, h.level) for h in find_headings(runs)] == [
        ("Quarterly Operations Report", 1),
        ("Overview", 1),
        ("Regional Results", 2),
        ("Outlook", 1),
    ]


def test_a_wrapped_title_is_one_heading():
    runs = [
        _run(0, 72, "Scaling Hybrid Attention to One Million", size=17.2, bold=True),
        _run(0, 92, "Tokens of Context", size=17.2, bold=True, x0=120.0),
        _run(0, 140, "1 Introduction", size=14.4, bold=True),
    ]
    runs += [_body(1, 72 + 12 * i, "Filler body text that makes the body size the most common one.") for i in range(30)]

    headings = find_headings(runs)

    assert headings[0] == Heading(page=0, text="Scaling Hybrid Attention to One Million Tokens of Context", level=1, lines=2)
    assert [h.text for h in headings[1:]] == ["1 Introduction"]


def test_a_document_set_in_bold_gets_no_headings_from_boldness():
    # When the body itself is bold, bold carries no signal; a numbered list in
    # that body must not become a run of headings.
    runs = [_run(0, 72 + 12 * i, "Body text that is set entirely in a bold face here.", bold=True) for i in range(30)]
    runs += [_run(1, 72, "2.1 Collect the data", bold=True), _run(1, 90, "Abstract", bold=True)]

    assert find_headings(runs) == []


def test_an_empty_document_has_no_headings():
    assert find_headings([]) == []


# mark_headings: apply headings to the page's extracted text -----------------


def test_a_matching_line_becomes_an_atx_heading_and_nothing_else_changes():
    text = "Intro text.\n2.1  Attention\nBody line one.\n2 of the samples failed.\n"
    headings = [Heading(page=0, text="2.1 Attention", level=2, lines=1)]

    assert mark_headings(text, headings) == "Intro text.\n## 2.1  Attention\nBody line one.\n2 of the samples failed.\n"


def test_matching_ignores_whitespace_differences_between_the_extractors():
    # pdfplumber and pdfminer space words differently; the characters agree.
    text = "2.1Attention\nbody\n"
    headings = [Heading(page=0, text="2.1 Attention", level=2, lines=1)]

    assert mark_headings(text, headings) == "## 2.1Attention\nbody\n"


def test_a_heading_text_that_also_appears_as_a_body_line_is_left_alone():
    # Which occurrence is the heading cannot be told from the text, and a
    # heading in the wrong place is worse than a missing one.
    text = "Results\nbody\nResults\nmore body\n"
    headings = [Heading(page=0, text="Results", level=1, lines=1)]

    assert mark_headings(text, headings) == text


def test_a_wrapped_heading_is_joined_onto_one_heading_line():
    text = "Scaling Hybrid Attention to One Million\nTokens of Context\nJane Doe\n"
    headings = [Heading(page=0, text="Scaling Hybrid Attention to One Million Tokens of Context", level=1, lines=2)]

    assert mark_headings(text, headings) == "# Scaling Hybrid Attention to One Million Tokens of Context\nJane Doe\n"


def test_a_section_number_split_off_into_its_own_text_box_is_rejoined():
    # Measured on the report this was written for: pdfminer kept
    # "2 Model Architecture" on one line but put "1" and "Introduction" in
    # separate text boxes -- a narrow digit leaves a gap wider than its
    # char_margin -- so the heading was a whole line of neither.
    text = "more stable.\n\n1\n\nIntroduction\n\nQwen is a sparse model.\n"
    headings = [Heading(page=0, text="1 Introduction", level=1, lines=1)]

    assert mark_headings(text, headings) == "more stable.\n\n# 1 Introduction\n\nQwen is a sparse model.\n"


def test_a_heading_whose_text_is_not_a_whole_line_is_not_marked():
    # A run-in heading shares its line with body text; marking the line would
    # make a heading out of a paragraph.
    text = "Abstract We present a model.\n"
    headings = [Heading(page=0, text="Abstract", level=1, lines=1)]

    assert mark_headings(text, headings) == text


# End to end: real PDFs, the real converter, both extraction paths ----------


def _convert(path):
    return MarkItDown(enable_plugins=True).convert(str(path)).markdown


def _heading_lines(markdown):
    return [line for line in markdown.splitlines() if line.startswith("#")]


def _content_lines(markdown):
    """Non-empty lines with any ATX prefix removed, whitespace-trimmed."""
    stripped = (re.sub(r"^#{1,6} ", "", line).strip() for line in markdown.splitlines())
    return [line for line in stripped if line]


def test_a_prose_paper_converts_with_its_section_headings(make_pdf):
    """No table page: the whole document goes through one pdfminer pass."""
    pdf = make_pdf("paper", "paper-continued")

    markdown = _convert(pdf)

    assert _heading_lines(markdown) == [f"{'#' * level} {text}" for text, level in PAPER_HEADINGS]

    # Nothing but the heading prefixes changed: the stock pdfminer reading of
    # the same file, line for line.
    with open(pdf, "rb") as f:
        reference = _merge_partial_numbering_lines(pdfminer.high_level.extract_text(io.BytesIO(f.read())))
    assert _content_lines(markdown) == _content_lines(reference)
    for line in PAPER_BODY:
        assert line in markdown.splitlines()


def test_headings_are_recovered_on_table_pages_and_routed_prose_pages_alike(make_pdf):
    """A table page keeps pdfplumber's rendering; the prose pages are routed
    to pdfminer page by page. Headings must come through both."""
    pdf = make_pdf("paper", "table+heading", "paper-continued")

    markdown = _convert(pdf)

    expected = [f"{'#' * level} {text}" for text, level in PAPER_HEADINGS]
    # The table page's heading lands between the two prose pages.
    text, level = TABLE_PAGE_HEADING
    expected.insert(expected.index("# 2 Method"), f"{'#' * level} {text}")
    assert _heading_lines(markdown) == expected

    # The table is still a table.
    rows = {" ".join(line.split()) for line in markdown.splitlines()}
    assert "| Model | Acc | F1 | Time |" in rows
    assert "| ours | 88.3 | 0.88 | 41m |" in rows
