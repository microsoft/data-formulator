from unittest.mock import Mock, patch

import pytest

from data_formulator.data_loader.cosmosdb_data_loader import CosmosDBDataLoader

pytestmark = [pytest.mark.backend]


def _connect(endpoint: str) -> dict:
    with patch(
        "data_formulator.data_loader.cosmosdb_data_loader.CosmosClient"
    ) as client_cls:
        client_cls.return_value.get_database_client.return_value.read = Mock()
        CosmosDBDataLoader(
            {"endpoint": endpoint, "key": "k", "database": "db"})
        return client_cls.call_args.kwargs


@pytest.mark.parametrize("endpoint", [
    "https://localhost:8081",
    "https://LOCALHOST:8081",
    "https://127.0.0.1:8081",
    "https://[::1]:8081",
])
def test_loopback_endpoints_disable_verification(endpoint):
    assert _connect(endpoint).get("connection_verify") is False


@pytest.mark.parametrize("endpoint", [
    "https://localhost.attacker.example",
    "https://attacker.example/localhost",
    "https://127.0.0.1.attacker.example",
    "https://localhost@attacker.example",
    "https://localhost.:8081",
    "localhost:8081",
    "https://account.documents.azure.com:443",
])
def test_remote_endpoints_keep_verification(endpoint):
    assert "connection_verify" not in _connect(endpoint)
