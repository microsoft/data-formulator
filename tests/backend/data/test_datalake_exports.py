"""Check that every name listed in ``data_formulator.datalake.__all__`` exists.

Regression: ``__all__`` listed ``get_supported_extensions``, which was never
defined, so ``from data_formulator.datalake import *`` raised AttributeError.
"""
from __future__ import annotations

import pytest

from data_formulator import datalake

pytestmark = [pytest.mark.backend]


def test_all_lists_only_defined_names() -> None:
    missing = [name for name in datalake.__all__ if not hasattr(datalake, name)]
    assert missing == []
