import pytest

from data_formulator.data_loader.bigquery_data_loader import BigQueryDataLoader

pytestmark = [pytest.mark.backend]


def test_credentials_path_still_works_in_local_mode(monkeypatch):
    seen = {}

    def from_file(path):
        seen["path"] = path
        return object()

    monkeypatch.setattr(
        "data_formulator.data_loader.bigquery_data_loader."
        "service_account.Credentials.from_service_account_file",
        from_file)
    monkeypatch.setattr(
        "data_formulator.data_loader.bigquery_data_loader.bigquery.Client",
        lambda **kwargs: seen.update(client=kwargs))
    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: True)

    BigQueryDataLoader({"project_id": "p", "credentials_path": "/keys/sa.json"})
    assert seen["path"] == "/keys/sa.json" and "client" in seen


def test_hosted_mode_without_credentials_path_uses_adc(monkeypatch):
    seen = {}
    monkeypatch.setattr(
        "data_formulator.data_loader.bigquery_data_loader.bigquery.Client",
        lambda **kwargs: seen.update(kwargs))
    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: False)

    BigQueryDataLoader({"project_id": "p"})
    assert seen.get("project") == "p" and "credentials" not in seen


def test_a_credentials_file_set_by_an_administrator_works_in_hosted_mode(monkeypatch):
    # Only user-supplied values are refused outside local mode (data_connector); the loader itself accepts them.
    seen = {}
    monkeypatch.setattr(
        "data_formulator.data_loader.bigquery_data_loader."
        "service_account.Credentials.from_service_account_file",
        lambda path: seen.update(path=path) or object())
    monkeypatch.setattr(
        "data_formulator.data_loader.bigquery_data_loader.bigquery.Client",
        lambda **kwargs: seen.update(client=kwargs))
    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: False)

    BigQueryDataLoader({"project_id": "p", "credentials_path": "/keys/sa.json"})
    assert seen["path"] == "/keys/sa.json" and "client" in seen
