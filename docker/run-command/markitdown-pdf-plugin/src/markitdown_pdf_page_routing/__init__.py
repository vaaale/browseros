"""Per-page PDF extractor routing, and section-heading recovery, for markitdown.

markitdown loads this module through the ``markitdown.plugin`` entry point and
calls :func:`register_converters`. See ``README.md`` for the regression this
corrects.
"""

from ._converter import PageRoutedPdfConverter

__all__ = ["PageRoutedPdfConverter", "register_converters"]

# Lower is tried first. markitdown's built-in PdfConverter registers at
# PRIORITY_SPECIFIC_FILE_FORMAT (0), so -1 wins for every PDF while leaving the
# built-in in place as markitdown's own fallback.
_PRIORITY = -1.0


def register_converters(markitdown, **kwargs):
    """Entry point called by ``MarkItDown.enable_plugins()``."""
    markitdown.register_converter(PageRoutedPdfConverter(), priority=_PRIORITY)
