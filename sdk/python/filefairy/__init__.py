"""FileFairy Official Python SDK.

Legacy aliases ``EasyConvertClient`` and ``EasyConvertApiError`` are deprecated in favor of
``FileFairyClient`` and ``FileFairyApiError`` and are scheduled for removal in v2.0.0.
"""

from .client import (
    EasyConvertApiError,
    EasyConvertClient,
    FileFairyApiError,
    FileFairyClient,
    compute_retry_delay_seconds,
    parse_retry_after_seconds,
)

__all__ = [
    "FileFairyApiError",
    "FileFairyClient",
    "EasyConvertApiError",
    "EasyConvertClient",
    "parse_retry_after_seconds",
    "compute_retry_delay_seconds",
]
__version__ = "1.0.1"
