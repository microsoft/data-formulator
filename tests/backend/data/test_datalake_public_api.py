from __future__ import annotations

import pytest

from data_formulator import datalake


pytestmark = pytest.mark.backend


def test_datalake_all_exports_are_defined() -> None:
    missing = [name for name in datalake.__all__ if not hasattr(datalake, name)]

    assert missing == []
