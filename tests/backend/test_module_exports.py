"""Check that every name listed in an ``__all__`` under ``data_formulator`` exists.

Regression: ``data_formulator.datalake.__all__`` listed
``get_supported_extensions``, which was never defined, so
``from data_formulator.datalake import *`` raised AttributeError.
"""
from __future__ import annotations

import importlib
import re
from pathlib import Path

import pytest

import data_formulator

pytestmark = [pytest.mark.backend]

PACKAGE_ROOT = Path(data_formulator.__file__).parent


def _modules_with_all() -> list[str]:
    modules = []
    for path in sorted(PACKAGE_ROOT.rglob("*.py")):
        if re.search(r"^__all__\b", path.read_text(encoding="utf-8"), re.MULTILINE):
            parts = path.relative_to(PACKAGE_ROOT.parent).with_suffix("").parts
            if parts[-1] == "__init__":
                parts = parts[:-1]
            modules.append(".".join(parts))
    return modules


@pytest.mark.parametrize("module_name", _modules_with_all())
def test_all_lists_only_defined_names(module_name: str) -> None:
    module = importlib.import_module(module_name)
    missing = [name for name in module.__all__ if not hasattr(module, name)]
    assert missing == []
