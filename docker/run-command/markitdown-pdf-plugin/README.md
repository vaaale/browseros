# markitdown-pdf-page-routing

A [markitdown](https://github.com/microsoft/markitdown) plugin that picks a PDF
text extractor **per page** instead of per document, and recovers the
document's **section headings** from its typography (see
[Section headings](#section-headings)).

## The regression this corrects

markitdown's built-in `PdfConverter` classifies each page as form/table-like or
plain, then chooses one extractor for the whole document:

```python
# markitdown/converters/_pdf_converter.py, 0.1.6 - 0.1.8
if form_page_count == 0:
    markdown = pdfminer.high_level.extract_text(pdf_bytes)   # whole document
else:
    markdown = "\n\n".join(markdown_chunks).strip()          # all pdfplumber
```

So **one** table-like page routes every other page — prose included — through
pdfplumber's `page.extract_text()`, which infers word breaks from glyph
geometry. On fonts whose inter-word gaps fall under its 3pt default tolerance,
the words fuse:

> `Wedescribethearchitectureandablationsof` instead of
> `We describe the architecture and ablations of`

### Where it came from

Commit [`a6c8ac46a`](https://github.com/microsoft/markitdown/commit/a6c8ac46a)
(PR #1612, 2026-03-16), titled *"Fix O(n) memory growth in PDF conversion by
calling page.close() after each page"*. Its stated scope was memory, but the
diff also replaced a majority vote with a zero-check:

```diff
-            if plain_pages > form_pages and plain_pages > 0:
+            if form_page_count == 0:
```

Under the old predicate a report with 12 table pages and 40 prose pages went to
pdfminer. Under the new one it does not.

The same commit introduced `plain_page_indices`, **and never read it** — the
per-page routing it was collected for was never written. This plugin supplies
it, using the `page_numbers=` argument of `pdfminer.high_level.extract_text`
that the variable was shaped for.

| Version | Status |
|---|---|
| ≤ 0.1.4 | unaffected — pdfminer only, pdfplumber not used |
| 0.1.5 | majority vote (`plain_pages > form_pages`) |
| 0.1.6 – 0.1.8 | **affected**, file byte-identical across all three |
| `main` @ 2026-10-12 | **affected**, and the last commit to touch the file |

## What it does instead

Form/table pages keep pdfplumber (pdfminer reads such a page column-major and
destroys it). Plain pages are re-extracted with pdfminer in a **single**
additional parse — not one parse per page, which would make conversion
O(pages²) — and merged back in page order. Upstream's `page.close()` memory fix
and its `_merge_partial_numbering_lines` post-processing are both preserved.

The converter registers at priority `-1`, ahead of the built-in `PdfConverter`
at `0`, leaving the built-in in place as markitdown's own fallback.

## Prose that shares a page with a table

Page-level routing alone is not enough. A page containing a table keeps
pdfplumber, because that is the only extractor that reads the table — and
markitdown rebuilds that whole page from one word grid with a hardcoded
`x_tolerance=3` (`_pdf_converter.py:132`). Any prose on that page is spaced by
the same flat threshold and runs together.

So the second half of the fix leaves upstream's rendering completely alone —
same classification, same tables, same layout — and re-splits only the fused
**tokens** inside it, using a second, font-relative word list for the same
page. A token is replaced only when it is exactly the concatenation of two or
more consecutive words on one visual line; anything that cannot be accounted
for is left untouched rather than guessed at.

Measured on the 28-page report this was written for, end to end through the
`markitdown` CLI:

| | stock | with plugin |
|---|---|---|
| fused runs (whole document) | 918 | **2** |
| …on the 16 plain pages | 512 | 0 |
| …on the 12 table pages | 406 | 2 |
| markdown table rows | 326 | **326** |

Table rows are byte-for-byte unchanged, which is the property that makes this
safe: the repair cannot damage a table, because it never re-renders one. The
2 residuals are text with no recoverable word boundaries — pdfminer reads the
same pages with 2 fused runs of its own, so that is the floor.

### Two things that look like the fix and are not

- **Give the extractor the font-relative tolerance directly.** It does fix the
  splitting (406 → 0). But the same word grid feeds markitdown's *classifier*:
  finer words mean more column starts, so prose pages get reclassified as
  tables and real tables gain phantom columns. The tolerance has to be applied
  to the output, never to the input.
- **Locate the tables and read the rest as prose.** Also fixes the splitting,
  but depends on finding the tables. pdfplumber's text strategy grids the whole
  page and swallows the prose into a cell; its line strategy, on this very
  document, matches architecture-diagram boxes — the "tables" it emits have
  cells like `Top-k Selector` and `Partial RoPE`.

## Section headings

Neither extractor emits a Markdown heading. pdfminer's `extract_text` and
markitdown's pdfplumber renderer both produce plain lines, so a 28-page
technical report converted to 131 KB of Markdown with **zero** `#` lines. Its
`2 Model Architecture` / `2.1 Attention` / `2.1.1 GDN Hybrid Architecture`
looked exactly like body text. Anything that navigates Markdown by its headings
(a heading map, a chapter slicer) then sees one undivided document.

The PDF still carries the signal, so the converter recovers headings from the
typography (`_headings.py`). The steps:

1. **Runs.** While each page is open, pdfplumber's words are read with their
   font size and name (`extra_attrs`), grouped into lines, and cut wherever the
   style changes. A run-in bold `Motivation.` and the body text after it become
   two runs, and so do a heading and the body text beside it in the other
   column.
2. **Body style.** The size with the most characters in the document. If that
   size is mostly bold, bold is ignored as a signal.
3. **Classify** (`classify_line`, pure). A line in body typography is never a
   heading, however it starts. That rule is what keeps list items, equations,
   table cells and page numbers out. Heading typography means at least
   **1.15×** the body size, or **bold** at ≥ 0.85× it. On top of that:
   - numbered (`2`, `2.1`, `A.1`, optional trailing dot) and larger than body →
     heading at any depth;
   - numbered, bold at body size → heading only below the top level. LaTeX sets
     `\subsubsection` this way, but a bold `1 Collect the data` is a list item;
   - a conventional name (Abstract, Introduction, References,
     Acknowledgements, Appendix …) in heading typography → heading;
   - anything else larger than body → depends on the document (below);
   - always rejected: captions (`Figure 3:`, `Table 2`, `Algorithm 1` …), lines
     with no letters, more than 15 words, or a trailing `,`/`;`.
4. **Levels** (`find_headings`, pure). **Numbering wins over font-size rank.**
   Numbering states the hierarchy outright. Size ranks conflate levels: LaTeX
   sets `\subsubsection` at body size, and a title, an author line or a figure
   label adds phantom ranks. So `2` → `#`, `2.1` → `##`, `2.1.1` → `###`. An
   unnumbered line takes the depth of numbered sections set in the same style.
   In a document that numbers its sections, an unnumbered large line in a
   style no section uses is **not** a heading; in practice it is a diagram
   label. Only a document with no numbering at all falls back to ranking sizes.
   The title (the largest text on page 1, at least 1.1× the next size) and the
   named titles are level 1. A heading wrapped over up to three lines is one
   heading.
5. **Mark** (`mark_headings`, pure). Matching is page by page, ignoring
   whitespace, against **whole lines** of the extracted text. A heading that
   shares its line with body text is never marked. Up to one extra piece is
   allowed, separated by blank lines, because pdfminer can put a narrow section
   number in its own text box (`1`, blank, `Introduction`). If a heading's text
   appears as a line more often than as a heading on that page, nothing is
   marked, since the right occurrence cannot be told from text alone.

Throughout, a missed heading is preferred to a false one. A false heading cuts
a chapter in two; a missed one only leaves two chapters joined, which is where
the document started.

On the report above, end to end through the CLI: **0 → 19** headings (title,
Abstract, `1`–`6` at `#`, `2.1`… at `##`, `2.1.1`… at `###`, References).
Taking the `#` prefixes off gives exactly the previous output, apart from two
intended joins: the two-line title, and the split-off `1` / `Introduction`.
Rejected: every run-in bold paragraph label (`Motivation.`,
`Training Details.`), bold table cells, and inline bold words. Cost: one
extra word pass per page, 3.1 s → 3.3 s.

Known limits, all of which leave a heading unmarked:

- run-in headings;
- headings bolded by stroke rather than by a bold font;
- a title whose words straddle a style change;
- a top-level numbered title set bold at body size.

## Use

```bash
pip install ./markitdown-pdf-plugin
markitdown -p input.pdf -o output.md     # -p / --use-plugins is required
```

Plugins are **opt-in** on the markitdown CLI. Without `-p` this package is
installed but inert.

## Tests

```bash
pip install -e '.[test]'
pytest tests
```

Fixtures are generated at run time with reportlab (no binary blobs in git).
`tests/test_headings.py` pins the heading decision on synthetic line/font data
and converts generated "paper" PDFs (Helvetica-Bold titles over Helvetica body,
with a numbered body line and a caption set exactly like a subsection title)
through both extraction paths. The
prose fixture draws words 2.0pt apart with no space glyphs — the window in
which pdfplumber fuses and pdfminer does not — so the suite distinguishes the
two extractors rather than asserting on implementation details.

`test_builtin_converter_still_has_the_regression_this_plugin_corrects` is a
tripwire: **when it fails, upstream has fixed this and the plugin can be
deleted**, along with the markitdown pin in BrowserOS's two Dockerfiles.

## Coupling to markitdown internals

The converter imports `_extract_form_content_from_words` and
`_merge_partial_numbering_lines` — private names — rather than vendoring ~400
lines of geometry heuristics that would drift from upstream silently.
`pyproject.toml` pins `markitdown>=0.1.6,<0.2` to bound that.

This matters more than usual because markitdown **swallows plugin-load failures
with a warning** (`_load_plugins` in `_markitdown.py`). If an upstream rename
broke the import, conversions would quietly revert to the buggy built-in rather
than fail. `test_plugin_is_registered_through_the_entry_point` is the guard
against that going unnoticed.
