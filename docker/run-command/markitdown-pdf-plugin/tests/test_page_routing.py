"""Reproduction for markitdown's whole-document PDF extractor routing.

Upstream commit a6c8ac46a -- "Fix O(n) memory growth in PDF conversion by
calling page.close() after each page" (microsoft/markitdown PR #1612,
2026-03-16) -- replaced the routing predicate in ``PdfConverter.convert()``:

    -            if plain_pages > form_pages and plain_pages > 0:
    +            if form_page_count == 0:

A majority vote became a zero-check, inside a PR whose stated scope was memory.
One table-like page now sends *every* page through pdfplumber's per-page
``extract_text()``, which infers word breaks from glyph geometry and fuses
words whose gap falls under its 3pt default tolerance:

    "Wedescribethearchitectureandablationsof"

The same commit introduced ``plain_page_indices`` and never read it -- the
per-page routing it was for was never written. That is what this plugin
supplies.

Shipped in markitdown 0.1.6, unchanged in 0.1.7 and 0.1.8, still on main.

Run:  npm run test:python
"""

from markitdown import MarkItDown

from conftest import PROSE


def _convert(path, *, plugins):
    return MarkItDown(enable_plugins=plugins).convert(str(path)).markdown


def _fused_prose_in(markdown):
    """True when the prose words were run together into one token."""
    return PROSE.replace(" ", "") in markdown.replace("\n", "")


def _rows(markdown):
    """Markdown table rows with their alignment padding collapsed."""
    return {" ".join(line.split()) for line in markdown.splitlines()}


def test_plugin_is_registered_through_the_entry_point():
    """Guards packaging: markitdown only *warns* when a plugin fails to load.

    Without this, a broken entry point or a renamed private import would
    silently restore the buggy built-in converter and every other test here
    would report the stock behaviour as the plugin's.
    """
    converters = [
        type(registration.converter).__name__
        for registration in MarkItDown(enable_plugins=True)._converters
    ]
    assert "PageRoutedPdfConverter" in converters


def test_table_and_prose_pages_each_reach_the_right_extractor(make_pdf):
    pdf = make_pdf("table", "prose")

    markdown = _convert(pdf, plugins=True)

    # Prose keeps its spacing -- only pdfminer gets this right.
    assert PROSE in markdown
    assert not _fused_prose_in(markdown)
    # The table keeps its row structure -- only pdfplumber gets this right,
    # pdfminer reads the same page column-major ("Model base large ... Acc").
    rows = _rows(markdown)
    assert "| Model | Acc | F1 | Time |" in rows
    assert "| ours | 88.3 | 0.88 | 41m |" in rows


def test_page_order_survives_the_merge(make_pdf):
    """Prose pages are re-extracted separately, so ordering is real logic."""
    pdf = make_pdf("prose", "table", "prose")

    markdown = _convert(pdf, plugins=True)

    first_prose = markdown.index(PROSE)
    table = markdown.index("Model")
    second_prose = markdown.index(PROSE, first_prose + 1)
    assert first_prose < table < second_prose


def test_prose_only_document_still_takes_the_whole_document_path(make_pdf):
    """The path that already worked must not regress."""
    pdf = make_pdf("prose", "prose")

    markdown = _convert(pdf, plugins=True)

    assert not _fused_prose_in(markdown)
    assert markdown.count(PROSE) == 2


def test_an_all_tables_document_keeps_its_tables(make_pdf):
    """No page is plain, so pdfminer is asked for NO pages.

    `extract_text(page_numbers=[])` reads the empty list as falsy and returns
    the WHOLE document, which failed the page-alignment check and dropped into
    the pdfminer fallback -- replacing every table with pdfminer's column-major
    reading of it ("Model base large … Acc 81.2 84.5"). A document of nothing
    but tables is the one shape that reaches it.
    """
    pdf = make_pdf("table", "table")

    markdown = _convert(pdf, plugins=True)

    rows = _rows(markdown)
    assert "| Model | Acc | F1 | Time |" in rows
    assert "| ours | 88.3 | 0.88 | 41m |" in rows


def test_prose_sharing_a_page_with_a_table_is_not_fused(make_pdf):
    """Page-level routing is not enough on its own.

    Measured on the real report this plugin was written for (28 pages, 12 of
    them table pages):

        plain pages:  512 fused runs -> 0    (page routing)
        table pages:  406 fused runs -> 2    (token re-splitting)

    A table page keeps pdfplumber because that is the only extractor that reads
    its table -- but markitdown's form extractor asks pdfplumber for words with
    a HARDCODED `x_tolerance=3` (`_pdf_converter.py:132`), a flat gap threshold
    that cannot suit every font, so prose sharing the page is run together.

    The repair leaves upstream's rendering alone and re-splits only the fused
    tokens, from a finer word list for the same page, and only where a token is
    EXACTLY the concatenation of consecutive words on one line. Giving the
    extractor that finer tolerance directly does fix the splitting, but it also
    feeds the classifier -- prose pages become tables and real tables gain
    phantom columns -- which is why the repair is applied to the output instead
    of the input.

    (pdfminer reads those same 12 pages with 2 fused runs of its own, so 2 is
    the floor, not a shortfall.)
    """
    pdf = make_pdf("table+prose")

    markdown = _convert(pdf, plugins=True)

    assert not _fused_prose_in(markdown)
    assert PROSE in markdown
    # …and the table on that same page still survives as a table.
    assert "| Model | Acc | F1 | Time |" in _rows(markdown)


def test_builtin_converter_still_has_the_regression_this_plugin_corrects(make_pdf):
    """Tripwire, not a guarantee we want to keep.

    When this fails, upstream has fixed the routing and the plugin -- along
    with the markitdown pin in both Dockerfiles -- can be deleted.
    """
    pdf = make_pdf("table", "prose")

    markdown = _convert(pdf, plugins=False)

    assert _fused_prose_in(markdown)
