import json
from unittest.mock import Mock

import pandas as pd
import pytest

from data_formulator.data_loader.kusto_data_loader import KustoDataLoader

pytestmark = [pytest.mark.backend]

_PAYLOAD = "we'] | print 1 //"
_ESCAPED = "['we\\'] | print 1 //']"


def _loader() -> KustoDataLoader:
    loader = object.__new__(KustoDataLoader)
    loader.client = Mock()
    loader.kusto_cluster = "https://example.kusto.windows.net"
    loader.kusto_database = "analytics"
    return loader


def test_fetch_quotes_the_table_name():
    loader = _loader()
    loader.query = Mock(return_value=pd.DataFrame())
    loader.fetch_data_as_arrow(_PAYLOAD)
    kql = loader.query.call_args.args[0]
    assert kql.startswith(_ESCAPED)


def test_get_metadata_quotes_the_table_name():
    loader = _loader()
    result = Mock()
    result.to_dict = Mock(return_value=[
        {"Schema": json.dumps({"OrderedColumns": []})}])
    loader.query = Mock(return_value=result)
    assert loader.get_metadata(["analytics", _PAYLOAD]) == {"columns": []}
    assert loader.query.call_args.args[0] == f".show table {_ESCAPED} schema as json"


def test_plain_table_name_is_unchanged():
    loader = _loader()
    loader.query = Mock(return_value=pd.DataFrame())
    loader.fetch_data_as_arrow("Events")
    assert loader.query.call_args.args[0].startswith("['Events']")
