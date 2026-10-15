import io
import logging
import re
from typing import Any, BinaryIO

import pdfminer.high_level
import pdfplumber
from markitdown._base_converter import DocumentConverter, DocumentConverterResult
from markitdown._stream_info import StreamInfo

# Imported rather than vendored: these are markitdown's own page classifier and
# post-processor, and copying 400 lines of geometry heuristics would drift from
# upstream silently. pyproject.toml pins the markitdown range that provides them.
from markitdown.converters._pdf_converter import (
    _extract_form_content_from_words,
    _merge_partial_numbering_lines,
)

from ._headings import Heading, TextRun, find_headings, headings_by_page, mark_headings, page_runs

logger = logging.getLogger(__name__)

ACCEPTED_MIME_TYPE_PREFIXES = ["application/pdf", "application/x-pdf"]
ACCEPTED_FILE_EXTENSIONS = [".pdf"]

# pdfminer writes a form feed after every page it extracts.
_PDFMINER_PAGE_SEPARATOR = "\f"


# Re-splitting fused words on a table page ------------------------------------
#
# A table page keeps pdfplumber, and markitdown rebuilds the WHOLE page -- table
# and prose alike -- from one word grid taken with a hardcoded `x_tolerance=3`
# (`_pdf_converter.py:132`). A flat 3pt gap cannot suit every font, so prose
# sharing a page with a table comes back run together. Page-level routing
# cannot reach this: the page genuinely needs pdfplumber for its table.
#
# What does NOT work, each tried against the report this was written for:
#
#   - Giving the extractor a font-relative tolerance. It fixes the splitting,
#     but the same word grid feeds the CLASSIFIER: finer words mean more column
#     starts, so prose pages get reclassified as tables and real tables gain
#     phantom columns.
#   - Locating the tables and reading the rest as prose. pdfplumber's text
#     strategy grids the whole page and swallows the prose into a cell; its
#     line strategy matches architecture-diagram boxes as tables on this very
#     document, emitting "tables" whose cells are "Top-k Selector".
#
# So upstream's output is left exactly as it is -- same classification, same
# tables, same layout -- and only the fused TOKENS inside it are repaired, from
# a second, finer word list for the same page. A token is replaced only when it
# is EXACTLY the concatenation of two or more consecutive words on one visual
# line, so a token that cannot be accounted for is left untouched rather than
# guessed at.
#
#   fused runs on the 12 table pages:  406 -> 2
#
# (pdfminer reads the same pages with 2 fused runs of its own, so 2 is the
# floor here, not a shortfall.)

_X_TOLERANCE_RATIO = 0.1
_LINE_Y_TOLERANCE = 3.0

# Below this, a token is an ordinary word or a table cell. Re-splitting those
# buys nothing and only widens the chance of a false match.
_MIN_FUSED_TOKEN = 12

# A line of prose, not a page of it. Bounds the O(words^2) run enumeration if
# clustering ever lumps a whole page into one "line".
_MAX_RUN_WORDS = 40

# pdfplumber keeps punctuation attached to the word, but upstream's grid can
# split it off, so a lookup is retried without a trailing mark.
_TRAILING_PUNCTUATION = ".,;:)]}%"


def _spaced_forms(page: Any) -> dict[str, str]:
    """Map each concatenation of consecutive words on a line to its spaced form."""
    words = sorted(
        page.extract_words(x_tolerance_ratio=_X_TOLERANCE_RATIO, y_tolerance=_LINE_Y_TOLERANCE),
        key=lambda w: (w["top"], w["x0"]),
    )

    # Cluster into lines against a RUNNING top, not fixed buckets: rounding to
    # buckets splits a line whenever its words straddle a boundary, which left
    # a fifth of the fused tokens unrepaired.
    lines: list[list[Any]] = []
    current: list[Any] = []
    top: float | None = None
    for word in words:
        if top is None or abs(word["top"] - top) <= _LINE_Y_TOLERANCE:
            current.append(word)
            top = word["top"] if top is None else top
        else:
            lines.append(current)
            current, top = [word], word["top"]
    if current:
        lines.append(current)

    forms: dict[str, str] = {}
    for line in lines:
        line.sort(key=lambda w: w["x0"])
        texts = [w["text"] for w in line]
        for start in range(len(texts)):
            for end in range(start + 2, min(start + _MAX_RUN_WORDS, len(texts)) + 1):
                run = texts[start:end]
                joined = "".join(run)
                if len(joined) >= _MIN_FUSED_TOKEN:
                    # First writer wins: the longest run is reached last, and a
                    # shorter one is the more conservative reading.
                    forms.setdefault(joined, " ".join(run))
    return forms


def _unfuse(text: str, forms: dict[str, str]) -> str:
    """Replace fused tokens in `text` with their spaced forms. `|` is excluded
    from a token so markdown table pipes are never swallowed into one."""

    def replace(match: "re.Match[str]") -> str:
        token = match.group(0)
        if token in forms:
            return forms[token]
        head = token.rstrip(_TRAILING_PUNCTUATION)
        if head != token and head in forms:
            return forms[head] + token[len(head):]
        return token

    return re.sub(r"[^\s|]{%d,}" % _MIN_FUSED_TOKEN, replace, text)


def _pdfminer_pages(pdf_bytes: io.BytesIO, page_indices: list[int]) -> dict[int, str]:
    """Extract exactly ``page_indices`` with pdfminer, keyed by page index.

    One parse for all of them, not one parse per page: ``extract_text`` reads
    the whole document each call, so per-page calls would make conversion
    O(pages^2) and undo upstream's memory/performance work.
    """
    # An all-tables document asks for NO pages, and pdfminer reads an empty
    # `page_numbers` as falsy, i.e. "every page" -- so the whole document would
    # come back, fail the alignment check below, and land in the fallback that
    # replaces the tables with pdfminer's column-major reading of them.
    if not page_indices:
        return {}

    pdf_bytes.seek(0)
    raw = pdfminer.high_level.extract_text(pdf_bytes, page_numbers=page_indices)

    # Trailing separator produces a final empty segment; everything before it
    # corresponds 1:1 with page_indices, in document order.
    segments = raw.split(_PDFMINER_PAGE_SEPARATOR)
    if segments and not segments[-1].strip():
        segments.pop()

    if len(segments) != len(page_indices):
        raise ValueError(
            f"pdfminer returned {len(segments)} page segments for "
            f"{len(page_indices)} requested pages; cannot align them to page order"
        )

    return dict(zip(page_indices, segments))


def _mark_document_headings(raw: str, headings: dict[int, list[Heading]], page_count: int) -> str:
    """Apply per-page headings to a whole-document pdfminer reading.

    Headings are matched page by page -- a table of contents repeats every
    title as a plain line on another page -- so the reading is cut at the form
    feed pdfminer writes after each page and rejoined exactly as it was.
    """
    if not headings:
        return raw
    segments = raw.split(_PDFMINER_PAGE_SEPARATOR)
    # One separator per page, so one more segment than pages (the last empty).
    if len(segments) != page_count + 1:
        raise ValueError(
            f"pdfminer returned {len(segments) - 1} page separators for "
            f"{page_count} pages; cannot align headings to pages"
        )
    return _PDFMINER_PAGE_SEPARATOR.join(
        mark_headings(segment, headings.get(page_idx, [])) for page_idx, segment in enumerate(segments)
    )


class PageRoutedPdfConverter(DocumentConverter):
    """Converts PDFs to Markdown, choosing an extractor per page.

    markitdown's built-in converter picks one extractor for the whole document:
    if any page looks like a form or table, every page -- prose included -- goes
    through pdfplumber, whose geometry-based word splitting fuses words in some
    fonts. This converter keeps pdfplumber for the pages it is good at and sends
    the rest to pdfminer, which is what the built-in converter's own unused
    ``plain_page_indices`` variable was reaching for.
    """

    def accepts(self, file_stream: BinaryIO, stream_info: StreamInfo, **kwargs: Any) -> bool:
        extension = (stream_info.extension or "").lower()
        if extension in ACCEPTED_FILE_EXTENSIONS:
            return True

        mimetype = (stream_info.mimetype or "").lower()
        return any(mimetype.startswith(p) for p in ACCEPTED_MIME_TYPE_PREFIXES)

    def convert(self, file_stream: BinaryIO, stream_info: StreamInfo, **kwargs: Any) -> DocumentConverterResult:
        assert isinstance(file_stream, io.IOBase)
        pdf_bytes = io.BytesIO(file_stream.read())

        try:
            page_markdown: dict[int, str] = {}
            plain_page_indices: list[int] = []
            runs: list[TextRun] = []

            with pdfplumber.open(pdf_bytes) as pdf:
                page_count = len(pdf.pages)
                for page_idx, page in enumerate(pdf.pages):
                    # Typography for heading recovery, read while the page is
                    # open: neither extractor below emits a heading.
                    runs.extend(page_runs(page, page_idx))

                    # Upstream's own classifier decides WHAT the page is, so
                    # routing stays identical to markitdown's; only the
                    # rendering of a table page differs. Its output is the
                    # fallback, so a page this cannot improve is never lost.
                    page_content = _extract_form_content_from_words(page)
                    if page_content is not None:
                        page_content = _unfuse(page_content, _spaced_forms(page))

                    if page_content is not None:
                        if page_content.strip():
                            page_markdown[page_idx] = page_content.strip()
                    else:
                        plain_page_indices.append(page_idx)

                    page.close()  # Free cached page data immediately (upstream #1612)

            headings = headings_by_page(find_headings(runs))

            if not page_markdown:
                # No page needed pdfplumber, so let pdfminer read the whole
                # document in one pass rather than reassembling it page by page.
                pdf_bytes.seek(0)
                markdown = _mark_document_headings(pdfminer.high_level.extract_text(pdf_bytes), headings, page_count)
            else:
                for page_idx, text in _pdfminer_pages(pdf_bytes, plain_page_indices).items():
                    if text.strip():
                        page_markdown[page_idx] = text.strip()
                markdown = "\n\n".join(
                    mark_headings(page_markdown[i], headings.get(i, [])) for i in sorted(page_markdown)
                ).strip()
        except Exception:
            # Containment, not concealment: pdfplumber raises on PDFs pdfminer
            # alone can still read, so a whole-document pdfminer pass is a real
            # degraded result rather than a mask for a defect -- but it changes
            # the output, so the cause is logged with a traceback instead of
            # being discarded.
            logger.warning(
                "Per-page routing failed; falling back to a whole-document pdfminer pass",
                exc_info=True,
            )
            pdf_bytes.seek(0)
            markdown = pdfminer.high_level.extract_text(pdf_bytes)

        return DocumentConverterResult(markdown=_merge_partial_numbering_lines(markdown))
